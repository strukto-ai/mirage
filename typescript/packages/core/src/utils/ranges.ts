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

/**
 * A byte window, as every HTTP-backed reader takes one.
 *
 * The pair travels together because a store that sends a `Range` has to
 * check the answer against the same two numbers, so a helper handed only
 * the rendered header cannot finish the job.
 */
export interface ByteWindow {
  offset: number
  size: number | null
}

/**
 * The window a reader was asked for, or undefined when it wants all of it.
 *
 * @param offset first byte to read
 * @param size how many bytes, or null for the rest
 */
export function windowFor(offset: number, size: number | null): ByteWindow | undefined {
  if (offset === 0 && size === null) return undefined
  return { offset, size }
}

/**
 * An HTTP `Range` value for a byte window, or null for the whole file.
 *
 * Every HTTP-backed store spells a partial read the same way, so the spelling
 * lives here rather than once per backend. `null` means the caller wants
 * everything and should send no header at all.
 *
 * A zero-length window has no HTTP spelling: `bytes=N--1` is malformed and an
 * absent header means the opposite of what was asked. It is refused here so a
 * caller that forgot to short-circuit finds out rather than silently
 * downloading the whole object.
 *
 * @param offset first byte to read
 * @param size how many bytes, or null for the rest of the file
 */
export function rangeHeader(offset: number, size: number | null): string | null {
  if (offset < 0) throw new RangeError(`range offset must be non-negative: ${String(offset)}`)
  if (size !== null && size < 0)
    throw new RangeError(`range size must be non-negative: ${String(size)}`)
  if (size === 0) throw new RangeError('a zero-length range has no HTTP spelling')
  if (offset === 0 && size === null) return null
  const end = size === null ? '' : String(offset + size - 1)
  return `bytes=${String(offset)}-${end}`
}

/**
 * The requested window out of bytes already in hand.
 *
 * The answer when nothing remote can serve a range: a store that renders its
 * content, or one whose reader has no range support.
 *
 * @param data the whole content
 * @param offset first byte to keep
 * @param size how many bytes, or null for the rest
 */
export function sliceWindow(data: Uint8Array, offset: number, size: number | null): Uint8Array {
  return new Uint8Array(data.subarray(offset, size === null ? undefined : offset + size))
}

// A read taken a window at a time asks for a small first window, so a reader
// that stops early (`head`, `grep -q`) costs about what it read, and as small
// a second, which is all a pipe's writer opens once its reader left (it runs
// on through the pipe's room, about one window, and one pull past it). Each
// next one is WINDOW_GROWTH times larger, so a whole read costs a few more
// requests and no more bytes.
export const FIRST_WINDOW = 64 * 1024
const WINDOW_GROWTH = 4

/**
 * The sizes a read taken a window at a time asks for in turn: FIRST_WINDOW
 * twice, then each WINDOW_GROWTH times the one before, up to `last`.
 * Mirrors Python's `window_sizes`.
 *
 * @param last the largest window
 */
export function* windowSizes(last: number): Generator<number, never> {
  let size = FIRST_WINDOW
  yield size
  for (;;) {
    yield size
    size = Math.min(size * WINDOW_GROWTH, last)
  }
}

// HTTP 416, and the spellings the stores put on it. S3 and its clones answer
// `InvalidRange`, Azure/OneDrive `InvalidRange` too, and a bare WebDAV or
// static host only sets the status line.
const UNSATISFIABLE_CODES = new Set(['InvalidRange', 'RequestedRangeNotSatisfiable'])

function errorFields(err: unknown): {
  status: number | undefined
  code: string | undefined
  message: string
} {
  if (typeof err !== 'object' || err === null)
    return { status: undefined, code: undefined, message: String(err) }
  const e = err as {
    $metadata?: { httpStatusCode?: number }
    response?: { status?: number }
    statusCode?: number
    status?: number
    Code?: string
    code?: string
    name?: string
    message?: string
  }
  const status = e.$metadata?.httpStatusCode ?? e.response?.status ?? e.statusCode ?? e.status
  return {
    status: typeof status === 'number' ? status : undefined,
    code: e.Code ?? e.code ?? e.name,
    message: e.message ?? '',
  }
}

/**
 * Whether an error means "that byte window starts past the end of the object".
 *
 * A POSIX read at or past EOF returns zero bytes; an HTTP store answers 416
 * instead, and every backend spells the refusal differently. The predicate
 * lives here so the ops factory can turn all of them into the empty read the
 * caller expects, rather than each backend re-deciding.
 *
 * @param err whatever the backend reader threw
 */
export function isUnsatisfiableRange(err: unknown): boolean {
  const { status, code, message } = errorFields(err)
  if (status === 416) return true
  if (code !== undefined && UNSATISFIABLE_CODES.has(code)) return true
  if (/range not satisfiable/i.test(message)) return true
  // OpenDAL reports the store's whole response as message text rather than
  // fields, so a WebDAV 416 arrives as SabreDAV's exception name and wording
  // with the status only readable inside the string. Neither the code nor the
  // spaced spelling above can see it.
  if (/RequestedRangeNotSatisfiable/i.test(message)) return true
  if (/exceeded the size of the entity/i.test(message)) return true
  // Asked for a window past the end, huggingface echoes a Content-Range whose
  // end precedes its start (`bytes 99-2/3` for a 3-byte file) and OpenDAL
  // refuses to parse it rather than reporting a status. Both halves are
  // matched so a genuinely malformed header from anywhere else still raises.
  if (/content range is invalid/i.test(message) && /end is less than start/i.test(message))
    return true
  // A reader that seeks rather than sending a header (OpenDAL's file object,
  // which hf and nextcloud both open) raises from the seek itself instead of
  // surfacing a status. Same condition, so it is matched here rather than
  // guarded in each of those backends.
  return /seek/i.test(message) && /beyond the end/i.test(message)
}
