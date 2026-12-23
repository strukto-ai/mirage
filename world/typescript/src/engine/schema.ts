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

import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

// A service's schema is its schema.sql and nothing beside it. What the engine
// needs to know of the tables (the seeder, a reset, a typed read, the README)
// it asks SQLite, which has parsed that file already.

export interface Column {
  name: string
  // As declared: TEXT, INTEGER, BIGINT, REAL, BOOLEAN or BLOB.
  type: string
  required: boolean
  // The DEFAULT as the schema spells it, or null for none.
  default: string | null
}

// Columns of one table that together name a row of `table` by its `to`
// columns: a FOREIGN KEY. Its CONSTRAINT name is the key a row of `table` may
// hold this table's rows under, in place of each of them stating `from`.
export interface Link {
  name: string | null
  from: string[]
  table: string
  to: string[]
}

export interface Table {
  name: string
  columns: Column[]
  key: string[]
  links: Link[]
}

interface ColumnInfo {
  name: string
  type: string
  notnull: number
  dflt_value: string | null
  pk: number
}

interface LinkInfo {
  id: number
  seq: number
  table: string
  from: string
  // Null where the link names no column: it is to the other table's key.
  to: string | null
}

const TABLES = new WeakMap<DatabaseSync, Table[]>()

/** `name` as SQLite takes an identifier. */
export function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

// SQLite lists a table's foreign keys without the names their constraints
// carry, so those are read from the statement that made the table. A name is
// written bare (letters, digits, `_`, `$` and anything past ASCII) or quoted
// in any of the ways SQLite takes, a doubled quote standing for one.
const NAMED_LINK =
  /CONSTRAINT\s+("(?:[^"]|"")+"|`(?:[^`]|``)+`|\[[^\]]+\]|[\w$\u{80}-\u{10FFFF}]+)\s+FOREIGN\s+KEY\s*\(([^)]*)\)/giu

function bare(name: string): string {
  const written = name.trim()
  const quote = written.charAt(0)
  if (quote === '"' || quote === '`') {
    return written.slice(1, -1).replaceAll(quote + quote, quote)
  }
  return quote === '[' ? written.slice(1, -1) : written
}

// A link's name by the columns it is from. SQLite reads a name in any case,
// so the columns are compared in lower case.
function linkNames(sql: string): Map<string, string> {
  const names = new Map<string, string>()
  for (const [, name, columns] of sql.matchAll(NAMED_LINK)) {
    const from = (columns ?? '').split(',').map((column) => bare(column).toLowerCase())
    names.set(from.join(','), bare(name ?? ''))
  }
  return names
}

function tableOf(db: DatabaseSync, name: string, sql: string): Table {
  const info = db.prepare(`PRAGMA table_info(${quoted(name)})`).all() as unknown as ColumnInfo[]
  const links = new Map<number, Link>()
  const listed = db
    .prepare(`PRAGMA foreign_key_list(${quoted(name)})`)
    .all() as unknown as LinkInfo[]
  // SQLite numbers a table's foreign keys from the last one it declares.
  for (const row of listed.sort((a, b) => b.id - a.id || a.seq - b.seq)) {
    const link = links.get(row.id) ?? { name: null, from: [], table: row.table, to: [] }
    link.from.push(row.from)
    link.to.push(row.to ?? '')
    links.set(row.id, link)
  }
  const names = linkNames(sql)
  for (const link of links.values()) {
    link.name = names.get(link.from.map((column) => column.toLowerCase()).join(',')) ?? null
  }
  return {
    name,
    columns: info.map((c) => ({
      name: c.name,
      type: c.type,
      required: c.notnull !== 0,
      default: c.dflt_value,
    })),
    key: info
      .filter((c) => c.pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((c) => c.name),
    links: [...links.values()],
  }
}

function declared(table: Table, column: string): string {
  const wanted = column.toLowerCase()
  return table.columns.find((c) => c.name.toLowerCase() === wanted)?.name ?? column
}

// SQLite reads a name in any case and reports a link's as its REFERENCES
// spells them, so each is set to the name its table declares. A link that
// names no column is to the other table's key.
function settle(tables: Table[]): void {
  const named = new Map(tables.map((table) => [table.name.toLowerCase(), table]))
  for (const table of tables) {
    for (const link of table.links) {
      const other = named.get(link.table.toLowerCase())
      if (other === undefined) continue
      link.table = other.name
      link.from = link.from.map((column) => declared(table, column))
      link.to = link.to.map((column, at) =>
        column === '' ? (other.key[at] ?? '') : declared(other, column),
      )
    }
  }
}

/** The tables of the database `db` is open on, in the order its schema declares them. */
export function tablesOf(db: DatabaseSync): Table[] {
  const known = TABLES.get(db)
  if (known !== undefined) return known
  const made = db
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY rowid",
    )
    .all() as unknown as { name: string; sql: string }[]
  const tables = made.map(({ name, sql }) => tableOf(db, name, sql))
  settle(tables)
  TABLES.set(db, tables)
  return tables
}

const READ = new Map<string, Table[]>()

/** The tables the schema.sql at `path` declares. */
export function readSchema(path: string): Table[] {
  const known = READ.get(path)
  if (known !== undefined) return known
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(readFileSync(path, 'utf8'))
    const tables = tablesOf(db)
    READ.set(path, tables)
    return tables
  } finally {
    db.close()
  }
}

/** Whether SQLite numbers `column` itself when a row leaves it out. */
export function counted(table: Table, column: Column): boolean {
  const key = table.key.length === 1 && table.key[0] === column.name
  return key && column.type === 'INTEGER' && column.default === null
}
