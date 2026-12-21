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

import { debuglog } from 'node:util'
import type { JsonValue } from './types.ts'

export const REQUESTS_PATH = '/_world/requests'

const debug = debuglog('simworld')
const BODY_FIELDS = new Set(['headers'])

export type RequestSource = 'handler' | 'fault' | 'hold' | 'engine'
export type RequestOutcome = 'pending' | 'finished' | 'closed'

// One request as GET and DELETE report it. `route` is the path a route
// DECLARES (`/2.0/folders/:folder_id/items`), the name a fault plan uses, so
// a caller counts every request a route served without knowing the ids;
// `path` is the one the client sent, with the run prefix stripped; `query`
// is its query string, without the `?`; `headers` holds those the start
// named that this request carried, by their lower-case names; `body` is a
// JSON body as parsed, which is where an RPC API such as Dropbox's puts its
// arguments, and null for any other. The accounting fields record capture-local
// registration `id` (monotonic 1-based ordinal assigned when the request body
// completes and is noted, so polling callers never miss a newly noted slow
// upload spliced earlier in the header-arrival-ordered `requests` list),
// timing, status, responder source, terminal outcome, raw request body bytes,
// and response body bytes handed to Node (0 for HEAD, 204, 304, and unanswered
// closes; on a mid-body profile cut, the final flushed chunk is counted only
// when its write callback succeeds before close). A type rather than an
// interface so it is a JsonValue as it is.
export type RequestReport = {
  method: string
  route: string
  path: string
  query: string
  headers: Record<string, string>
  body: JsonValue
  id: number
  started_ms: number
  duration_ms: number | null
  status: number | null
  source: RequestSource
  outcome: RequestOutcome
  request_body_bytes: number
  response_body_bytes_written: number
}

export type RequestSummary = {
  peak_in_flight: number
}

export type RequestsResponse = {
  requests: RequestReport[]
  summary: RequestSummary
}

// A JSON request's body as parsed; null for any other, and for one that does
// not parse, which NODE_DEBUG=simworld logs. The media type is the part before any
// `;`, and its name has no case.
function jsonBody(sent: Record<string, string | string[] | undefined>, raw: Buffer): JsonValue {
  const type = sent['content-type']
  const one = Array.isArray(type) ? type[0] : type
  const media = one?.split(';')[0]?.trim().toLowerCase()
  if (media !== 'application/json' || raw.length === 0) return null
  try {
    return JSON.parse(raw.toString('utf8')) as JsonValue
  } catch (error) {
    debug('a JSON request body does not parse: %s', error)
    return null
  }
}

export class RequestsBodyError extends Error {}

// The header names a start keeps, from its body: none for an empty body,
// else `{"headers": [name, ...]}`. Unknown fields and non-object bodies are
// refused so typos fail loudly.
export function parseRequestsBody(raw: Buffer): string[] {
  if (raw.length === 0) return []
  let body: unknown
  try {
    body = JSON.parse(raw.toString('utf8'))
  } catch {
    throw new RequestsBodyError('body is not JSON')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new RequestsBodyError('body must be a JSON object')
  }
  const obj = body as Record<string, unknown>
  const unknown = Object.keys(obj).filter((k) => !BODY_FIELDS.has(k))
  if (unknown.length > 0) {
    throw new RequestsBodyError(`unknown requests fields: ${unknown.sort().join(', ')}`)
  }
  const names = obj.headers === undefined ? [] : obj.headers
  if (!Array.isArray(names) || names.some((name) => typeof name !== 'string' || name === '')) {
    throw new RequestsBodyError('headers must be a list of header names')
  }
  return (names as string[]).map((name) => name.toLowerCase())
}

// Per-request finalization handle bound to one capture generation. Once
// settled or stale (after a restart, stop, or reset), every mutator is a no-op.
export class RequestHandle {
  private settled = false
  private readonly owner: Requests
  private readonly generation: number
  private readonly entry: RequestReport
  private readonly receivedMs: number

  constructor(owner: Requests, generation: number, entry: RequestReport, receivedMs: number) {
    this.owner = owner
    this.generation = generation
    this.entry = entry
    this.receivedMs = receivedMs
  }

  private active(): boolean {
    return !this.settled && this.owner.isGeneration(this.generation)
  }

  setSource(source: RequestSource): void {
    if (!this.active()) return
    this.entry.source = source
  }

  setStatus(status: number): void {
    if (!this.active()) return
    this.entry.status = status
  }

  addWrittenBytes(bytes: number): void {
    if (!this.active() || bytes <= 0) return
    this.entry.response_body_bytes_written += bytes
  }

  finish(outcome: 'finished' | 'closed'): void {
    if (!this.active()) return
    this.settled = true
    this.entry.outcome = outcome
    this.entry.duration_ms = Math.max(0, performance.now() - this.receivedMs)
    this.owner.decrementInFlight(this.generation)
  }
}

// The requests one TENANT made, in the order they arrived, kept only between
// a start and a stop: a battery makes thousands a run and nothing reads them,
// so a tenant that never asked keeps none. They live in TenantState beside
// the fault plans for the reason those do: one host's requests must not show
// up in another's count, and a /reset of a tenant forgets them with the rest
// of its world. A faulted request is kept too, since the client did make it.
//
// `peak_in_flight` counts only requests noted after `start()` within the active
// capture window. Requests whose headers arrived before `POST /_world/requests`
// (`arrived < startedAfter`) are ignored so straddling uploads cannot pollute a
// fresh capture; callers should await `POST /_world/requests` before sending
// measured traffic.
export class Requests {
  private recording = false
  private generation = 0
  private startedAfter = 0
  private captureStartMs = 0
  private nextId = 1
  private inFlight = 0
  private peakInFlight = 0
  private wanted: string[] = []
  private readonly kept: { arrived: number; request: RequestReport }[] = []
  private readonly onChange?: (active: boolean) => void

  constructor(onChange?: (active: boolean) => void) {
    if (onChange !== undefined) this.onChange = onChange
  }

  // Starting again empties what an earlier start kept, bumps generation so
  // prior in-flight handles cannot mutate the new capture, and keeps the
  // headers this start names.
  start(headers: string[] = [], startedAfter = 0): void {
    const wasRecording = this.recording
    this.generation += 1
    this.recording = true
    this.startedAfter = startedAfter
    this.captureStartMs = performance.now()
    this.nextId = 1
    this.inFlight = 0
    this.peakInFlight = 0
    this.wanted = headers
    this.kept.length = 0
    if (!wasRecording) this.onChange?.(true)
  }

  isGeneration(generation: number): boolean {
    return this.generation === generation
  }

  decrementInFlight(generation: number): void {
    if (this.generation === generation && this.inFlight > 0) {
      this.inFlight -= 1
    }
  }

  // `arrived` is the server's count of requests when this one's headers were
  // read. A request is noted only once its body has been read, so an upload
  // still sending is noted after a GET that came later; it goes back to the
  // place it arrived in.
  note(
    arrived: number,
    receivedMs: number,
    method: string,
    route: string,
    path: string,
    query: string,
    sent: Record<string, string | string[] | undefined>,
    raw: Buffer,
  ): RequestHandle | undefined {
    if (!this.recording || arrived < this.startedAfter) return undefined
    const headers: Record<string, string> = {}
    for (const name of this.wanted) {
      const value = sent[name]
      if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value
    }
    const request: RequestReport = {
      method,
      route,
      path,
      query,
      headers,
      body: jsonBody(sent, raw),
      id: this.nextId++,
      started_ms: Math.max(0, receivedMs - this.captureStartMs),
      duration_ms: null,
      status: null,
      source: 'engine',
      outcome: 'pending',
      request_body_bytes: raw.length,
      response_body_bytes_written: 0,
    }
    let at = this.kept.length
    while (at > 0 && (this.kept[at - 1]?.arrived ?? 0) > arrived) at--
    this.kept.splice(at, 0, { arrived, request })
    this.inFlight += 1
    if (this.inFlight > this.peakInFlight) this.peakInFlight = this.inFlight
    return new RequestHandle(this, this.generation, request, receivedMs)
  }

  report(): RequestsResponse {
    return {
      requests: this.kept.map(({ request }) => ({ ...request, headers: { ...request.headers } })),
      summary: { peak_in_flight: this.peakInFlight },
    }
  }

  stop(): void {
    const wasRecording = this.recording
    this.generation += 1
    this.recording = false
    this.startedAfter = 0
    this.inFlight = 0
    this.peakInFlight = 0
    this.wanted = []
    this.kept.length = 0
    if (wasRecording) this.onChange?.(false)
  }
}
