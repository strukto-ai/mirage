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

import type { DatabaseSync } from 'node:sqlite'
import { Clock } from './clock.ts'
import { Faults } from './fault.ts'
import { Holds } from './hold.ts'
import { Profile } from './profile.ts'
import { Requests } from './request.ts'
import { Minter } from './mint.ts'
import { RunPool } from './db.ts'
import type { SimConfig } from './config.ts'
import type { Route, Router } from './route.ts'
import type {
  Announce,
  JsonValue,
  MintSharing,
  Reply,
  ResetResponse,
  RunSnapshot,
} from './types.ts'

// A listener a sim serves BESIDE its HTTP one: mail's IMAP and SMTP sockets,
// hf_hub's MCP endpoint.
export interface Arm {
  announces: Announce[]
  close: () => Promise<void>
}

// What a sim is told of the rows the engine wrote for one tenant.
export interface RowsWritten {
  // A reset seeded the tenant whole; false for a rows call, which writes
  // beside the rows the tenant holds.
  reset: boolean
  // How many rows of each table were written. A sim adds the rows it derives,
  // and a reset reports the lot.
  counts: Record<string, number>
  // The reset's own settings, and the ISO time its clock starts from; a rows
  // call has neither. A seed that WRITES a timestamp (gws stamps a createdTime
  // on every row it seeds through the Drive table) stamps this one, which is
  // why it is part of the seeded template's key: two epochs are two templates
  // rather than one carrying the first caller's clock.
  extras: Record<string, JsonValue>
  epoch: string | undefined
  // The files beside the world's tables, by their path inside it: what a row
  // names and the sim turns into rows (a repository's tree, a file's bytes, a
  // mail manifest). A reset has its world's; a rows call carries none, so a
  // row it writes that names a file is refused. A sim reads them here and
  // keeps what it needs in its rows: a run reads no file after it loads.
  files: ReadonlyMap<string, Buffer>
}

// What a service implements. Everything else in the engine is machinery around
// these members: there is no base class to extend and no lifecycle to
// override, because a sim that can only declare things cannot drift from the
// others in how it resets, tenants, seeds or serializes.
export interface Sim {
  config: SimConfig
  routes: () => Route[]
  // `seedRoots` names the tables: a world's `<name>.jsonl`, and the key
  // `/_world/rows` takes, to the table its rows are, for the cases the plural
  // derivation cannot reach. They are the names the service's README.md lists.
  seedRoots?: Record<string, string>
  // Prepare the stored rows for a snapshot (all tenants) or a rows request.
  // Runs synchronously on the run's queue, before any rows transaction.
  beforeSqlRead?: (sql: DatabaseSync, tenant?: string) => void
  // Runs once per tenant after the engine wrote its rows outside the vendor's
  // API: a reset's seed, or a call on `/_world/rows`. It is where a sim writes
  // what those rows imply and a world file cannot state (a mint counter primed
  // past the rows' own ids, a size counted from content, the rows a list on
  // another row stands for), on the database the rows were written into.
  // `written.reset` tells the two apart, and what a sim does only for a world
  // seeded whole (reading a folder the rows name, say) it does under it.
  afterRows?: (sql: DatabaseSync, tenant: string, written: RowsWritten) => Promise<void> | void
  // What a sim has to FORGET when a /reset has replaced a tenant's rows
  // underneath it -- today gws and its cached tenant world. An engine hook because
  // there is no other way in: /reset is answered in `answer()` before the router
  // matches, so no route can see one. It is handed the run's database because
  // that is what such a cache is keyed by, and fires for every reset that
  // reached one, successful or not: a reset that threw has already cleared
  // rows, so a view built before it is stale either way.
  afterReset?: (sql: DatabaseSync, tenants: readonly string[]) => void
  defaultTenants?: string[]
  requestToken?: (
    headers: Record<string, string | string[] | undefined>,
    url: URL,
    body: Buffer,
  ) => string | undefined
  // Optional hint paired with `requestToken`: returns false when the body
  // cannot supply a token for this request (so arrival-ordered delivery
  // profiles can reserve at HTTP header ingress without waiting for the body).
  requestTokenReadsBody?: (
    headers: Record<string, string | string[] | undefined>,
    url: URL,
  ) => boolean
  // How this sim refuses a tenant it was never seeded with, and by being
  // present, THAT it refuses one at all. Declaring it is opt-in for the same
  // reason tenantFromBearer is: what an unseeded tenant means is the vendor's
  // question, not the engine's. Notion hands an integration one workspace that
  // has to exist, so an unknown one is a bad token. Dropbox mints an account
  // per mount and never resets it, so an unseeded tenant there is an ordinary
  // EMPTY account and refusing it broke every dropbox case. A sim that says
  // nothing keeps serving unseeded tenants, which is what it did before.
  unknownTenant?: (tenant: string) => Reply
  // The listeners this sim serves beside HTTP, started over the SAME runtime,
  // which is the whole point: several sockets over one store. Declared here
  // so every way of starting the sim (`start`, a command line, the launcher)
  // opens, announces and closes them the same way. `ports` names each
  // listener and the port a command line binds when it does not name one;
  // the flag is `--<name>-port` and a launcher entry's key `<name>Port`.
  arms?: {
    ports: Record<string, number>
    start: (runtime: Runtime, ports: Record<string, number>) => Promise<Arm>
  }
  // Launch flags beyond the engine's own and its arms' that this sim reads
  // itself, each taking one value.
  flags?: string[]
}

// Per-TENANT mutable state. These were per-run until /reset learned to scope
// itself, and the move is not cosmetic: a second host resetting its own tenant
// called `minter.reset()` on the counters the first host was still minting
// from, so that host's next id repeated one it had already handed out, and
// `clock.setEpoch()` rebased its timestamps backwards mid-run. A tenant is one
// caller's whole world, so its clock and its minter are its own. Its armed
// fault plans, its holds and the requests it is keeping are too, and a reset
// forgets them with the rest.
export interface TenantState {
  clock: Clock
  minter: Minter
  faults: Faults
  holds: Holds
  requests: Requests
  profile: Profile
}

// Per-run mutable state: the tenants living in one SQLite file. A run is still
// a whole isolated world, so two runs served by one process never advance each
// other's ids; this is now that guarantee one level finer.
export class RunState {
  private readonly tenants = new Map<string, TenantState>()
  // The tenants this run has actually been seeded with, which `tenants` alone
  // cannot answer: `of` mints state for ANY legal name on first sight, so a
  // tenant nobody seeded is indistinguishable from a seeded one until the
  // sim's first query comes back empty. Only `reset` records here.
  private readonly seeded = new Set<string>()
  private readonly sharing: MintSharing
  private readonly format: string
  private readonly onProfileChange?: (active: boolean) => void
  private readonly onRequestsChange?: (active: boolean) => void

  constructor(
    sharing: MintSharing,
    format: string,
    onProfileChange?: (active: boolean) => void,
    onRequestsChange?: (active: boolean) => void,
  ) {
    this.sharing = sharing
    this.format = format
    if (onProfileChange !== undefined) this.onProfileChange = onProfileChange
    if (onRequestsChange !== undefined) this.onRequestsChange = onRequestsChange
  }

  of(tenant: string): TenantState {
    const live = this.tenants.get(tenant)
    if (live !== undefined) return live
    const made = {
      clock: new Clock(),
      minter: new Minter(this.sharing, this.format),
      faults: new Faults(),
      holds: new Holds(),
      requests: new Requests(this.onRequestsChange),
      profile: new Profile(this.onProfileChange),
    }
    this.tenants.set(tenant, made)
    return made
  }

  // Every hold of every tenant gone, as when the run ends: a request one was
  // holding is let go unanswered rather than left open forever.
  clearHolds(): void {
    for (const st of this.tenants.values()) st.holds.clear()
  }

  clearProfiles(): void {
    for (const st of this.tenants.values()) st.profile.clear()
  }

  clearRequests(): void {
    for (const st of this.tenants.values()) st.requests.stop()
  }

  // Starting a reset UNMARKS the tenant, and only markSeeded re-marks it. The
  // two are separate because a reset that throws half way through leaves a
  // world that is partly the old fixture and partly nothing: marking here
  // would serve that as valid, and never unmarking would serve a failed
  // RESEED of an already-good tenant the same way.
  reset(tenant: string, epoch?: string): void {
    const st = this.of(tenant)
    st.clock.setEpoch(epoch)
    st.minter.reset()
    st.faults.clear()
    st.holds.clear()
    st.requests.stop()
    st.profile.clear()
    this.seeded.delete(tenant)
  }

  // The tenant's state if any request or reset has made it, without making
  // it: a lookup on every request must not mint a world for each name a
  // refused caller tries.
  peek(tenant: string): TenantState | undefined {
    return this.tenants.get(tenant)
  }

  // Marking makes the tenant's state too, keeping any it has, so a snapshot,
  // which keeps the tenants `names` lists, keeps one whose rows came by
  // `PUT /_world/rows` before any request made its state.
  markSeeded(tenant: string): void {
    this.of(tenant)
    this.seeded.add(tenant)
  }

  // Every tenant a request or a reset has made state for, as a run's
  // snapshot keeps them.
  names(): string[] {
    return [...this.tenants.keys()].sort()
  }

  isSeeded(tenant: string): boolean {
    return this.seeded.has(tenant)
  }
}

export interface Runtime {
  sim: Sim
  pool: RunPool
  router: Router
  fixtureRoot: string
  state: (run: string) => RunState
  peekState: (run: string) => RunState | undefined
  hasActiveProfile: () => boolean
  hasActiveRequests: () => boolean
  reset: (body: JsonValue) => Promise<ResetResponse>
  drop: (run: string) => Promise<void>
  // A run's world as one document, a run made from one (replacing it), and a
  // new run made from another's (snapshot.ts).
  snapshot: (run: string) => Promise<RunSnapshot>
  load: (run: string, snapshot: JsonValue) => Promise<JsonValue>
  clone: (run: string, into: string) => Promise<JsonValue>
  dispose: () => Promise<void>
}

export function makeState(
  sim: Sim,
  onProfileChange?: (active: boolean) => void,
  onRequestsChange?: (active: boolean) => void,
): RunState {
  return new RunState(
    sim.config.mintSharing,
    sim.config.mintFormat,
    onProfileChange,
    onRequestsChange,
  )
}

export function makePool(sim: Sim): RunPool {
  return new RunPool({ service: sim.config.service, schema: sim.config.schema })
}
