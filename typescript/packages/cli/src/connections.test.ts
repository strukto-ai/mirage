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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ResourceStore } from '@struktoai/mirage-core/resources/base'
import { memoryResourceStore } from '@struktoai/mirage-core/resources/memory'
import type { MirageApp } from '@struktoai/mirage-server'
import { AuthMode } from '@struktoai/mirage-server/auth/config'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCli } from '../tests/fixtures/run_cli.ts'
import { missingRequired, oneLine, secretSource, setValue } from './connections.ts'

let app: MirageApp
let store: ResourceStore
let url = ''
let home = ''
let state = ''

beforeAll(async () => {
  store = memoryResourceStore()
  const { buildApp } = await import('@struktoai/mirage-server')
  state = mkdtempSync(join(tmpdir(), 'mirage-connections-state-'))
  app = buildApp({
    idleGraceSeconds: 10,
    resourceStore: store,
    authConfig: { mode: AuthMode.Local, localToken: 'tk' },
    stateRoot: state,
  })
  await app.listen({ port: 0, host: '127.0.0.1' })
  url = `http://127.0.0.1:${String((app.server.address() as AddressInfo).port)}`
  home = mkdtempSync(join(tmpdir(), 'mirage-connections-'))
}, 60_000)

afterAll(async () => {
  await app.close()
  rmSync(home, { recursive: true, force: true })
  rmSync(state, { recursive: true, force: true })
})

async function run(
  args: string[],
  stdin = '',
): Promise<{ code: number; out: string; err: string }> {
  const { code, stdout, stderr } = await runCli(
    args,
    { MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url, MIRAGE_TOKEN: 'tk' },
    { stdin },
  )
  return { code, out: stdout, err: stderr }
}

async function tty(args: string[]): Promise<string> {
  const result = await runCli(
    args,
    { MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url, MIRAGE_TOKEN: 'tk' },
    { tty: true },
  )
  return result.stdout
}

const GH = ['--type', 'github', '--set', 'owner=o', '--set', 'repo=r']

describe('input rules', () => {
  it('parses --set and --secret words', () => {
    expect(setValue('a=b=c')).toEqual(['a', 'b=c'])
    expect(setValue('a={"x":1}')).toEqual(['a', { x: 1 }])
    expect(secretSource('token')).toEqual(['token', null])
    expect(secretSource('token=@/k')).toEqual(['token', '/k'])
    expect(oneLine('v\n')).toBe('v')
    expect(oneLine('v\n\n')).toBe('v\n')
  })

  it('names a block field only when the block is used', () => {
    const spec = [
      { name: 'url', type: 'string', required: true },
      { name: 'auth.type', type: 'string', required: true, group: 'auth' },
      { name: 'auth.token', type: 'string', required: true, group: 'auth' },
    ]
    expect(missingRequired(spec, new Set())).toEqual(['url'])
    expect(missingRequired(spec, new Set(['url', 'auth.type']))).toEqual(['auth.token'])
  })
})

describe('mirage connection against a daemon', () => {
  it('rotates a token without printing it or changing the endpoint', async () => {
    const types = JSON.parse((await run(['connection', 'types'])).out) as Record<string, unknown>
    expect(Object.keys(types)).toEqual(expect.arrayContaining(['github', 'mcp', 'openapi']))
    const endpoint = 'https://example.org/mcp'
    const create = ['connection', 'create', 'wiki', '--type', 'mcp', '--set', `url=${endpoint}`]
    const refused = await run([...create, '--set', 'token=private-value'])
    expect(refused.code).toBe(2)
    expect(refused.err).not.toContain('private-value')
    expect(refused.err).toContain('use --secret token')
    const exposed = await run([...create, '--secret', 'url'])
    expect(exposed.code).toBe(2)
    expect(exposed.err).toContain('requires a sealed field')
    const made = await run([...create, '--secret', 'token'], 'private-value\n')
    expect(made.code).toBe(0)
    expect(made.out).not.toContain('private-value')
    const listed = await run(['connection', 'list', '--type', 'mcp'])
    expect(JSON.parse(made.out)).toMatchObject({ name: 'wiki', used_by: 0 })
    expect(JSON.parse(made.out)).not.toHaveProperty('workspaces')
    expect(JSON.parse(listed.out)).toEqual({ items: [JSON.parse(made.out)] })
    const updated = await run(['connection', 'update', 'wiki', '--secret', 'token'], 'rotated\n')
    expect(updated.code).toBe(0)
    expect(JSON.parse(updated.out)).toEqual(JSON.parse(made.out))
    expect((await store.revealEntry('connection', 'wiki')).sealed).toEqual({ token: 'rotated' })
    const result = await run(['connection', 'get', 'wiki'])
    expect(result.out).not.toContain('rotated')
    expect(JSON.parse(result.out)).toMatchObject({
      config: { url: endpoint },
      sealed: ['token'],
      used_by: 0,
      workspaces: [],
    })
    expect((await run(['connection', 'delete', 'wiki'])).code).toBe(0)
    expect(JSON.parse((await run(['connection', 'list', '--type', 'mcp'])).out)).toEqual({
      items: [],
    })
  })

  it('does not suggest forcing deletion while a connection is being registered', async () => {
    await store.createEntry('connection', {
      name: 'busy',
      type: 'github',
      fields: {},
      sealed: { token: 'test-token' },
    })
    await app.registry.changingConnections(['busy'], async () => {
      for (const flags of [[], ['--force']]) {
        const result = await run(['connection', 'delete', 'busy', ...flags])
        expect(result.code).toBe(2)
        expect(result.err).toBe('error 409: connection change in progress\n')
      }
    })
    expect((await run(['connection', 'delete', 'busy'])).code).toBe(0)
  })

  it('counts unique workspaces and shows their IDs on get', async () => {
    const listing = ['connection', 'list', '-q', 'team']
    expect(await tty(listing)).toBe('NAME  TYPE  USED BY\n')
    const made = await run(
      ['connection', 'create', 'team', '--type', 'github', '--secret', 'token'],
      'private-value\n',
    )
    expect(made.code).toBe(0)
    expect(await tty(listing)).toBe('NAME  TYPE    USED BY\nteam  github  0\n')
    expect(await tty(['connection', 'get', 'team'])).toContain('workspaces: (none)')
    const config = {
      mounts: {
        '/repo': { vfs: 'github', connection: 'team', config: { owner: 'acme', repo: 'tools' } },
      },
      tools: { gh: { source: { cli: 'gh' }, connection: 'team' } },
    }
    const headers = { authorization: 'Bearer tk', 'content-type': 'application/json' }
    for (const id of ['beta', 'alpha']) {
      const created = await fetch(`${url}/v1/workspaces`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id, config }),
      })
      expect(created.status).toBe(201)
    }
    expect(await tty(listing)).toBe('NAME  TYPE    USED BY\nteam  github  2\n')
    expect(await tty(['connection', 'get', 'team'])).toBe(
      'name: team\ntype: github\nworkspaces: alpha, beta\ntoken: (sealed)\n',
    )
    for (const id of ['beta', 'alpha']) {
      const removed = await fetch(`${url}/v1/workspaces/${id}`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer tk' },
      })
      expect(removed.status).toBe(204)
    }
    expect((await run(['connection', 'delete', 'team'])).code).toBe(0)
  })

  it('requires a credential for a GitHub connection', async () => {
    const result = await run(['connection', 'create', 'work', '--type', 'github'])
    expect(result.code).toBe(2)
    expect(result.err).toContain('missing required fields: token or app')
  })

  it('saves and rotates references without reading their values', async () => {
    const create = ['connection', 'create', 'references', '--type', 'github']
    const update = ['connection', 'update', 'references']
    const op = 'op://Engineering/GitHub/token'
    const made = await run([...create, '--secret', `token=${op}`])
    expect(made.code).toBe(0)
    expect(made.out).not.toContain(op)
    expect((await store.revealEntry('connection', 'references')).sealed).toEqual({
      token: { from: '1password', ref: op, key: 'token' },
    })
    const get = ['connection', 'get', 'references']
    const got = await run(get)
    expect(got.out).not.toContain(op)
    expect(JSON.parse(got.out)).toMatchObject({ credential_sources: { token: '1password' } })
    expect(await tty(get)).toContain('token: (1password)')

    expect((await run([...update, '--secret', 'token=aws-sm://mirage/github#token'])).code).toBe(0)
    expect((await store.revealEntry('connection', 'references')).sealed).toEqual({
      token: { from: 'aws-sm', ref: 'mirage/github', key: 'token' },
    })
    expect((await run([...update, '--secret', 'token=env://GITHUB_TOKEN'])).code).toBe(0)
    expect((await store.revealEntry('connection', 'references')).sealed).toEqual({
      token: { from: 'env', key: 'GITHUB_TOKEN' },
    })
    const file = join(home, 'fields.yaml')
    writeFileSync(file, 'fields:\n  token: {from: env, key: NEW_TOKEN}\n')
    expect((await run([...update, '-f', file])).code).toBe(0)
    expect((await store.revealEntry('connection', 'references')).sealed).toEqual({
      token: { from: 'env', key: 'NEW_TOKEN' },
    })
  })

  it.each([
    'private-value',
    'env://private-value/key',
    'op://vault/private-value',
    'aws-sm://private-value',
    'other://private-value',
  ])('refuses invalid references without echoing %s', async (bad) => {
    const result = await run([
      'connection',
      'create',
      'invalid',
      '--type',
      'github',
      '--secret',
      `token=${bad}`,
    ])
    expect(result.code).toBe(2)
    expect(result.err).not.toContain('private-value')
    expect(result.err).toContain('use --secret token')
  })

  it('keeps malformed credential input out of parse errors', async () => {
    const create = ['connection', 'create', 'invalid', '--type', 'github']
    for (const result of [
      await run([...create, '--secret', 'private-value']),
      await run([...create, '--set', 'token={private-value']),
      await run([...create, '-f', '-'], 'fields: {token: private-value\n'),
    ]) {
      expect(result.code).toBe(2)
      expect(result.err).not.toContain('private-value')
    }
  })

  it('reads the GitHub App key from a file and types the installation ID', async () => {
    const key = join(home, 'app.pem')
    writeFileSync(key, 'private-key\n')
    const made = await run([
      'connection',
      'create',
      'work',
      '--type',
      'github',
      '--set',
      'app.app_id=7',
      '--set',
      'app.installation_id=42',
      '--secret',
      `app.private_key=@${key}`,
    ])
    expect(made.code).toBe(0)
    expect(JSON.parse(made.out)).toMatchObject({
      config: { 'app.app_id': '7', 'app.installation_id': 42 },
    })
    expect((await store.revealEntry('connection', 'work')).sealed).toEqual({
      'app.private_key': 'private-key',
    })
  })
})

describe('mirage vfs against a daemon', () => {
  it('reads a secret from stdin and never from argv', async () => {
    const made = await run(['vfs', 'create', 'github', ...GH, '--secret', 'token'], 'ghp_x\n')
    expect(made.err).toBe('')
    expect(made.code).toBe(0)
    expect((await store.revealEntry('vfs', 'github')).sealed).toEqual({ token: 'ghp_x' })
    const argv = await run(['vfs', 'create', 'x', ...GH, '--secret', 'token=v'])
    expect(argv.code).toBe(2)
    expect(argv.err).toContain('never comes from the command line')
    const set = await run(['vfs', 'create', 'x', ...GH, '--set', 'token=v'])
    expect(set.code).toBe(2)
    expect(set.err).toContain('never comes from the command line')
  })

  it('names the missing required fields without a terminal', async () => {
    const r = await run(['tool', 'create', 'o', '--type', 'openapi'])
    expect(r.code).toBe(2)
    expect(r.err).toContain('missing required fields: spec, base_url')
    const mcp = await run(['tool', 'create', 'm', '--type', 'mcp'])
    expect(mcp.code).toBe(2)
    expect(mcp.err).toContain('mcp takes exactly one of url or command; got neither')
    const gh = await run(['tool', 'create', 'g', '--type', 'gh'])
    expect(gh.code).toBe(2)
    expect(gh.err).toContain('missing required fields: token or app')
  })

  it('creates a github mount with no credential', async () => {
    const made = await run(['vfs', 'create', 'g', ...GH])
    expect(made.err).toBe('')
    expect(made.code).toBe(0)
    expect((await store.revealEntry('vfs', 'g')).sealed).toEqual({})
  })

  it('reads a secret file, keeps fields on update and removes one with --unset', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-secret-'))
    const key = join(dir, 'token')
    writeFileSync(key, 't1\n')
    expect((await run(['vfs', 'create', 'gh', ...GH, '--secret', `token=@${key}`])).code).toBe(0)
    expect((await store.revealEntry('vfs', 'gh')).sealed).toEqual({ token: 't1' })
    expect((await run(['vfs', 'update', 'gh', '--secret', 'token'], 't2\n')).code).toBe(0)
    const got = JSON.parse((await run(['vfs', 'get', 'gh'])).out) as {
      config: unknown
      sealed: string[]
    }
    expect(got.config).toEqual({ owner: 'o', repo: 'r' })
    expect(got.sealed).toEqual(['token'])
    expect((await store.revealEntry('vfs', 'gh')).sealed).toEqual({ token: 't2' })
    expect((await run(['vfs', 'get', 'gh', '-o', 'json'])).code).toBe(2)
    const unset = await run(['vfs', 'update', 'gh', '--unset', 'token'])
    expect(unset.code).toBe(0)
    expect((await store.revealEntry('vfs', 'gh')).sealed).toEqual({})
    rmSync(dir, { recursive: true, force: true })
  })

  it('takes an entry from a file, whose secrets list is read', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-entry-'))
    const file = join(dir, 'e.yaml')
    writeFileSync(
      file,
      'name: fromfile\ntype: github\nfields:\n  owner: o\n  repo: r\nsecrets: [token]\n',
    )
    expect((await run(['vfs', 'create', '-f', file], 't\n')).code).toBe(0)
    expect((await store.revealEntry('vfs', 'fromfile')).sealed).toEqual({ token: 't' })
    const yaml = (await run(['vfs', 'get', 'fromfile', '-o', 'yaml'])).out
    expect(yaml).toContain('owner: o')
    expect(yaml).not.toContain('token: t')
    rmSync(dir, { recursive: true, force: true })
  })

  it('reads an export back, and a file update keeps the fields it leaves out', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-export-'))
    expect(
      (await run(['vfs', 'create', 'exported', ...GH, '--secret', 'token'], 't1\n')).code,
    ).toBe(0)
    const exported = join(dir, 'gh.yaml')
    writeFileSync(exported, (await run(['vfs', 'get', 'exported', '-o', 'yaml'])).out)
    const copied = await run(['vfs', 'create', 'exported-copy', '-f', exported], 't2\n')
    expect(copied.code).toBe(0)
    expect((await store.revealEntry('vfs', 'exported-copy')).sealed).toEqual({ token: 't2' })
    const key = join(dir, 'token')
    writeFileSync(key, 't3\n')
    const fromFile = await run([
      'vfs',
      'create',
      'exported-key',
      '-f',
      exported,
      '--secret',
      `token=@${key}`,
    ])
    expect(fromFile.code).toBe(0)
    expect((await store.revealEntry('vfs', 'exported-key')).sealed).toEqual({ token: 't3' })
    const change = join(dir, 'change.yaml')
    writeFileSync(change, 'fields:\n  repo: r2\n')
    expect((await run(['vfs', 'update', 'exported', '-f', change])).code).toBe(0)
    const got = JSON.parse((await run(['vfs', 'get', 'exported'])).out) as {
      config: unknown
    }
    expect(got.config).toEqual({ owner: 'o', repo: 'r2' })
    expect((await store.revealEntry('vfs', 'exported')).sealed).toEqual({ token: 't1' })
    rmSync(dir, { recursive: true, force: true })
  })

  it('lists types and deletes', async () => {
    const types = await run(['vfs', 'types', 'github'])
    const token = (JSON.parse(types.out) as { name: string; secret: boolean }[]).find(
      (f) => f.name === 'token',
    )
    expect(token?.secret).toBe(true)
    expect((await run(['vfs', 'types', 'nope'])).code).toBe(2)
    expect((await run(['vfs', 'create', 'gone', ...GH, '--secret', 'token'], 't\n')).code).toBe(0)
    const listed = JSON.parse((await run(['vfs', 'list'])).out) as {
      items: { name: string }[]
    }
    expect(listed.items.map((i) => i.name)).toContain('gone')
    const del = await run(['vfs', 'delete', 'gone'])
    expect(del.out).toBe('Deleted VFS gone.\n')
    const after = await run(['vfs', 'get', 'gone'])
    expect(after.code).toBe(2)
    expect(after.err).toContain('VFS not found')
  })

  it('refuses an entry a workspace uses unless --force', async () => {
    await store.createEntry('vfs', {
      name: 'box',
      type: 'disk',
      fields: {},
      sealed: { root: home },
    })
    const root = { from: 'strukto', ref: 'box', key: 'root' }
    const made = await fetch(`${url}/v1/workspaces`, {
      method: 'POST',
      headers: { authorization: 'Bearer tk', 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'demo',
        config: { mounts: { '/': { vfs: 'disk', config: { root } } } },
      }),
    })
    expect(made.status).toBe(201)
    const refused = await run(['vfs', 'delete', 'box'])
    expect([refused.code, refused.err]).toEqual([
      2,
      'error 409: box is used by workspaces demo; pass --force to delete it anyway\n',
    ])
    const forced = await run(['vfs', 'delete', 'box', '--force'])
    expect([forced.code, forced.out]).toEqual([0, 'Deleted VFS box.\n'])
    await fetch(`${url}/v1/workspaces/demo`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer tk' },
    })
  })
})

describe('mirage connection, tool and vfs at a terminal', () => {
  async function typed(args: string[], answers: string): Promise<number> {
    const r = await runCli(
      args,
      { MIRAGE_HOME: home, MIRAGE_DAEMON_URL: url, MIRAGE_TOKEN: 'tk' },
      { stdin: answers, terminal: true },
    )
    return r.code
  }

  it('prompts for connection credentials only with --interactive', async () => {
    const create = ['connection', 'create', 'prompt', '--type', 'github']
    const update = ['connection', 'update', 'prompt', '--secret', 'token']
    expect(await typed(create, 'token\nunexpected\n')).toBe(2)
    expect(await typed([...create, '--secret', 'token'], 'unexpected\n')).toBe(2)
    expect(await typed([...create, '--secret', 'token=@-'], '')).toBe(2)
    expect(await typed([...create, '--file', '-'], '')).toBe(2)
    expect(await typed([...create, '--interactive'], 'token\nfirst\n')).toBe(0)
    expect(await typed(update, 'unexpected\n')).toBe(2)
    expect((await store.revealEntry('connection', 'prompt')).sealed).toEqual({ token: 'first' })
    expect(await typed([...update, '--interactive'], 'rotated\n')).toBe(0)
    expect((await store.revealEntry('connection', 'prompt')).sealed).toEqual({ token: 'rotated' })
  })

  it('asks again until it is given a credential gh takes', async () => {
    expect(await typed(['tool', 'create', 'g-term', '--type', 'gh'], 'nope\ntoken\nghp_t\n')).toBe(
      0,
    )
    expect((await store.revealEntry('tool', 'g-term')).sealed).toEqual({ token: 'ghp_t' })
  })

  it('leaves a github mount public, or gives it a token', async () => {
    expect(await typed(['vfs', 'create', 'g-public', ...GH], '\n')).toBe(0)
    expect((await store.revealEntry('vfs', 'g-public')).sealed).toEqual({})
    expect(await typed(['vfs', 'create', 'g-token', ...GH], 'nope\ntoken\nghp_t\n')).toBe(0)
    expect((await store.revealEntry('vfs', 'g-token')).sealed).toEqual({ token: 'ghp_t' })
  })

  it('chooses a github app and reads its key file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-app-'))
    const key = join(dir, 'app.pem')
    writeFileSync(key, '-----BEGIN RSA PRIVATE KEY-----\nk\n-----END RSA PRIVATE KEY-----\n')
    try {
      expect(
        await typed(['tool', 'create', 'gh-app', '--type', 'gh'], `app\n7\n@${key}\n42\n`),
      ).toBe(0)
      const got = JSON.parse((await run(['tool', 'get', 'gh-app'])).out) as { config: unknown }
      expect(got.config).toEqual({ 'app.app_id': '7', 'app.installation_id': 42 })
      expect((await store.revealEntry('tool', 'gh-app')).sealed).toEqual({
        'app.private_key': '-----BEGIN RSA PRIVATE KEY-----\nk\n-----END RSA PRIVATE KEY-----',
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads a sealed value from a hidden prompt', async () => {
    expect(await typed(['vfs', 'create', 'g-hidden', ...GH, '--secret', 'token'], 'ghp_h\n')).toBe(
      0,
    )
    expect((await store.revealEntry('vfs', 'g-hidden')).sealed).toEqual({ token: 'ghp_h' })
  })
})

describe('mirage vfs create refusals', () => {
  // Each refusal names what is wrong and exits 2, before anything is saved.
  it.each([
    [['--set', 'novalue'], undefined, '', '--set novalue: a field is key=value'],
    [['--set', '=v'], undefined, '', '--set =v: a field is key=value'],
    [['--set', 'k={bad'], undefined, '', '--set k is not valid JSON'],
    [['--secret', '=@f'], undefined, '', '--secret: name a field'],
    [['-f', 'missing.yaml'], undefined, '', 'cannot read missing.yaml'],
    [['-f', '@FILE'], 'a: [\n', '', 'is not YAML or JSON'],
    [['-f', '@FILE'], '- a\n', '', 'must hold a mapping'],
    [['-f', '@FILE'], 'fields: [1]\n', '', 'fields must be a mapping'],
    [['-f', '@FILE'], 'secrets: token\n', '', 'secrets must be a list of field names'],
    [['-f', '@FILE'], 'name: 1\n', '', 'name must be a string'],
    [['--secret', 'token'], undefined, '', 'no value on stdin for --secret token'],
  ])('%j refuses with exit 2', async (args, file, stdin, message) => {
    const dir = mkdtempSync(join(tmpdir(), 'mirage-refused-'))
    const entry = join(dir, 'entry.yaml')
    if (file !== undefined) writeFileSync(entry, file)
    try {
      const given = args.map((a) => (a === '@FILE' ? entry : a))
      const r = await run(['vfs', 'create', 'refused', '--type', 'github', ...given], stdin)
      expect(r.code).toBe(2)
      expect(r.err).toContain(message)
      expect((await store.listEntries('vfs')).map((e) => e.name)).not.toContain('refused')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('needs a name and a type', async () => {
    const nameless = await run(['vfs', 'create', '--type', 'github'])
    expect(nameless.code).toBe(2)
    expect(nameless.err).toContain('name the entry: mirage vfs create NAME')
    const typeless = await run(['vfs', 'create', 'x'])
    expect(typeless.code).toBe(2)
    expect(typeless.err).toContain('give its type with --type')
  })

  it('reads a secret line without its CRLF', () => {
    expect(oneLine('v\r\n')).toBe('v')
  })
})

describe('mirage vfs listings', () => {
  it('lists every type, and filters the list by type and name', async () => {
    const types = await run(['vfs', 'types'])
    expect(types.code).toBe(0)
    expect(Object.keys(JSON.parse(types.out) as object)).toContain('github')
    for (const name of ['filter-a', 'filter-b']) {
      expect((await run(['vfs', 'create', name, ...GH])).code).toBe(0)
    }
    const listed = await run(['vfs', 'list', '--type', 'github', '-q', 'filter-b'])
    expect(listed.code).toBe(0)
    const items = (JSON.parse(listed.out) as { items: { name: string }[] }).items
    expect(items.map((i) => i.name)).toEqual(['filter-b'])
  })

  it('prints types, fields, entries and an entry as a person reads them', async () => {
    expect(await tty(['vfs', 'types'])).toMatch(/^TYPE +REQUIRED +SECRET\n/)
    expect(await tty(['connection', 'types'])).toMatch(/github +token or app/)
    expect(await tty(['connection', 'types', 'github'])).toMatch(
      /app.installation_id +number +if app/,
    )
    expect(await tty(['vfs', 'types', 'github'])).toMatch(
      /^FIELD +TYPE +REQUIRED +SECRET +DEFAULT\n(.*\n)*token +string +yes/,
    )
    expect(await tty(['vfs', 'create', 'seen', ...GH])).toBe('Saved VFS seen.\n')
    expect(await tty(['vfs', 'update', 'seen', '--set', 'ref=main'])).toBe('Updated VFS seen.\n')
    expect(await tty(['vfs', 'get', 'seen'])).toBe(
      'name: seen\ntype: github\nowner: o\nrepo: r\nref: main\n',
    )
    expect(await tty(['vfs', 'list', '-q', 'seen'])).toBe('NAME  TYPE\nseen  github\n')
  })
})
