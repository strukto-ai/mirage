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
import { mergeSignals, sleep } from '../../utils/abort.ts'
import { type ByteWindow, rangeHeader } from '../../utils/ranges.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { CHUNK_SIZE, chunks } from '../../io/cooperative.ts'
import { bodyLimit, checkMemory, memoryRoom } from '../../io/memory.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { DEFAULT_TIMEOUT } from './constants.ts'
import { errorBody, ResponseTooLargeError } from './errors.ts'
import { byteView, lossyText } from '../../shell/bytes.ts'

export const ERROR_BODY_BYTES = 64 * 1024

// How a >= 400 API response and its body text become the backend's own
// error; the engine here calls it, each backend supplies one.
export type ErrorOf = (response: Response, body: string) => Error

/**
 * `fetchFn` (the global fetch, read per call, when absent) bounded by how
 * long a request may wait on the server: to connect and answer, then for
 * each chunk of the body the caller asks for. The clock restarts when the
 * headers arrive and on every chunk, and stops while the caller is not
 * reading, once the body ends and when the caller cancels it, so a download
 * that keeps flowing is never cut off. A request that waits longer fails
 * with a `TimeoutError` DOMException. The body is relayed, locking the
 * original only while a read is pending, so a body drained, failed or
 * cancelled is left unlocked; the relay keeps the original's `url` and
 * `redirected`. Python's twin is `stall_timeout`, which aiohttp spells as
 * sock_connect and sock_read.
 */
export function stallTimeout(
  seconds: number = DEFAULT_TIMEOUT,
  fetchFn?: typeof fetch,
): typeof fetch {
  const send: typeof fetch = fetchFn ?? ((input, init) => fetch(input, init))
  return async (input, init) => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = (): void => {
      clearTimeout(timer)
    }
    const arm = (): void => {
      stop()
      timer = setTimeout(
        () => {
          controller.abort(new DOMException(`no progress for ${String(seconds)}s`, 'TimeoutError'))
        },
        Math.min(seconds * 1000, 2 ** 31 - 1),
      )
    }
    const timedOut = (err: unknown): unknown =>
      controller.signal.aborted ? controller.signal.reason : err
    const signal =
      init?.signal == null ? controller.signal : AbortSignal.any([init.signal, controller.signal])
    arm()
    let response: Response
    try {
      response = await send(input, { ...init, signal })
    } catch (err) {
      throw timedOut(err)
    } finally {
      stop()
    }
    const source = response.body
    if (source == null || [204, 205, 304].includes(response.status)) return response
    let reading: ReadableStreamDefaultReader<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(sink) {
          const reader = source.getReader()
          reading = reader
          arm()
          try {
            const result = await reader.read()
            if (result.done) sink.close()
            else sink.enqueue(result.value)
          } catch (err) {
            throw timedOut(err)
          } finally {
            stop()
            reading = undefined
            reader.releaseLock()
          }
        },
        async cancel(reason) {
          stop()
          await (reading ?? source).cancel(reason)
        },
      },
      { highWaterMark: 0 },
    )
    const relayed = new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    })
    Object.defineProperties(relayed, {
      url: { value: response.url },
      redirected: { value: response.redirected },
    })
    return relayed
  }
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
      await wait(Math.min(2 ** attempt, retry.maxBackoff))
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
      await wait(Math.min(2 ** attempt, retry.maxBackoff))
      continue
    }
    if (response.status >= 400) {
      if (last || !worthRetrying(response.status, text, retry)) {
        throw options.errorOf(response, text)
      }
      await wait(retryDelay(response, text, attempt, retry))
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

export interface RetryPolicy {
  /** Response statuses worth retrying. */
  readonly statuses: ReadonlySet<number>
  /** Retries allowed after the first attempt. */
  readonly maxRetries: number
  /**
   * Ceiling on every inter-attempt wait, whether the server asked for it
   * or the exponential fallback chose it.
   */
  readonly maxBackoff: number
  /**
   * Where the wait between attempts comes from: 'header' reads Retry-After
   * and falls back to exponential backoff (Graph's convention); 'body'
   * reads a JSON `retry_after` field and falls back to 1s (Discord's).
   */
  readonly delaySource: 'header' | 'body'
  /**
   * Also retry connection-level failures, which never carry a response;
   * the wait for those is the exponential backoff.
   */
  readonly retryTransport?: boolean
  /**
   * A veto over a listed status, given the status and the body text, for
   * an API whose one status means two things. Airtable answers both "slow
   * down" and "monthly quota spent" with a 429, and only the first is worth
   * waiting for; a vetoed response maps through `errorOf` at once. Absent
   * retries every listed status.
   */
  readonly retryable?: (status: number, text: string) => boolean
  /**
   * Per-status floor under the wait, for an API that documents a penalty
   * window: after a 429, Airtable refuses every request for 30 seconds, so
   * a shorter backoff only spends the retries inside the window.
   * `maxBackoff` still caps the result.
   */
  readonly minDelays?: Readonly<Record<number, number>>
}

export const NO_RETRY: RetryPolicy = {
  statuses: new Set(),
  maxRetries: 0,
  maxBackoff: 30,
  delaySource: 'header',
}

/**
 * How to read the reply: 'json' parses the body (an empty one reads as
 * null); 'none' ignores it; 'bytes' returns it raw, trimmed to the window
 * when the server ignored the Range; 'text' returns it as a string;
 * 'location' returns the Location header; 'response' returns the decoded body
 * with status and lower-cased headers; 'bytes_response' returns the 'bytes'
 * body with the same status and headers, for a caller that needs a content
 * token the response carries.
 */
export type ReadMode =
  | 'json'
  | 'none'
  | 'bytes'
  | 'bytes_response'
  | 'text'
  | 'location'
  | 'response'

/**
 * Asks a service a question that changes nothing: what the answer depends on,
 * and what sends the request and reads its answer decoded or as text
 * (`CommandAnswers.ask`).
 */
export type AskFn = (
  question: unknown,
  send: (read: 'json' | 'text') => Promise<unknown>,
) => Promise<unknown>

/**
 * `base` and `path` joined by one slash, with each defined `query` entry
 * URI-encoded onto the end; an undefined value is left out.
 */
export function buildUrl(
  base: string,
  path: string,
  query: Record<string, string | number | undefined>,
): string {
  const trimmed = rstripSlash(base)
  const cleanPath = path.startsWith('/') ? path : `/${path}`
  const params: string[] = []
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined) continue
    // A service takes text: a byte that is not UTF-8 goes over as U+FFFD.
    params.push(`${encodeURIComponent(k)}=${encodeURIComponent(lossyText(String(v)))}`)
  }
  const qs = params.length > 0 ? `?${params.join('&')}` : ''
  return `${trimmed}${cleanPath}${qs}`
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

/** Decoded body plus the wire metadata cursor pagination reads. Mirrors
 * python's `ApiResponse`; a caller asking for `read: 'response'` gets this
 * rather than the bare body, because a `Link` header is the only thing that
 * says whether another page exists. */
export interface ApiResponse {
  data: unknown
  status: number
  /** Lower-cased, the way python's dump spells them, so one header is read
   * by one name in both languages. */
  headers: Record<string, string>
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
    if (typeof value === 'object') {
      for (const each of value) target.searchParams.append(name, each)
    } else target.searchParams.set(name, String(value))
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
  const asBytes = read === 'bytes' || read === 'bytes_response'
  const discard = read === 'none' || read === 'location'
  let attempt = 0
  for (;;) {
    const init: RequestInit = { method, headers: { ...headers } }
    if (signal !== undefined) init.signal = signal
    if (options.redirect !== undefined) init.redirect = options.redirect
    if (options.json !== undefined) init.body = JSON.stringify(options.json)
    else if (options.body !== undefined) init.body = options.body
    let response: Response
    try {
      response = await doFetch(target.toString(), init)
    } catch (err) {
      // a rejection is connection-level: HTTP errors resolve normally; a
      // caller's abort is not one worth another attempt
      if (signal?.aborted !== true && retry.retryTransport === true && attempt < retry.maxRetries) {
        await wait(Math.min(2 ** attempt, retry.maxBackoff))
        attempt += 1
        continue
      }
      throw err
    }
    let text = ''
    let data = new Uint8Array()
    // A body that drops mid-read is a transport failure like one before the
    // answer: a policy with retryTransport resends on either, so a write that
    // must never repeat rides a policy without it. Nothing past this block
    // touches the network.
    try {
      if (response.status >= 400 || retry.statuses.has(response.status)) {
        text = await readPrefix(response, ERROR_BODY_BYTES)
      } else if (!asBytes && !discard) text = await readText(response, maxBodyBytes, method)
      else if (discard) await response.body?.cancel()
      else {
        data = await readBytes(response, options.window, maxBodyBytes)
      }
    } catch (err) {
      if (err instanceof ResponseTooLargeError || err instanceof MemoryExhausted) throw err
      if (signal?.aborted !== true && retry.retryTransport === true && attempt < retry.maxRetries) {
        await wait(Math.min(2 ** attempt, retry.maxBackoff))
        attempt += 1
        continue
      }
      throw err
    }
    if (retry.statuses.has(response.status)) {
      if (worthRetrying(response.status, text, retry) && attempt < retry.maxRetries) {
        await wait(retryDelay(response, text, attempt, retry))
        attempt += 1
        continue
      }
      // retries ran dry or were vetoed: the final retryable response maps
      // through the same hook a plain error status does
      throw options.errorOf(response, text)
    }
    if (response.status >= 400) throw options.errorOf(response, text)
    if (read === 'none') return null
    if (read === 'location') return response.headers.get('Location')
    if (read === 'bytes') return data
    if (read === 'bytes_response') {
      return {
        data,
        status: response.status,
        headers: loweredHeaders(response.headers),
      } satisfies ApiResponse
    }
    if (read === 'text') return text
    if (read === 'response') {
      let decoded: unknown = null
      if (text !== '') {
        try {
          decoded = JSON.parse(text) as unknown
        } catch {
          decoded = text
        }
      }
      return {
        data: decoded,
        status: response.status,
        headers: loweredHeaders(response.headers),
      } satisfies ApiResponse
    }
    return text === '' ? null : (JSON.parse(text) as unknown)
  }
}
