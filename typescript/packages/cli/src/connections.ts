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

import { readFile as readText } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import type { Command } from 'commander'
import { compareCodePoints } from '@struktoai/mirage-core/utils/sort'
import { type DaemonClient, makeClient } from './client.ts'
import {
  emit,
  errorOf,
  fail,
  formatTable,
  handleResponse,
  ID_HELP,
  outputOf,
  show,
  type Output,
} from './output.ts'

/** One kind of saved resource: its command, route and noun. */
interface Kind {
  name: string
  route: string
  noun: string
}

const KINDS: readonly Kind[] = [
  { name: 'connection', route: '/v1/connections', noun: 'connection' },
  { name: 'vfs', route: '/v1/vfs', noun: 'VFS' },
  { name: 'tool', route: '/v1/tools', noun: 'tool' },
  { name: 'machine', route: '/v1/machines', noun: 'machine' },
]

const NO_ARGV_SECRET = (key: string): string =>
  `a secret never comes from the command line: use --secret ${key} to read stdin, or --secret ${key}=@FILE`

type SecretSource = string | Record<string, string> | null

type Spec = {
  name: string
  type: string
  secret?: boolean
  required?: boolean
  group?: string
  default?: unknown
}[]

/** An entry as the flags and file build it, before it is sent. */
interface Draft {
  name?: string
  type?: string
  fields: Record<string, unknown>
  secrets: [string, SecretSource][]
  plain: Set<string>
}

const emptyDraft = (): Draft => ({ fields: {}, secrets: [], plain: new Set() })

/** A `--set key=value`: JSON when the value starts with `{` or `[`, else the string. */
export function setValue(word: string): [string, unknown] {
  const at = word.indexOf('=')
  if (at <= 0) fail(`--set ${word}: a field is key=value`, 2)
  const key = word.slice(0, at)
  const raw = word.slice(at + 1)
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      return [key, JSON.parse(raw) as unknown]
    } catch {
      fail(`--set ${key} is not valid JSON`, 2)
    }
  }
  return [key, raw]
}

/** Parse a field and a reference, file path or stdin request. */
export function secretSource(word: string): [string, SecretSource] {
  const at = word.indexOf('=')
  const key = at < 0 ? word : word.slice(0, at)
  if (key === '') fail('--secret: name a field', 2)
  if (at < 0) return [key, null]
  const raw = word.slice(at + 1)
  if (raw.startsWith('@') && raw.length > 1) return [key, raw.slice(1)]
  if (/^env:\/\/[A-Za-z_][A-Za-z0-9_]*$/.test(raw)) {
    return [key, { from: 'env', key: raw.slice('env://'.length) }]
  }
  if (raw.startsWith('op://')) {
    const parts = raw.slice('op://'.length).split('/')
    const field = parts.at(-1)
    if (field && parts.length >= 3 && parts.every((p) => p.trim() !== '')) {
      return [key, { from: '1password', ref: raw, key: field }]
    }
  }
  if (raw.startsWith('aws-sm://')) {
    const [ref, field, extra] = raw.slice('aws-sm://'.length).split('#')
    if (ref?.trim() && field?.trim() && extra === undefined) {
      return [key, { from: 'aws-sm', ref, key: field }]
    }
  }
  fail(NO_ARGV_SECRET(key), 2)
}

/** A secret as read: without the one line ending a file or a pipe puts after it. */
export function oneLine(text: string): string {
  if (text.endsWith('\r\n')) return text.slice(0, -2)
  return text.endsWith('\n') ? text.slice(0, -1) : text
}

/** A file's text, or stdin's for `-`, read as api and vfs read it. */
async function readFile(path: string): Promise<string> {
  if (path === '-' && process.stdin.isTTY) fail('pipe input to read from -', 2)
  try {
    if (path === '-') return (await buffer(process.stdin)).toString('utf8')
    return await readText(path, 'utf8')
  } catch (err) {
    fail(`cannot read ${path}: ${String(err)}`, 2)
  }
}

function label(key: string, name: string): string {
  return `${key.slice(0, 1).toUpperCase()}${key.slice(1)} for ${name}`
}

/** A line typed at the terminal; hidden, it echoes nothing. */
async function prompt(text: string, hidden: boolean): Promise<string> {
  let muted = false
  const output = new Writable({
    write(chunk: Buffer, _enc, done) {
      if (!muted) process.stderr.write(chunk)
      done()
    },
  })
  const rl = createInterface({ input: process.stdin, output, terminal: true })
  try {
    return await new Promise<string>((resolve) => {
      rl.question(`${text}: `, resolve)
      muted = hidden
    })
  } finally {
    rl.close()
    if (hidden) process.stderr.write('\n')
  }
}

/** Lines of stdin, read once when the first secret needs one. */
class StdinLines {
  private lines: string[] | null = null

  async next(key: string): Promise<string> {
    if (this.lines === null) {
      const text = await readFile('-')
      this.lines = text === '' ? [] : text.split('\n')
      if (this.lines.at(-1) === '') this.lines.pop()
    }
    const line = this.lines.shift()
    if (line === undefined) fail(`no value on stdin for --secret ${key}`, 2)
    return oneLine(line + '\n')
  }
}

/** Pass a reference through to the daemon or read one sealed value. */
async function readSecret(
  key: string,
  source: SecretSource,
  name: string,
  stdin: StdinLines,
  interactive: boolean,
): Promise<string | Record<string, string>> {
  if (typeof source === 'string') return oneLine(await readFile(source))
  if (source !== null) return source
  if (process.stdin.isTTY) {
    if (!interactive)
      fail(`--secret ${key} needs a reference, @FILE, piped stdin or --interactive`, 2)
    return prompt(label(key, name), true)
  }
  return stdin.next(key)
}

/**
 * An entry from a YAML or JSON file: `name`, `type`, `fields` (or `config`, as
 * `get -o yaml` writes it) and `secrets` (or `sealed`, as `get -o yaml` writes
 * it), the sealed fields to read. An update passes `readSealed` false: it keeps
 * the sealed fields it is not given.
 */
async function loadDraft(path: string, readSealed = true): Promise<Draft> {
  const { parse } = await import('yaml')
  const raw = await readFile(path)
  let data: unknown
  try {
    data = parse(raw) as unknown
  } catch {
    fail(`${path} is not YAML or JSON`, 2)
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    fail(`${path} must hold a mapping`, 2)
  }
  const d = data as Record<string, unknown>
  const fields = d.fields ?? d.config ?? {}
  const secrets = d.secrets ?? (readSealed ? (d.sealed ?? []) : [])
  if (typeof fields !== 'object' || Array.isArray(fields)) {
    fail(`${path}: fields must be a mapping`, 2)
  }
  if (!Array.isArray(secrets) || !secrets.every((s) => typeof s === 'string')) {
    fail(`${path}: secrets must be a list of field names`, 2)
  }
  for (const key of ['name', 'type']) {
    if (d[key] !== undefined && typeof d[key] !== 'string')
      fail(`${path}: ${key} must be a string`, 2)
  }
  return {
    ...(typeof d.name === 'string' ? { name: d.name } : {}),
    ...(typeof d.type === 'string' ? { type: d.type } : {}),
    fields: { ...(fields as Record<string, unknown>) },
    secrets: secrets.map((s) => [s, null]),
    plain: new Set(),
  }
}

/** The flags applied over a draft: `--set` then `--unset`, with `--secret` read when sent; a `--secret` replaces the read a file names for the same field. */
function applyFlags(draft: Draft, sets: string[], secrets: string[], unsets: string[]): Draft {
  for (const word of sets) {
    const [key, value] = setValue(word)
    draft.fields[key] = value
    draft.plain.add(key)
  }
  for (const key of unsets) {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete draft.fields[key]
    draft.plain.delete(key)
  }
  const given = secrets.map(secretSource)
  const named = new Set(given.map(([key]) => key))
  draft.secrets = [...draft.secrets.filter(([key]) => !named.has(key)), ...given]
  return draft
}

function isPointer(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((k) => k === 'from' || k === 'ref' || k === 'key')
  )
}

/** Check secret flags before reading any value and type connection fields. */
function prepareFields(kind: Kind, draft: Draft, spec: Spec): void {
  const secret = new Set(spec.filter((f) => f.secret === true).map((f) => f.name))
  for (const key of [...draft.plain].sort(compareCodePoints)) {
    if (secret.has(key) && (kind.name === 'connection' || !isPointer(draft.fields[key]))) {
      fail(NO_ARGV_SECRET(key), 2)
    }
  }
  for (const [key, source] of draft.secrets) {
    if (kind.name === 'connection' && !secret.has(key)) {
      fail('--secret requires a sealed field', 2)
    }
    if (source !== null && typeof source === 'object' && kind.name !== 'connection') {
      fail('--secret references require a connection', 2)
    }
  }
  if (kind.name === 'connection') {
    for (const field of spec) {
      const value = draft.fields[field.name]
      if (draft.plain.has(field.name) && typeof value === 'string') {
        draft.fields[field.name] = typedAnswer(field, value)
      }
    }
  }
}

/** The required fields not given, a block's only when the block is used, as the server checks them. */
export function missingRequired(spec: Spec, given: ReadonlySet<string>): string[] {
  return spec
    .filter((f) => {
      const used =
        f.group === undefined || spec.some((g) => g.group === f.group && given.has(g.name))
      return f.required === true && used && !given.has(f.name)
    })
    .map((f) => f.name)
}

async function typeFields(client: DaemonClient, kind: Kind, type: string): Promise<Spec> {
  const types = (await handleResponse(
    await client.request('GET', `${kind.route}/types`),
  )) as Record<string, Spec>
  const spec = types[type]
  if (spec === undefined) fail(`type must be a ${kind.name}: ${Object.keys(types).join(', ')}`, 2)
  return spec
}

/**
 * The fields an entry takes exactly one of, by `kind/type`: a field, or a
 * block by its group. No one of them is required, so the field spec alone
 * would prompt for none. gh authenticates with a token or as an App; an mcp
 * tool names its server by URL or by command.
 */
const ONE_OF: Readonly<Record<string, readonly string[]>> = {
  'tool/gh': ['token', 'app'],
  'tool/mcp': ['url', 'command'],
  'connection/github': ['token', 'app'],
}

/**
 * The credentials an entry takes at most one of: asked at a terminal, where
 * an empty answer is none, and never required. A github mount with neither
 * reads a public repository.
 */
const AT_MOST_ONE_CREDENTIAL: Readonly<Record<string, readonly string[]>> = {
  'vfs/github': ['token', 'app'],
}

// A PEM key spans lines, which a prompt cannot take, so its prompt also
// reads `@PATH`.
const FILE_PROMPTS = new Set(['app.private_key'])

/** Whether a credential, a field or a block's group, is given. */
function credentialGiven(credential: string, given: ReadonlySet<string>): boolean {
  return given.has(credential) || [...given].some((key) => key.startsWith(`${credential}.`))
}

/** Convert text for a numeric field, leaving IDs typed as strings intact. */
function typedAnswer(field: Spec[number] | undefined, answer: string): unknown {
  if (field?.type !== 'number') return answer
  const n = Number(answer)
  return answer.trim() === '' || !Number.isFinite(n) ? answer : n
}

/**
 * Read the sealed values, then the required fields still missing: prompted
 * for in interactive mode, else refused, all named at once. An entry that takes one
 * of several credentials and names none is asked which one first.
 */
async function fill(
  draft: Draft,
  name: string,
  spec: Spec,
  interactive: boolean,
  credentials: readonly string[] = [],
  optional = false,
): Promise<void> {
  const stdin = new StdinLines()
  for (const [key, source] of draft.secrets)
    draft.fields[key] = await readSecret(key, source, name, stdin, interactive)
  const given = new Set(
    Object.entries(draft.fields)
      .filter(([, v]) => v !== null && v !== undefined && v !== '')
      .map(([k]) => k),
  )
  const unchosen = credentials.length > 0 && !credentials.some((c) => credentialGiven(c, given))
  const missing = missingRequired(spec, given)
  const canPrompt = interactive && process.stdin.isTTY
  const ask = unchosen && (!optional || canPrompt)
  if (!ask && missing.length === 0) return
  if (!canPrompt) {
    const named = ask ? [credentials.join(' or '), ...missing] : missing
    fail(`missing required fields: ${named.join(', ')}`, 2)
  }
  if (ask) {
    const choices = optional ? [...credentials, ''] : credentials
    const none = optional ? ' (empty for none)' : ''
    let choice: string
    do {
      choice = (await prompt(`Choose ${credentials.join(' or ')} for ${name}${none}`, false)).trim()
    } while (!choices.includes(choice))
    const block = spec.filter((f) => f.group === choice && f.required === true)
    if (choice !== '') {
      missing.unshift(...(block.length > 0 ? block.map((f) => f.name) : [choice]))
    }
  }
  for (const key of missing) {
    const field = spec.find((f) => f.name === key)
    const hint = FILE_PROMPTS.has(key) ? ' (@PATH reads it from a file)' : ''
    const answer = await prompt(`${label(key, name)}${hint}`, field?.secret === true)
    draft.fields[key] =
      FILE_PROMPTS.has(key) && answer.startsWith('@') && answer.length > 1
        ? oneLine(await readFile(answer.slice(1)))
        : typedAnswer(field, answer)
  }
}

const text = (value: unknown): string => (typeof value === 'string' ? value : JSON.stringify(value))

function formatEntry(entry: {
  name: string
  type: string
  config?: Record<string, unknown>
  sealed?: string[]
  credential_sources?: Record<string, string>
  workspaces?: string[]
}): string {
  return [
    `name: ${entry.name}`,
    `type: ${entry.type}`,
    ...Object.entries(entry.config ?? {}).map(([k, v]) => `${k}: ${text(v)}`),
    ...(entry.workspaces ? [`workspaces: ${entry.workspaces.join(', ') || '(none)'}`] : []),
    ...(entry.sealed ?? []).map((k) => `${k}: (${entry.credential_sources?.[k] ?? 'sealed'})`),
  ].join('\n')
}

interface Listing {
  items: { name: string; type: string; used_by?: number }[]
}

function formatEntries(listing: Listing, kind: string): string {
  const headers = ['NAME', 'TYPE']
  if (kind === 'connection') headers.push('USED BY')
  const rows = listing.items.map((entry) => {
    const row = [entry.name, entry.type]
    if (kind === 'connection') row.push(String(entry.used_by))
    return row
  })
  return formatTable(headers, rows)
}

function formatFields(spec: Spec): string {
  return formatTable(
    ['FIELD', 'TYPE', 'REQUIRED', 'SECRET', 'DEFAULT'],
    spec.map((f) => [
      f.name,
      f.type,
      f.required === true ? (f.group === undefined ? 'yes' : `if ${f.group}`) : '',
      f.secret === true ? 'yes' : '',
      f.default !== undefined ? text(f.default) : '',
    ]),
  )
}

function formatTypes(types: Record<string, Spec>, kind: string): string {
  return formatTable(
    ['TYPE', 'REQUIRED', 'SECRET'],
    Object.entries(types).map(([name, spec]) => [
      name,
      ONE_OF[`${kind}/${name}`]?.join(' or ') ??
        spec
          .filter((f) => f.required === true)
          .map((f) => f.name)
          .join(', '),
      spec
        .filter((f) => f.secret === true)
        .map((f) => f.name)
        .join(', '),
    ]),
  )
}

const collect = (value: string, previous: string[]): string[] => [...previous, value]

interface EditOptions {
  set: string[]
  secret: string[]
  unset: string[]
  file?: string
  interactive?: boolean
}

function editOptions(cmd: Command, connection: boolean): Command {
  if (connection)
    cmd.option('--interactive', 'Allow terminal prompts for missing fields and secrets.')
  return cmd
    .option('--set <key=value>', 'A field; a value starting with { or [ is JSON.', collect, [])
    .option(
      '--secret <key>',
      connection
        ? 'KEY=env://VAR, KEY=op://vault/item/field, KEY=aws-sm://name#field, KEY=@FILE, or KEY for stdin.'
        : 'A sealed field: prompted for, read from stdin, or KEY=@FILE.',
      collect,
      [],
    )
    .option('--unset <key>', 'Remove a field.', collect, [])
    .option('-f, --file <file>', 'The entry as YAML or JSON; - for stdin.')
}

/** The commands of one kind of saved resource, one per route. */
function registerKindCommands(program: Command, kind: Kind): void {
  const group = program
    .command(kind.name)
    .description(
      kind.name === 'connection'
        ? 'Manage credentials shared by workspace mounts and tools.'
        : `Manage saved ${kind.noun} configurations.`,
    )
  const entryPath = (name: string): string => `${kind.route}/${encodeURIComponent(name)}`

  group
    .command('types')
    .description("List supported types or inspect one type's fields.")
    .argument('[type]', "One type's fields.")
    .action(async (type: string | undefined) => {
      const c = makeClient()
      await c.ensureRunning({ allowSpawn: false })
      if (type === undefined) {
        const types = await handleResponse(await c.request('GET', `${kind.route}/types`))
        emit(types, (t) => formatTypes(t as Record<string, Spec>, kind.name))
        return
      }
      emit(await typeFields(c, kind, type), formatFields as (o: unknown) => string)
    })

  group
    .command('list')
    .description('List saved entries by name.')
    .option('--type <type>', 'Only TYPE.')
    .option('-q, --query <text>', 'Name has.')
    .action(async (opts: { type?: string; query?: string }) => {
      const params = new URLSearchParams()
      if (opts.type !== undefined && opts.type !== '') params.set('type', opts.type)
      if (opts.query !== undefined && opts.query !== '') params.set('q', opts.query)
      const query = params.size > 0 ? `?${params.toString()}` : ''
      const c = makeClient()
      await c.ensureRunning({ allowSpawn: false })
      emit(await handleResponse(await c.request('GET', `${kind.route}${query}`)), (data) =>
        formatEntries(data as Listing, kind.name),
      )
    })

  group
    .command('get')
    .description('Show an entry with secret values hidden.')
    .argument('<id>', ID_HELP)
    .option('-o, --output <format>', 'yaml: a file create -f and update -f read.', outputOf)
    .action(async (name: string, opts: { output?: Output }) => {
      const c = makeClient()
      await c.ensureRunning({ allowSpawn: false })
      await show(
        await handleResponse(await c.request('GET', entryPath(name))),
        opts.output,
        formatEntry as (o: unknown) => string,
      )
    })

  const connection = kind.name === 'connection'
  editOptions(
    group
      .command('create')
      .description('Save a new entry.')
      .argument('[name]', "The entry's name.")
      .option('--type <type>', 'Its type.'),
    connection,
  ).action(async (name: string | undefined, opts: EditOptions & { type?: string }) => {
    let draft = opts.file !== undefined ? await loadDraft(opts.file) : emptyDraft()
    draft = applyFlags(draft, opts.set, opts.secret, opts.unset)
    const entry = name ?? draft.name
    const type = opts.type ?? draft.type
    if (entry === undefined || entry === '')
      fail(`name the entry: mirage ${kind.name} create NAME`, 2)
    if (type === undefined || type === '') fail('give its type with --type', 2)
    const c = makeClient()
    await c.ensureRunning({ allowSpawn: true })
    const spec = await typeFields(c, kind, type)
    prepareFields(kind, draft, spec)
    const key = `${kind.name}/${type}`
    const optional = AT_MOST_ONE_CREDENTIAL[key]
    await fill(
      draft,
      entry,
      spec,
      opts.interactive === true || !connection,
      ONE_OF[key] ?? optional,
      optional !== undefined,
    )
    const r = await c.request('POST', kind.route, {
      body: JSON.stringify({ name: entry, type, fields: draft.fields }),
    })
    emit(await handleResponse(r), (e) => `Saved ${kind.noun} ${(e as { name: string }).name}.`)
  })

  editOptions(
    group
      .command('update')
      .description(
        kind.name === 'connection'
          ? 'Rotate credentials with --secret. Public settings stay fixed.'
          : 'Change an entry. Plain fields not named keep their values, as do sealed ones; --unset removes either.',
      )
      .argument('<id>', ID_HELP),
    connection,
  ).action(async (name: string, opts: EditOptions) => {
    const c = makeClient()
    await c.ensureRunning({ allowSpawn: false })
    const current = (await handleResponse(await c.request('GET', entryPath(name)))) as {
      type: string
      config?: Record<string, unknown>
      sealed?: string[]
    }
    let draft = opts.file !== undefined ? await loadDraft(opts.file, false) : emptyDraft()
    draft.fields = { ...(current.config ?? {}), ...draft.fields }
    const sealed = new Set(current.sealed ?? [])
    draft = applyFlags(draft, opts.set, opts.secret, opts.unset)
    for (const key of opts.unset) if (sealed.has(key)) draft.fields[key] = null
    const spec = await typeFields(c, kind, current.type)
    prepareFields(kind, draft, spec)
    const stdin = new StdinLines()
    for (const [key, source] of draft.secrets)
      draft.fields[key] = await readSecret(
        key,
        source,
        name,
        stdin,
        opts.interactive === true || !connection,
      )
    const r = await c.request('PUT', entryPath(name), {
      body: JSON.stringify({ fields: draft.fields }),
    })
    emit(await handleResponse(r), (e) => `Updated ${kind.noun} ${(e as { name: string }).name}.`)
  })

  group
    .command('delete')
    .description('Permanently delete an entry and its credentials.')
    .argument('<id>', ID_HELP)
    .option('--force', 'Delete it even while a workspace uses it.')
    .action(async (name: string, opts: { force?: boolean }) => {
      const c = makeClient()
      await c.ensureRunning({ allowSpawn: false })
      const path = opts.force === true ? `${entryPath(name)}?force=true` : entryPath(name)
      const r = await c.request('DELETE', path)
      if (r.status === 409 && !opts.force) {
        const error = errorOf(await r.clone().text())
        if (error?.param === 'force')
          fail(`error 409: ${error.message}; pass --force to delete it anyway`, 2)
      }
      await handleResponse(r)
      process.stdout.write(`Deleted ${kind.noun} ${name}.\n`)
    })
}

/** Register the commands for each kind of saved entry. */
export function registerConnectionCommands(program: Command): void {
  for (const kind of KINDS) registerKindCommands(program, kind)
}
