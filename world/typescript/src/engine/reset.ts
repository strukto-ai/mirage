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
import { clearTenants } from './clear.ts'
import { ResetBodyError } from './errors.ts'
import {
  DEFAULT_FIXTURE,
  SCHEMA_PIN,
  checkPin,
  filesIn,
  fixturePath,
  loadFixture,
  worldOf,
} from './fixture.ts'
import { seedFixture } from './seed.ts'
import { checkName, DEFAULT_RUN, DEFAULT_TENANT } from './tenant.ts'
import type { Sim, RunState } from './base.ts'
import type { RunPool } from './db.ts'
import type { JsonValue, ResetRequest, ResetResponse, SeedReport } from './types.ts'

const KNOWN = new Set(['run', 'epoch', 'tenants', 'fixture', 'world', 'extras'])

// One body shape and one response shape, replacing five incompatible ones on
// the same path. Every field but `run` is optional, and an unknown field
// is refused rather than ignored: a host that sends `workspace` where the engine
// wants `tenants` must fail loudly on arrival, not silently reset the wrong
// thing and then disagree with the other host. A body that names neither a
// fixture nor a world reseeds `fallback`, what the run was last reset from.
export function parseResetBody(
  raw: JsonValue,
  fallbackTenants: string[],
  fallback: Pick<ResetRequest, 'fixture' | 'world'> = { fixture: DEFAULT_FIXTURE },
): ResetRequest {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ResetBodyError('reset body must be a JSON object')
  }
  const unknown = Object.keys(raw).filter((k) => !KNOWN.has(k))
  if (unknown.length > 0) {
    throw new ResetBodyError(`unknown /reset fields: ${unknown.sort().join(', ')}`)
  }
  const run = raw.run === undefined ? DEFAULT_RUN : raw.run
  if (typeof run !== 'string') throw new ResetBodyError('/reset run must be a string')
  const epoch = raw.epoch
  if (epoch !== undefined && typeof epoch !== 'string') {
    throw new ResetBodyError('/reset epoch must be an ISO string')
  }
  const tenantsRaw = raw.tenants
  let tenants: string[]
  if (tenantsRaw === undefined) {
    tenants = fallbackTenants
  } else if (Array.isArray(tenantsRaw) && tenantsRaw.every((s) => typeof s === 'string')) {
    tenants = tenantsRaw
  } else {
    throw new ResetBodyError('/reset tenants must be a list of strings')
  }
  if (tenants.length === 0) throw new ResetBodyError('/reset tenants must not be empty')
  if (raw.fixture !== undefined && raw.world !== undefined) {
    throw new ResetBodyError('/reset names a fixture or carries a world, not both')
  }
  if (raw.fixture !== undefined && typeof raw.fixture !== 'string') {
    throw new ResetBodyError('/reset fixture must be a name')
  }
  let seeded = fallback
  if (typeof raw.fixture === 'string') seeded = { fixture: raw.fixture }
  else if (raw.world !== undefined) seeded = { world: worldOf(raw.world) }
  const accounts = seeded.world?.accounts
  if (accounts !== undefined) {
    if (tenantsRaw === undefined) tenants = [...accounts.keys()]
    for (const name of tenants) {
      if (!accounts.has(name)) throw new ResetBodyError(`no data for account ${name}`)
    }
  }
  const extras = raw.extras
  if (
    extras !== undefined &&
    (typeof extras !== 'object' || extras === null || Array.isArray(extras))
  ) {
    throw new ResetBodyError('/reset extras must be an object')
  }
  const out: ResetRequest = {
    run: checkName('run', run),
    tenants: tenants.map((s) => checkName('tenant', s)),
    ...seeded,
    extras: extras === undefined ? {} : extras,
  }
  if (epoch !== undefined) out.epoch = epoch
  return out
}

// A reset is SCOPED whenever the tenant is a column, and that is what lets two
// hosts share one server. Recreating the run file is correct for one caller and
// destructive for two: both hosts land on run `default` (no adapter sends one),
// so the second host's /reset unlinked the database the first was reading and
// every later request on that run failed forever. With a tenant column the same
// reset is expressible as a delete restricted to the named tenants, which
// leaves the other host's rows, clock and counters untouched.
//
// A sim with no tenant column has nothing to restrict by, so it keeps
// recreating the file. That is not a gap: `tenantKind: 'none'` means one world
// per run, and recreating it IS the scoped reset for a single tenant.
export async function applyReset(
  sim: Sim,
  pool: RunPool,
  state: (run: string) => RunState,
  req: ResetRequest,
  fixtureRoot: string,
): Promise<ResetResponse> {
  // The fixture is read BEFORE anything is destroyed. An unreadable name is a
  // 400, and answering one after having already deleted the caller's rows
  // leaves them with neither their data nor the seed they asked for. It did
  // not matter when a reset recreated the whole file, because that file was
  // gone either way; it matters now that a reset is a delete. A world the
  // body carries was read with the body, so only its pin is left to check.
  const { service, schema } = sim.config
  const named = req.fixture ?? DEFAULT_FIXTURE
  const tables = req.world?.tables ?? loadFixture(service, named, fixtureRoot, schema)
  const accounts = req.world?.accounts
  if (accounts !== undefined) {
    if (sim.config.tenantKind === 'none')
      throw new ResetBodyError(`${service} does not support named accounts`)
    for (const [name, data] of accounts) {
      checkPin(service, name, data.files.get(SCHEMA_PIN)?.toString('utf8'), schema)
    }
  } else if (req.world !== undefined) {
    checkPin(service, 'the world', req.world.files.get(SCHEMA_PIN)?.toString('utf8'), schema)
  }
  // The files beside the tables, read only when a seed runs: a reset that
  // copies a seeded template reads none of a named world's. A reset of an
  // existing run reads them before it deletes anything, as it reads the
  // tables.
  const files = (): ReadonlyMap<string, Buffer> =>
    req.world?.files ?? filesIn(fixturePath(service, named, fixtureRoot))
  const scoped = sim.config.tenantKind !== 'none'
  // A run that does not exist yet can be COPIED into being from a template
  // that is already seeded, which is the difference between a file copy and a
  // full seed. It is only sound because seeding is deterministic: seedFixture
  // reads the fixture and nothing else, and every input that CAN vary is in
  // the key below. An existing run still clears and reseeds, since replacing
  // its file would destroy the tenants this reset did not name.
  const fresh = !pool.has(req.run)
  // Seeds no run state: the template build seeds a THROWAWAY database, so the
  // caller marks the run's tenants once the seed has landed in the run.
  const seedInto = async (
    sql: DatabaseSync,
    beside: ReadonlyMap<string, Buffer>,
  ): Promise<SeedReport[]> => {
    const out: SeedReport[] = []
    for (const tenant of req.tenants) {
      const account = accounts?.get(tenant)
      const rows = seedFixture(sql, account?.tables ?? tables, {
        tenant,
        tenantKind: sim.config.tenantKind,
        sameTenant: account !== undefined,
        ...(sim.seedRoots === undefined ? {} : { roots: sim.seedRoots }),
      })
      await sim.afterRows?.(sql, tenant, {
        reset: true,
        counts: rows,
        extras: req.extras,
        epoch: req.epoch,
        files: account?.files ?? beside,
      })
      out.push({ tenant, rows })
    }
    return out
  }
  if (scoped && fresh) {
    const { sql, rows } = await pool.sqlFromSeeded(req.run, templateKey(req), (template) =>
      seedInto(template, files()),
    )
    const st = state(req.run)
    // Marked right after the copy, because the copy IS the seed here. Reached
    // only once sqlFromSeeded has resolved, so a template build that threw
    // leaves every tenant unmarked exactly as a failed seed does.
    for (const tenant of req.tenants) {
      st.reset(tenant, req.epoch)
      st.markSeeded(tenant)
    }
    // `fresh` means the run had no database, so a cache keyed by one has
    // nothing here to forget. Fired anyway, for a sim that keys its own some
    // other way.
    sim.afterReset?.(sql, req.tenants)
    return {
      ok: true,
      run: req.run,
      epoch: req.epoch ?? null,
      scoped,
      tenants: req.tenants,
      seeded: rows,
    }
  }
  const beside = files()
  const sql = scoped ? pool.sql(req.run) : await pool.recreate(req.run)
  try {
    // The clear, the seed and the sim's own step on it are one transaction,
    // so a world the seed or the sim refuses leaves the run's rows as they
    // were, and its tenants' clocks and marks with them: those change only
    // once the seed has landed. The seed's own transaction joins this one.
    if (scoped) sql.exec('BEGIN')
    let seeded: SeedReport[]
    try {
      if (scoped) clearTenants(sql, req.tenants)
      seeded = await seedInto(sql, beside)
      if (scoped) sql.exec('COMMIT')
    } catch (err: unknown) {
      if (sql.isTransaction) sql.exec('ROLLBACK')
      throw err
    }
    const st = state(req.run)
    // An unscoped reset recreates the whole run database, while HTTP requests
    // on `tenantKind: 'none'` always resolve to `DEFAULT_TENANT`; reset its
    // control state even when the caller named a different tenant list.
    if (!scoped && !req.tenants.includes(DEFAULT_TENANT)) {
      st.reset(DEFAULT_TENANT, req.epoch)
    }
    for (const tenant of req.tenants) {
      st.reset(tenant, req.epoch)
      st.markSeeded(tenant)
    }
    return {
      ok: true,
      run: req.run,
      epoch: req.epoch ?? null,
      scoped,
      tenants: req.tenants,
      seeded,
    }
  } finally {
    // In a `finally`, because a reseed that throws may have changed what a
    // sim caches (a recreated file has no rollback), and after the seed rather
    // than beside the clear, because a read does not join this queue and could
    // cache the half-cleared world.
    // Reported rather than propagated: a throw here would replace the seed's
    // own exception on its way to the 500 envelope.
    try {
      sim.afterReset?.(sql, req.tenants)
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err)
      process.stderr.write(`${sim.config.service} sim: afterReset: ${message}\n`)
    }
  }
}

// Everything a seed can depend on, and nothing else. The fixture NAME rather
// than its content because a fixture file is fixed on disk, and a carried
// world's digest, so the same world sent again copies the template the first
// one left; the tenants because every seeded row carries the tenant column and
// afterRows is handed the name; extras because afterRows reads them; the epoch
// because afterRows is handed that too and a seed that stamps it into a row
// would otherwise serve the FIRST caller's clock to every later run that
// shared the template.
//
// The tenants are NOT sorted. Sorting would let ['b','a'] and ['a','b'] share
// a template whose cached report is in the first caller's order, so the second
// answered `tenants: ['a','b']` beside `seeded: [b, a]` where the uncached
// path has both in request order. Two orders are two keys, which costs a
// second template in a case that does not arise and cannot disagree.
function templateKey(req: ResetRequest): string {
  const seed = req.world === undefined ? ['fixture', req.fixture] : ['world', req.world.digest]
  return JSON.stringify([seed, req.tenants, req.extras, req.epoch ?? null])
}

// A /reset reached through `/_run/<id>/reset` is about THAT run, so the prefix
// fills the body's `run` in. A body naming a DIFFERENT one is a caller
// contradicting itself, and is refused rather than silently resolved in favour
// of either. Lives here beside the rest of the body handling so gws, which
// keeps its own copy of the request flow, reaches the same rule.
export function withPathRun(body: JsonValue, pathRun: string | undefined): JsonValue {
  if (pathRun === undefined) return body
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return body
  const named = (body as Record<string, JsonValue>).run
  if (named !== undefined) {
    // A non-empty string that differs is a caller contradicting itself. Every
    // other present value (a number, an empty string) is malformed, and is
    // handed on unchanged so parseResetBody refuses it in its own words
    // rather than being reported as a contradiction it is not. Overwriting it
    // turned a request that owes a 400 into a reset of somebody else's run.
    if (typeof named === 'string' && named !== '' && named !== pathRun) {
      throw new ResetBodyError(
        `/reset run ${named} contradicts the /_run/${pathRun} it was sent to`,
      )
    }
    return body
  }
  return { ...(body as Record<string, JsonValue>), run: pathRun }
}

export function defaultTenantsOf(sim: Sim): string[] {
  return sim.defaultTenants ?? [DEFAULT_TENANT]
}
