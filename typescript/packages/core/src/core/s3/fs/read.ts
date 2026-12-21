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

import type { S3Accessor } from '../../../accessor/s3.ts'
import { publishRead } from '../../../cache/context.ts'
import { boundedMapStream } from '../../../concurrency/limiter.ts'
import { eacces, enoent, StaleReadError } from '../../../errors/fs.ts'
import { sliceStream } from '../../../io/stream.ts'
import { materialize } from '../../../io/types.ts'
import { record, revisionFor, startOp } from '../../../observe/context.ts'
import type { FileRead, ReadRange } from '../../../types.ts'
import { VFSName, type PathSpec } from '../../../types.ts'
import { rawPathOf } from '../../../utils/key_prefix.ts'
import { getLogger } from '../../../utils/log.ts'
import { isUnsatisfiableRange, rangeHeader } from '../../../utils/ranges.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { bodyChunks } from '../../api/client.ts'
import { LINE_WINDOW } from '../../generic/constants.ts'
import { leadingLines, trailingLines } from '../../generic/lines.ts'
import { objectStat } from '../../object_store/fs/stat.ts'
import { BATCH_READS, ERROR_CODE } from '../constants.ts'
import { DRIVER, metaOf, quoted } from '../driver.ts'
import {
  createS3Client,
  isConditionLost,
  isDenied,
  isNotFound,
  loadS3Module,
  s3Key,
  discardBody,
  streamToBuffer,
} from '../client.ts'

const logger = getLogger('mirage.core.s3.fs.read')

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

/**
 * Read bytes from S3, with optional range read. A `version` goes out as
 * `If-Match`, so the object replaced or removed since that ETag fails the
 * read (EIO), as one replaced in the middle of a stream does. Mirrors
 * Python's `read`.
 */
export async function read(
  accessor: S3Accessor,
  path: PathSpec,
  options: ReadRange = {},
  version: string | null = null,
): Promise<Uint8Array> {
  interface GetResponse {
    Body?: AsyncIterable<Uint8Array> | { transformToWebStream(): ReadableStream<Uint8Array> }
    ContentRange?: string
    ETag?: string
    VersionId?: string
    $metadata?: { httpStatusCode?: number }
  }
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
  } else if (version !== null) {
    input.IfMatch = quoted(version)
  }
  const range = rangeHeader(options.offset ?? 0, options.size ?? null)
  if (range !== null) input.Range = range
  const timer = startOp()
  try {
    const resp = await (client as unknown as { send(cmd: unknown): Promise<GetResponse> }).send(
      new GetObjectCommand(input),
    )
    // A gateway may ignore Range and return the entire object.
    let bytes: Uint8Array
    let received = 0
    if (
      range !== null &&
      resp.$metadata?.httpStatusCode === 200 &&
      !resp.ContentRange &&
      resp.Body
    ) {
      const source =
        Symbol.asyncIterator in resp.Body
          ? resp.Body
          : bodyChunks(resp.Body.transformToWebStream(), undefined, false)
      async function* counted(): AsyncIterable<Uint8Array> {
        for await (const chunk of source) {
          received += chunk.byteLength
          yield chunk
        }
      }
      bytes = await materialize(sliceStream(counted(), options.offset, options.size))
    } else {
      bytes = await streamToBuffer(resp.Body)
      received = bytes.byteLength
    }
    const { fingerprint, revision } = fpRevFromS3Response(resp)
    record('read', virtual, VFSName.S3, received, timer, {
      fingerprint,
      revision,
    })
    // Only a whole read's token names the object; a window's does not.
    if (range === null) publishRead(virtual, bytes, fingerprint)
    return bytes
  } catch (err) {
    if (input.IfMatch !== undefined && (isConditionLost(err) || isNotFound(err))) {
      throw new StaleReadError(path)
    }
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
 * Read many objects' line windows or stats for `BaseVFS.readMany`, fetching
 * only bytes a row keeps. A stat is one HEAD. A line window reserves
 * `LINE_WINDOW` bytes of `inlineBytes`, makes one ranged GET, and returns what
 * the lines don't use. Up to `BATCH_READS` requests run at once, never more
 * than `concurrentReads`. Directories, the mount root, objects a window can't
 * cover and failed requests are left to the ordinary read. One of `firstLines`
 * and `lastLines` is set. Mirrors Python's `read_many`.
 */
export async function* readMany(
  accessor: S3Accessor,
  paths: readonly PathSpec[],
  options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
  concurrentReads: number,
): AsyncIterable<FileRead> {
  interface GetResponse {
    Body?: unknown
    ContentLength?: number
    ContentRange?: string
    LastModified?: Date
    ETag?: string
    VersionId?: string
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

  const head = async (path: PathSpec): Promise<FileRead | null> => {
    const key = keyOf(path)
    if (key === null) return null
    try {
      const meta = await DRIVER.head(conn, key)
      if (meta === null) return null
      return { path, data: new Uint8Array(), stat: objectStat(rawPathOf(path), meta) }
    } catch (err) {
      return leave(path, err)
    }
  }

  const window = async (path: PathSpec): Promise<FileRead | null> => {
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
        await discardBody(resp.Body)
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
      return leave(path, err)
    } finally {
      refund(LINE_WINDOW - kept)
    }
  }

  const requested = [...new Map(paths.map((p) => [p.virtual, p])).values()]
  // eslint-disable-next-line @typescript-eslint/require-await
  const each = async function* () {
    yield* requested
  }
  try {
    const rows = boundedMapStream(
      each,
      firstLines === 0 ? head : window,
      Math.min(BATCH_READS, concurrentReads),
    )
    for await (const row of rows) {
      if (row !== null) yield row
    }
  } finally {
    await close()
  }
}

/**
 * Log at debug level that a batch read left `path` out, naming only its
 * error's code (`errorName`). Mirrors Python's `_leave`.
 */
function leave(path: PathSpec, err: unknown): null {
  logger.debug?.(`batch read leaves ${path.virtual}: ${errorName(err)}`)
  return null
}

/**
 * The name to log for a failed request: its code or name if that is a short
 * token (`ERROR_CODE`), else its type. Never the message, which may hold a key
 * or a credential. Mirrors Python's `_error_name`.
 */
function errorName(err: unknown): string {
  const e = err as { name?: unknown; Code?: unknown } | null
  for (const code of [e?.Code, e?.name]) {
    if (typeof code === 'string' && ERROR_CODE.test(code)) return code
  }
  return typeof err
}

/**
 * The object's size a ranged answer names (`bytes 0-65535/8388608`), null for
 * an answer that holds the whole object. Mirrors Python's `_total`.
 */
export function total(answer: { ContentRange?: string }): number | null {
  const spelled = answer.ContentRange
  if (spelled?.includes('/') !== true) return null
  const size = spelled.slice(spelled.lastIndexOf('/') + 1)
  return /^\d+$/.test(size) ? Number(size) : null
}

/**
 * The whole object's size from a ranged GET's response: the total in
 * `ContentRange`, or the body length when the store sent the whole object
 * (only possible if it fits in `LINE_WINDOW`). Null otherwise. Mirrors
 * Python's `_object_size`.
 */
function objectSize(resp: { ContentRange?: string; ContentLength?: number }): number | null {
  if (resp.ContentRange !== undefined && resp.ContentRange !== '') return total(resp)
  const size = resp.ContentLength ?? null
  return size !== null && size <= LINE_WINDOW ? size : null
}
