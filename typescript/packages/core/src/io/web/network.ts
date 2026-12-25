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

import { type Egress, liveEgress } from '../gateway.ts'
import { type NetworkSetting, networkBound, networkLets, networkRoute } from '../network.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.io.web.network')

// The schemes that reach a host; data:, blob: and the like never leave the page.
export const REACHING = new Set(['http:', 'https:', 'ws:', 'wss:'])

let watching = false

/** Requests judged before they reach the watched fetch, which sends each once as it is. */
const settled = new WeakSet()

/** The port a URL reaches, which it leaves unwritten for its scheme's own. */
export function portOf(target: URL): number {
  if (target.port !== '') return Number(target.port)
  return target.protocol === 'https:' || target.protocol === 'wss:' ? 443 : 80
}

/** A request's URL, resolved against the page where there is one; an edge isolate has none. */
export function targetOf(input: RequestInfo | URL): URL {
  const { location } = globalThis as { location?: { href: string } }
  return new URL(input instanceof Request ? input.url : input, location?.href)
}

function lets(url: string | URL): boolean {
  const target = targetOf(url)
  return !REACHING.has(target.protocol) || networkLets(target.hostname, '', portOf(target))
}

// The schemes whose TLS checks the URL's own host name.
const SECURE = new Set(['https:', 'wss:'])

// The statuses fetch follows, and the most hops it follows before it fails.
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 20

// The headers that describe a body, dropped when a redirect turns a request into a GET.
const BODY_HEADERS = [
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
]

// The headers that carry credentials, dropped on a hop to another origin.
const CREDENTIALS = ['authorization', 'cookie', 'proxy-authorization']

const IPV4 = /^\d+\.\d+\.\d+\.\d+(?::\d+)?$/

/** Whether a `network` entry names an address or a range rather than a host. */
function namesAddress(entry: string): boolean {
  return (
    entry.startsWith('[') || entry.includes('/') || entry.split(':').length > 2 || IPV4.test(entry)
  )
}

/**
 * Refuse a `network` setting that denies an address or a range. A page or
 * an edge isolate sends a request by host name and never sees the address
 * it reaches, so such an entry could not refuse it; Node and Python judge
 * each connection's address. An allowed address lets only a request made
 * to that address, so it stays.
 */
export function refuseUnseenAddresses(setting: NetworkSetting | null | undefined): void {
  if (typeof setting !== 'object' || setting === null) return
  const unseen = (setting.denied_domains ?? []).filter(namesAddress)
  if (unseen.length > 0) {
    throw new Error(
      `network: this host never sees the address a host name reaches, so it cannot deny ` +
        `${unseen.join(', ')}; deny host names instead`,
    )
  }
}

/** A host name as a route names it: unbracketed, without its root dot, lowercase. */
function bareHost(host: string): string {
  return host
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/\.$/, '')
    .toLowerCase()
}

/**
 * Where a page's request to `host` on `port` goes instead, null for nowhere
 * else. A page cannot tell one task's binding from another's, so every live
 * line and file op must route it alike, but for a file op of a session with
 * a live line, which goes as that line does (a file call inside a line binds
 * the workspace's own rule over the session's); throws when two do not.
 */
function routeOf(host: string, port: number): readonly [string, number] | null {
  const live = liveEgress()
  if (live.length === 0) return networkRoute(host, port)
  // Whether a line of the session `egress` runs for is live in its workspace.
  const lined = (egress: Egress): boolean =>
    egress.session !== null &&
    live.some(
      (line) => !line.op && line.session === egress.session && line.policies === egress.policies,
    )
  const answers = live
    .filter((egress) => !egress.op || !lined(egress))
    .map((egress) => egress.rule?.route(host, port) ?? null)
  const first = answers[0] ?? null
  if (answers.some((answer) => answer?.join(':') !== first?.join(':'))) {
    throw new Error(`network: live calls route ${host}:${String(port)} apart`)
  }
  return first
}

/**
 * `input` sent where the bound rule routes its host and port instead, and
 * judged there; as it is when it routes nowhere. A page checks TLS against
 * the URL it sends, so a secure route may change the port but not the host.
 * Throws when it cannot be routed.
 */
export function routed(input: RequestInfo | URL): RequestInfo | URL {
  const target = targetOf(input)
  if (!REACHING.has(target.protocol)) return input
  const route = routeOf(target.hostname, portOf(target))
  if (route === null) return input
  if (SECURE.has(target.protocol) && route[0] !== bareHost(target.hostname)) {
    throw new Error(
      `network: a page cannot route ${target.host} to another host and still check its TLS name`,
    )
  }
  target.hostname = route[0].includes(':') ? `[${route[0]}]` : route[0]
  target.port = String(route[1])
  return input instanceof Request ? new Request(target, input) : target
}

/**
 * Throw as a refused connect does when the bound rule refuses a socket to
 * `host` on `port`. An edge isolate opens a database's or a mail server's
 * TCP connection through its own socket API, past fetch and WebSocket, so a
 * backend asks here before it connects. It judges by host name, as fetch
 * does here, and refuses a route, since a backend connects where its config
 * names. Only a host that watches the network here judges: Node's connect
 * hook judges each socket's address itself.
 */
export function judgeSocket(host: string, port: number): void {
  if (!watching || networkBound() === null) return
  const route = routeOf(host, port)
  const moved = route !== null && (route[0] !== bareHost(host) || route[1] !== port)
  if (moved || !networkLets(host, '', port)) {
    throw Object.assign(new Error(`connect EACCES ${host}:${String(port)}`), {
      code: 'EACCES',
      syscall: 'connect',
    })
  }
}

/** `input` routed where the bound rule sends it; fails as fetch does when the rule refuses it. */
export function judged(input: RequestInfo | URL): RequestInfo | URL {
  let to: RequestInfo | URL
  try {
    to = routed(input)
  } catch (err) {
    logger.debug?.(`network: ${String(err)}`)
    throw new TypeError('Failed to fetch')
  }
  if (!lets(to instanceof Request ? to.url : to)) throw new TypeError('Failed to fetch')
  return to
}

/**
 * `input` judged now, and by the watched fetch no second time: what is asked
 * in between, such as a policy, is asked about where it goes. A copy, since
 * the caller may use its own again, which is judged again.
 */
export function settle(input: RequestInfo | URL): URL | Request {
  const to = judged(input)
  const request = to instanceof Request ? new Request(to) : targetOf(to)
  settled.add(request)
  return request
}

/**
 * The options fetch sends the hop after a `status` redirect from `from` to
 * `to` with: a 303, or a 301 or 302 to a POST, becomes a GET without a
 * body, and a hop to another origin drops the credentials. Null when the
 * body cannot be sent again, as fetch fails for a streamed one.
 */
function nextHop(
  request: RequestInfo | URL,
  init: RequestInit,
  status: number,
  from: URL,
  to: URL,
): RequestInit | null {
  const base = request instanceof Request ? request : null
  let method = (init.method ?? base?.method ?? 'GET').toUpperCase()
  const headers = new Headers(init.headers ?? base?.headers)
  let body = init.body ?? null
  if (
    (status === 303 && method !== 'HEAD') ||
    ((status === 301 || status === 302) && method === 'POST')
  ) {
    method = 'GET'
    body = null
    for (const name of BODY_HEADERS) headers.delete(name)
  } else if (body instanceof ReadableStream || (init.body === undefined && base?.body != null)) {
    return null
  }
  if (to.origin !== from.origin) for (const name of CREDENTIALS) headers.delete(name)
  return {
    ...init,
    method,
    headers,
    body,
    redirect: 'manual',
    signal: init.signal ?? base?.signal ?? null,
  }
}

/** What a request asks fetch to make of a redirect. */
export function redirectOf(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): RequestRedirect {
  return init?.redirect ?? (input instanceof Request ? input.redirect : 'follow')
}

/**
 * `input` sent through `send`, a redirect it asks to follow taken hop by hop
 * so that each hop is sent as the first. A page cannot see where a redirect
 * goes, so there a request that asks to follow one fails as fetch does.
 */
export async function followed(
  send: typeof fetch,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<Response> {
  if (redirectOf(input, init) !== 'follow') return send(input, init)
  let request: RequestInfo | URL = input
  let options: RequestInit = { ...init, redirect: 'manual' }
  for (let hop = 0; ; hop++) {
    const response = await send(request, options)
    if (response.type === 'opaqueredirect') throw new TypeError('Failed to fetch')
    const location = response.headers.get('location')
    if (!REDIRECTS.has(response.status) || location === null) return response
    await response.body?.cancel()
    const from = targetOf(request)
    if (hop >= MAX_REDIRECTS || !URL.canParse(location, from)) {
      throw new TypeError('Failed to fetch')
    }
    const to = new URL(location, from)
    const next = nextHop(request, options, response.status, from, to)
    if (next === null) throw new TypeError('Failed to fetch')
    request = to
    options = next
  }
}

/**
 * Put `judging` in place of the host's fetch, with what the host hangs on
 * it. Bun hangs `preconnect` there, a hint that opens a connection ahead of
 * its request, before anything could judge it: it does nothing unless `free`
 * says that nothing would.
 */
export function replaceFetch(judging: typeof fetch, free: () => boolean): void {
  const own = globalThis.fetch as typeof fetch & { preconnect?: (...args: unknown[]) => void }
  const { preconnect } = own
  const hint =
    preconnect === undefined
      ? {}
      : {
          preconnect: (...args: unknown[]) => {
            if (free()) preconnect(...args)
          },
        }
  globalThis.fetch = Object.assign(judging, own, hint)
}

/**
 * Start judging every request the host makes, once: fetch and WebSocket ask
 * every live workspace's rule by host name, since a page or an edge isolate
 * resolves no address and cannot tell one task's binding from another's, so
 * the strictest rule wins. Under a rule fetch follows a redirect hop by
 * hop, each hop routed and judged as the first (`followed`). Called as the
 * first workspace with a rule is built. Mirrors Python's `watch_network`.
 */
export function watchNetwork(): void {
  if (watching) return
  watching = true
  const send = globalThis.fetch.bind(globalThis)
  replaceFetch(
    (input, init) => {
      const judgedAlready = typeof input === 'object' && settled.delete(input)
      return judgedAlready || networkBound() === null
        ? send(input, init)
        : followed(async (hop, options) => send(judged(hop), options), input, init)
    },
    () => networkBound() === null,
  )
  const Socket = globalThis.WebSocket
  globalThis.WebSocket = class extends Socket {
    constructor(url: string | URL, protocols?: string | string[]) {
      let target = url
      if (networkBound() !== null) {
        try {
          target = routed(url) as string | URL
        } catch (err) {
          throw new DOMException(String(err), 'SecurityError')
        }
        if (!lets(target)) {
          throw new DOMException(`The network rule refuses ${String(target)}`, 'SecurityError')
        }
      }
      super(target, protocols)
    }
  }
}
