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

import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ResourceStore } from '@struktoai/mirage-core/resources/base'
import {
  MemoryRecords,
  MemorySealer,
  memoryResourceStore,
} from '@struktoai/mirage-core/resources/memory'
import { RecordResourceStore } from '@struktoai/mirage-core/resources/store'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../app.ts'
import type { TypeTable as Types } from '../resources/types.ts'

const DATASET = {
  name: 'hf_datasets',
  type: 'hf_datasets',
  fields: { repo_id: 'example/data', token: 'hf_x' },
}

// A GitHub App's fields as an entry writes them, its block's as `app.<field>`.
const APP = { 'app.app_id': '7', 'app.private_key': 'k', 'app.installation_id': 42 }

const START = '2026-01-01T00:00:00Z'
const END = '2026-02-01T00:00:00Z'

type App = ReturnType<typeof buildApp>
let open: App | null = null

function setup(store = memoryResourceStore()): { app: App; store: ResourceStore } {
  open = buildApp({ idleGraceSeconds: 10, resourceStore: store })
  return { app: open, store }
}

afterEach(async () => {
  await open?.close()
  open = null
})

interface Item {
  name: string
}

interface PolicyDecision {
  code: string
  message: string
  param?: string
  missing?: string[]
}

interface Answer {
  error: PolicyDecision
  id?: string
  kind?: string
  builtin?: boolean
  config: Record<string, unknown>
  captures?: unknown[]
  sealed?: string[]
  items: Item[]
}

async function call(app: App, method: string, url: string, payload?: unknown) {
  const r = await app.inject({
    method: method as 'GET',
    url,
    ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}),
  })
  const body = (r.body === '' ? {} : r.json<Answer>()) as Answer
  return { status: r.statusCode, body, text: r.body }
}

async function types(app: App, url: string): Promise<Types> {
  return (await app.inject({ method: 'GET', url })).json<Types>()
}

describe('saved connections', () => {
  it('shows pinned destinations and write-only fields', async () => {
    const { app } = setup()
    const fields = await types(app, '/v1/connections/types')
    expect(Object.keys(fields)).toEqual([
      'airtable',
      'discord',
      'github',
      'graphql',
      'linear',
      'mcp',
      'notion',
      'openapi',
      'slack',
    ])
    const github = Object.fromEntries((fields.github ?? []).map((f) => [f.name, f]))
    expect(github['app.private_key']?.secret).toBe(true)
    expect(github['app.repositories']?.type).toBe('list')
    expect(github.token?.required).toBe(false)
    expect(github.base_url).toBeUndefined()
    for (const [kind, names] of Object.entries({
      graphql: ['base_url'],
      mcp: ['url'],
      openapi: ['spec', 'base_url'],
    })) {
      const spec = fields[kind] ?? []
      expect(spec.filter((f) => f.required).map((f) => f.name)).toEqual([...names, 'token'])
      expect(spec.filter((f) => f.secret).map((f) => f.name)).toEqual(['token'])
      const auth = spec.filter((f) => f.group === 'auth')
      expect(auth.map((f) => f.name)).toEqual(['auth.type', 'auth.name', 'auth.username'])
      expect(auth[0]).toMatchObject({ options: ['bearer', 'header', 'basic'], default: 'bearer' })
    }
  })

  it.each([
    ['github', {}, 'token'],
    ['notion', {}, 'api_key'],
    [
      'github',
      { 'app.app_id': '7', 'app.installation_id': 42, 'app.repositories': ['mirage'] },
      'app.private_key',
    ],
    ['graphql', { base_url: 'https://example.org/graphql' }, 'token'],
    ['mcp', { url: 'https://mcp.example.com/tools' }, 'token'],
    [
      'mcp',
      { url: 'https://mcp.example.com/tools', 'auth.type': 'header', 'auth.name': 'X-Key' },
      'token',
    ],
    [
      'graphql',
      { base_url: 'https://example.org/graphql', 'auth.type': 'basic', 'auth.username': 'agent' },
      'token',
    ],
    [
      'openapi',
      { spec: 'https://docs.example.com/api.json', base_url: 'https://api.example.com/v2' },
      'token',
    ],
  ] as const)('only rotates credentials for %s %j', async (type, settings, secret) => {
    const { app, store } = setup()
    const route = '/v1/connections/work'
    const created = await call(app, 'POST', '/v1/connections', {
      name: 'work',
      type,
      fields: { ...settings, [secret]: 'secret-old' },
    })
    expect(created.status).toBe(201)
    expect(created.body.config).toEqual(settings)
    expect(created.body.kind).toBe('connection')
    expect((await call(app, 'GET', '/v1/tools/work')).status).toBe(404)
    const listed = await call(app, 'GET', '/v1/connections?type=' + type)
    expect(listed.body.items).toEqual([created.body])
    const got = await call(app, 'GET', route)
    expect(got.body.sealed).toEqual([secret])
    for (const response of [created, listed, got]) {
      expect(response.text).not.toContain('secret-old')
      expect(response.text).not.toContain('revision')
    }
    const other = type === 'github' ? 'mcp' : 'github'
    const changed: Record<string, unknown> = {
      'app.installation_id': 43,
      'app.repositories': ['other'],
    }
    for (const edit of [
      { type: other, fields: settings },
      { fields: { ...settings, [secret]: null } },
      ...Object.keys(settings).map((key) => ({
        fields: { ...settings, [key]: changed[key] ?? 'https://other.example.com' },
      })),
    ]) {
      const refused = await call(app, 'PUT', route, edit)
      expect(refused.status).toBe(400)
      expect(refused.text).not.toContain('secret-old')
    }
    expect((await call(app, 'PUT', route, { fields: settings })).status).toBe(200)
    expect((await store.revealEntry('connection', 'work')).sealed).toEqual({
      [secret]: 'secret-old',
    })
    const rotated = await call(app, 'PUT', route, {
      fields: { ...settings, [secret]: 'secret-new' },
    })
    expect(rotated.status).toBe(200)
    expect(rotated.text).not.toContain('secret-new')
    expect(rotated.text).not.toContain('revision')
    expect((await store.revealEntry('connection', 'work')).sealed).toEqual({
      [secret]: 'secret-new',
    })
    expect((await call(app, 'DELETE', route)).status).toBe(204)
    expect((await call(app, 'GET', route)).status).toBe(404)
  })

  it.each([false, true])(
    'keeps the inventory available after credential loss (force=%s)',
    async (force) => {
      const records = new MemoryRecords()
      const { app, store } = setup(new RecordResourceStore('local', records, new MemorySealer()))
      const route = '/v1/connections/work'
      await records.write('connection', 'work', { type: 'github', fields: {} })
      const saved = await call(app, 'POST', '/v1/connections', {
        name: 'other',
        type: 'notion',
        fields: { api_key: 'hidden' },
      })
      const filtered = await call(app, 'GET', '/v1/connections?type=notion&q=other')
      expect(filtered.body.items).toEqual([saved.body])
      const listed = await call(app, 'GET', '/v1/connections')
      expect(listed.body.items.map((item) => item.name)).toEqual(['other', 'work'])
      expect(listed.text).not.toContain('hidden')
      const got = await call(app, 'GET', route)
      expect(got.status).toBe(200)
      expect(got.body.sealed).toEqual([])
      await expect(store.revealEntry('connection', 'work')).rejects.toMatchObject({
        code: 'invalid',
      })
      const target = force ? route + '?force=true' : route
      expect((await call(app, 'DELETE', target)).status).toBe(204)
      expect((await call(app, 'GET', '/v1/connections')).body.items).toEqual([saved.body])
      expect((await call(app, 'DELETE', target)).status).toBe(404)
      expect((await call(app, 'DELETE', '/v1/connections/INVALID?force=true')).status).toBe(400)
    },
  )

  it('does not rotate the credential of a recreated connection', async () => {
    const { app, store } = setup()
    const original = { name: 'work', type: 'github', fields: {}, sealed: { token: 'first' } }
    const replacement = { ...original, sealed: { token: 'replacement' } }
    await store.createEntry('connection', original)
    const update = store.updateEntry.bind(store)
    store.updateEntry = async (kind, edit) => {
      await store.deleteEntry(kind, edit.name)
      await store.createEntry(kind, replacement)
      return update(kind, edit)
    }
    const refused = await call(app, 'PUT', '/v1/connections/work', {
      fields: { token: 'stale-token' },
    })
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('conflict')
    expect(refused.text).not.toContain('stale-token')
    expect(refused.text).not.toContain('replacement')
    expect((await store.revealEntry('connection', 'work')).sealed).toEqual(replacement.sealed)
  })

  it.each(['rotated', 'recreated'])('does not delete a %s connection', async (change) => {
    const { app, store } = setup()
    const original = { name: 'work', type: 'github', fields: {}, sealed: { token: 'first' } }
    const replacement = { ...original, sealed: { token: 'replacement' } }
    await store.createEntry('connection', original)
    const remove = store.deleteEntry.bind(store)
    store.deleteEntry = async (...args) => {
      const [kind, name] = args
      if (change === 'recreated') {
        await remove(kind, name)
        await store.createEntry(kind, replacement)
      } else {
        await store.updateEntry(kind, replacement)
      }
      await remove(...args)
    }
    const refused = await call(app, 'DELETE', '/v1/connections/work')
    expect(refused.status).toBe(409)
    expect(refused.body.error.code).toBe('conflict')
    expect(refused.text).not.toContain('replacement')
    expect((await store.revealEntry('connection', 'work')).sealed).toEqual(replacement.sealed)
  })

  it('refuses invalid references and unpinned destinations', async () => {
    const { app } = setup()
    const https = 'https://example.com/mcp'
    const pointer = { from: 'aws', ref: 'box', key: 'token' }
    const cases: [string, unknown][] = [
      ['github', {}],
      ['github', { ...APP, token: 'secret-x' }],
      ['github', { ...APP, 'app.installation_id': -1 }],
      ['github', { ...APP, 'app.repositories': [] }],
      ['github', { token: pointer }],
      ['github', { token: { ...pointer, from: 'strukto' } }],
      ['github', { token: { ...pointer, from: 'dotenv' } }],
      ['github', { token: { ...pointer, from: 'env' } }],
      ['github', { token: { from: 'env', key: 'bad key' } }],
      ['github', { token: { from: 'aws-sm', key: 'secret-x' } }],
      ['github', { token: { ...pointer, from: '1password' } }],
      ['github', { token: { from: '1password', ref: 'op://a/b/x', key: 'y' } }],
      ['mcp', { url: https, token: 'secret-x', headers: {} }],
      ['mcp', { url: https, token: 'secret-x\n' }],
      ['mcp', { url: https }],
      ['openapi', { spec: 'local.json', base_url: https, token: 'secret-x' }],
    ]
    for (const url of [
      'http://example.com',
      'https://user:secret-x@example.com',
      'https://example.com:invalid',
      'https://example.com/\nsecret-x',
      'https://example.com?key=secret-x',
      'https://example.com#secret-x',
      pointer,
      { from: 'env', key: 'HOST_URL' },
    ]) {
      cases.push(['mcp', { url, token: 'secret-x' }])
    }
    for (const [type, fields] of cases) {
      const r = await call(app, 'POST', '/v1/connections', { name: 'work', type, fields })
      expect(r.status).toBe(400)
      expect(r.text).not.toContain('secret-x')
    }
    expect((await call(app, 'GET', '/v1/connections')).body.items).toEqual([])
  })

  it('requires a single account', async () => {
    const { app } = setup()
    app.registry.accountsRequired = true
    const refused = await call(app, 'GET', '/v1/connections')
    expect(refused.status).toBe(501)
    expect(refused.body.error.message).toBe('saved resources require a single-account server')
    expect((await call(app, 'GET', '/v1/connections/types')).status).toBe(501)
    expect((await call(app, 'DELETE', '/v1/connections/work?force=true')).status).toBe(501)
  })
})

describe('entries router', () => {
  it('answers sealed fields by name only', async () => {
    const { app, store } = setup()
    const created = await call(app, 'POST', '/v1/vfs', DATASET)
    expect(created.status).toBe(201)
    expect(created.body.config).toEqual({ repo_id: 'example/data' })
    expect(created.body).toMatchObject({ id: 'hf_datasets', kind: 'vfs', builtin: false })
    expect(created.text).not.toContain('hf_x')
    const got = await call(app, 'GET', '/v1/vfs/hf_datasets')
    expect(got.body.sealed).toEqual(['token'])
    expect(got.text).not.toContain('hf_x')
    const listed = await call(app, 'GET', '/v1/vfs')
    expect(listed.body.items.map((i) => i.name)).toEqual(['hf_datasets'])
    expect(listed.body.items[0]).not.toHaveProperty('used_by')
    expect(listed.body.items[0]).not.toHaveProperty('sealed')
    expect((await store.revealEntry('vfs', 'hf_datasets')).sealed).toEqual({ token: 'hf_x' })
  })

  it('takes a name once across kinds, and answers an entry under its kind only', async () => {
    const { app } = setup()
    expect((await call(app, 'POST', '/v1/vfs', DATASET)).status).toBe(201)
    const again = await call(app, 'POST', '/v1/vfs', DATASET)
    expect(again).toMatchObject({
      status: 409,
      body: { error: { code: 'conflict', message: 'hf_datasets already exists' } },
    })
    const gh = { name: 'hf_datasets', type: 'gh', fields: { token: 't' } }
    expect((await call(app, 'POST', '/v1/tools', gh)).status).toBe(409)
    const other = await call(app, 'GET', '/v1/tools/hf_datasets')
    expect(other).toMatchObject({
      status: 404,
      body: { error: { code: 'not_found', message: 'tool not found' } },
    })
  })

  it('keeps a sealed field a PUT leaves out, and removes one given as null', async () => {
    const { app, store } = setup()
    await call(app, 'POST', '/v1/vfs', DATASET)
    const kept = await call(app, 'PUT', '/v1/vfs/hf_datasets', { fields: { repo_id: 'o/r' } })
    expect(kept.status).toBe(200)
    expect(kept.body.config).toEqual({ repo_id: 'o/r' })
    expect((await store.revealEntry('vfs', 'hf_datasets')).sealed).toEqual({ token: 'hf_x' })
    await call(app, 'PUT', '/v1/vfs/hf_datasets', { fields: { repo_id: 'o/r', token: 'hf_y' } })
    expect((await store.revealEntry('vfs', 'hf_datasets')).sealed).toEqual({ token: 'hf_y' })
    const anonymous = await call(app, 'PUT', '/v1/vfs/hf_datasets', {
      fields: { repo_id: 'o/r', token: null },
    })
    expect(anonymous.status).toBe(200)
    expect((await call(app, 'GET', '/v1/vfs/hf_datasets')).body.sealed).toEqual([])
    await call(app, 'POST', '/v1/tools', {
      name: 'mcp1',
      type: 'mcp',
      fields: { url: 'https://mcp.example.com', 'auth.type': 'bearer', 'auth.token': 's' },
    })
    const removed = await call(app, 'PUT', '/v1/tools/mcp1', {
      fields: { url: 'https://mcp.example.com', 'auth.token': null },
    })
    expect(removed.status).toBe(200)
    expect((await call(app, 'GET', '/v1/tools/mcp1')).body.sealed).toEqual([])
  })

  it('checks fields against the type', async () => {
    const { app } = setup()
    const cases: [unknown, string][] = [
      [{ type: 'nope', fields: {} }, 'type must be a vfs: '],
      [
        { type: 'hf_datasets', fields: { ...DATASET.fields, x: 1 } },
        'hf_datasets has no field x; it takes ',
      ],
      [
        { type: 'hf_datasets', fields: { ...DATASET.fields, timeout: '1' } },
        'timeout must be a number',
      ],
      [{ type: 'hf_datasets', fields: [] }, 'fields must be an object'],
    ]
    for (const [body, detail] of cases) {
      const r = await call(app, 'POST', '/v1/vfs', { name: 'x', ...(body as object) })
      expect(r.status).toBe(400)
      expect(r.body.error.message.startsWith(detail)).toBe(true)
    }
    const mcp = await call(app, 'POST', '/v1/tools', {
      name: 'm',
      type: 'mcp',
      fields: { url: 'http://a.b' },
    })
    expect(mcp.body.error.message).toBe("url must be the MCP server's https URL")
    const id = await call(app, 'POST', '/v1/vfs', { ...DATASET, name: 'sec_x' })
    expect(id.status).toBe(400)
    expect(id.body.error.message).toContain('not look like an id')
    for (const [fields, message] of [
      [{}, 'gh takes exactly one of token or app; got neither'],
      [{ token: 't', ...APP }, 'gh takes exactly one of token or app; got both'],
      [{ 'app.app_id': '7' }, 'app.private_key is required'],
    ] as const) {
      const gh = await call(app, 'POST', '/v1/tools', { name: 'g', type: 'gh', fields })
      expect(gh).toMatchObject({ status: 400, body: { error: { message } } })
    }
    const asApp = await call(app, 'POST', '/v1/tools', { name: 'app', type: 'gh', fields: APP })
    expect(asApp.status).toBe(201)
    const anonymous = await call(app, 'POST', '/v1/vfs', {
      name: 'public',
      type: 'hf_datasets',
      fields: { repo_id: 'o/r' },
    })
    expect(anonymous.status).toBe(201)
  })

  // A saved mcp tool names its server by URL or by command, as a tools entry
  // does; the workspace's tool block names the machine.
  it('takes a url or a command for a saved mcp tool', async () => {
    const { app } = setup()
    const cases: [Record<string, unknown>, string][] = [
      [{ url: 'https://a.b', command: 'npx' }, 'mcp takes exactly one of url or command; got both'],
      [{}, 'mcp takes exactly one of url or command; got neither'],
      [
        { command: 'npx', 'auth.type': 'bearer', 'auth.token': 't' },
        'auth and oauth go with a url, not a command',
      ],
      [{ url: 'https://a.b', args: ['-y'] }, 'args and cwd go with a command'],
      [{ command: 'npx', machine: 'box' }, 'mcp has no field machine'],
      [{ command: '   ' }, 'command must not be empty'],
      [{ command: 'npx', args: ['-y', 1] }, 'args must be a list'],
    ]
    for (const [fields, message] of cases) {
      const r = await call(app, 'POST', '/v1/tools', { name: 'm', type: 'mcp', fields })
      expect(r.status).toBe(400)
      expect(r.body.error.message.startsWith(message), r.body.error.message).toBe(true)
    }
    const command = { command: 'npx', args: ['-y', 'srv', ''], cwd: '/w' }
    const r = await call(app, 'POST', '/v1/tools', { name: 'm', type: 'mcp', fields: command })
    expect(r.status).toBe(201)
  })

  it('refuses a pointer until its store is saved', async () => {
    const { app } = setup()
    const pointer = { from: 'aws', ref: 'data', key: 'token' }
    const body = { ...DATASET, fields: { ...DATASET.fields, token: pointer } }
    const first = await call(app, 'POST', '/v1/vfs', body)
    expect(first).toMatchObject({
      status: 400,
      body: {
        error: {
          code: 'invalid_request',
          message: 'no such secret store: aws',
          missing: ['aws'],
          fix: 'add aws under Secret stores',
        },
      },
    })
    const stores = await call(app, 'GET', '/v1/stores')
    expect(stores.status).toBe(404)
  })

  it('wipes on delete, even while a template uses the entry', async () => {
    const { app, store } = setup()
    await call(app, 'POST', '/v1/vfs', DATASET)
    const config = {
      mounts: {
        '/data': {
          vfs: 'hf_datasets',
          config: { token: { from: 'strukto', ref: 'hf_datasets', key: 'token' } },
        },
      },
    }
    await store.putTemplate({ name: 'agent', config })
    expect((await call(app, 'GET', '/v1/vfs')).body.items[0]).not.toHaveProperty('used_by')
    expect((await call(app, 'DELETE', '/v1/vfs/hf_datasets')).status).toBe(204)
    expect((await store.getTemplate('agent')).config).toEqual(config)
    expect((await call(app, 'GET', '/v1/vfs/hf_datasets')).status).toBe(404)
    await call(app, 'POST', '/v1/vfs', { ...DATASET, fields: { ...DATASET.fields, token: 'n' } })
    expect((await store.revealEntry('vfs', 'hf_datasets')).sealed).toEqual({ token: 'n' })
  })

  it('filters a list by type and name', async () => {
    const { app } = setup()
    await call(app, 'POST', '/v1/vfs', DATASET)
    await call(app, 'POST', '/v1/vfs', { ...DATASET, name: 'work-alt' })
    await call(app, 'POST', '/v1/vfs', { name: 'notes', type: 'notion', fields: { api_key: 'k' } })
    const names = async (query: string) =>
      (await call(app, 'GET', `/v1/vfs${query}`)).body.items.map((i) => i.name)
    expect(await names('')).toEqual(['hf_datasets', 'notes', 'work-alt'])
    expect(await names('?type=hf_datasets')).toEqual(['hf_datasets', 'work-alt'])
    expect(await names('?q=notes&q=ALT&type=notion&type=hf_datasets')).toEqual(['work-alt'])
    expect(await names('?q=ALT')).toEqual(['work-alt'])
  })

  it('reads types off the config schemas', async () => {
    const { app } = setup()
    const vfs = await types(app, '/v1/vfs/types')
    const token = vfs.hf_datasets?.find((f) => f.name === 'token')
    expect(token).toMatchObject({ name: 'token', type: 'string', secret: true, required: false })
    expect(vfs.github).toBeUndefined()
    expect(vfs.ram).toBeUndefined()
    const clis = await types(app, '/v1/tools/types')
    const key = clis.gh?.find((f) => f.name === 'app.private_key')
    expect(key).toMatchObject({ group: 'app', secret: true, required: true })
    expect(clis.git).toBeUndefined()
    const auth = clis.mcp?.find((f) => f.name === 'auth.type')
    expect(auth).toMatchObject({ group: 'auth', options: ['bearer', 'header', 'basic'] })
    const machines = await types(app, '/v1/machines/types')
    const apiKey = machines.daytona?.find((f) => f.name === 'api_key')
    expect(apiKey?.secret).toBe(true)
    const ssh = Object.fromEntries((machines.ssh ?? []).map((f) => [f.name, f]))
    expect(ssh.host).toMatchObject({ type: 'string', required: true })
    expect(ssh.port).toMatchObject({ type: 'number', required: false })
    expect(ssh.timeout?.default).toBe(30)
    expect(ssh.mount_type?.options).toEqual(['ssh', 'mirage', 'own', 'both'])
    expect(ssh.private_key?.secret).toBe(true)
    expect(machines.kubernetes?.find((f) => f.name === 'token')?.secret).toBe(true)
    expect(ssh.env).toBeUndefined()
    expect(ssh.on_pause).toBeUndefined()
    const e2b = Object.fromEntries((machines.e2b ?? []).map((f) => [f.name, f]))
    expect(e2b.on_pause).toMatchObject({ options: ['pause'], required: false })
  })

  // Settings a schema checks or rewrites as it reads them.
  it.each([
    [
      'databricks_volume',
      'token',
      {
        catalog: 'main',
        schema: 'raw',
        volume: 'files',
        host: 'https://dbc.example.com/',
        root_path: '/team/',
      },
      { host: 'https://dbc.example.com', rootPath: '/team' },
    ],
    [
      'tidb_filesystem',
      'token',
      { host: 'https://fs.example.com/', root_path: 'team' },
      { host: 'https://fs.example.com', rootPath: '/team' },
    ],
    ['hf_buckets', 'token', { bucket: 'acme/files', key_prefix: '/team' }, { keyPrefix: 'team/' }],
    ['hf_datasets', 'token', { repo_id: 'acme/data', key_prefix: '/team' }, { keyPrefix: 'team/' }],
    ['slack', 'token', { start_time: START, end_time: END }, { startTime: START, endTime: END }],
    ['discord', 'token', { start_time: START, end_time: END }, { startTime: START, endTime: END }],
    ['wandb', 'api_key', { entities: ['acme'] }, { entities: ['acme'] }],
  ])('saves a %s entry, which a workspace mounts with', async (type, secret, fields, built) => {
    const { app } = setup()
    const given = { ...fields, [secret]: 'x-1' }
    const saved = await call(app, 'POST', '/v1/vfs', { name: 'data', type, fields: given })
    expect(saved.status, saved.text).toBe(201)
    expect(saved.body.config).toEqual(fields)
    const config = Object.fromEntries(
      Object.keys(given).map((key) => [key, { from: 'strukto', ref: 'data', key }]),
    )
    const created = await call(app, 'POST', '/v1/workspaces', {
      config: { mounts: { '/data': { vfs: type, config } } },
    })
    expect(created.status, created.text).toBe(201)
    const { ws } = app.registry.get(created.body.id ?? '').runner
    expect(ws.mount('/data').vfs).toMatchObject({ config: built })
  })

  it('takes a url for a remote monty and seals its key', async () => {
    const { app } = setup()
    const machines = await types(app, '/v1/machines/types')
    const fields = Object.fromEntries((machines.remote ?? []).map((f) => [f.name, f]))
    expect(Object.keys(fields).sort()).toEqual([
      'api_key',
      'captures',
      'max_memory',
      'runtime',
      'url',
    ])
    expect(fields.runtime).toMatchObject({ required: true, options: ['monty'] })
    expect(fields.url?.required).toBe(false)
    expect(fields.api_key?.secret).toBe(true)
    const engine = (machines.in_process ?? []).map((f) => f.name)
    expect(engine).not.toContain('url')
    expect(engine).not.toContain('api_key')
    const made = await call(app, 'POST', '/v1/machines', {
      name: 'py',
      type: 'remote',
      fields: { runtime: 'monty', url: 'https://m', api_key: 'k' },
    })
    expect(made.status).toBe(201)
    expect(made.body.config).toEqual({ runtime: 'monty', url: 'https://m' })
  })

  it('checks a machine against its field types', async () => {
    const { app } = setup()
    const made = await call(app, 'POST', '/v1/machines', {
      name: 'box',
      type: 'ssh',
      fields: { host: 'h', port: 2222 },
    })
    expect(made.status).toBe(201)
    expect(made.body.config).toEqual({ host: 'h', port: 2222 })
    const hostless = await call(app, 'POST', '/v1/machines', {
      name: 'box2',
      type: 'ssh',
      fields: { port: 22 },
    })
    expect(hostless.status).toBe(400)
  })

  it("saves a machine's runtime and sandbox settings", async () => {
    const { app } = setup()
    const engine = await call(app, 'POST', '/v1/machines', {
      name: 'js',
      type: 'in_process',
      fields: { runtime: 'quickjs', home: '/opt/qjs' },
    })
    expect(engine.status).toBe(201)
    expect(engine.body.config).toEqual({ runtime: 'quickjs', home: '/opt/qjs' })
    const host = await call(app, 'POST', '/v1/machines', {
      name: 'box',
      type: 'host',
      fields: { 'sandbox.fs_writable': ['/tmp/w'] },
    })
    expect(host.status).toBe(201)
    expect(host.body.config).toEqual({ 'sandbox.fs_writable': ['/tmp/w'] })
  })

  it('keeps a machine credential sealed', async () => {
    const { app } = setup()
    const r = await call(app, 'POST', '/v1/machines', {
      name: 'dt',
      type: 'daytona',
      fields: { sandbox_id: 's1', api_key: 'k' },
    })
    expect(r.status).toBe(201)
    expect(r.body.config).toEqual({ sandbox_id: 's1' })
  })
})

describe('deleting an entry a workspace names', () => {
  it('is refused unless forced, and the workspace starts once it is saved again', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'entry-in-use-'))
    const data = join(dir, 'data')
    mkdirSync(data)
    const store = memoryResourceStore()
    const box = { name: 'box', type: 'disk', fields: {}, sealed: { root: data } }
    await store.createEntry('vfs', box)
    open = buildApp({ idleGraceSeconds: 10, resourceStore: store, stateRoot: join(dir, 'state') })
    const app = open
    const root = { from: 'strukto', ref: 'box', key: 'root' }
    const config = { mounts: { '/': { vfs: 'disk', config: { root } } } }
    expect((await call(app, 'POST', '/v1/workspaces', { id: 'demo', config })).status).toBe(201)
    expect((await call(app, 'POST', '/v1/workspaces/demo/stop')).status).toBe(200)
    const refused = await call(app, 'DELETE', '/v1/vfs/box')
    expect(refused).toMatchObject({
      status: 409,
      body: {
        error: { code: 'conflict', message: 'box is used by workspaces demo', param: 'force' },
      },
    })
    expect((await call(app, 'DELETE', '/v1/vfs/box?force=true')).status).toBe(204)
    const start = await call(app, 'POST', '/v1/workspaces/demo/start')
    expect([start.status, start.body.error.message]).toEqual([
      400,
      'box is not saved as a VFS, tool or machine',
    ])
    await store.createEntry('vfs', box)
    expect((await call(app, 'POST', '/v1/workspaces/demo/start')).status).toBe(200)
    await call(app, 'POST', '/v1/vfs', DATASET)
    expect((await call(app, 'DELETE', '/v1/vfs/hf_datasets')).status).toBe(204)
    await call(app, 'DELETE', '/v1/workspaces/demo')
  })
})
