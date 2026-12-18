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

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue }

export type TenantKind = 'none' | 'pk-column' | 'root-entity'

export type MintSharing = 'global' | 'per-kind'

// A world a request carries: its tables, the files beside them by their path
// inside it, and the digest its seeded copy is kept under.
export interface AccountData {
  tables: Record<string, JsonValue[]>
  files: ReadonlyMap<string, Buffer>
}

export interface World extends AccountData {
  accounts?: ReadonlyMap<string, AccountData>
  digest: string
}

// Exactly one of `fixture`, a world on this server's disk by name, and
// `world`, the world itself, is set.
export interface ResetRequest {
  run: string
  epoch?: string
  tenants: string[]
  fixture?: string
  world?: World
  extras: Record<string, JsonValue>
}

export interface SeedReport {
  tenant: string
  rows: Record<string, number>
}

export interface ResetResponse {
  ok: boolean
  run: string
  epoch: string | null
  // Whether the named tenants were cleared in place rather than the whole run
  // file recreated. Reported because it is the difference between a server two
  // hosts may share and one they may not, and a caller that cannot see which it
  // got debugs the resulting cross-host flake blind.
  scoped: boolean
  tenants: string[]
  seeded: SeedReport[]
}

// One tenant of a run's snapshot: whether a reset seeded it, its clock, its
// id counters (by kind, '' for a global one) and its armed fault plans as
// POST /_world/faults takes them, with how many requests each has served.
export type TenantSnapshot = {
  seeded: boolean
  // `running` only for a clock that runs on at real speed, `pinned` only for
  // one a /reset epoch started.
  clock: { base_ms: number; ticks: number; running?: true; pinned?: true }
  counters: Record<string, number>
  faults: { plans: JsonValue[]; served: number[] }
}

// A run's world, as GET /_world/runs/<run>/snapshot answers it and POST
// /_world/runs/<run>/load takes it back: the run's SQLite file whole (base64),
// the state each tenant keeps beside it, and what a bare /reset of the run
// would reseed from: a fixture's name, or the world a reset carried. `service`
// and `schema` (the digest of the sim's schema.sql) name what can load it, so
// a snapshot of another sim, or of this one before its schema changed, is
// refused rather than served wrong.
export type RunSnapshot = {
  service: string
  schema: string
  fixture?: string
  world?: JsonValue
  tenants: Record<string, TenantSnapshot>
  db: string
}

export interface Reply {
  status: number
  body?: JsonValue | Buffer
  // A list sends the header once per value, as Set-Cookie needs.
  headers?: Record<string, string | string[]>
}

export interface RouteMatch {
  params: Record<string, string>
  query: URLSearchParams
  body: Buffer
  run: string
  tenant: string
  // The `/_run/<id>` the request arrived under, or '' when it arrived
  // unscoped. Two different things are wanted from the path and conflating
  // them is what broke: a route lookup, an error message and a row key all
  // want the path WITHOUT it (which is what ctx.url.pathname now is), while a
  // URL the sim mints for the client to come BACK to needs it, or the client
  // follows the link into another run.
  runPrefix: string
}

export type Handler = (m: RouteMatch) => Promise<Reply> | Reply

export interface RouteSpec {
  method: string
  pattern: RegExp
  params: string[]
  handler: Handler
  write?: boolean
}

export interface Announce {
  token: string
  url: string
}
