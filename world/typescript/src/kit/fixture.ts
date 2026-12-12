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

import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FixtureError } from './errors.ts'
import type { JsonValue } from './types.ts'

// A fixture root is a folder holding one folder per service, each with its
// named worlds. A world is a folder of tables, one JSONL file each and one row
// a line: <root>/<service>/<name>/<table>.jsonl. The package ships none.
// Whoever starts a fake names the root (`--fixture-root`,
// `StartOptions.fixtureRoot`), and the value travels on the Runtime from
// there. A fake started with no root has an empty world (`emptyRoot`), for a
// caller that loads its rows over `PUT /_kit/rows` or makes them through the
// vendor's own API.
//
// A request never chooses the root. `/reset` supplies a NAME, that name is
// matched against NAME_RE, and the result is re-checked to be inside the
// service's directory. Only the operator chooses the root those checks are
// applied against.
export const DEFAULT_FIXTURE = 'v1'

export const TABLE_SUFFIX = '.jsonl'

// A world may pin the schema it was written for: this file beside its tables,
// holding the digest the service's README states.
export const SCHEMA_PIN = 'schema.sha256'

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

// A fixture is named, never pathed. notion's /reset took a `fixture` field and
// readFileSync'd it verbatim, so the body of an HTTP request chose which file
// on the host the fake read. The name is matched against one pattern, joined
// under fixtures/<service>/, and the result is re-checked to be inside that
// directory, so neither `..` nor an absolute path can escape.
export function fixturePath(service: string, name: string, root: string): string {
  if (!NAME_RE.test(name) || name.includes('..')) {
    throw new FixtureError(`invalid fixture name: ${JSON.stringify(name)}`)
  }
  const dir = join(root, service)
  const path = resolve(dir, name)
  if (!path.startsWith(`${dir}/`)) {
    throw new FixtureError(`fixture escapes ${dir}: ${JSON.stringify(name)}`)
  }
  return path
}

function tableRows(path: string, label: string): JsonValue[] {
  const rows: JsonValue[] = []
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((line, at) => {
      if (line.trim() === '') return
      try {
        rows.push(JSON.parse(line) as JsonValue)
      } catch (err: unknown) {
        throw new FixtureError(
          `fixture ${label} line ${String(at + 1)} is not JSON: ${String(err)}`,
        )
      }
    })
  return rows
}

// The world as the seeder takes it: each table's rows under the table's name,
// the tables in name order. `schema` is the service's schema.prisma; a world
// that pins another schema's digest is refused whole.
export function loadFixture(
  service: string,
  name: string,
  root: string,
  schema?: string,
): Record<string, JsonValue[]> {
  const path = fixturePath(service, name, root)
  let files: string[]
  try {
    files = readdirSync(path).sort()
  } catch {
    throw new FixtureError(`no fixture ${service}/${name}`)
  }
  if (schema !== undefined && files.includes(SCHEMA_PIN)) {
    const pinned = readFileSync(join(path, SCHEMA_PIN), 'utf8').trim()
    if (pinned !== schemaDigest(schema)) {
      throw new FixtureError(`fixture ${service}/${name} pins another ${service} schema`)
    }
  }
  const tables: Record<string, JsonValue[]> = {}
  for (const file of files) {
    if (!file.endsWith(TABLE_SUFFIX)) continue
    const table = file.slice(0, -TABLE_SUFFIX.length)
    tables[table] = tableRows(join(path, file), `${service}/${name}/${file}`)
  }
  return tables
}

// A world written as `loadFixture` reads it: a file per table, a row a line.
export function writeFixture(
  service: string,
  name: string,
  root: string,
  tables: Record<string, JsonValue>,
): string {
  const path = fixturePath(service, name, root)
  mkdirSync(path, { recursive: true })
  for (const [table, rows] of Object.entries(tables)) {
    const lines = (Array.isArray(rows) ? rows : [rows]).map((row) => `${JSON.stringify(row)}\n`)
    writeFileSync(join(path, `${table}${TABLE_SUFFIX}`), lines.join(''))
  }
  return path
}

// A root of its own holding one world with no tables, so a fake started
// without a root reads its fixture as every other does. The caller removes it.
export function emptyRoot(service: string): string {
  const root = mkdtempSync(join(tmpdir(), 'mirageworld-empty-'))
  mkdirSync(join(root, service, DEFAULT_FIXTURE), { recursive: true })
  return root
}

// One artifact per service: the schema.prisma beside its config. No checked-in
// .sql and no relations.json; `prisma db push` is what creates the tables. A
// service passes its own `import.meta.url`, so its folder can live anywhere.
export function schemaBeside(moduleUrl: string): string {
  return fileURLToPath(new URL('schema.prisma', moduleUrl))
}

// What names a service's data format: a snapshot carries it, a world may pin
// it and the service's README states it. It is the sha256 of the schema's
// models and enums, without comment lines, blank lines and column alignment.
// An edit to those, to where the client is generated or to the variable that
// names the database leaves every snapshot and pinned world loadable. A
// quoted value keeps its spaces: a default of two words is not one of them.
const QUOTED = /("(?:[^"\\]|\\.)*")/

export function schemaDigest(schema: string): string {
  const lines: string[] = []
  let wiring = false
  for (const raw of readFileSync(schema, 'utf8').split('\n')) {
    const line = raw
      .trim()
      .split(QUOTED)
      .map((part, index) => (index % 2 === 1 ? part : part.replace(/\s+/g, ' ')))
      .join('')
    if (line === '' || line.startsWith('//')) continue
    if (/^(generator|datasource) /.test(line)) wiring = true
    if (!wiring) lines.push(line)
    else if (line === '}') wiring = false
  }
  return createHash('sha256').update(lines.join('\n')).digest('hex')
}
