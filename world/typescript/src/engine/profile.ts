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

import { ProfileError } from './errors.ts'
import { matchesTarget } from './fault.ts'
import type { RequestTarget } from './fault.ts'
import type { JsonValue } from './types.ts'

export const PROFILE_PATH = '/_world/profile'
export const DEFAULT_CHUNK_BYTES = 16_384

// Node clamps a longer timer to 1ms, which would turn a long delay into 1ms.
const MAX_DELAY_MS = 2 ** 31 - 1

const BODY_FIELDS = new Set(['default', 'routes'])
const DELIVERY_FIELDS = new Set([
  'delay_ms',
  'jitter_ms',
  'seed',
  'bytes_per_sec',
  'chunk_bytes',
  'close_after_bytes',
])
const ROUTE_FIELDS = new Set(['method', 'route', 'path', 'query', ...DELIVERY_FIELDS])

// Pass-through delivery settings applied after a route handler returns, outside
// the run DB queue (so writes have already committed even if a client aborts
// during delay, and concurrent reads are not serialized by simulated latency).
// `close_after_bytes` cuts a response mid-body only when the payload is strictly
// longer than N bytes (no-op on HEAD, 204, 304, or shorter bodies).
export type DeliverySpec = {
  delay_ms?: number
  jitter_ms?: number
  seed?: number
  bytes_per_sec?: number
  chunk_bytes?: number
  close_after_bytes?: number
}

export type RouteProfileSpec = DeliverySpec & {
  method: string
  route: string
  path?: string
  query?: string
}

export type ProfileDocument = {
  default?: DeliverySpec
  routes?: RouteProfileSpec[]
}

export interface ResolvedDelivery {
  delayMs: number
  bytesPerSec?: number
  chunkBytes?: number
  closeAfterBytes?: number
}

export interface ReservedOrdinal {
  installationId: number
  ordinal: number
}

// Monotonic across all Profile instances so a reservation captured before a
// run load or drop can never match a replacement Profile's installation.
let nextInstallationId = 1

interface CompiledDelivery {
  delayMs: number
  jitterMs: number
  seed: number
  bytesPerSec?: number
  chunkBytes?: number
  closeAfterBytes?: number
}

interface CompiledRouteRule extends RequestTarget {
  delivery: CompiledDelivery
}

interface CompiledProfile {
  defaultDelivery?: CompiledDelivery
  routes: CompiledRouteRule[]
  document: ProfileDocument
}

function isObject(v: JsonValue | undefined): v is Record<string, JsonValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function boundedInt(v: JsonValue | undefined, field: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max) {
    throw new ProfileError(
      `profile ${field} must be an integer in [${String(min)}, ${String(max)}]`,
    )
  }
  return v
}

function parseDelivery(raw: Record<string, JsonValue>): {
  spec: DeliverySpec
  compiled: CompiledDelivery
} {
  const spec: DeliverySpec = {}
  const compiled: CompiledDelivery = { delayMs: 0, jitterMs: 0, seed: 0 }
  if (raw.delay_ms !== undefined) {
    const delayMs = boundedInt(raw.delay_ms, 'delay_ms', 0, MAX_DELAY_MS)
    spec.delay_ms = delayMs
    compiled.delayMs = delayMs
  }
  if (raw.jitter_ms !== undefined) {
    const jitterMs = boundedInt(raw.jitter_ms, 'jitter_ms', 0, MAX_DELAY_MS)
    spec.jitter_ms = jitterMs
    compiled.jitterMs = jitterMs
  }
  if (raw.seed !== undefined) {
    const seed = boundedInt(raw.seed, 'seed', Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    spec.seed = seed
    compiled.seed = seed
  }
  if (raw.bytes_per_sec !== undefined) {
    const bytesPerSec = boundedInt(raw.bytes_per_sec, 'bytes_per_sec', 1, Number.MAX_SAFE_INTEGER)
    spec.bytes_per_sec = bytesPerSec
    compiled.bytesPerSec = bytesPerSec
  }
  if (raw.chunk_bytes !== undefined) {
    if (compiled.bytesPerSec === undefined) {
      throw new ProfileError('profile chunk_bytes requires bytes_per_sec')
    }
    const chunkBytes = boundedInt(raw.chunk_bytes, 'chunk_bytes', 1, Number.MAX_SAFE_INTEGER)
    spec.chunk_bytes = chunkBytes
    compiled.chunkBytes = chunkBytes
  }
  if (raw.close_after_bytes !== undefined) {
    const closeAfterBytes = boundedInt(
      raw.close_after_bytes,
      'close_after_bytes',
      1,
      Number.MAX_SAFE_INTEGER,
    )
    spec.close_after_bytes = closeAfterBytes
    compiled.closeAfterBytes = closeAfterBytes
  }
  return { spec, compiled }
}

function parseRouteRule(
  raw: JsonValue,
  declares: (method: string, route: string) => boolean,
): { spec: RouteProfileSpec; compiled: CompiledRouteRule } {
  if (!isObject(raw)) throw new ProfileError('a profile route rule must be a JSON object')
  const unknown = Object.keys(raw).filter((k) => !ROUTE_FIELDS.has(k))
  if (unknown.length > 0) {
    throw new ProfileError(`unknown profile route fields: ${unknown.sort().join(', ')}`)
  }
  const { method, route, path, query } = raw
  if (typeof method !== 'string' || method === '') {
    throw new ProfileError('profile method must be a string')
  }
  if (typeof route !== 'string' || route === '') {
    throw new ProfileError('profile route must be a string')
  }
  const upper = method.toUpperCase()
  if (!declares(upper, route)) {
    throw new ProfileError(`profile names no route this sim declares: ${upper} ${route}`)
  }
  const target: RequestTarget = { method: upper, route }
  if (path !== undefined) {
    if (typeof path !== 'string' || !path.startsWith('/')) {
      throw new ProfileError('profile path must be a request path')
    }
    target.path = path
  }
  if (query !== undefined) {
    if (typeof query !== 'string' || query.startsWith('?')) {
      throw new ProfileError('profile query must be a query string without its ?')
    }
    target.query = query
  }
  const parsed = parseDelivery(raw)
  return {
    spec: { ...target, ...parsed.spec },
    compiled: { ...target, delivery: parsed.compiled },
  }
}

function hash32(seed: number, ordinal: number): number {
  let h = (seed ^ Math.imul(ordinal + 1, 0x9e3779b1)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0
  return (h ^ (h >>> 16)) >>> 0
}

function cloneDocument(doc: ProfileDocument): ProfileDocument {
  return {
    ...(doc.default === undefined ? {} : { default: { ...doc.default } }),
    ...(doc.routes === undefined ? {} : { routes: doc.routes.map((r) => ({ ...r })) }),
  }
}

export function parseProfileBody(
  raw: JsonValue,
  declares: (method: string, route: string) => boolean,
): CompiledProfile {
  if (!isObject(raw)) throw new ProfileError('profile body must be a JSON object')
  const unknown = Object.keys(raw).filter((k) => !BODY_FIELDS.has(k))
  if (unknown.length > 0) {
    throw new ProfileError(`unknown profile fields: ${unknown.sort().join(', ')}`)
  }
  const document: ProfileDocument = {}
  let defaultDelivery: CompiledDelivery | undefined
  if (raw.default !== undefined) {
    if (!isObject(raw.default)) throw new ProfileError('profile default must be a JSON object')
    const badDefault = Object.keys(raw.default).filter((k) => !DELIVERY_FIELDS.has(k))
    if (badDefault.length > 0) {
      throw new ProfileError(`unknown profile default fields: ${badDefault.sort().join(', ')}`)
    }
    const parsed = parseDelivery(raw.default)
    document.default = parsed.spec
    defaultDelivery = parsed.compiled
  }
  const routes: CompiledRouteRule[] = []
  if (raw.routes !== undefined) {
    if (!Array.isArray(raw.routes)) throw new ProfileError('profile routes must be a list')
    const routeSpecs: RouteProfileSpec[] = []
    for (const entry of raw.routes) {
      const parsed = parseRouteRule(entry, declares)
      routes.push(parsed.compiled)
      routeSpecs.push(parsed.spec)
    }
    document.routes = routeSpecs
  }
  return {
    ...(defaultDelivery === undefined ? {} : { defaultDelivery }),
    routes,
    document,
  }
}

// Per-tenant pass-through delivery profile. Excluded from snapshots like
// requests and holds, and cleared on /reset. A matching route rule replaces
// `default` as a whole spec.
//
// Arrival-ordinal contract for deterministic jitter:
// - Every non-setup, non-control API request targeting a profiled route
//   receives the tenant's next monotonic arrival ordinal (0, 1, 2, ...).
// - When run/tenant identity is already known from URL/headers, the ordinal is
//   reserved at HTTP header ingress so slow uploads and pass-through holds keep
//   their arrival-order jitter even if later requests complete first.
// - When identity genuinely depends on the request body (e.g., a form-encoded
//   body-only token with no auth/tenant headers), the ordinal is assigned when
//   the body completes and identity resolves (still ahead of holds/faults).
// - Because arrival ordinals are assigned on arrival before future hold
//   releases, faults, or client upload aborts are known, an API arrival that is
//   later answered by a fault, synthetic hold reply, unknownTenant refusal, or
//   aborted upload occupies its arrival slot while still bypassing delivery
//   delay, pacing, and mid-body close. Control routes (`/_world/*`, `/reset`)
//   and `SETUP_HEADER` requests never consume an ordinal.
export class Profile {
  private active: CompiledProfile | null = null
  private installationId = 0
  private ordinal = 0
  private readonly onChange?: (active: boolean) => void

  constructor(onChange?: (active: boolean) => void) {
    if (onChange !== undefined) this.onChange = onChange
  }

  isActive(): boolean {
    return this.active !== null
  }

  currentInstallationId(): number {
    return this.installationId
  }

  set(compiled: CompiledProfile): ProfileDocument {
    const wasActive = this.active !== null
    this.active = compiled
    this.installationId = nextInstallationId++
    this.ordinal = 0
    if (!wasActive) this.onChange?.(true)
    return cloneDocument(compiled.document)
  }

  get(): ProfileDocument | null {
    return this.active === null ? null : cloneDocument(this.active.document)
  }

  clear(): ProfileDocument | null {
    const previous = this.get()
    const wasActive = this.active !== null
    this.active = null
    this.installationId = 0
    this.ordinal = 0
    if (wasActive) this.onChange?.(false)
    return previous
  }

  private matchDelivery(
    method: string,
    route: string,
    path: string,
    query: string,
  ): CompiledDelivery | undefined {
    const current = this.active
    if (current === null) return undefined
    for (const rule of current.routes) {
      if (matchesTarget(rule, method, route, path, query)) {
        return rule.delivery
      }
    }
    return current.defaultDelivery
  }

  reserve(method: string, route: string, path: string, query: string): ReservedOrdinal | undefined {
    if (this.matchDelivery(method, route, path, query) === undefined) return undefined
    return { installationId: this.installationId, ordinal: this.ordinal++ }
  }

  // Zero-overhead fast path when no profile is active. Uses a pre-reserved
  // arrival ordinal only when its unique installationId matches this active
  // profile; otherwise allocates the next ordinal on the current installation.
  resolve(
    method: string,
    route: string,
    path: string,
    query: string,
    reserved?: ReservedOrdinal,
  ): ResolvedDelivery | undefined {
    const chosen = this.matchDelivery(method, route, path, query)
    if (chosen === undefined) return undefined
    const ordinal =
      reserved !== undefined && reserved.installationId === this.installationId
        ? reserved.ordinal
        : this.ordinal++
    const extra = chosen.jitterMs === 0 ? 0 : hash32(chosen.seed, ordinal) % (chosen.jitterMs + 1)
    const delayMs = Math.min(MAX_DELAY_MS, chosen.delayMs + extra)
    if (delayMs === 0 && chosen.bytesPerSec === undefined && chosen.closeAfterBytes === undefined) {
      return undefined
    }
    return {
      delayMs,
      ...(chosen.bytesPerSec === undefined ? {} : { bytesPerSec: chosen.bytesPerSec }),
      ...(chosen.chunkBytes === undefined ? {} : { chunkBytes: chosen.chunkBytes }),
      ...(chosen.closeAfterBytes === undefined ? {} : { closeAfterBytes: chosen.closeAfterBytes }),
    }
  }
}
