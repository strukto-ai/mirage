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

import { SeedError } from './engine/errors.ts'
import { SCHEMA_PIN, TABLE_SUFFIX, schemaDigest } from './engine/fixture.ts'
import { counted, readSchema } from './engine/schema.ts'
import type { Column, Table } from './engine/schema.ts'
import { SEQ_FIELD, rootTable } from './engine/seed.ts'
import { TENANT_FIELD } from './engine/tenant.ts'
import type { SimConfig } from './engine/config.ts'

// What a service's README.md is written from: its schema, and the names its
// sim gives the tables.
export interface Described {
  config: SimConfig
  seedRoots?: Record<string, string>
}

// A column's type as a Hugging Face dataset card names it. A binary column is
// base64 text in a JSONL row, so the card types it as a string.
const TYPES: Record<string, [string, string]> = {
  TEXT: ['string', 'string'],
  INTEGER: ['int64', 'int64'],
  BIGINT: ['int64', 'int64'],
  REAL: ['float64', 'float64'],
  BOOLEAN: ['bool', 'bool'],
  BLOB: ['binary', 'string'],
}

function typeOf(column: Column): [string, string] {
  const known = TYPES[column.type]
  if (known === undefined) throw new SeedError(`no data type for a ${column.type} column`)
  return known
}

function resolves(sim: Described, tables: readonly Table[], key: string, table: Table): boolean {
  try {
    return rootTable(tables, key, sim.seedRoots ?? {}).name === table.name
  } catch (err: unknown) {
    if (err instanceof SeedError) return false
    throw err
  }
}

// The files a table's rows are read from: the names its sim declares, or the
// table's own name in the plural.
function filesOf(sim: Described, tables: readonly Table[], table: Table): string[] {
  const declared = Object.entries(sim.seedRoots ?? {})
    .filter(([, name]) => name === table.name)
    .map(([key]) => key)
  if (declared.length > 0) return declared
  const base = table.name.charAt(0).toLowerCase() + table.name.slice(1)
  const plural = base.endsWith('y') ? `${base.slice(0, -1)}ies` : `${base}s`
  return [[plural, `${base}s`, base].find((key) => resolves(sim, tables, key, table)) ?? base]
}

function columns(table: Table): Column[] {
  return table.columns.filter((c) => c.name !== TENANT_FIELD)
}

function keyOf(table: Table): string[] {
  return table.key.filter((name) => name !== TENANT_FIELD)
}

// A column's default as a JSONL row would state it: a text in quotes, bytes
// (X'..') as the base64 text a row gives them, anything else as it is.
function defaultOf(column: Column): string {
  const stated = column.default
  if (stated === null) return ''
  const bytes = /^X'([0-9A-Fa-f]*)'$/.exec(stated)
  if (bytes !== null)
    return `\`${JSON.stringify(Buffer.from(bytes[1] ?? '', 'hex').toString('base64'))}\``
  if (!stated.startsWith("'")) return `\`${stated}\``
  return `\`${JSON.stringify(stated.slice(1, -1).replaceAll("''", "'"))}\``
}

function file(table: string): string {
  return `\`${table}${TABLE_SUFFIX}\``
}

// Each column that names a row of another table, with the file and column it
// names.
function links(sim: Described, tables: readonly Table[], table: Table): Map<string, string> {
  const out = new Map<string, string>()
  for (const link of table.links) {
    const parent = tables.find((t) => t.name === link.table)
    if (parent === undefined) throw new SeedError(`${table.name} names no table ${link.table}`)
    const [named] = filesOf(sim, tables, parent)
    link.from.forEach((name, at) => {
      const to = link.to[at]
      if (name !== TENANT_FIELD && to !== undefined && named !== undefined) {
        out.set(name, `${file(named)} \`${to}\``)
      }
    })
  }
  return out
}

// The tables whose rows may sit in a list under this table's row instead of
// in a file of their own.
function nests(sim: Described, tables: readonly Table[], table: Table): string[] {
  const out: string[] = []
  for (const child of tables) {
    for (const link of child.links) {
      if (link.table !== table.name || link.name === null) continue
      const [named] = filesOf(sim, tables, child)
      if (named !== undefined) out.push(`\`${link.name}\` (${file(named)})`)
    }
  }
  return out
}

function noteOf(table: Table, column: Column, linked: Map<string, string>): string {
  if (column.name === SEQ_FIELD) return 'its line number unless stated'
  if (counted(table, column)) return 'numbered when left out'
  return linked.get(column.name) ?? ''
}

function section(sim: Described, tables: readonly Table[], table: Table): string[] {
  const [named, ...others] = filesOf(sim, tables, table)
  const linked = links(sim, tables, table)
  const key = keyOf(table)
  const lines = [`## ${file(named ?? table.name)}`, '']
  const facts = [`Table \`${table.name}\``]
  if (key.length > 0) facts.push(`key ${key.map((name) => `\`${name}\``).join(', ')}`)
  if (others.length > 0) facts.push(`also read from ${others.map(file).join(', ')}`)
  lines.push(`${facts.join('; ')}.`, '')
  lines.push('| Column | Type | Required | Default | Notes |', '| --- | --- | --- | --- | --- |')
  for (const column of columns(table)) {
    const filled = column.name === SEQ_FIELD || counted(table, column)
    const required = column.required && column.default === null && !filled
    const cells = [
      `\`${column.name}\``,
      typeOf(column)[0],
      required ? 'yes' : 'no',
      defaultOf(column),
      noteOf(table, column, linked),
    ]
    lines.push(`| ${cells.join(' | ')} |`)
  }
  const nested = nests(sim, tables, table)
  if (nested.length > 0) lines.push('', `A row may nest ${nested.join(', ')}.`)
  lines.push('')
  return lines
}

function card(sim: Described, tables: readonly Table[]): string[] {
  const configs: string[] = ['configs:']
  const info: string[] = ['dataset_info:']
  for (const table of tables) {
    for (const named of filesOf(sim, tables, table)) {
      configs.push(`  - config_name: ${named}`, `    data_files: ${named}${TABLE_SUFFIX}`)
      info.push(`  - config_name: ${named}`, '    features:')
      for (const column of columns(table)) {
        info.push(`      - name: ${column.name}`, `        dtype: ${typeOf(column)[1]}`)
      }
    }
  }
  return [...configs, ...info]
}

// A service's README.md: its data format, a table a section, and the header a
// world published as a Hugging Face dataset carries.
export function dataReadme(sim: Described): string {
  const { service, tenantKind, schema } = sim.config
  const tables = readSchema(schema)
  const rules = [
    'A row states its columns by name; one it leaves out takes its default.',
    ...(tenantKind === 'none'
      ? []
      : ['No row states `tenant`: it is the account the world is loaded into.']),
    'A column given an object or a list keeps it as JSON text.',
    'A `binary` column takes base64 text.',
    "A child row names its parent by the parent's key column, or sits in a list under its parent's row.",
    'Any other file in the folder is one a row may name, by its path inside the folder.',
  ]
  const lines = [
    `# ${service} sim data`,
    '',
    'Generated by `pnpm run world readme` from `schema.sql`; edit that, not this.',
    '',
    'A world is a folder of JSONL files, one file per table and one row per line:',
    '',
    '```',
    `<world>/<table>${TABLE_SUFFIX}`,
    '```',
    '',
    ...rules.map((rule) => `- ${rule}`),
    '',
    `Schema sha256: \`${schemaDigest(schema)}\`. A world that holds another digest in a`,
    `\`${SCHEMA_PIN}\` file beside its tables is refused.`,
    '',
    '| File | Table | Key |',
    '| --- | --- | --- |',
  ]
  for (const table of tables) {
    const key = keyOf(table)
      .map((name) => `\`${name}\``)
      .join(', ')
    for (const named of filesOf(sim, tables, table)) {
      lines.push(`| ${file(named)} | \`${table.name}\` | ${key} |`)
    }
  }
  lines.push('')
  for (const table of tables) lines.push(...section(sim, tables, table))
  lines.push(
    '## Dataset card',
    '',
    "To publish a world on the Hugging Face Hub, put this at the top of the world's `README.md`,",
    'between `---` lines, and drop the tables it has no file for.',
    '',
    '```yaml',
    ...card(sim, tables),
    '```',
    '',
  )
  return lines.join('\n')
}
