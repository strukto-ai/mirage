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
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FixtureError, SeedError } from './errors.ts'
import { checkName } from './tenant.ts'
import type { AccountData, JsonValue, World } from './types.ts'

// A world is a folder. Its top-level JSONL files are its tables, one row a
// line: <world>/<table>.jsonl. Every other file in it is one a row may name by
// its path inside the folder (a repository's tree, a file's bytes, a mail
// manifest), and the sim reads it while the engine writes the rows.
//
// A world reaches a run one of two ways. A caller carries it in the /reset
// body (`worldOf`), which needs nothing on this server's disk. Or an operator
// starts the sim on a fixture root, a folder holding one folder per service
// with its named worlds, <root>/<service>/<name>/, and a /reset names one.
// The package ships none. A sim started with no root has an empty world
// (`emptyRoot`).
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
// on the host the sim read. The name is matched against one pattern, joined
// under fixtures/<service>/, and the result is re-checked to be inside that
// directory, so neither `..` nor an absolute path can escape.
export function checkFixtureName(name: string): string {
  if (!NAME_RE.test(name) || name.includes('..')) {
    throw new FixtureError(`invalid fixture name: ${JSON.stringify(name)}`)
  }
  return name
}

export function fixturePath(service: string, name: string, root: string): string {
  checkFixtureName(name)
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
// the tables in name order. `schema` is the service's schema.sql; a world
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
    const pinned = readFileSync(join(path, SCHEMA_PIN), 'utf8')
    checkPin(service, `fixture ${service}/${name}`, pinned, schema)
  }
  const tables: Record<string, JsonValue[]> = {}
  for (const file of files) {
    if (!file.endsWith(TABLE_SUFFIX)) continue
    const table = file.slice(0, -TABLE_SUFFIX.length)
    tables[table] = tableRows(join(path, file), `${service}/${name}/${file}`)
  }
  return tables
}

// A world that pins a schema's digest is refused whole unless it is this
// service's: `pinned` is what its `schema.sha256` holds, undefined for none.
export function checkPin(
  service: string,
  label: string,
  pinned: string | undefined,
  schema: string,
): void {
  if (pinned !== undefined && pinned.trim() !== schemaDigest(schema)) {
    throw new FixtureError(`${label} pins another ${service} schema`)
  }
}

// Every file a world's folder holds beside its tables, by its path inside the
// folder, each folder's entries in name order. A folder a link names is read
// as if it sat there, so a corpus keeps one copy of a tree several worlds
// name; a link back into a folder being read is refused.
export function filesIn(dir: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>()
  const walk = (folder: string, prefix: string, above: string[]): void => {
    const real = realpathSync(folder)
    if (above.includes(real)) throw new FixtureError(`${folder} links back into ${real}`)
    for (const name of readdirSync(folder).sort()) {
      const path = join(folder, name)
      const inside = prefix === '' ? name : `${prefix}/${name}`
      if (statSync(path).isDirectory()) walk(path, inside, [...above, real])
      else if (prefix !== '' || !name.endsWith(TABLE_SUFFIX)) files.set(inside, readFileSync(path))
    }
  }
  walk(dir, '', [])
  return files
}

// One path before another as reading their folders in name order meets them:
// `a/b` before `a.txt`, since the folder `a` sorts before the name `a.txt`.
function bySegments(a: string, b: string): number {
  const x = a.split('/')
  const y = b.split('/')
  for (let at = 0; at < Math.min(x.length, y.length); at++) {
    const [p, q] = [x[at] ?? '', y[at] ?? '']
    if (p !== q) return p < q ? -1 : 1
  }
  return x.length - y.length
}

/**
 * The files under the folder `dir` of a world, by their paths relative to it,
 * each folder's entries in name order. A caller takes the bytes from here
 * rather than joining `dir` to a path again, so a `dir` written with a
 * trailing slash names the same files. A world with no file there is refused,
 * so a row naming a folder that is not in its world fails the seed rather
 * than loading nothing.
 */
export function filesUnder(files: ReadonlyMap<string, Buffer>, dir: string): Map<string, Buffer> {
  const prefix = `${dir.replace(/\/+$/, '')}/`
  const under = [...files]
    .filter(([path]) => path.startsWith(prefix))
    .map(([path, bytes]): [string, Buffer] => [path.slice(prefix.length), bytes])
    .sort(([a], [b]) => bySegments(a, b))
  if (under.length === 0) throw new SeedError(`the world has no folder ${dir}`)
  return new Map(under)
}

function isObject(v: JsonValue | undefined): v is Record<string, JsonValue> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/

// A path inside a world: relative, and no part of it empty, `.` or `..`.
function insideWorld(path: string): boolean {
  return path
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..' && !/[\\\0]/.test(part))
}

/**
 * A world as a request carries it: `{"tables": {"<table>": [rows]}, "files":
 * {"<path>": "<base64>"}}`, where `files`, the files beside the tables by
 * their path inside the world, may be left out. Its digest is the document's,
 * so the same world sent again finds the seeded copy the first one left.
 */
export function worldOf(raw: JsonValue | undefined): World {
  if (!isObject(raw)) throw new FixtureError('a world must be a JSON object')
  const digest = createHash('sha256').update(JSON.stringify(raw)).digest('hex')
  if (!Object.hasOwn(raw, 'accounts')) return { ...accountData(raw), digest }
  if (
    Object.keys(raw).length !== 1 ||
    !isObject(raw.accounts) ||
    !Object.keys(raw.accounts).length
  ) {
    throw new FixtureError('a world with accounts needs a nonempty account map and no other fields')
  }
  const accounts = new Map<string, AccountData>()
  for (const [name, data] of Object.entries(raw.accounts)) {
    if (!isObject(data)) throw new FixtureError(`account ${name} must be a JSON object`)
    accounts.set(checkName('account', name), accountData(data))
  }
  return { accounts, tables: {}, files: new Map(), digest }
}

function accountData(raw: Record<string, JsonValue>): AccountData {
  const unknown = Object.keys(raw).filter((key) => key !== 'tables' && key !== 'files')
  if (unknown.length > 0) {
    throw new FixtureError(`a world has tables and files, not ${unknown.sort().join(', ')}`)
  }
  if (!isObject(raw.tables)) throw new FixtureError('a world tables must be a JSON object')
  // From entries rather than by assignment, so a table named `__proto__`
  // reaches the seed as a table it does not know instead of vanishing.
  const listed = Object.entries(raw.tables)
  for (const [table, rows] of listed) {
    if (!Array.isArray(rows)) throw new FixtureError(`a world table ${table} must be a list`)
  }
  const tables = Object.fromEntries(listed) as Record<string, JsonValue[]>
  const given = raw.files ?? {}
  if (!isObject(given)) throw new FixtureError('a world files must be a JSON object')
  const files = new Map<string, Buffer>()
  for (const [path, text] of Object.entries(given)) {
    if (!insideWorld(path)) throw new FixtureError(`a world file path ${JSON.stringify(path)}`)
    if (typeof text !== 'string' || text.length % 4 !== 0 || !BASE64_RE.test(text)) {
      throw new FixtureError(`a world file ${path} must be base64`)
    }
    files.set(path, Buffer.from(text, 'base64'))
  }
  return { tables, files }
}

// The document `worldOf` takes, for a world kept to be carried again.
export function documentOf(world: World): JsonValue {
  if (world.accounts === undefined) return accountDocument(world)
  return {
    accounts: Object.fromEntries(
      [...world.accounts].map(([name, data]) => [name, accountDocument(data)]),
    ),
  }
}

function accountDocument(world: AccountData): JsonValue {
  const files = [...world.files].map(([path, bytes]) => [path, bytes.toString('base64')])
  return { tables: world.tables, files: Object.fromEntries(files) as Record<string, JsonValue> }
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

// A root of its own holding one world with no tables, so a sim started
// without a root reads its fixture as every other does. The caller removes it.
export function emptyRoot(service: string): string {
  const root = mkdtempSync(join(tmpdir(), 'simworld-empty-'))
  mkdirSync(join(root, service, DEFAULT_FIXTURE), { recursive: true })
  return root
}

// One artifact per service: the schema.sql beside its config, the SQL that
// makes its tables. A service passes its own `import.meta.url`, so its folder
// can live anywhere.
export function schemaBeside(moduleUrl: string): string {
  return fileURLToPath(new URL('schema.sql', moduleUrl))
}

// What names a service's data format: a snapshot carries it, a world may pin
// it and the service's README states it. It is the sha256 of the schema's
// statements, with each run of comments and spacing between them read as one
// space, so an edit to those leaves every snapshot and pinned world loadable.
// A quoted name or value is kept as written, over several lines too: a
// default of two words is not one of them.
const PIECE = /('(?:[^']|'')*'|"(?:[^"]|"")*")|(?:\s|--[^\n]*)+/g

export function schemaDigest(schema: string): string {
  const statements = readFileSync(schema, 'utf8')
    .replace(PIECE, (piece: string, quoted?: string) => (quoted === undefined ? ' ' : piece))
    .trim()
  return createHash('sha256').update(statements).digest('hex')
}
