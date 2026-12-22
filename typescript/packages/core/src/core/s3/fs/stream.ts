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

import { rawPathOf } from '../../../utils/key_prefix.ts'
import { closeQuietly, rechunk, sliceStream } from '../../../io/stream.ts'
import { materialize } from '../../../io/types.ts'
import { recordStream, revisionFor } from '../../../observe/context.ts'
import { VFSName, type PathSpec } from '../../../types.ts'
import type { S3Accessor } from '../../../accessor/s3.ts'
import { isUnsatisfiableRange, rangeHeader, windowSizes } from '../../../utils/ranges.ts'
import { getLogger } from '../../../utils/log.ts'
import {
  discardBody,
  isConditionLost,
  isDenied,
  isNotFound,
  loadS3Module,
  s3Key,
} from '../client.ts'
import { openReadClient } from '../read_client.ts'
import { LAST_WINDOW, PREFETCH_WINDOW } from '../constants.ts'
import { fpRevFromS3Response, read, total } from './read.ts'
import { eacces, enoent, fsError, StaleReadError } from '../../../errors/fs.ts'

const DEFAULT_CHUNK_SIZE = 8192

const logger = getLogger('mirage.core.s3.fs.stream')

/**
 * Whether an answer to a ranged GET holds the whole object: a 200, which a
 * server that ignores Range sends. Mirrors Python's `_whole`.
 */
function whole(answer: { $metadata?: { httpStatusCode?: number } }): boolean {
  return answer.$metadata?.httpStatusCode === 200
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
  await discardUnread(answer.Body)
}

/** A body can expose cleanup only on its iterator. */
async function discardUnread(value: unknown): Promise<void> {
  const body = value as AsyncIterable<Uint8Array> | null | undefined
  if (
    typeof body?.[Symbol.asyncIterator] === 'function' &&
    !('destroy' in body || 'cancel' in body || 'return' in body)
  ) {
    await closeQuietly(body[Symbol.asyncIterator]())
  } else await discardBody(body)
}

/**
 * An S3 object's bytes, a window at a time.
 *
 * A reader that expects to drain the stream gets one GET, still pulled in
 * bounded chunks. A partial answer to that GET fails before any bytes are
 * yielded. A complete answer may be chunked without a length.
 * For other readers the object is asked for in ranged GETs
 * of the sizes `windowSizes` gives, up
 * to LAST_WINDOW, so a reader that stops early (`head`, `grep -q`, `file`)
 * costs about what it read rather than all a whole-object GET had sent by the
 * time it let go, and a whole read costs a few more requests and no more
 * bytes. From PREFETCH_WINDOW on, the next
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
 *
 * @param checkRemaining may stop the read after a verified window and before
 * the next window is requested.
 */
export async function* readStream(
  accessor: S3Accessor,
  path: PathSpec,
  onVersion?: (version: string | null) => void,
  consumeAll = false,
  checkRemaining?: (remaining: number) => void,
): AsyncIterable<Uint8Array> {
  interface GetAnswer {
    Body?: unknown
    ETag?: string
    VersionId?: string
    ContentRange?: string
    ContentLength?: number
    $metadata?: { httpStatusCode?: number }
  }
  const virtual = path.virtual
  const rawPath = rawPathOf(path)

  const { config } = accessor
  const { GetObjectCommand } = await loadS3Module(config)
  const presigned = config.presignedUrlProvider !== undefined
  const drain = consumeAll && !presigned
  const ranged = !drain && !presigned

  const pinnedRevision = revisionFor(virtual)
  const asked: Record<string, unknown> = { Bucket: config.bucket, Key: s3Key(rawPath, config) }
  if (pinnedRevision !== null) asked.VersionId = pinnedRevision
  const ask = (offset: number | null, size: number, signal?: AbortSignal): Promise<GetAnswer> =>
    send.call(
      client,
      new GetObjectCommand(
        offset === null ? asked : { ...asked, Range: rangeHeader(offset, size) ?? undefined },
      ),
      signal === undefined ? undefined : { abortSignal: signal },
    )

  const sizes = windowSizes(LAST_WINDOW)
  let length = sizes.next().value
  let ahead: Promise<GetAnswer> | null = null
  let abortAhead = new AbortController()
  const { client, release } = await openReadClient(accessor)
  const { send } = client as unknown as {
    send: (cmd: unknown, options?: { abortSignal?: AbortSignal }) => Promise<GetAnswer>
  }
  try {
    let answer: GetAnswer
    try {
      try {
        answer = await ask(ranged ? 0 : null, length)
      } catch (err) {
        if (drain || !isUnsatisfiableRange(err)) throw err
        answer = await ask(null, 0)
      }
    } catch (err) {
      if (isNotFound(err)) throw enoent(path)
      if (isDenied(err)) throw eacces(path)
      throw err
    }
    if (
      drain &&
      (answer.$metadata?.httpStatusCode === 206 ||
        answer.ContentRange !== undefined ||
        typeof (answer.Body as AsyncIterable<Uint8Array> | undefined)?.[Symbol.asyncIterator] !==
          'function')
    ) {
      await discardUnread(answer.Body)
      throw fsError(path, 'EIO')
    }
    const rec = recordStream('read', virtual, VFSName.S3)
    const { fingerprint, revision } = fpRevFromS3Response(answer)
    try {
      onVersion?.(fingerprint)
    } catch (err) {
      // A version refused on the answer's headers ends the read before its
      // body is read, and the body's transfer with it.
      await discardUnread(answer.Body)
      throw err
    }
    if (rec !== null) {
      rec.fingerprint = fingerprint
      rec.revision = revision
    }
    let size = total(answer)
    const etag = answer.ETag
    if (pinnedRevision === null && etag !== undefined) asked.IfMatch = etag
    const window = async (
      offset: number,
      length: number,
      signal?: AbortSignal,
    ): Promise<GetAnswer> => {
      try {
        return await ask(offset, length, signal)
      } catch (err) {
        if (isConditionLost(err) || isNotFound(err)) throw new StaleReadError(path)
        if (isDenied(err)) throw eacces(path)
        throw err
      }
    }
    let at = 0
    for (;;) {
      // A later answer may name the size an earlier one did not.
      size ??= total(answer)
      const known = size
      const grown = sizes.next().value
      let following = at + length
      const more = known !== null && following < known
      const wholeObject = drain || whole(answer)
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
      if (wholeObject) {
        if (drain && answer.ContentLength !== undefined && received !== answer.ContentLength)
          throw fsError(path, 'EIO')
        break
      }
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
          if (!isUnsatisfiableRange(err)) throw err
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
      if (
        ranged &&
        checkRemaining !== undefined &&
        ahead === null &&
        received === length &&
        Number.isSafeInteger(size) &&
        answer.$metadata?.httpStatusCode === 206 &&
        answer.ContentRange === `bytes ${String(at)}-${String(following - 1)}/${String(size)}` &&
        (answer.ContentLength ?? received) === received &&
        (pinnedRevision !== null
          ? answer.VersionId === pinnedRevision
          : Boolean(etag) && answer.ETag === etag)
      ) {
        checkRemaining(size - following)
      }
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
    try {
      if (ahead !== null) await letGo(ahead, abortAhead)
    } finally {
      release()
    }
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
 * @param version the ETag the bytes must come from, or null to pin nothing
 */
export async function readRange(
  accessor: S3Accessor,
  path: PathSpec,
  offset: number,
  size: number | null,
  version: string | null = null,
): Promise<Uint8Array> {
  if (accessor.config.presignedUrlProvider === undefined) {
    return read(accessor, path, size === null ? { offset } : { offset, size }, version)
  }
  // A presigned GET carries no If-Match, so the ETag its answer names is
  // held to `version` on its headers: a refused answer's body is cancelled
  // before any of it is read. An ETag the answer does not show cannot be
  // checked.
  const held = (etag: string | null): void => {
    if (version !== null && etag !== null && etag !== version) throw new StaleReadError(path)
  }
  return materialize(sliceStream(readStream(accessor, path, held), offset, size))
}
