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

import { rawPathOf } from '../../utils/key_prefix.ts'
import { closeQuietly, rechunk, sliceStream } from '../../io/stream.ts'
import { materialize } from '../../io/types.ts'
import { recordStream, revisionFor } from '../../observe/context.ts'
import { VFSName, type PathSpec } from '../../types.ts'
import type { S3Accessor } from '../../accessor/s3.ts'
import { rangeHeader } from '../../utils/ranges.ts'
import { getLogger } from '../../utils/log.ts'
import {
  createS3Client,
  isConditionLost,
  isDenied,
  isNotFound,
  loadS3Module,
  s3Key,
} from './client.ts'
import { FIRST_WINDOW, LAST_WINDOW, PREFETCH_WINDOW, WINDOW_GROWTH } from './constants.ts'
import { fpRevFromS3Response, read } from './read.ts'
import { eacces, enoent, fsError } from '../../errors/fs.ts'

const DEFAULT_CHUNK_SIZE = 8192

const logger = getLogger('mirage.core.s3.stream')

/**
 * The object's size a ranged answer names (`bytes 0-65535/8388608`), null for
 * an answer that holds the whole object. Mirrors Python's `_total`.
 */
/**
 * Whether an answer to a ranged GET holds the whole object: a 200, which a
 * server that ignores Range sends. Mirrors Python's `_whole`.
 */
function whole(answer: { $metadata?: { httpStatusCode?: number } }): boolean {
  return answer.$metadata?.httpStatusCode === 200
}

function total(answer: { ContentRange?: string }): number | null {
  const spelled = answer.ContentRange
  if (spelled?.includes('/') !== true) return null
  const size = spelled.slice(spelled.lastIndexOf('/') + 1)
  return /^\d+$/.test(size) ? Number(size) : null
}

/**
 * How many bytes a ranged answer says it holds (`bytes 0-29999/*` holds
 * 30000), null for one that names no range. Mirrors Python's `_declared`.
 */
function declared(answer: { ContentRange?: string }): number | null {
  const found = /^\s*bytes\s+(\d+)-(\d+)\/(?:\*|\d+)\s*$/.exec(answer.ContentRange ?? '')
  return found === null ? null : Number(found[2]) - Number(found[1]) + 1
}

/**
 * Whether a ranged answer names the range it holds but not the object's size
 * (`bytes 0-29999/*`). Mirrors Python's `_unsized`.
 */
function unsized(answer: { ContentRange?: string }): boolean {
  return answer.ContentRange?.trim().endsWith('/*') === true
}

/**
 * Whether a ranged GET was refused for asking past the end, as an empty
 * object answers any range (416). Mirrors Python's `_unsatisfiable`.
 */
function unsatisfiable(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } }
  return e.name === 'InvalidRange' || e.$metadata?.httpStatusCode === 416
}

/**
 * Drop a window asked for ahead that nobody will read: abort the request, or
 * hand back the connection its answer holds, a Node body by destroying it.
 * Mirrors Python's `_let_go`.
 */
async function letGo(ahead: Promise<{ Body?: unknown }>, abort: AbortController): Promise<void> {
  abort.abort()
  let answer: { Body?: unknown }
  try {
    answer = await ahead
  } catch (err) {
    if (!(err instanceof Error && err.name === 'AbortError'))
      logger.debug?.(`s3 window asked ahead failed unread: ${String(err)}`)
    return
  }
  const body = answer.Body as (AsyncIterable<Uint8Array> & { destroy?: () => void }) | undefined
  if (body === undefined) return
  if (typeof body.destroy === 'function') {
    body.destroy()
    return
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    await closeQuietly(body[Symbol.asyncIterator]())
  }
}

/**
 * An S3 object's bytes, a window at a time.
 *
 * The object is asked for in ranged GETs, FIRST_WINDOW twice and each next
 * one WINDOW_GROWTH times larger up to LAST_WINDOW, so a reader that stops
 * early (`head`, `grep -q`, `file`) costs about what it read rather than all
 * a whole-object GET had sent by the time it let go, and a whole read costs a
 * few more requests and no more bytes. From PREFETCH_WINDOW on, the next
 * window is asked for once half of this one is read, so a reader that stops in
 * the first half of a window leaves the next unasked. Every window after the
 * first names the first one's ETag (or the pinned version), so the windows are
 * one version of the object, as one GET would be: an object replaced or
 * removed mid-read fails the read (EIO) rather than mixing two. A ranged
 * answer that names its range but no total (`bytes 0-29999/*`) is read on from
 * where its bytes stop, a window at a time, until a range lies past the end
 * (416) or an answer brings nothing, as a short one proves no end there; one
 * whose body falls short of the range it names fails the read (EIO). One that
 * names no range at all (no Content-Range) is read on a window at a time until
 * one comes back short, and one that holds the whole object (a 200) ends the
 * read, from the byte its window asked for. A window that comes back short of
 * a known size asks for the rest, and one that brings nothing fails the read
 * (EIO). A presigned URL carries no Range, so a browser's read stays one GET.
 * Mirrors Python's `read_stream`.
 */
export async function* readStream(
  accessor: S3Accessor,
  path: PathSpec,
  onVersion?: (version: string | null) => void,
): AsyncIterable<Uint8Array> {
  interface GetAnswer {
    Body?: unknown
    ETag?: string
    VersionId?: string
    ContentRange?: string
    $metadata?: { httpStatusCode?: number }
  }
  const virtual = path.virtual
  const rawPath = rawPathOf(path)

  const { config } = accessor
  const { GetObjectCommand } = await loadS3Module(config)
  const client = await createS3Client(config)
  const send = (
    client as unknown as {
      send: (cmd: unknown, options?: { abortSignal?: AbortSignal }) => Promise<GetAnswer>
    }
  ).send.bind(client)
  const ranged = config.presignedUrlProvider === undefined

  const pinnedRevision = revisionFor(virtual)
  const asked: Record<string, unknown> = { Bucket: config.bucket, Key: s3Key(rawPath, config) }
  if (pinnedRevision !== null) asked.VersionId = pinnedRevision
  const ask = (offset: number | null, size: number, signal?: AbortSignal): Promise<GetAnswer> =>
    send(
      new GetObjectCommand(
        offset === null ? asked : { ...asked, Range: rangeHeader(offset, size) ?? undefined },
      ),
      signal === undefined ? undefined : { abortSignal: signal },
    )

  let ahead: Promise<GetAnswer> | null = null
  let abortAhead = new AbortController()
  try {
    let answer: GetAnswer
    try {
      try {
        answer = await ask(ranged ? 0 : null, FIRST_WINDOW)
      } catch (err) {
        if (!unsatisfiable(err)) throw err
        answer = await ask(null, 0)
      }
    } catch (err) {
      if (isNotFound(err)) throw enoent(path)
      if (isDenied(err)) throw eacces(path)
      throw err
    }
    const rec = recordStream('read', virtual, VFSName.S3)
    const { fingerprint, revision } = fpRevFromS3Response(answer)
    onVersion?.(fingerprint)
    if (rec !== null) {
      rec.fingerprint = fingerprint
      rec.revision = revision
    }
    let size = total(answer)
    if (pinnedRevision === null && answer.ETag !== undefined) asked.IfMatch = answer.ETag
    const window = async (
      offset: number,
      length: number,
      signal?: AbortSignal,
    ): Promise<GetAnswer> => {
      try {
        return await ask(offset, length, signal)
      } catch (err) {
        if (isConditionLost(err) || isNotFound(err)) throw fsError(path, 'EIO')
        if (isDenied(err)) throw eacces(path)
        throw err
      }
    }
    let at = 0
    let length = FIRST_WINDOW
    for (;;) {
      // A later answer may name the size an earlier one did not.
      size ??= total(answer)
      const known = size
      const grown = at === 0 ? length : Math.min(length * WINDOW_GROWTH, LAST_WINDOW)
      let following = at + length
      const more = known !== null && following < known
      const wholeObject = whole(answer)
      const prefetch = more && length >= PREFETCH_WINDOW && !wholeObject
      let skip = wholeObject ? at : 0
      let received = 0
      const body = answer.Body as AsyncIterable<Uint8Array> | undefined
      if (body !== undefined && typeof body[Symbol.asyncIterator] === 'function') {
        for await (const piece of rechunk(body, DEFAULT_CHUNK_SIZE)) {
          received += piece.byteLength
          if (rec !== null) rec.bytes += piece.byteLength
          if (skip > 0 && skip >= piece.byteLength) {
            skip -= piece.byteLength
            continue
          }
          const out = skip > 0 ? piece.subarray(skip) : piece
          skip = 0
          if (prefetch && ahead === null && received * 2 >= length) {
            abortAhead = new AbortController()
            ahead = window(following, Math.min(grown, known - following), abortAhead.signal)
            ahead.catch(() => undefined)
          }
          yield out
        }
      }
      if (wholeObject) break
      if (size === null) {
        if (!ranged) break
        // A short answer that names its range but no total proves no end: a
        // server may send less than a range asks (`bytes 0-29999/*`), so the
        // read goes on from where its bytes stop until a range lies past the
        // end, or one brings nothing. One that names no range at all ends
        // there, as nothing says where its bytes stand.
        const named = declared(answer)
        // A body short of the range its answer names was cut off: ending there
        // would drop the rest, and an append would write the object back as the
        // part read.
        if (named !== null && received < named) throw fsError(path, 'EIO')
        if (received !== length && !(received > 0 && unsized(answer))) break
        following = at + received
        try {
          answer = await window(following, grown)
        } catch (err) {
          if (!unsatisfiable(err)) throw err
          logger.debug?.(`s3 window past the end of ${virtual}: ${String(err)}`)
          break
        }
        at = following
        length = grown
        continue
      }
      if (at + received >= size) break
      if (received === 0) throw fsError(path, 'EIO')
      if (received < length) following = at + received
      if (ahead === null || received < length) {
        if (ahead !== null) await letGo(ahead, abortAhead)
        answer = await window(following, Math.min(grown, size - following))
      } else {
        answer = await ahead
      }
      ahead = null
      at = following
      length = grown
    }
    if (rec !== null) rec.complete = true
  } finally {
    if (ahead !== null) await letGo(ahead, abortAhead)
    ;(client as unknown as { destroy?: () => void }).destroy?.()
  }
}

/**
 * A byte window, taken the cheapest way the configured client allows.
 *
 * The SDK path asks for one ranged GET, which is the whole point on an object
 * store. The browser path cannot: `createBrowserS3Client` fetches a presigned
 * URL, and a presigned GET carries no `Range` — adding the header would make
 * the request non-simple and trip a CORS preflight that presigned deployments
 * generally do not allow. Its shim therefore refuses a `Range` input outright,
 * so asking for one there would fail rather than quietly return the whole
 * object as if it were the window.
 *
 * Streaming is the honest substitute: `bodyFromResponse` hands back a reader
 * over the live body, so stopping at `offset + size` cancels the download
 * instead of buffering the rest of the object and throwing it away.
 *
 * @param accessor the S3 accessor
 * @param path the object path
 * @param offset first byte to read
 * @param size how many bytes, or null for the rest of the object
 */
export async function readRange(
  accessor: S3Accessor,
  path: PathSpec,
  offset: number,
  size: number | null,
): Promise<Uint8Array> {
  if (accessor.config.presignedUrlProvider === undefined) {
    return read(accessor, path, size === null ? { offset } : { offset, size })
  }
  return materialize(sliceStream(readStream(accessor, path), offset, size))
}
