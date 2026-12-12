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
import { Requests } from './request.ts'
import { Minter } from './mint.ts'
import { ClientPool } from './db.ts'
import type { ClientCtor, MinimalClient } from './db.ts'
import type { KitConfig } from './config.ts'
import type { Dmmf } from './seed.ts'
import type { KitRoute, Router } from './route.ts'
import type { RunSnapshot } from './snapshot.ts'
import type { Announce, JsonValue, MintSharing, Reply, ResetResponse } from './types.ts'

// A listener a fake serves BESIDE its HTTP one: mail's IMAP and SMTP sockets,
// hf_hub's MCP endpoint.
export interface Arm {
  announces: Announce[]
  close: () => Promise<void>
}

// What a service implements. Everything else in the kit is machinery around
// these members: there is no base class to extend and no lifecycle to
// override, because a fake that can only declare things cannot drift from the
// others in how it resets, tenants, seeds or serializes.
export interface Fake<C extends MinimalClient> {
  config: KitConfig
  client: ClientCtor<C>
  dmmf: Dmmf
  routes: () => KitRoute<C>[]
  // Fixture-shape hooks, both optional. `seedRoots` names the tables: a
  // world's `<name>.jsonl`, and the key `PUT /_kit/rows` takes, to the model
  // its rows are, for the cases the plural derivation cannot reach. They are
  // the names the service's README.md lists. `afterSeed` runs once per seeded
  // tenant, for state a fixture cannot state (a mint counter primed past the
  // fixture's own ids, say).
  seedRoots?: Record<string, string>
  // `fixtureRoot` is passed rather than imported, because `--fixture-root`
  // moves it: a fake that expands a `sourceDir` into file rows (github, hf_hub)
  // has to read the tree under the root this SERVER was launched with, and a
  // module constant would keep reading the checkout's own.
  // `epoch` is the reset's own, and it is passed for the same reason
  // `fixtureRoot` is: a fake whose seed WRITES a timestamp (gws stamps a
  // createdTime on every row it seeds through the Drive table) has to stamp
  // the one this reset asked for. It participates in the template key, so two
  // epochs are two templates rather than one carrying the first caller's
  // clock.
  // `sql` is the same file over node:sqlite (sql.ts), for a fake that reads
  // its rows directly; the rows `db` just seeded are there to read.
  afterSeed?: (
    db: C,
    tenant: string,
    counts: Record<string, number>,
    extras: Record<string, JsonValue>,
    fixtureRoot: string,
    epoch: string | undefined,
    sql: DatabaseSync,
  ) => Promise<void>
  // What a fake has to FORGET when a /reset has replaced a tenant's rows
  // underneath it -- today gws and its cached tenant world. A KIT hook because
  // there is no other way in: /reset is answered in `answer()` before the router
  // matches, so no route can see one. It is handed the run's CLIENT because
  // that is what such a cache is keyed by, and fires for every reset that
  // reached one, successful or not: a reset that threw has already cleared
  // rows, so a view built before it is stale either way. `sql` is the run's
  // node:sqlite connection, for a cache keyed by that instead.
  afterReset?: (db: C, tenants: readonly string[], sql: DatabaseSync) => void
  // What a fake has to forget when PUT /_kit/rows has replaced some of a
  // tenant's tables underneath it: what it caches of those rows, and nothing
  // a reset would also clear, since every other table keeps its rows. It is
  // also where a fake derives again the rows `afterSeed` derives from those
  // tables (trello's people), because a replacement never runs `afterSeed`.
  afterRows?: (db: C, tenants: readonly string[], sql: DatabaseSync) => void
  defaultTenants?: string[]
  requestToken?: (
    headers: Record<string, string | string[] | undefined>,
    url: URL,
    body: Buffer,
  ) => string | undefined
  // How this fake refuses a tenant it was never seeded with, and by being
  // present, THAT it refuses one at all. Declaring it is opt-in for the same
  // reason tenantFromBearer is: what an unseeded tenant means is the vendor's
  // question, not the kit's. Notion hands an integration one workspace that
  // has to exist, so an unknown one is a bad token. Dropbox mints an account
  // per mount and never resets it, so an unseeded tenant there is an ordinary
  // EMPTY account and refusing it broke every dropbox case. A fake that says
  // nothing keeps serving unseeded tenants, which is what it did before.
  unknownTenant?: (tenant: string) => Reply
  // The listeners this fake serves beside HTTP, started over the SAME runtime,
  // which is the whole point: several sockets over one store. Declared here
  // so every way of starting the fake (`start`, a command line, the launcher)
  // opens, announces and closes them the same way. `ports` names each
  // listener and the port a command line binds when it does not name one;
  // the flag is `--<name>-port` and a launcher entry's key `<name>Port`.
  arms?: {
    ports: Record<string, number>
    start: (runtime: Runtime<C>, ports: Record<string, number>) => Promise<Arm>
  }
  // Launch flags beyond the kit's own and its arms' that this fake reads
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
}

// Per-run mutable state: the tenants living in one SQLite file. A run is still
// a whole isolated world, so two runs served by one process never advance each
// other's ids; this is now that guarantee one level finer.
export class RunState {
  private readonly tenants = new Map<string, TenantState>()
  // The tenants this run has actually been seeded with, which `tenants` alone
  // cannot answer: `of` mints state for ANY legal name on first sight, so a
  // tenant nobody seeded is indistinguishable from a seeded one until the
  // fake's first query comes back empty. Only `reset` records here.
  private readonly seeded = new Set<string>()
  private readonly sharing: MintSharing
  private readonly format: string

  constructor(sharing: MintSharing, format: string) {
    this.sharing = sharing
    this.format = format
  }

  of(tenant: string): TenantState {
    const live = this.tenants.get(tenant)
    if (live !== undefined) return live
    const made = {
      clock: new Clock(),
      minter: new Minter(this.sharing, this.format),
      faults: new Faults(),
      holds: new Holds(),
      requests: new Requests(),
    }
    this.tenants.set(tenant, made)
    return made
  }

  // Every hold of every tenant gone, as when the run ends: a request one was
  // holding is let go unanswered rather than left open forever.
  clearHolds(): void {
    for (const st of this.tenants.values()) st.holds.clear()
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
  // `PUT /_kit/rows` before any request made its state.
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

export interface Runtime<C extends MinimalClient> {
  fake: Fake<C>
  pool: ClientPool<C>
  router: Router<C>
  fixtureRoot: string
  state: (run: string) => RunState
  reset: (body: JsonValue) => Promise<ResetResponse>
  drop: (run: string) => Promise<void>
  // A run's world as one document, a run made from one (replacing it), and a
  // new run made from another's (snapshot.ts).
  snapshot: (run: string) => Promise<RunSnapshot>
  load: (run: string, snapshot: JsonValue) => Promise<JsonValue>
  clone: (run: string, into: string) => Promise<JsonValue>
  dispose: () => Promise<void>
}

export function makeState<C extends MinimalClient>(fake: Fake<C>): RunState {
  return new RunState(fake.config.mintSharing, fake.config.mintFormat)
}

export function makePool<C extends MinimalClient>(fake: Fake<C>): ClientPool<C> {
  return new ClientPool<C>({
    service: fake.config.service,
    schema: fake.config.schema,
    ctor: fake.client,
  })
}
