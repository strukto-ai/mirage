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

import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue, SQLOutputValue, StatementSync } from 'node:sqlite'
import { tablesOf } from './schema.ts'
import type { Column, Table } from './schema.ts'

/**
 * The database at `path`, opened the one way the engine opens any. A schema's
 * FOREIGN KEY states which columns name another table's row, for the reader
 * and the service's README; SQLite is told not to enforce it, so a service
 * keeps or removes a child row as its vendor does.
 *
 * The file is this process's alone and is gone when it stops, so its rollback
 * journal stays in memory and no write waits for the disk. Measured here: a
 * one-row commit costs 269 us with SQLite's defaults and 18 us this way.
 */
export function open(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false })
  db.exec('PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF')
  return db
}

const STATEMENTS = new WeakMap<DatabaseSync, Map<string, StatementSync>>()
const RUNS = new WeakMap<DatabaseSync, number>()

/**
 * How many statements the helpers here have run on `db`, for a selftest that
 * bounds how many queries a lookup costs.
 */
export function statementsRun(db: DatabaseSync): number {
  return RUNS.get(db) ?? 0
}

/** The prepared statement for `sql` on `db`, compiled once per connection. */
export function stmt(db: DatabaseSync, sql: string): StatementSync {
  RUNS.set(db, (RUNS.get(db) ?? 0) + 1)
  let cache = STATEMENTS.get(db)
  if (cache === undefined) {
    cache = new Map()
    STATEMENTS.set(db, cache)
  }
  let made = cache.get(sql)
  if (made === undefined) {
    made = db.prepare(sql)
    cache.set(sql, made)
  }
  return made
}

/** The first row `sql` returns, or null. */
export function one<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T | null {
  return (stmt(db, sql).get(...params) as T | undefined) ?? null
}

/** Every row `sql` returns. */
export function all<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return stmt(db, sql).all(...params) as T[]
}

/** Run a statement that returns no rows, answering how many rows it changed. */
export function exec(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): number {
  return Number(stmt(db, sql).run(...params).changes)
}

// node:sqlite binds an empty Uint8Array as NULL when nothing backs it, as is
// true of one read back from SQLite or cut from an empty ArrayBuffer. A BLOB
// value is therefore written as BYTES with the two parameters `bytes(value)`
// gives, so an empty value stays an empty BLOB and only null is NULL.
export const BYTES = "CASE WHEN ? THEN X'' ELSE ? END"

/** The two parameters BYTES takes for `value`. */
export function bytes(value: Uint8Array | null): [number, Uint8Array | null] {
  return [value !== null && value.length === 0 ? 1 : 0, value]
}

/** A column value as a write takes it: a boolean is stored as 0 or 1. */
export type Cell = SQLInputValue | boolean | undefined

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

// How one column is read back: a TEXT through its bytes, a BIGINT through its
// text, a BOOLEAN from 0 or 1, anything else as SQLite answers it.
type Read = 'text' | 'wide' | 'flag' | 'plain'

interface Reader {
  name: string
  read: Read
}

interface Shape {
  head: string
  columns: Reader[]
}

const SHAPES = new WeakMap<Table, Shape>()

function readOf(column: Column): Read {
  if (column.type === 'TEXT') return 'text'
  if (column.type === 'BIGINT') return 'wide'
  if (column.type === 'BOOLEAN') return 'flag'
  return 'plain'
}

// A cast column's result name. It differs from the column's own name, because
// SQLite resolves a name in ORDER BY to a result alias before the table's
// column: aliasing `CAST(idNum AS TEXT)` as `idNum` sorted snowflakes as text.
function castName(name: string): string {
  return `${name}:read`
}

// The SELECT list for one table, worked out once per connection.
function shapeOf(db: DatabaseSync, name: string): Shape {
  const table = tablesOf(db).find((t) => t.name === name)
  if (table === undefined) throw new Error(`engine sql: no table ${name} in the schema`)
  const known = SHAPES.get(table)
  if (known !== undefined) return known
  const columns = table.columns.map((c) => ({ name: c.name, read: readOf(c) }))
  const list = columns.map(({ name: column, read }) => {
    if (read === 'text') return `CAST(${quoted(column)} AS BLOB) AS ${quoted(castName(column))}`
    if (read === 'wide') return `CAST(${quoted(column)} AS TEXT) AS ${quoted(castName(column))}`
    return quoted(column)
  })
  const shape = { head: `SELECT ${list.join(', ')} FROM ${quoted(name)}`, columns }
  SHAPES.set(table, shape)
  return shape
}

// `ignoreBOM` keeps a leading U+FEFF, which the default decoder strips, so a
// stored string reads back unchanged.
const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })

function readBack(column: Reader, raw: Record<string, SQLOutputValue>): Cell | bigint {
  if (column.read === 'plain') return raw[column.name]
  if (column.read === 'flag') {
    const value = raw[column.name]
    return value === null || value === undefined ? null : value !== 0
  }
  const value = raw[castName(column.name)]
  if (column.read === 'text') return value instanceof Uint8Array ? UTF8.decode(value) : value
  return typeof value === 'string' ? BigInt(value) : value
}

/**
 * The rows of `table` that `where` (the SQL after WHERE, with `?` marks)
 * selects, every column in the schema's order and as its type reads in
 * JavaScript: a BOOLEAN back from 0 or 1 and a BIGINT parsed from its text,
 * since a snowflake passes 2^53. A TEXT is read as its bytes and decoded,
 * because node:sqlite ends a TEXT value at its first NUL. A name in `where`
 * reaches the stored column, never a cast.
 */
export function select<T>(
  db: DatabaseSync,
  table: string,
  where: string,
  ...params: Exclude<Cell, undefined>[]
): T[] {
  const shape = shapeOf(db, table)
  const rows = all<Record<string, SQLOutputValue>>(
    db,
    `${shape.head} WHERE ${where}`,
    ...params.map(bound),
  )
  return rows.map((raw) => {
    const row: Record<string, Cell | bigint> = {}
    for (const column of shape.columns) row[column.name] = readBack(column, raw)
    return row as T
  })
}

/** How many rows of `table` `where` selects. */
export function count(
  db: DatabaseSync,
  table: string,
  where: string,
  ...params: Exclude<Cell, undefined>[]
): number {
  const found = one<{ n: number }>(
    db,
    `SELECT COUNT(*) AS n FROM ${quoted(table)} WHERE ${where}`,
    ...params.map(bound),
  )
  return found?.n ?? 0
}

/** Delete the rows of `table` whose columns equal `where`, answering how many went. */
export function remove(
  db: DatabaseSync,
  table: string,
  where: Readonly<Record<string, Exclude<Cell, undefined>>>,
): number {
  const terms = Object.keys(where).map((name) => `${quoted(name)} = ?`)
  return exec(
    db,
    `DELETE FROM ${quoted(table)} WHERE ${terms.join(' AND ')}`,
    ...Object.values(where).map(bound),
  )
}

/**
 * Run `body` as one transaction on `db`, rolled back when it throws. Inside a
 * transaction already open, `body` is part of that one, which commits or rolls
 * back as a whole.
 */
export function transaction<T>(db: DatabaseSync, body: () => T): T {
  if (db.isTransaction) return body()
  db.exec('BEGIN')
  try {
    const out = body()
    db.exec('COMMIT')
    return out
  } catch (err: unknown) {
    db.exec('ROLLBACK')
    throw err
  }
}

/** Throw unless a write changed a row. */
export function matched(changed: number): void {
  if (changed === 0) throw new Error('engine sql: no row matched the write')
}

/** The first row `select` would answer, or null. */
export function first<T>(
  db: DatabaseSync,
  table: string,
  where: string,
  ...params: Exclude<Cell, undefined>[]
): T | null {
  return select<T>(db, table, `${where} LIMIT 1`, ...params)[0] ?? null
}

// A plain parameter as SQLite takes it.
function bound(value: Exclude<Cell, undefined>): SQLInputValue {
  return typeof value === 'boolean' ? (value ? 1 : 0) : value
}

// The placeholder a value takes (BYTES for bytes) and what it binds.
function placed(value: Exclude<Cell, undefined>): [string, SQLInputValue[]] {
  if (value instanceof Uint8Array) return [BYTES, bytes(value)]
  if (typeof value === 'boolean') return ['?', [value ? 1 : 0]]
  return ['?', [value]]
}

/**
 * Insert `row` into `table`, a column per key, answering its rowid. A key left
 * undefined takes the schema's default.
 */
export function insert(
  db: DatabaseSync,
  table: string,
  row: Readonly<Record<string, Cell>>,
): number {
  const columns: string[] = []
  const marks: string[] = []
  const params: SQLInputValue[] = []
  for (const [name, value] of Object.entries(row)) {
    if (value === undefined) continue
    const [mark, bound] = placed(value)
    columns.push(quoted(name))
    marks.push(mark)
    params.push(...bound)
  }
  const values =
    columns.length === 0 ? 'DEFAULT VALUES' : `(${columns.join(', ')}) VALUES (${marks.join(', ')})`
  const done = stmt(db, `INSERT INTO ${quoted(table)} ${values}`).run(...params)
  return Number(done.lastInsertRowid)
}

/** Insert `row` into `table` and read it back whole, defaults filled in. */
export function create<T>(db: DatabaseSync, table: string, row: Readonly<Record<string, Cell>>): T {
  const rowid = insert(db, table, row)
  const made = first<T>(db, table, 'rowid = ?', rowid)
  if (made === null) throw new Error(`engine sql: a ${table} row vanished as it was written`)
  return made
}

/**
 * Set the columns `set` names on the rows of `table` whose columns equal
 * `where`, answering how many rows changed. A key left undefined is left
 * alone.
 */
export function update(
  db: DatabaseSync,
  table: string,
  set: Readonly<Record<string, Cell>>,
  where: Readonly<Record<string, Exclude<Cell, undefined>>>,
): number {
  const sets: string[] = []
  const params: SQLInputValue[] = []
  for (const [name, value] of Object.entries(set)) {
    if (value === undefined) continue
    const [mark, bound] = placed(value)
    sets.push(`${quoted(name)} = ${mark}`)
    params.push(...bound)
  }
  const terms: string[] = []
  for (const [name, value] of Object.entries(where)) {
    const [mark, bound] = placed(value)
    terms.push(`${quoted(name)} = ${mark}`)
    params.push(...bound)
  }
  // With nothing to set, a no-op assignment still counts the rows matched.
  if (sets.length === 0) {
    const first = quoted(Object.keys(where)[0] ?? 'tenant')
    sets.push(`${first} = ${first}`)
  }
  return exec(
    db,
    `UPDATE ${quoted(table)} SET ${sets.join(', ')} WHERE ${terms.join(' AND ')}`,
    ...params,
  )
}
