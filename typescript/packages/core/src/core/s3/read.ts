// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import type { S3Accessor } from '../../accessor/s3.ts'
import { publishRead } from '../../cache/context.ts'
import { boundedMapStream } from '../../concurrency/limiter.ts'
import { eacces, enoent, MissingPathError } from '../../errors/fs.ts'
import { record, revisionFor, startOp } from '../../observe/context.ts'
import type { FileRead, ReadRange } from '../../types.ts'
import { VFSName, type PathSpec } from '../../types.ts'
import { rawPathOf } from '../../utils/key_prefix.ts'
import { getLogger } from '../../utils/log.ts'
import { isUnsatisfiableRange, rangeHeader } from '../../utils/ranges.ts'
import { rstripSlash, stripSlash } from '../../utils/slash.ts'
import { LINE_WINDOW } from '../generic/constants.ts'
import { leadingLines, trailingLines } from '../generic/lines.ts'
import type { ObjectMeta } from '../object_store/driver.ts'
import { objectStat, provesDirectory } from '../object_store/stat.ts'
import { BATCH_READS } from './constants.ts'
import { DRIVER, metaOf } from './driver.ts'
import {
  createS3Client,
  isDenied,
  isNotFound,
  loadS3Module,
  s3Key,
  streamToBuffer,
} from './client.ts'

const logger = getLogger('mirage.core.s3.read')

/**
 * Extract `(fingerprint, revision)` from a GetObject / HeadObject response.
 *
 * VersionId is null on non-versioned buckets; the SDK can also return the
 * literal string "null" there, which we normalize.
 */
export function fpRevFromS3Response(resp: { ETag?: string | null; VersionId?: string | null }): {
  fingerprint: string | null
  revision: string | null
} {
  const rawEtag = resp.ETag ?? ''
  const fingerprint = rawEtag.replace(/^"|"$/g, '') || null
  let vid = resp.VersionId ?? null
  if (vid === 'null') vid = null
  return { fingerprint, revision: vid }
}

export async function read(
  accessor: S3Accessor,
  path: PathSpec,
  options: ReadRange = {},
): Promise<Uint8Array> {
  const virtual = path.virtual
  const rawPath = rawPathOf(path)
  // `virtual` retains the mount prefix (e.g. /s3/foo) for snapshot records;
  // `rawPath` is the backend-relative key used for the actual S3 call.
  const { config } = accessor
  const key = s3Key(rawPath, config)
  const { GetObjectCommand } = await loadS3Module(config)
  const client = await createS3Client(config)
  const input: Record<string, unknown> = { Bucket: config.bucket, Key: key }
  const pinnedRevision = revisionFor(virtual)
  if (pinnedRevision !== null) {
    input.VersionId = pinnedRevision
  }
  const range = rangeHeader(options.offset ?? 0, options.size ?? null)
  if (range !== null) input.Range = range
  const timer = startOp()
  try {
    const resp = (await (
      client as unknown as {
        send: (cmd: unknown) => Promise<{ Body?: unknown; ETag?: string; VersionId?: string }>
      }
    ).send(new GetObjectCommand(input))) as {
      Body?: unknown
      ETag?: string
      VersionId?: string
    }
    const bytes = await streamToBuffer(resp.Body)
    const { fingerprint, revision } = fpRevFromS3Response(resp)
    record('read', virtual, VFSName.S3, bytes.byteLength, timer, {
      fingerprint,
      revision,
    })
    // Only a whole read's token names the object; a window's does not.
    if (range === null) publishRead(virtual, bytes, fingerprint)
    return bytes
  } catch (err) {
    if (isNotFound(err)) {
      throw enoent(path)
    }
    if (isDenied(err)) throw eacces(path)
    throw err
  } finally {
    ;(client as unknown as { destroy?: () => void }).destroy?.()
  }
}

/**
 * Several objects' bytes, line windows or stats, `BATCH_READS` requests at a
 * time, as `BaseVFS.readMany` asks, fetching no byte a row does not keep. A
 * whole read HEADs every object first, then GETs, in the order asked, those
 * whose sizes fit in what is left of `inlineBytes`; with no bound, which the
 * mount sends when its listings size every file within the batch, it GETs
 * each object at once. A line window reserves
 * `LINE_WINDOW` bytes of it before a ranged GET from the end it needs, and
 * gives back what the lines do not keep. A stat is a HEAD; a key it finds no
 * object at is left to the ordinary lookup, since most are directories (`ls`).
 * A read of a key no object holds is a missing path once no key sits below
 * it. The mount root, a path spelled as a directory, an object a window does
 * not cover, and a failed request are left out for the ordinary read to meet.
 * Mirrors Python's `read_many`.
 */
export async function* readMany(
  accessor: S3Accessor,
  paths: readonly PathSpec[],
  options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
): AsyncIterable<FileRead | MissingPathError> {
  interface GetResponse {
    Body?: unknown
    ContentLength?: number
    ContentRange?: string
    LastModified?: Date
    ETag?: string
    VersionId?: string
  }
  interface Found {
    path: PathSpec
    key: string
    meta: ObjectMeta
  }
  const { firstLines, lastLines } = options
  const { conn, close } = await DRIVER.connect(accessor)
  const { config } = accessor
  let left = options.inlineBytes ?? null
  const reserved = (size: number): boolean => {
    if (left === null) return true
    if (size > left) return false
    left -= size
    return true
  }
  const refund = (size: number): void => {
    if (left !== null) left += size
  }
  const keyOf = (path: PathSpec): string | null => {
    const raw = rawPathOf(path)
    if (raw.endsWith('/') || stripSlash(raw) === '') return null
    return s3Key(raw, config)
  }
  const leave = (path: PathSpec, err: unknown): null => {
    logger.debug?.(`batch read leaves ${path.virtual}: ${errorName(err)}`)
    return null
  }

  const missing = async (path: PathSpec, key: string): Promise<MissingPathError | null> => {
    try {
      if (!(await provesDirectory(DRIVER, conn, rstripSlash(key) + '/', path)))
        return new MissingPathError(path)
    } catch (err) {
      leave(path, err)
    }
    return null
  }

  const head = async (path: PathSpec): Promise<Found | MissingPathError | null> => {
    const key = keyOf(path)
    if (key === null) return null
    let meta: ObjectMeta | null
    try {
      meta = await DRIVER.head(conn, key)
    } catch (err) {
      return leave(path, err)
    }
    if (meta !== null) return { path, key, meta }
    return firstLines === 0 ? null : await missing(path, key)
  }

  const whole = async (
    path: PathSpec,
    key: string,
    expected: number | null,
  ): Promise<FileRead | MissingPathError | null> => {
    try {
      const resp = (await conn.send(
        new conn.mod.GetObjectCommand({ Bucket: config.bucket, Key: key }),
      )) as GetResponse
      const size = resp.ContentLength ?? null
      if (size === null || (expected !== null && size !== expected)) {
        ;(resp.Body as { destroy?: () => void } | undefined)?.destroy?.()
        return null
      }
      const data = await streamToBuffer(resp.Body)
      if (data.byteLength !== size) return null
      return { path, data, stat: objectStat(rawPathOf(path), metaOf(resp, size)) }
    } catch (err) {
      if (isNotFound(err)) return await missing(path, key)
      return leave(path, err)
    }
  }

  const window = async (path: PathSpec): Promise<FileRead | MissingPathError | null> => {
    const key = keyOf(path)
    if (key === null || !reserved(LINE_WINDOW)) return null
    let kept = 0
    try {
      const span =
        firstLines !== undefined
          ? `bytes=0-${String(LINE_WINDOW - 1)}`
          : `bytes=-${String(LINE_WINDOW)}`
      let resp: GetResponse
      try {
        resp = (await conn.send(
          new conn.mod.GetObjectCommand({ Bucket: config.bucket, Key: key, Range: span }),
        )) as GetResponse
      } catch (err) {
        if (!isUnsatisfiableRange(err)) throw err
        const meta = await DRIVER.head(conn, key)
        if (meta?.size !== 0) return null
        return { path, data: new Uint8Array(), stat: objectStat(rawPathOf(path), meta) }
      }
      const total = objectSize(resp)
      if (total === null) {
        ;(resp.Body as { destroy?: () => void } | undefined)?.destroy?.()
        return null
      }
      const data = await streamToBuffer(resp.Body)
      const complete = data.byteLength === total
      const lines =
        firstLines !== undefined
          ? leadingLines(data, firstLines, complete)
          : trailingLines(data, lastLines ?? 0, complete)
      if (lines === null) return null
      kept = lines.byteLength
      return { path, data: lines, stat: objectStat(rawPathOf(path), metaOf(resp, total)) }
    } catch (err) {
      if (isNotFound(err)) return await missing(path, key)
      return leave(path, err)
    } finally {
      refund(LINE_WINDOW - kept)
    }
  }

  const requested = [...new Map(paths.map((p) => [p.virtual, p])).values()]
  // eslint-disable-next-line @typescript-eslint/require-await
  const each = async function* <T>(items: readonly T[]) {
    yield* items
  }
  try {
    if (firstLines !== undefined || lastLines !== undefined) {
      if (firstLines !== 0) {
        for await (const row of boundedMapStream(() => each(requested), window, BATCH_READS)) {
          if (row !== null) yield row
        }
        return
      }
      for await (const row of boundedMapStream(() => each(requested), head, BATCH_READS)) {
        if (row === null || row instanceof MissingPathError) continue
        const { path, meta } = row
        yield { path, data: new Uint8Array(), stat: objectStat(rawPathOf(path), meta) }
      }
      return
    }
    if (left === null) {
      const unsized = async (path: PathSpec): Promise<FileRead | MissingPathError | null> => {
        const key = keyOf(path)
        return key === null ? null : await whole(path, key, null)
      }
      for await (const row of boundedMapStream(() => each(requested), unsized, BATCH_READS)) {
        if (row !== null) yield row
      }
      return
    }
    const found = new Map<string, Found>()
    for await (const row of boundedMapStream(() => each(requested), head, BATCH_READS)) {
      if (row instanceof MissingPathError) yield row
      else if (row !== null) found.set(row.path.virtual, row)
    }
    const fitting: Found[] = []
    for (const path of requested) {
      const item = found.get(path.virtual)
      const size = item?.meta.size ?? null
      if (item !== undefined && size !== null && reserved(size)) fitting.push(item)
    }
    const sized = ({ path, key, meta }: Found) => whole(path, key, meta.size)
    for await (const row of boundedMapStream(() => each(fitting), sized, BATCH_READS)) {
      if (row !== null) yield row
    }
  } finally {
    await close()
  }
}

/**
 * What a failed request's error is called, never its message, which a store
 * may fill with the key or a credential. Mirrors Python's `_error_name`.
 */
function errorName(err: unknown): string {
  const e = err as { name?: unknown; Code?: unknown } | null
  if (typeof e?.Code === 'string' && e.Code !== '') return e.Code
  if (typeof e?.name === 'string' && e.name !== '') return e.name
  return typeof err
}

/**
 * The whole object's size from a ranged GET's response: the total its
 * `ContentRange` names, or its length when the store sent the whole object,
 * which it may only when that fits in `LINE_WINDOW`; null otherwise. Mirrors
 * Python's `_object_size`.
 */
function objectSize(resp: { ContentRange?: string; ContentLength?: number }): number | null {
  if (resp.ContentRange !== undefined && resp.ContentRange !== '') {
    const total = resp.ContentRange.slice(resp.ContentRange.lastIndexOf('/') + 1)
    return /^\d+$/.test(total) ? Number(total) : null
  }
  const size = resp.ContentLength ?? null
  return size !== null && size <= LINE_WINDOW ? size : null
}
