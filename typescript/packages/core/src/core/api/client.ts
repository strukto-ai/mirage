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

import { callerSignal } from '../../context/session_context.ts'
import { sleep } from '../../utils/abort.ts'
import { type ByteWindow, rangeHeader } from '../../utils/ranges.ts'
import { chunks } from '../../io/cooperative.ts'
import { bodyLimit, checkMemory, memoryRoom } from '../../io/memory.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { ERROR_BODY_BYTES } from './constants.ts'
import { ApiError, errorBody, ResponseTooLargeError } from './errors.ts'
import { byteView, lossyText } from '../../shell/bytes.ts'
import { CHUNK_SIZE } from '../../io/constants.ts'
import type { ApiResponse, RetryPolicy, ErrorOf, ReadMode } from './types.ts'
import { mergeSignals } from '../../stdlib/asyncio.ts'
import { stallTimeout } from './timeout.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.core.api.client')

/**
 * Log that a request is about to be sent again after `failed`, a status or an
 * error. Its address, and an error that quotes it, can carry a token, so only
 * the host is named. `fetch` reports every network failure as a TypeError, so
 * the code behind one is named when there is one.
 */
function logRetry(method: string, url: string, failed: unknown, delay: number): void {
  const { name, cause } = (failed ?? {}) as { name?: string; cause?: { code?: string } }
  const why = typeof failed === 'number' ? `HTTP ${String(failed)}` : String(cause?.code ?? name)
  const host = new URL(url).hostname
  logger.debug?.(`${method} to ${host} ended in ${why}, sent again in ${String(delay)}s`)
}

/**
 * Pull a response in bounded chunks, cancelling its body on early exit. A
 * streamed answer to a POST, such as server-sent events, reads the same way
 * as a download (`method` and `json`, absent for a GET).
 * `retry` applies to opening the response only: once a chunk has reached the
 * caller a failure propagates, since a second attempt would hand it the same
 * bytes twice.
 */
export async function* apiStream(
  url: string,
  options: Pick<
    ApiRequestOptions,
    'errorOf' | 'headers' | 'fetchFn' | 'retry' | 'sleep' | 'timeout'
  > & {
    signal?: AbortSignal
    method?: string
    json?: unknown
    /** Told the answering response's headers, lower-cased, once and before
     * the first chunk, so an empty body reports them too. */
    onResponse?: (headers: Record<string, string>) => void
  },
): AsyncGenerator<Uint8Array, void> {
  // The caller's signal and the call's (a line's stop, a job's kill or
  // limit), so a stopped command ends its request as Python's cancelled
  // task does.
  const signal = mergeSignals(options.signal, callerSignal())
  const retry = options.retry ?? NO_RETRY
  const wait = options.sleep ?? ((seconds: number) => sleep(seconds * 1000, signal))
  const again = async (failed: unknown, delay: number): Promise<void> => {
    logRetry(options.method ?? 'GET', url, failed, delay)
    await wait(delay)
  }
  const doFetch = stallTimeout(options.timeout, options.fetchFn)
  for (let attempt = 0; ; attempt += 1) {
    const last = attempt >= retry.maxRetries
    let response: Response
    try {
      response = await doFetch(url, {
        method: options.method ?? 'GET',
        ...(options.json === undefined ? {} : { body: JSON.stringify(options.json) }),
        ...(options.headers === undefined ? {} : { headers: wireHeaders(options.headers) }),
        ...(signal === undefined ? {} : { signal }),
      })
    } catch (err) {
      // a caller's abort is not a transport failure worth another attempt
      if (last || retry.retryTransport !== true || signal?.aborted === true) throw err
      await again(err, Math.min(2 ** attempt, retry.maxBackoff))
      continue
    }
    let text = ''
    let chunksOf: AsyncGenerator<Uint8Array, void> | null = null
    let first: IteratorResult<Uint8Array, void> | null = null
    // Reading the error body or the first chunk is still opening the
    // response: nothing has reached the caller, so a drop here retries.
    try {
      if (response.status >= 400) text = await readPrefix(response, ERROR_BODY_BYTES)
      else if (response.body !== null) {
        chunksOf = bodyChunks(response.body, signal)
        first = await chunksOf.next()
      }
    } catch (err) {
      if (last || retry.retryTransport !== true || signal?.aborted === true) throw err
      await again(err, Math.min(2 ** attempt, retry.maxBackoff))
      continue
    }
    if (response.status >= 400) {
      if (last || !worthRetrying(response.status, text, retry)) {
        throw options.errorOf(response, text)
      }
      await again(response.status, retryDelay(response, text, attempt, retry))
      continue
    }
    options.onResponse?.(loweredHeaders(response.headers))
    if (chunksOf === null || first === null || first.done === true) return
    try {
      yield first.value
      yield* chunksOf
    } finally {
      // a caller that stops at the first chunk never entered the delegation,
      // so the body is released here rather than by it
      await chunksOf.return()
    }
    return
  }
}

/**
 * Pull a response body, cancelling it on early exit. By default each read
 * is split into bounded chunks. Pass `split = false` to count whole reads
 * before taking a byte window.
 */
export async function* bodyChunks(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  split = true,
): AsyncGenerator<Uint8Array, void> {
  const reader = body.getReader()
  let finished = false
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) {
        finished = true
        return
      }
      if (split) yield* chunks(result.value, signal)
      else {
        signal?.throwIfAborted()
        yield result.value
      }
    }
  } finally {
    try {
      if (!finished) await reader.cancel()
    } finally {
      reader.releaseLock()
    }
  }
}

export const NO_RETRY: RetryPolicy = {
  statuses: new Set(),
  maxRetries: 0,
  maxBackoff: 30,
  delaySource: 'header',
}

/** Apply per-request headers once per case-insensitive name. */
export function mergeHeaders(
  defaults: Record<string, string>,
  overrides?: Readonly<Record<string, string>>,
): Record<string, string> {
  if (overrides === undefined) return defaults
  const fields = new Map<string, [string, string]>()
  for (const group of [defaults, overrides]) {
    for (const [name, value] of Object.entries(group)) fields.set(name.toLowerCase(), [name, value])
  }
  return Object.fromEntries(fields.values())
}

/**
 * Headers as fetch sends them, one character a byte: it refuses a value past
 * U+00FF, where aiohttp sends the value's own bytes.
 */
export function wireHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, byteView(lossyText(value))]),
  )
}

/**
 * A response's headers as a plain record, names lower-cased; fetch already
 * joins a repeated header, as python's lowered_headers does.
 */
export function loweredHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {}
  headers.forEach((value, name) => {
    out[name.toLowerCase()] = value
  })
  return out
}

// Optional fields admit an explicit undefined (exactOptionalPropertyTypes)
// because every consumer checks `!== undefined`: missing and undefined mean
// the same thing here, and callers forward their own optional parameters.
export interface ApiRequestOptions {
  errorOf: ErrorOf
  /** Request headers, already merged by the caller. */
  headers?: Record<string, string> | undefined
  /** Query parameters; a list repeats its name once a value. */
  params?: Record<string, string | number | boolean | readonly string[]> | undefined
  /** JSON request body; absent sends no body, so a caller that means "send
   * an empty object" passes `{}` explicitly. */
  json?: unknown
  /** Raw request body (bytes, form data), for endpoints that do not speak
   * JSON; exclusive with `json`. */
  body?: BodyInit | undefined
  retry?: RetryPolicy | undefined
  read?: ReadMode | undefined
  /** The byte range to request; the Range header and the trim-if-unranged
   * guard both come from it. */
  window?: ByteWindow | undefined
  /** Maximum decoded bytes retained by any successful buffered read, bounded
   * by the workspace max_body_bytes (default 64 MiB) and memory budget.
   * Ignored Range prefixes do not count; overflow fails without retrying. */
  maxBodyBytes?: number | undefined
  /** Seconds a request may wait to connect, or between two reads of its
   * response, before it fails (`stallTimeout`); absent is `DEFAULT_TIMEOUT`. */
  timeout?: number | undefined
  /** The fetch to use, so transports keep their injection seam. */
  fetchFn?: typeof fetch | undefined
  /** The wait between attempts, in seconds, injectable so a test or a
   * simulated clock spends no real time; absent is a real timer. */
  sleep?: ((seconds: number) => Promise<void>) | undefined
  /** The signal the request answers to in place of the call's. Cleanup that
   * must still run once the call stopped, as aborting an upload does,
   * passes a bounded one of its own. */
  signal?: AbortSignal | undefined
  /** Whether to follow a 3xx answer; `manual` hands it back as the answer. */
  redirect?: RequestRedirect | undefined
}

/**
 * The plain service error for a failed response: its status and reason, for an
 * API whose body says nothing the caller words. Shaped as an `ErrorOf`.
 */
export function statusError(response: Response): Error {
  return new ApiError(
    `HTTP ${String(response.status)} ${response.statusText}`.trimEnd(),
    response.status,
  )
}

/**
 * Whether a server-supplied delay is one we can actually wait out. NaN and
 * infinity are unusable (`setTimeout` silently clamps both to 1ms, turning
 * the wait into a hot retry), and a negative delay is malformed per RFC
 * 9110, so all three fall back the way an unparseable header does.
 */
export function usableDelay(value: number): boolean {
  return Number.isFinite(value) && value >= 0
}

export function headerDelay(response: Response, attempt: number, retry: RetryPolicy): number {
  const value = response.headers.get('Retry-After')
  if (value !== null) {
    const parsed = Number.parseFloat(value)
    // maxBackoff is the policy's ceiling on every inter-attempt wait, so a
    // server asking for more gets the ceiling
    if (usableDelay(parsed)) return Math.min(parsed, retry.maxBackoff)
  }
  return Math.min(2 ** attempt, retry.maxBackoff)
}

export function bodyDelay(text: string, retry: RetryPolicy): number {
  const value = errorBody(text).retry_after
  // JSON.parse rejects a bare NaN literal but overflows 1e999 to Infinity,
  // so a body delay needs the same guard as a header one.
  return typeof value === 'number' && usableDelay(value)
    ? Math.min(value, retry.maxBackoff)
    : Math.min(1, retry.maxBackoff)
}

/** Raise a wait to the policy's floor for this status, then cap it. */
export function flooredDelay(delay: number, status: number, retry: RetryPolicy): number {
  const floor = retry.minDelays?.[status]
  if (floor === undefined) return delay
  return Math.min(Math.max(delay, floor), retry.maxBackoff)
}

function worthRetrying(status: number, text: string, retry: RetryPolicy): boolean {
  return (
    retry.statuses.has(status) && (retry.retryable === undefined || retry.retryable(status, text))
  )
}

function retryDelay(response: Response, text: string, attempt: number, retry: RetryPolicy): number {
  const delay =
    retry.delaySource === 'body' ? bodyDelay(text, retry) : headerDelay(response, attempt, retry)
  return flooredDelay(delay, response.status, retry)
}

/** Collect a bounded byte response, discarding an ignored Range prefix. */
async function readBuffer(
  response: Pick<Response, 'body' | 'status'>,
  window: ByteWindow | undefined,
  maxBodyBytes: number = bodyLimit(),
): Promise<Uint8Array<ArrayBuffer>> {
  if (response.body === null) return new Uint8Array()
  maxBodyBytes = Math.min(maxBodyBytes, bodyLimit())
  const ranged = response.status === 206
  let skip = ranged ? 0 : (window?.offset ?? 0)
  const size = window?.size
  const limit = size === undefined || size === null ? maxBodyBytes : Math.min(size, maxBodyBytes)
  let data = new Uint8Array()
  let length = 0
  for await (const chunk of bodyChunks(response.body)) {
    const skipped = Math.min(skip, chunk.length)
    skip -= skipped
    const available = chunk.subarray(skipped)
    const take =
      !ranged && size != null ? Math.min(available.length, size - length) : available.length
    if (length + take > limit) throw new ResponseTooLargeError(limit)
    if (take > 0) {
      const needed = length + take
      checkMemory(needed)
      if (needed > data.length) {
        const capacity = Math.min(
          limit,
          memoryRoom() ?? Infinity,
          Math.max(CHUNK_SIZE, needed, data.length * 2),
        )
        const grown = new Uint8Array(capacity)
        grown.set(data)
        data = grown
      }
      data.set(available.subarray(0, take), length)
      length = needed
    }
    if (!ranged && size != null && length === size) break
  }
  return data.subarray(0, length)
}

/** Return binary bytes without retaining unused buffer capacity. */
export async function readBytes(
  response: Pick<Response, 'body' | 'status'>,
  window: ByteWindow | undefined,
  maxBodyBytes: number = bodyLimit(),
): Promise<Uint8Array<ArrayBuffer>> {
  const view = await readBuffer(response, window, maxBodyBytes)
  return view.buffer.byteLength > view.length ? view.slice() : view
}

/** Keep a lossy UTF-8 prefix and cancel the unread error body. */
export async function readPrefix(response: Pick<Response, 'body'>, limit: number): Promise<string> {
  if (response.body === null) return ''
  const data = new Uint8Array(limit)
  let length = 0
  for await (const chunk of bodyChunks(response.body)) {
    const take = Math.min(chunk.length, limit - length)
    data.set(chunk.subarray(0, take), length)
    length += take
    if (length === limit) break
  }
  return new TextDecoder().decode(data.subarray(0, length))
}

/** Decode a bounded success body without copying its retained bytes. */
async function readText(response: Response, maxBodyBytes: number, method: string): Promise<string> {
  const limit = Math.min(maxBodyBytes, bodyLimit())
  const length = response.headers.get('Content-Length')
  if (
    method.toUpperCase() !== 'HEAD' &&
    !response.headers.has('Content-Encoding') &&
    length !== null &&
    Number(length) > limit
  ) {
    await response.body?.cancel()
    throw new ResponseTooLargeError(limit)
  }
  return new TextDecoder().decode(await readBuffer(response, undefined, limit))
}

/** A successful response as `read` asks for it (see `apiRequest`). */
async function readAnswer(
  response: Response,
  read: ReadMode,
  window: ByteWindow | undefined,
  maxBodyBytes: number,
  method: string,
): Promise<unknown> {
  if (read === 'none' || read === 'location') {
    await response.body?.cancel()
    return read === 'none' ? null : response.headers.get('Location')
  }
  const answered = (data: unknown): ApiResponse => ({
    data,
    status: response.status,
    headers: loweredHeaders(response.headers),
  })
  if (read === 'bytes' || read === 'bytes_response') {
    const data = await readBytes(response, window, maxBodyBytes)
    return read === 'bytes' ? data : answered(data)
  }
  const text = await readText(response, maxBodyBytes, method)
  if (read === 'text') return text
  // 204 and an empty 2xx have nothing to decode; the caller gets null rather
  // than a parse error on a call that worked.
  if (read === 'json') return text === '' ? null : (JSON.parse(text) as unknown)
  if (text === '') return answered(null)
  try {
    return answered(JSON.parse(text) as unknown)
  } catch {
    return answered(text)
  }
}

/**
 * One round-trip against an HTTP API, with retry and error mapping.
 * Returns the reply per `options.read`, defaulting to the parsed JSON
 * body (null when the body is empty, e.g. a 204).
 */
export async function apiRequest(
  method: string,
  url: string,
  options: ApiRequestOptions,
): Promise<unknown> {
  const { maxBodyBytes = bodyLimit() } = options
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError('max_body_bytes must be a non-negative safe integer')
  }
  const doFetch = stallTimeout(options.timeout, options.fetchFn)
  const target = new URL(url)
  for (const [name, value] of Object.entries(options.params ?? {})) {
    for (const each of typeof value === 'object' ? value : [value]) {
      target.searchParams.append(name, String(each))
    }
  }
  const headers = wireHeaders(options.headers ?? {})
  if (options.window !== undefined) {
    const range = rangeHeader(options.window.offset, options.window.size)
    if (range !== null) headers.Range = range
  }
  // The call's signal (a line's stop, a job's kill or limit), so a stopped
  // command ends its request as Python's cancelled task does.
  const signal = options.signal ?? callerSignal()
  const retry = options.retry ?? NO_RETRY
  const wait = options.sleep ?? ((seconds: number) => sleep(seconds * 1000, signal))
  const read = options.read ?? 'json'
  for (let attempt = 0; ; attempt += 1) {
    const last = attempt >= retry.maxRetries
    const init: RequestInit = { method, headers: { ...headers } }
    if (signal !== undefined) init.signal = signal
    if (options.redirect !== undefined) init.redirect = options.redirect
    if (options.json !== undefined) init.body = JSON.stringify(options.json)
    else if (options.body !== undefined) init.body = options.body
    let failure: Error | undefined
    let failed: unknown
    let delay = Math.min(2 ** attempt, retry.maxBackoff)
    // A body that drops mid-read is a transport failure like one before the
    // answer: a policy with retryTransport resends on either, so a write that
    // must never repeat rides a policy without it.
    try {
      const response = await doFetch(target.toString(), init)
      if (response.status < 400 && !retry.statuses.has(response.status)) {
        return await readAnswer(response, read, options.window, maxBodyBytes, method)
      }
      const text = await readPrefix(response, ERROR_BODY_BYTES)
      if (last || !worthRetrying(response.status, text, retry)) {
        failure = options.errorOf(response, text)
      } else {
        failed = response.status
        delay = retryDelay(response, text, attempt, retry)
      }
    } catch (err) {
      const settled =
        err instanceof ResponseTooLargeError ||
        err instanceof MemoryExhausted ||
        // the answer arrived whole and is not JSON
        err instanceof SyntaxError ||
        // a caller's abort is not a failure worth another attempt
        signal?.aborted === true
      if (settled || last || retry.retryTransport !== true) throw err
      failed = err
    }
    if (failure !== undefined) throw failure
    logRetry(method, url, failed, delay)
    await wait(delay)
  }
}
