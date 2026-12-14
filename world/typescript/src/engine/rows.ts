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

import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { clearTables, clearTenants } from './clear.ts'
import { SeedError } from './errors.ts'
import { tablesOf } from './schema.ts'
import type { Column, Table } from './schema.ts'
import { SEQ_FIELD, cell, int64, planFixture, rootTable, writePlan } from './seed.ts'
import type { SeedPlan } from './seed.ts'
import { all, exec, one, select, update } from './sql.ts'
import type { Cell } from './sql.ts'
import { RUN_QUERY, TENANT_FIELD, TENANT_QUERY } from './tenant.ts'
import type { Runtime, Sim } from './base.ts'
import type { JsonValue } from './types.ts'

export const ROWS_PATH = '/_world/rows'

// One tenant's rows of one run, which every call here reads or writes and no
// other: the tenant is the request's, never a column a caller names.
interface Scope {
  sim: Sim
  sql: DatabaseSync
  tenant: string
  fixtureRoot: string
}

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

function scopeOf(rt: Runtime, run: string, tenant: string): Scope {
  return { sim: rt.sim, sql: rt.pool.sql(run), tenant, fixtureRoot: rt.fixtureRoot }
}

// SQLite's refusal of a row another row's key already names is the caller's
// mistake, like any other row the schema will not take.
function written<T>(body: () => T): T {
  try {
    return body()
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes('constraint failed')) {
      throw new SeedError(err.message)
    }
    throw err
  }
}

// One rows call whole: `write`, then the sim's own step on rows it did not
// write itself, which is what they imply. The two are one transaction, so rows
// the schema or the sim refuses leave the tenant as it was, and the run's
// queue keeps every other request off the database while the sim is waited
// on. The sim is handed its own count of the rows, so what it adds stays out
// of the answer.
async function writing<T>(
  scope: Scope,
  write: () => T,
  counted: (wrote: T) => Record<string, number>,
): Promise<T> {
  scope.sql.exec('BEGIN')
  try {
    const wrote = written(write)
    await scope.sim.afterRows?.(scope.sql, scope.tenant, {
      reset: false,
      counts: { ...counted(wrote) },
      extras: {},
      epoch: undefined,
      fixtureRoot: scope.fixtureRoot,
    })
    scope.sql.exec('COMMIT')
    return wrote
  } catch (err: unknown) {
    if (scope.sql.isTransaction) scope.sql.exec('ROLLBACK')
    throw err
  }
}

// The table a call names, by the name its world file has or by its own.
function tableOf(scope: Scope, key: string): Table {
  return rootTable(tablesOf(scope.sql), key, scope.sim.seedRoots ?? {})
}

function tenanted(scope: Scope, table: Table): boolean {
  return (
    scope.sim.config.tenantKind !== 'none' && table.columns.some((c) => c.name === TENANT_FIELD)
  )
}

// A column's value as a query string states it.
function asked(table: Table, column: Column, text: string): SQLInputValue {
  const refuse = (wants: string): SeedError =>
    new SeedError(`${table.name}.${column.name} wants ${wants}, got ${JSON.stringify(text)}`)
  if (column.type === 'TEXT') return text
  if (column.type === 'BLOB') throw new SeedError(`${table.name}.${column.name} is not matched`)
  if (column.type === 'BOOLEAN') {
    if (text === 'true') return 1
    if (text === 'false') return 0
    throw refuse('true or false')
  }
  // Digits are matched as the whole number they state: a JavaScript number
  // would round one past 2^53 onto another row's.
  if (column.type !== 'REAL' && /^-?\d+$/.test(text)) {
    const whole = int64(text)
    if (whole === null) throw refuse('a whole number of 64 bits')
    return whole
  }
  if (column.type === 'BIGINT') throw refuse('a whole number of 64 bits')
  const value = Number(text)
  if (text.trim() === '' || !Number.isFinite(value)) throw refuse('a number')
  if (column.type !== 'REAL' && !Number.isInteger(value)) throw refuse('a whole number')
  return value
}

// The SQL after WHERE that keeps a statement to the tenant's rows whose
// columns equal what `where` asks: a column asked for twice matches either.
function matching(scope: Scope, table: Table, where: URLSearchParams): [string, SQLInputValue[]] {
  const terms: string[] = []
  const params: SQLInputValue[] = []
  if (tenanted(scope, table)) {
    terms.push(`${quoted(TENANT_FIELD)} = ?`)
    params.push(scope.tenant)
  }
  for (const name of new Set(where.keys())) {
    if (name === RUN_QUERY || name === TENANT_QUERY) continue
    const column = table.columns.find((c) => c.name === name)
    if (column === undefined || name === TENANT_FIELD) {
      throw new SeedError(`${table.name} has no column ${name}`)
    }
    const values = where.getAll(name).map((text) => asked(table, column, text))
    terms.push(`${quoted(name)} IN (${values.map(() => '?').join(', ')})`)
    params.push(...values)
  }
  return [terms.length === 0 ? '1' : terms.join(' AND '), params]
}

// A stored value as a world file states it: bytes as base64, and a whole
// number past what JSON carries exactly as its digits.
function stated(value: Cell | bigint): JsonValue {
  if (value === undefined || value === null) return null
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')
  }
  if (typeof value === 'bigint') {
    return value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER
      ? Number(value)
      : value.toString()
  }
  return value
}

/**
 * The tenant's rows of the table `key` names, in the table's order, each as a
 * world file states it: every column but `tenant`.
 */
export function readRows(
  rt: Runtime,
  run: string,
  tenant: string,
  key: string,
  where: URLSearchParams,
): Record<string, JsonValue>[] {
  const scope = scopeOf(rt, run, tenant)
  const table = tableOf(scope, key)
  const [terms, params] = matching(scope, table, where)
  const ordered = table.columns.some((c) => c.name === SEQ_FIELD) ? `${quoted(SEQ_FIELD)}, ` : ''
  const rows = select<Record<string, Cell | bigint>>(
    scope.sql,
    table.name,
    `${terms} ORDER BY ${ordered}rowid`,
    ...params,
  )
  const hidden = tenanted(scope, table) ? TENANT_FIELD : undefined
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row)
        .filter(([name]) => name !== hidden)
        .map(([name, value]) => [name, stated(value)]),
    ),
  )
}

// The rows `rows` states, checked whole: a table that orders its rows puts
// one that states no `seq` after the rows it holds when `after` is set.
function planned(scope: Scope, rows: Record<string, JsonValue>, after: boolean): SeedPlan {
  const first = (table: Table): number => {
    if (!table.columns.some((c) => c.name === SEQ_FIELD)) return 0
    const [terms, params] = matching(scope, table, new URLSearchParams())
    const top = one<{ top: number | null }>(
      scope.sql,
      `SELECT MAX(${quoted(SEQ_FIELD)}) AS top FROM ${quoted(table.name)} WHERE ${terms}`,
      ...params,
    )?.top
    return top === null || top === undefined ? 0 : top + 1
  }
  return planFixture(tablesOf(scope.sql), rows, {
    tenant: scope.tenant,
    tenantKind: scope.sim.config.tenantKind,
    roots: scope.sim.seedRoots ?? {},
    sameTenant: true,
    ...(after ? { first } : {}),
  })
}

/**
 * Add `rows`, spelled as a world file spells them, to the tenant's tables,
 * which keep the rows they hold. Answers how many rows each table took. A row
 * whose key a stored row already has is refused, and then none is added.
 */
export async function addRows(
  rt: Runtime,
  run: string,
  tenant: string,
  rows: Record<string, JsonValue>,
): Promise<Record<string, number>> {
  const scope = scopeOf(rt, run, tenant)
  const plan = planned(scope, rows, true)
  return writing(
    scope,
    () => writePlan(scope.sql, plan),
    (counts) => counts,
  )
}

/**
 * A tenant's rows of the tables `rows` names, spelled as a world file spells
 * them, in place of what those tables held. Every other table keeps its own,
 * so callers that each hold a part of one world load it in any order. A row
 * naming another tenant is refused; a sim with no tenant column has its
 * tables replaced whole.
 */
export async function replaceRows(
  rt: Runtime,
  run: string,
  tenant: string,
  rows: Record<string, JsonValue>,
): Promise<Record<string, number>> {
  const scope = scopeOf(rt, run, tenant)
  // Checked whole before anything goes, then cleared and written as one: a
  // bad row leaves the tables as they were.
  const plan = planned(scope, rows, false)
  return writing(
    scope,
    () => {
      if (rt.sim.config.tenantKind === 'none') clearTables(scope.sql, plan.named)
      else clearTenants(scope.sql, [tenant], plan.named)
      return writePlan(scope.sql, plan)
    },
    (counts) => counts,
  )
}

/**
 * Set the columns `values` states on the tenant's rows of the table `key`
 * names that `where` matches, answering how many rows changed.
 */
export async function changeRows(
  rt: Runtime,
  run: string,
  tenant: string,
  key: string,
  where: URLSearchParams,
  values: Record<string, JsonValue>,
): Promise<number> {
  const scope = scopeOf(rt, run, tenant)
  const table = tableOf(scope, key)
  const set: Record<string, Cell> = {}
  for (const [name, value] of Object.entries(values)) {
    const column = table.columns.find((c) => c.name === name)
    if (column === undefined || name === TENANT_FIELD) {
      throw new SeedError(`${table.name} has no column ${name}`)
    }
    set[name] = cell(table, column, value)
  }
  const [terms, params] = matching(scope, table, where)
  return writing(
    scope,
    () => {
      // Named, because SQLite answers a bare `rowid` under the name of the
      // table's own INTEGER PRIMARY KEY column when it has one, and read as
      // text, because such a key may pass what a JavaScript number carries.
      const found = all<{ rowid: string }>(
        scope.sql,
        `SELECT CAST(rowid AS TEXT) AS rowid FROM ${quoted(table.name)} WHERE ${terms}`,
        ...params,
      )
      for (const { rowid } of found) update(scope.sql, table.name, set, { rowid: BigInt(rowid) })
      return found.length
    },
    (changed) => ({ [table.name]: changed }),
  )
}

/**
 * Delete the tenant's rows of the table `key` names that `where` matches,
 * every one when it asks for nothing, answering how many went.
 */
export async function removeRows(
  rt: Runtime,
  run: string,
  tenant: string,
  key: string,
  where: URLSearchParams,
): Promise<number> {
  const scope = scopeOf(rt, run, tenant)
  const table = tableOf(scope, key)
  const [terms, params] = matching(scope, table, where)
  return writing(
    scope,
    () => exec(scope.sql, `DELETE FROM ${quoted(table.name)} WHERE ${terms}`, ...params),
    (removed) => ({ [table.name]: removed }),
  )
}
