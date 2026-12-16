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
import { memoryResourceStore } from '@struktoai/mirage-core/resources/memory'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../app.ts'
import type { TypeTable as Types } from '../resources/types.ts'

const GITHUB = {
  name: 'github',
  type: 'github',
  fields: { owner: 'strukto-ai', repo: 'mirage', token: 'ghp_x' },
}

// A GitHub App's fields as an entry writes them, its block's as `app.<field>`.
const APP = { 'app.app_id': '7', 'app.private_key': 'k', 'app.installation_id': 42 }

type App = ReturnType<typeof buildApp>
let open: App | null = null

function setup(): { app: App; store: ResourceStore } {
  const store = memoryResourceStore()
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

describe('entries router', () => {
  it('answers sealed fields by name only', async () => {
    const { app, store } = setup()
    const created = await call(app, 'POST', '/v1/vfs', GITHUB)
    expect(created.status).toBe(201)
    expect(created.body.config).toEqual({ owner: 'strukto-ai', repo: 'mirage' })
    expect(created.body).toMatchObject({ id: 'github', kind: 'vfs', builtin: false })
    expect(created.text).not.toContain('ghp_x')
    const got = await call(app, 'GET', '/v1/vfs/github')
    expect(got.body.sealed).toEqual(['token'])
    expect(got.text).not.toContain('ghp_x')
    const listed = await call(app, 'GET', '/v1/vfs')
    expect(listed.body.items.map((i) => i.name)).toEqual(['github'])
    expect(listed.body.items[0]).not.toHaveProperty('used_by')
    expect(listed.body.items[0]).not.toHaveProperty('sealed')
    expect((await store.revealEntry('vfs', 'github')).sealed).toEqual({ token: 'ghp_x' })
  })

  it('takes a name once across kinds, and answers an entry under its kind only', async () => {
    const { app } = setup()
    expect((await call(app, 'POST', '/v1/vfs', GITHUB)).status).toBe(201)
    const again = await call(app, 'POST', '/v1/vfs', GITHUB)
    expect(again).toMatchObject({
      status: 409,
      body: { error: { code: 'conflict', message: 'github already exists' } },
    })
    const gh = { name: 'github', type: 'gh', fields: { token: 't' } }
    expect((await call(app, 'POST', '/v1/tools', gh)).status).toBe(409)
    const other = await call(app, 'GET', '/v1/tools/github')
    expect(other).toMatchObject({
      status: 404,
      body: { error: { code: 'not_found', message: 'tool not found' } },
    })
  })

  it('keeps a sealed field a PUT leaves out, and removes one given as null', async () => {
    const { app, store } = setup()
    await call(app, 'POST', '/v1/vfs', GITHUB)
    const kept = await call(app, 'PUT', '/v1/vfs/github', { fields: { owner: 'o', repo: 'r' } })
    expect(kept.status).toBe(200)
    expect(kept.body.config).toEqual({ owner: 'o', repo: 'r' })
    expect((await store.revealEntry('vfs', 'github')).sealed).toEqual({ token: 'ghp_x' })
    await call(app, 'PUT', '/v1/vfs/github', { fields: { owner: 'o', repo: 'r', token: 'ghp_y' } })
    expect((await store.revealEntry('vfs', 'github')).sealed).toEqual({ token: 'ghp_y' })
    const anonymous = await call(app, 'PUT', '/v1/vfs/github', {
      fields: { owner: 'o', repo: 'r', token: null },
    })
    expect(anonymous.status).toBe(200)
    expect((await call(app, 'GET', '/v1/vfs/github')).body.sealed).toEqual([])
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
        { type: 'github', fields: { ...GITHUB.fields, ...APP } },
        'github takes at most one of token or app; got both',
      ],
      [
        { type: 'github', fields: { owner: 'o', repo: 'r', 'app.app_id': '7' } },
        'app.private_key is required',
      ],
      [{ type: 'github', fields: { ...GITHUB.fields, x: 1 } }, 'github has no field x; it takes '],
      [{ type: 'github', fields: { ...GITHUB.fields, timeout: '1' } }, 'timeout must be a number'],
      [{ type: 'github', fields: [] }, 'fields must be an object'],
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
    const id = await call(app, 'POST', '/v1/vfs', { ...GITHUB, name: 'sec_x' })
    expect(id.status).toBe(400)
    expect(id.body.error.message).toContain('not look like an id')
    const asApp = await call(app, 'POST', '/v1/vfs', {
      name: 'app',
      type: 'github',
      fields: { owner: 'o', repo: 'r', ...APP },
    })
    expect(asApp.status).toBe(201)
    const gh = await call(app, 'POST', '/v1/tools', { name: 'g', type: 'gh', fields: {} })
    expect(gh).toMatchObject({
      status: 400,
      body: { error: { message: 'gh takes exactly one of token or app; got neither' } },
    })
    const anonymous = await call(app, 'POST', '/v1/vfs', {
      name: 'public',
      type: 'github',
      fields: { owner: 'o', repo: 'r' },
    })
    expect(anonymous.status).toBe(201)
  })

  it('refuses a pointer until its store is saved', async () => {
    const { app } = setup()
    const pointer = { from: 'aws', ref: 'gh', key: 'token' }
    const body = { ...GITHUB, fields: { ...GITHUB.fields, token: pointer } }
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
    await call(app, 'POST', '/v1/vfs', GITHUB)
    const config = {
      mounts: {
        '/gh': {
          vfs: 'github',
          config: { token: { from: 'strukto', ref: 'github', key: 'token' } },
        },
      },
    }
    await store.putTemplate({ name: 'agent', config })
    expect((await call(app, 'GET', '/v1/vfs')).body.items[0]).not.toHaveProperty('used_by')
    expect((await call(app, 'DELETE', '/v1/vfs/github')).status).toBe(204)
    expect((await store.getTemplate('agent')).config).toEqual(config)
    expect((await call(app, 'GET', '/v1/vfs/github')).status).toBe(404)
    await call(app, 'POST', '/v1/vfs', { ...GITHUB, fields: { ...GITHUB.fields, token: 'n' } })
    expect((await store.revealEntry('vfs', 'github')).sealed).toEqual({ token: 'n' })
  })

  it('filters a list by type and name', async () => {
    const { app } = setup()
    await call(app, 'POST', '/v1/vfs', GITHUB)
    await call(app, 'POST', '/v1/vfs', { ...GITHUB, name: 'work-gh' })
    await call(app, 'POST', '/v1/vfs', { name: 'notes', type: 'notion', fields: { api_key: 'k' } })
    const names = async (query: string) =>
      (await call(app, 'GET', `/v1/vfs${query}`)).body.items.map((i) => i.name)
    expect(await names('')).toEqual(['github', 'notes', 'work-gh'])
    expect(await names('?type=github')).toEqual(['github', 'work-gh'])
    expect(await names('?q=GH')).toEqual(['work-gh'])
  })

  it('reads types off the config schemas', async () => {
    const { app } = setup()
    const vfs = await types(app, '/v1/vfs/types')
    const token = vfs.github?.find((f) => f.name === 'token')
    // Neither credential is required alone: the pair's rule is checked on a write.
    expect(token).toMatchObject({ name: 'token', type: 'string', secret: true, required: false })
    const key = vfs.github?.find((f) => f.name === 'app.private_key')
    expect(key).toMatchObject({ group: 'app', secret: true, required: true })
    expect(vfs.ram).toBeUndefined()
    const clis = await types(app, '/v1/tools/types')
    expect(clis.git).toBeUndefined()
    const auth = clis.mcp?.find((f) => f.name === 'auth.type')
    expect(auth).toMatchObject({ group: 'auth', options: ['bearer', 'header'] })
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
      body: { error: { code: 'conflict', message: 'box is used by workspaces demo' } },
    })
    expect((await call(app, 'DELETE', '/v1/vfs/box?force=true')).status).toBe(204)
    const start = await call(app, 'POST', '/v1/workspaces/demo/start')
    expect([start.status, start.body.error.message]).toEqual([
      400,
      'box is not saved as a VFS, tool or machine',
    ])
    await store.createEntry('vfs', box)
    expect((await call(app, 'POST', '/v1/workspaces/demo/start')).status).toBe(200)
    await call(app, 'POST', '/v1/vfs', GITHUB)
    expect((await call(app, 'DELETE', '/v1/vfs/github')).status).toBe(204)
    await call(app, 'DELETE', '/v1/workspaces/demo')
  })
})
