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

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { KitError } from './kit/errors.ts'

const SRC = dirname(fileURLToPath(import.meta.url))
const REGISTRY = join(SRC, 'launcher', 'registry.ts')
const NAME_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/
const KIT_LINE = /^ {2}['a-z0-9-]+: async \(\) => kit\(/

const HEADER = [
  '// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========',
  '// Licensed under the Apache License, Version 2.0 (the "License");',
  '// you may not use this file except in compliance with the License.',
  '// You may obtain a copy of the License at',
  '//',
  '//     http://www.apache.org/licenses/LICENSE-2.0',
  '//',
  '// Unless required by applicable law or agreed to in writing, software',
  '// distributed under the License is distributed on an "AS IS" BASIS,',
  '// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.',
  '// See the License for the specific language governing permissions and',
  '// limitations under the License.',
  '// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========',
].join('\n')

function pascal(name: string): string {
  return name
    .split('-')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('')
}

function configTs(name: string, dir: string): string {
  return `${HEADER}

import { parseConfig, schemaBeside } from '../../kit/index.ts'
import type { PrismaClient } from '../../generated/${dir}/index.js'

export type C = PrismaClient

export const config = parseConfig({
  service: '${name}',
  schema: schemaBeside(import.meta.url),
  tenantKind: 'pk-column',
})
`
}

function fakeTs(dir: string, model: string, camel: string): string {
  return `${HEADER}

import { Prisma, PrismaClient } from '../../generated/${dir}/index.js'
import type { Dmmf, Fake } from '../../kit/index.ts'
import { config } from './config.ts'
import type { C } from './config.ts'
import { ${camel}Routes } from './routes.ts'

export const ${camel}Fake: Fake<C> = {
  config,
  client: PrismaClient,
  dmmf: Prisma.dmmf as unknown as Dmmf,
  seedRoots: { notes: '${model}Note' },
  routes: ${camel}Routes,
}
`
}

function routesTs(model: string, camel: string): string {
  return `${HEADER}

import { all, exec, one, route } from '../../kit/index.ts'
import type { Ctx, JsonValue, KitRoute, Reply } from '../../kit/index.ts'
import type { C } from './config.ts'

interface NoteRow {
  id: string
  title: string
  body: string
}

const NOTE = 'SELECT id, title, body FROM ${model}Note'

function noteJson(row: NoteRow): JsonValue {
  return { id: row.id, title: row.title, body: row.body }
}

function listNotes(ctx: Ctx<C>): Reply {
  const rows = all<NoteRow>(ctx.sql, \`\${NOTE} WHERE tenant = ? ORDER BY seq\`, ctx.tenant)
  return { status: 200, body: { notes: rows.map(noteJson) } }
}

function getNote(ctx: Ctx<C>): Reply {
  const row = one<NoteRow>(
    ctx.sql,
    \`\${NOTE} WHERE tenant = ? AND id = ?\`,
    ctx.tenant,
    ctx.params.id ?? '',
  )
  return row === null
    ? { status: 404, body: { message: 'note not found' } }
    : { status: 200, body: noteJson(row) }
}

function field(sent: JsonValue, name: string): string {
  if (typeof sent !== 'object' || sent === null || Array.isArray(sent)) return ''
  const value = sent[name]
  return typeof value === 'string' ? value : ''
}

function createNote(ctx: Ctx<C>): Reply {
  const sent = ctx.json()
  const note = {
    id: ctx.minter.mint('note'),
    title: field(sent, 'title'),
    body: field(sent, 'body'),
  }
  const next = one<{ n: number }>(
    ctx.sql,
    'SELECT COALESCE(MAX(seq) + 1, 0) AS n FROM ${model}Note WHERE tenant = ?',
    ctx.tenant,
  )
  exec(
    ctx.sql,
    'INSERT INTO ${model}Note (tenant, id, title, body, seq) VALUES (?, ?, ?, ?, ?)',
    ctx.tenant,
    note.id,
    note.title,
    note.body,
    next?.n ?? 0,
  )
  return { status: 201, body: noteJson(note) }
}

export function ${camel}Routes(): KitRoute<C>[] {
  return [
    route('GET', '/notes', listNotes),
    route('GET', '/notes/:id', getNote),
    route('POST', '/notes', createNote, { write: true }),
  ]
}
`
}

function schemaPrisma(dir: string, model: string): string {
  return `generator client {
  provider = "prisma-client-js"
  output   = "../../generated/${dir}"
}

datasource db {
  provider     = "sqlite"
  url          = env("MIRAGE_MOCK_DB_URL")
  relationMode = "prisma"
}

model ${model}Note {
  tenant String
  id     String
  title  String @default("")
  body   String @default("")
  seq    Int

  @@id([tenant, id])
}
`
}

const FIXTURE = `${JSON.stringify({ id: 'note_1', title: 'First note', body: 'Seeded from v1.' })}\n`

function register(name: string, dir: string, camel: string): void {
  const lines = readFileSync(REGISTRY, 'utf8').split('\n')
  let last = -1
  lines.forEach((line, at) => {
    if (KIT_LINE.test(line)) last = at
  })
  if (last === -1) throw new KitError(`no service line found in ${REGISTRY}`)
  const key = name.includes('-') ? `'${name}'` : name
  lines.splice(
    last + 1,
    0,
    `  ${key}: async () => kit((await import('../services/${dir}/fake.ts')).${camel}Fake),`,
  )
  writeFileSync(REGISTRY, lines.join('\n'))
}

// A new service: its folder (config, fake, routes, schema), its line in the
// registry and its first fixture under `fixtureRoot`. What it writes runs as
// written: a notes API with a list, a read and a create, to be replaced route
// by route with the vendor's own.
export function scaffold(name: string, fixtureRoot: string): string[] {
  if (!NAME_RE.test(name)) {
    throw new KitError(
      `invalid service name ${JSON.stringify(name)}: lower-case words joined by hyphens`,
    )
  }
  const dir = name.replaceAll('-', '_')
  const target = join(SRC, 'services', dir)
  if (existsSync(target)) throw new KitError(`${target} already exists`)
  const model = pascal(name)
  const camel = model.charAt(0).toLowerCase() + model.slice(1)
  const fixture = join(resolve(fixtureRoot), name, 'v1', 'notes.jsonl')
  const files: [string, string][] = [
    [join(target, 'config.ts'), configTs(name, dir)],
    [join(target, 'fake.ts'), fakeTs(dir, model, camel)],
    [join(target, 'routes.ts'), routesTs(model, camel)],
    [join(target, 'schema.prisma'), schemaPrisma(dir, model)],
  ]
  if (!existsSync(fixture)) files.push([fixture, FIXTURE])
  for (const [path, text] of files) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  register(name, dir, camel)
  return files.map(([path]) => path)
}
