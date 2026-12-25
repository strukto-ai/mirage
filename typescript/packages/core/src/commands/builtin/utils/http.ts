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

import { callerSignal } from '../../../context/session_context.ts'
import {
  OutputStream,
  closeQuietly,
  counted,
  ensureStream,
  primeStream,
} from '../../../io/stream.ts'
import type { ByteSource } from '../../../io/types.ts'
import { byteView } from '../../../shell/bytes.ts'
import { makeAbortError, mergeSignals } from '../../../utils/abort.ts'
import { percentEncoded } from '../../../utils/encoding.ts'
import { HttpConnectError, HttpTimeoutError } from '../errors.ts'
import { HTTP_TIMEOUT_SECONDS } from './constants.ts'
import { type CookieJar, cookieValue, sameOrigin } from './cookie.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.commands.builtin.utils.http')

const DEFAULT_PORTS: Record<string, number> = { 'http:': 80, 'https:': 443 }

export interface HttpResponse {
  status: number
  reason: string
  // Empty for every redirect hop, which is let go unread; the final hop's
  // arrives as it is read when the request asked for a stream.
  body: ByteSource
  // The URL this hop was asked for and the method the client sent for it:
  // a redirect can move both (a POST becomes a GET on 301, 302 and 303, in
  // fetch as in curl).
  url: string
  method: string
  // Wire order, repeats kept; names arrive lowercased, which is all the
  // Headers class ever exposes.
  headers: [string, string][]
  // The redirect responses followed on the way here, in order; empty when
  // none was followed. curl -i and -v show every hop.
  history: HttpResponse[]
}

// A chain past this many hops reads as a loop. undici's own limit, and the
// connect failure is what its native following reported at it.
const MAX_REDIRECTS = 20

function nextHop(location: string, current: string): { url: string; sameOrigin: boolean } | null {
  try {
    const from = new URL(current)
    const to = new URL(location, from)
    return { url: to.href, sameOrigin: to.origin === from.origin }
  } catch {
    return null
  }
}

function hop(resp: Response, url: string, method: string, body: ByteSource): HttpResponse {
  return {
    status: resp.status,
    reason: resp.statusText,
    body,
    url,
    method,
    headers: [...resp.headers.entries()],
    history: [],
  }
}

export function isHttpError(resp: HttpResponse): boolean {
  return resp.status >= 400
}

/**
 * A typed URL with each byte that is not UTF-8 as `%XX`, as curl and wget send
 * one in a path. Mirrors Python's `_percent_bytes`.
 */
function percentBytes(url: string): string {
  return url.replace(
    /[\udc80-\udcff]/gu,
    (raw) => `%${(raw.charCodeAt(0) - 0xdc00).toString(16).toUpperCase()}`,
  )
}

/** A form's name or value as it goes in the body. Mirrors Python's `_form_text`. */
function formText(text: string): string {
  return percentEncoded(text).replaceAll('%20', '+')
}

function endpoint(url: string): { host: string; port: number } {
  try {
    const parsed = new URL(url)
    const port = parsed.port !== '' ? Number(parsed.port) : (DEFAULT_PORTS[parsed.protocol] ?? 80)
    return { host: parsed.hostname, port }
  } catch {
    return { host: url, port: 80 }
  }
}

/**
 * A fetch that sends what fetch alone cannot: only the headers a command
 * names, as curl and wget do, where fetch adds its own Accept,
 * Accept-Encoding, Accept-Language, Sec-Fetch-Mode and User-Agent; and,
 * when `verify` is false, no check of the server's certificate, which
 * curl's -k asks for.
 */
export type HostFetch = (url: string, init: RequestInit, verify: boolean) => Promise<Response>

// This runtime-agnostic core cannot build one; a host that can registers it
// (the node package: undici). The browser registers none: its fetch always
// verifies and adds the headers it adds, a divergence the platform forces.
let hostFetch: HostFetch | null = null

export function registerHostFetch(fn: HostFetch | null): void {
  hostFetch = fn
}

export interface HttpRequestOptions {
  method?: string
  headers?: Record<string, string>
  body?: Uint8Array
  // Milliseconds before the request is abandoned; null is no deadline at
  // all (curl's `--max-time 0`).
  timeoutMs?: number | null
  followRedirects?: boolean
  // False skips certificate verification (curl's -k), where the host
  // registered a fetch that can (`registerHostFetch`).
  verify?: boolean
  // The invocation's cancellation, which aborts the request with it.
  signal?: AbortSignal
  // The jar every hop sends from and keeps the Set-Cookie headers in. A
  // Cookie header among `headers` rides after the jar's, on the hops that
  // stay on the first origin. A deliberate divergence the browser forces:
  // its fetch drops a Cookie header and hides Set-Cookie, so there the jar
  // sends and keeps nothing.
  cookies?: CookieJar
  // Hand the final body over as it arrives instead of holding all of it
  // first, so a download costs one chunk of memory however large it is.
  stream?: boolean
}

// What a failed transfer is reported as. Past a canceled invocation, the only
// abort is the deadline, which curl answers with its own code (28), so it is
// told apart from a connection that never opened.
function failure(
  err: unknown,
  caller: AbortSignal | undefined,
  url: string,
  started: number,
): Error {
  if (caller?.aborted === true) return makeAbortError(caller)
  const { host, port } = endpoint(url)
  if (err instanceof DOMException && err.name === 'AbortError') {
    return new HttpTimeoutError(host, port, Date.now() - started)
  }
  return new HttpConnectError(host, port)
}

// The body as it arrives, under the same deadline and with the same failures
// as the request; the deadline ends with it, and letting it go cancels the
// rest of the transfer.
async function* streamed(
  resp: Response,
  url: string,
  caller: AbortSignal | undefined,
  started: number,
  timer: ReturnType<typeof setTimeout> | null,
): AsyncGenerator<Uint8Array> {
  const reader = resp.body?.getReader()
  try {
    if (reader === undefined) return
    for (;;) {
      let step: ReadableStreamReadResult<Uint8Array>
      try {
        step = await reader.read()
      } catch (err) {
        throw failure(err, caller, url, started)
      }
      if (step.done) return
      yield step.value
    }
  } finally {
    if (timer !== null) clearTimeout(timer)
    await reader?.cancel().catch((err: unknown) => {
      logger.debug?.(`body cancel failed: ${String(err)}`)
    })
  }
}

/**
 * Send a request and answer what the server said, never deciding whether that
 * is an error: curl treats a 404 as a successful transfer (exit 0, body on
 * stdout) while wget treats it as exit 8, so the status has to reach the
 * command.
 */
export async function httpRequest(
  typedUrl: string,
  options: HttpRequestOptions = {},
): Promise<HttpResponse> {
  const url = percentBytes(typedUrl)
  const timeoutMs =
    options.timeoutMs === undefined ? HTTP_TIMEOUT_SECONDS * 1000 : options.timeoutMs
  const verify = options.verify !== false
  const send = (target: string, init: RequestInit): Promise<Response> =>
    hostFetch !== null ? hostFetch(target, init, verify) : fetch(target, init)
  const started = Date.now()
  // What the invocation answers to: its own signal and the call's (a line's
  // stop, a job's kill or limit), so a stopped CLI that reaches here (git)
  // ends its request as Python's cancelled task does.
  const caller = mergeSignals(options.signal, callerSignal())
  const controller = new AbortController()
  const timer =
    timeoutMs === null
      ? null
      : setTimeout(() => {
          controller.abort()
        }, timeoutMs)
  // A streamed body takes the deadline with it.
  let handed = false
  try {
    let headers = { ...options.headers }
    const follow = options.followRedirects !== false
    // Redirects are followed by hand so every hop stays observable, the way
    // httpx keeps `response.history` for the python twin; one deadline
    // spans the whole chain, as curl's --max-time does.
    const history: HttpResponse[] = []
    let current = url
    let method = options.method ?? 'GET'
    let body = options.body
    const typed = Object.entries(headers).find(([name]) => name.toLowerCase() === 'cookie')?.[1]
    for (;;) {
      let sent = headers
      if (options.cookies !== undefined) {
        const value = cookieValue(
          options.cookies.header(current),
          sameOrigin(current, url) ? (typed ?? null) : null,
        )
        sent = Object.fromEntries(
          Object.entries(headers).filter(([name]) => name.toLowerCase() !== 'cookie'),
        )
        if (value !== null) sent.Cookie = value
      }
      const init: RequestInit = {
        method,
        // Headers go out as the bytes typed, whatever they spell.
        headers: Object.fromEntries(
          Object.entries(sent).map(([name, value]) => [byteView(name), byteView(value)]),
        ),
        signal: mergeSignals(controller.signal, caller) ?? controller.signal,
        redirect: 'manual',
      }
      if (body !== undefined) {
        init.body = body as BodyInit
      }
      let resp: Response
      try {
        resp = await send(current, init)
        if (follow && resp.type === 'opaqueredirect') {
          // A browser answers a manual redirect with an opaque one: status
          // 0, no headers, no Location, so the hops cannot be walked here.
          // The platform follows them instead and the history stays empty,
          // a deliberate divergence from curl, whose -iL shows every hop.
          resp = await send(current, { ...init, redirect: 'follow' })
        }
        // The cookies count once the headers are in, as curl keeps them: a
        // body that then fails still leaves them in the jar.
        options.cookies?.store(
          current,
          [...resp.headers.entries()]
            .filter(([name]) => name === 'set-cookie')
            .map(([, value]) => value),
        )
      } catch (err) {
        throw failure(err, caller, current, started)
      }
      const location = resp.headers.get('location')
      const next =
        follow && [301, 302, 303, 307, 308].includes(resp.status) && location !== null
          ? nextHop(location, current)
          : null
      if (next === null && options.stream === true) {
        const body = await primeStream(streamed(resp, current, caller, started, timer))
        handed = true
        return { ...hop(resp, current, method, body), history }
      }
      if (next === null) {
        let buf: ArrayBuffer
        try {
          // The deadline can fire while the body is still arriving, so the
          // body is read under the same failures, as httpx reads it inside
          // the request the python twin wraps.
          buf = await resp.arrayBuffer()
        } catch (err) {
          throw failure(err, caller, current, started)
        }
        return { ...hop(resp, current, method, new Uint8Array(buf)), history }
      }
      // No hop's body is ever shown, so it is let go unread.
      await resp.body?.cancel().catch((err: unknown) => {
        logger.debug?.(`body cancel failed: ${String(err)}`)
      })
      if (history.length >= MAX_REDIRECTS) {
        const { host, port } = endpoint(current)
        throw new HttpConnectError(host, port)
      }
      history.push(hop(resp, current, method, new Uint8Array()))
      if (!next.sameOrigin) {
        // Credentials stay with the host they were typed for, as the native
        // follow and curl (without --location-trusted) both keep them: the
        // Authorization and the Cookie header a line typed.
        headers = Object.fromEntries(
          Object.entries(headers).filter(
            ([name]) => !['authorization', 'cookie'].includes(name.toLowerCase()),
          ),
        )
      }
      // The Fetch standard's rule, which curl shares by default: 303 answers
      // with a GET for anything but HEAD, 301 and 302 turn a POST into a GET,
      // and 307 and 308 keep the method and its body.
      const switched =
        (resp.status === 303 && method !== 'HEAD') ||
        ((resp.status === 301 || resp.status === 302) && method === 'POST')
          ? 'GET'
          : method
      if (switched !== method) body = undefined
      method = switched
      current = next.url
    }
  } finally {
    if (!handed && timer !== null) clearTimeout(timer)
  }
}

export function httpFormRequest(
  url: string,
  opts: {
    method?: string
    formData?: Record<string, string>
    headers?: Record<string, string>
    timeoutMs?: number | null
    followRedirects?: boolean
    verify?: boolean
    signal?: AbortSignal
    cookies?: CookieJar
    stream?: boolean
  } = {},
): Promise<HttpResponse> {
  const method = opts.method ?? 'POST'
  const form = Object.entries(opts.formData ?? {}).map(
    ([name, value]) => `${formText(name)}=${formText(value)}`,
  )
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    ...(opts.headers ?? {}),
  }
  return httpRequest(url, {
    method,
    headers,
    body: new TextEncoder().encode(form.join('&')),
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.followRedirects !== undefined ? { followRedirects: opts.followRedirects } : {}),
    ...(opts.verify !== undefined ? { verify: opts.verify } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.cookies !== undefined ? { cookies: opts.cookies } : {}),
    ...(opts.stream !== undefined ? { stream: opts.stream } : {}),
  })
}

export function httpGet(
  url: string,
  opts: {
    headers?: Record<string, string>
    timeoutMs?: number | null
    signal?: AbortSignal
    stream?: boolean
  } = {},
): Promise<HttpResponse> {
  const options: HttpRequestOptions = { method: 'GET' }
  if (opts.headers !== undefined) options.headers = opts.headers
  if (opts.timeoutMs !== undefined) options.timeoutMs = opts.timeoutMs
  if (opts.signal !== undefined) options.signal = opts.signal
  if (opts.stream !== undefined) options.stream = opts.stream
  return httpRequest(url, options)
}

/**
 * A response's body as it arrives, counted in `received`. A transfer that
 * breaks off keeps what came, as curl's and wget's output does, and leaves the
 * failure in `cut`, which the status reports once it ends. Closing the body
 * lets the connection go, whether or not it was ever read. Mirrors Python's
 * `delivered`.
 */
export function delivered(
  resp: HttpResponse,
  received: [number],
  cut: HttpConnectError[],
): OutputStream {
  async function* body(): AsyncGenerator<Uint8Array> {
    try {
      yield* counted(ensureStream(resp.body), received)
    } catch (err) {
      if (!(err instanceof HttpConnectError)) throw err
      cut.push(err)
    }
  }
  return new OutputStream(body(), () => closeQuietly(resp.body), false, true)
}
