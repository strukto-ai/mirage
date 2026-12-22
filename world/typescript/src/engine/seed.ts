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
import { SeedError } from './errors.ts'
import { counted, tablesOf } from './schema.ts'
import type { Column, Link, Table } from './schema.ts'
import { insert, transaction } from './sql.ts'
import type { Cell } from './sql.ts'
import { TENANT_FIELD } from './tenant.ts'
import type { JsonValue, TenantKind } from './types.ts'
import { isObject } from './json.ts'

export const SEQ_FIELD = 'seq'

export interface SeedOptions {
  tenant: string
  tenantKind: TenantKind
  roots?: Record<string, string>
  // Refuse a row, nested ones too, that names a tenant other than `tenant`:
  // a load into one tenant writes that tenant's rows alone.
  sameTenant?: boolean
  // Given for a load beside the rows the tables hold: the `seq` a table's
  // next row takes when it states none, counted on from there over every row
  // of that table the load states, nested ones too. A table loaded whole
  // counts each list from 0.
  first?: (table: Table) => number
}

type Row = Record<string, JsonValue>

// A fixture's top-level key names a table, and the two spellings differ only
// by case and an English plural, so the mapping is derived rather than
// declared. A sim with a key the derivation cannot reach passes `roots`.
export function rootTable(
  tables: readonly Table[],
  key: string,
  roots: Record<string, string>,
): Table {
  const override = Object.hasOwn(roots, key) ? roots[key] : undefined
  if (override !== undefined) {
    const named = tables.find((t) => t.name === override)
    if (named === undefined) throw new SeedError(`no table ${override} in schema`)
    return named
  }
  const wants = [key, key.replace(/ies$/, 'y'), key.replace(/es$/, ''), key.replace(/s$/, '')].map(
    (s) => s.toLowerCase(),
  )
  const found = tables.find((t) => wants.includes(t.name.toLowerCase()))
  if (found === undefined) throw new SeedError(`fixture key ${key} names no table`)
  return found
}

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

const INT64_MIN = -(2n ** 63n)
const INT64_MAX = 2n ** 63n - 1n
// The least of them as a number, which carries it exactly; the greatest it
// cannot, so a number is within 64 bits when it is below this one negated.
const INT64_FLOOR = -(2 ** 63)

/**
 * The whole number `text` states as its digits, or null when it states none
 * or one past the 64 bits SQLite holds, which a statement refuses to bind.
 */
export function int64(text: string): bigint | null {
  if (!/^-?\d+$/.test(text)) return null
  const value = BigInt(text)
  return value >= INT64_MIN && value <= INT64_MAX ? value : null
}

// A row's value as its column stores it. A JSONL row has no bytes and no
// structure a column could hold, so a BLOB is stated as base64 text and a TEXT
// column given an object or a list keeps it as JSON text. A BIGINT past what
// JSON carries exactly is stated as its digits. Anything else that is not the
// column's type is refused: SQLite would store the number 5 in a TEXT column
// as '5.0'.
export function cell(table: Table, column: Column, value: JsonValue): Cell {
  const refuse = (wants: string): SeedError =>
    new SeedError(`${table.name}.${column.name} wants ${wants}, got ${JSON.stringify(value)}`)
  if (value === null) {
    if (column.required) throw refuse('a value')
    return null
  }
  if (column.type === 'TEXT') {
    if (typeof value === 'string') return value
    if (typeof value === 'object') return JSON.stringify(value)
    throw refuse('text')
  }
  if (column.type === 'BOOLEAN') {
    if (typeof value === 'boolean') return value
    throw refuse('true or false')
  }
  if (column.type === 'BLOB') {
    if (typeof value === 'string' && BASE64.test(value)) return Buffer.from(value, 'base64')
    throw refuse('base64 text')
  }
  if (column.type === 'BIGINT' && typeof value === 'string') {
    const whole = int64(value)
    if (whole === null) throw refuse('a whole number of 64 bits')
    return whole
  }
  if (typeof value !== 'number') throw refuse('a number')
  if (column.type === 'REAL') return value
  if (!Number.isInteger(value)) throw refuse('a whole number')
  if (column.type !== 'BIGINT') return value
  // Bound as a whole number of its own: SQLite keeps a number past 64 bits,
  // and the least of them, as a REAL, which no BIGINT reads back.
  if (value < INT64_FLOOR || value >= -INT64_FLOOR) throw refuse('a whole number of 64 bits')
  return BigInt(value)
}

/**
 * A fixture's rows, each checked and built for its insert, how many of each
 * table they make, and every table a key names, an empty list's too.
 */
export interface SeedPlan {
  inserts: [string, Record<string, Cell>][]
  counts: Record<string, number>
  named: string[]
}

// A table whose rows may sit under a parent's row, and the link that says
// which of their columns the parent's row fills in.
interface Nest {
  child: Table
  link: Link
}

interface Building {
  nests: Map<string, Map<string, Nest>>
  inserts: [string, Record<string, Cell>][]
  counts: Record<string, number>
  named: Set<string>
  // The `seq` each table's next row takes in a load beside the rows it holds.
  next: Map<string, number>
  opts: SeedOptions
}

function nestsOf(tables: readonly Table[]): Map<string, Map<string, Nest>> {
  const out = new Map<string, Map<string, Nest>>()
  for (const child of tables) {
    for (const link of child.links) {
      if (link.name === null) continue
      const under = out.get(link.table) ?? new Map<string, Nest>()
      under.set(link.name, { child, link })
      out.set(link.table, under)
    }
  }
  return out
}

// The `seq` a row takes when it states none: its place in the list that states
// it, or the table's next in a load beside the rows the table holds. A row
// that states its own still takes its turn, so the next row's is not the same.
function seqOf(plan: Building, table: Table, at: number): number {
  const { first } = plan.opts
  if (first === undefined) return at
  const next = plan.next.get(table.name) ?? first(table)
  plan.next.set(table.name, next + 1)
  return next
}

// One row and the rows nested under it, the row first. `at` is its place in
// the list that states it, and `given` holds what the row it sits under states
// for it; a top-level row is given nothing.
function add(
  plan: Building,
  table: Table,
  row: Row,
  at: number,
  given: Record<string, Cell>,
): void {
  const { opts } = plan
  const out: Record<string, Cell> = { ...given }
  const columns = new Map(table.columns.map((c) => [c.name, c]))
  const tenanted = opts.tenantKind !== 'none' && columns.has(TENANT_FIELD)
  if (tenanted && !(TENANT_FIELD in out) && !(TENANT_FIELD in row)) out[TENANT_FIELD] = opts.tenant
  if (opts.sameTenant === true && TENANT_FIELD in row && row[TENANT_FIELD] !== opts.tenant) {
    throw new SeedError(
      `${table.name} row names tenant ${String(row[TENANT_FIELD])}, not ${opts.tenant}`,
    )
  }
  // A table is read back in the order its fixture states, so every listable
  // one carries seq and the seeder stamps it in that order. A row that states
  // its own seq keeps it.
  if (columns.has(SEQ_FIELD)) {
    const seq = seqOf(plan, table, at)
    if (!(SEQ_FIELD in row)) out[SEQ_FIELD] = seq
  }
  const nested: [Nest, string, JsonValue][] = []
  for (const [key, value] of Object.entries(row)) {
    const column = columns.get(key)
    const nest = plan.nests.get(table.name)?.get(key)
    if (column !== undefined) {
      if (key in given) throw new SeedError(`${table.name}.${key} is stated by the row it is under`)
      out[key] = cell(table, column, value)
    } else if (nest !== undefined) nested.push([nest, key, value])
    else throw new SeedError(`${table.name} has no column ${key}`)
  }
  for (const column of table.columns) {
    const left = column.required && column.default === null && !counted(table, column)
    if (left && !(column.name in out)) {
      throw new SeedError(`${table.name} row leaves out ${column.name}`)
    }
  }
  plan.inserts.push([table.name, out])
  plan.counts[table.name] = (plan.counts[table.name] ?? 0) + 1
  for (const [{ child, link }, key, value] of nested) {
    plan.named.add(child.name)
    const under: Record<string, Cell> = {}
    link.from.forEach((from, at) => {
      const to = link.to[at] ?? ''
      if (out[to] === undefined) {
        throw new SeedError(`${table.name} row must state ${to} to hold ${key}`)
      }
      under[from] = out[to]
    })
    const rows = Array.isArray(value) ? value : [value]
    rows.forEach((item, at) => {
      if (!isObject(item)) {
        throw new SeedError(`${table.name}.${key}[${String(at)}] is not an object`)
      }
      add(plan, child, item, at, under)
    })
  }
}

// Every row checked and built before any is written, so a fixture with one
// bad row writes nothing.
export function planFixture(
  tables: readonly Table[],
  fixture: JsonValue,
  opts: SeedOptions,
): SeedPlan {
  if (!isObject(fixture)) throw new SeedError('fixture root must be an object')
  const roots = opts.roots ?? {}
  const plan: Building = {
    nests: nestsOf(tables),
    inserts: [],
    counts: {},
    named: new Set(),
    next: new Map(),
    opts,
  }
  for (const [key, value] of Object.entries(fixture)) {
    const table = rootTable(tables, key, roots)
    plan.named.add(table.name)
    const rows = Array.isArray(value) ? value : [value]
    rows.forEach((row, at) => {
      if (!isObject(row)) throw new SeedError(`fixture ${key}[${String(at)}] is not an object`)
      add(plan, table, row, at, {})
    })
  }
  return { inserts: plan.inserts, counts: plan.counts, named: [...plan.named] }
}

// Rows by table, in name order so the answer that lists them is byte-stable.
export function sortedCounts(counts: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)))
}

// How many rows of each table the plan made.
export function writePlan(db: DatabaseSync, plan: SeedPlan): Record<string, number> {
  for (const [table, row] of plan.inserts) insert(db, table, row)
  return sortedCounts(plan.counts)
}

// The whole seeder: no per-entity code anywhere. A fixture is tables of rows,
// each key of a row a column the schema declares or the name of a link to
// another table, whose rows it then holds; all of it is one transaction.
export function seedFixture(
  db: DatabaseSync,
  fixture: JsonValue,
  opts: SeedOptions,
): Record<string, number> {
  const plan = planFixture(tablesOf(db), fixture, opts)
  return transaction(db, () => writePlan(db, plan))
}
