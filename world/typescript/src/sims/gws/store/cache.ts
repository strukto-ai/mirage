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

import type { Db } from './client.ts'
import { numberDriveRows } from './save.ts'
import type { Flushed } from './save.ts'
import type { GwsState } from './state.ts'

// Key by the run's connection, so a closed or replaced run loses its worlds.
// Seeding reads SQLite directly, never the world a reset is replacing.
interface Cached {
  world: GwsState | undefined
  // The rows the last flush of `world` wrote, which the next flush diffs
  // against. Set only beside the world that produced them and cleared with
  // it, so a world that came from `loadState` flushes whole once.
  flushed: Flushed | undefined
  needsNumbering: boolean
  // A load overtaken by a reset or write may still answer its caller but
  // must never reinstall that older world over a newer one.
  generation: number
}

const WORLDS = new WeakMap<Db, Map<string, Cached>>()

function entry(db: Db, tenant: string): Cached {
  let live = WORLDS.get(db)
  if (live === undefined) {
    live = new Map()
    WORLDS.set(db, live)
  }
  let row = live.get(tenant)
  if (row === undefined) {
    row = { world: undefined, flushed: undefined, needsNumbering: false, generation: 0 }
    live.set(tenant, row)
  }
  return row
}

// Inverted rather than a get/load/put the caller sequences itself, because the
// ordering IS the guard: a caller that read the generation after its load
// would compile and silently reinstall a stale world.
export async function withState(
  db: Db,
  tenant: string,
  load: () => Promise<GwsState>,
): Promise<GwsState> {
  const row = entry(db, tenant)
  if (row.world !== undefined) return row.world
  const began = row.generation
  const world = await load()
  if (row.generation === began) row.world = world
  return world
}

export function installFlushed(db: Db, tenant: string, st: GwsState, rows: Flushed): void {
  const row = entry(db, tenant)
  row.world = st
  row.needsNumbering = rows.full ? false : row.needsNumbering || rows.needsNumbering
  row.flushed = rows
  row.generation += 1
}

// No entry means no load can be in flight for it: `withState` registers one
// synchronously, before the await it races against.
export function dropState(db: Db, tenant: string): void {
  const row = WORLDS.get(db)?.get(tenant)
  if (row === undefined) return
  row.world = undefined
  row.flushed = undefined
  row.generation += 1
}

export function dropTenants(db: Db, tenants: readonly string[]): void {
  for (const tenant of tenants) dropState(db, tenant)
}

export function flushedRows(db: Db, tenant: string): Flushed | undefined {
  const row = WORLDS.get(db)?.get(tenant)
  return row?.world === undefined ? undefined : row.flushed
}

// The selftest's window onto what a request would be handed. No route reads it.
export function cachedState(db: Db, tenant: string): GwsState | undefined {
  return WORLDS.get(db)?.get(tenant)?.world
}

// This flag belongs to the committed rows, so dropState must leave it alone.
export function prepareRows(db: Db, tenant?: string): void {
  const live = WORLDS.get(db)
  if (live === undefined) return
  if (tenant !== undefined) {
    const row = live.get(tenant)
    if (row === undefined || !row.needsNumbering) return
    numberDriveRows(db, tenant)
    row.world?.renumberFiles()
    row.needsNumbering = false
    return
  }
  for (const [name, row] of live) {
    if (!row.needsNumbering) continue
    numberDriveRows(db, name)
    row.world?.renumberFiles()
    row.needsNumbering = false
  }
}
