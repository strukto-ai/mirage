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

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryResourceStore } from '@struktoai/mirage-core/resources/memory'
import { Workspace } from '@struktoai/mirage-node'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../app.ts'
import { HttpError } from '../errors.ts'

const TOKEN = 'pat_saved'
const CONNECTION = '/v1/connections/work'
const WORKSPACE = '/v1/workspaces/demo'
const BASES = {
  vfs: 'airtable',
  connection: 'work',
  config: { base_ids: ['appExample'] },
}
const TABLES = { source: { cli: 'airtable' }, connection: 'work' }
const REVIEWS = { ...TABLES, interfaces: { cli: 'pulls' } }

let store: ReturnType<typeof memoryResourceStore>
let root: string
let app: ReturnType<typeof buildApp>

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'workspace-connections-'))
  store = memoryResourceStore()
  app = buildApp({ stateRoot: root, resourceStore: store })
  const saved = await app.inject({
    method: 'POST',
    url: '/v1/connections',
    payload: { type: 'airtable', name: 'work', fields: { token: TOKEN } },
  })
  expect(saved.statusCode).toBe(201)
  expect(saved.body).not.toContain(TOKEN)
  expect(saved.json()).toMatchObject({ used_by: 0 })
  expect(saved.json()).not.toHaveProperty('workspaces')
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await app.close()
  rmSync(root, { recursive: true, force: true })
})

async function expectUsage(...workspaces: string[]): Promise<void> {
  const [listed, detail] = await Promise.all([
    app.inject({ method: 'GET', url: '/v1/connections' }),
    app.inject({ method: 'GET', url: CONNECTION }),
  ])
  for (const response of [listed, detail]) {
    expect(response.statusCode, response.body).toBe(200)
    expect(response.body).not.toContain(TOKEN)
  }
  const { items } = listed.json<{ items: unknown[] }>()
  expect(items).toMatchObject([{ used_by: workspaces.length }])
  expect(items[0]).not.toHaveProperty('workspaces')
  expect(detail.json()).toMatchObject({ used_by: workspaces.length, workspaces })
}

function assertBound(token: string): void {
  const ws = app.registry.get('demo').runner.ws
  expect(ws.mount('/bases').vfs).toHaveProperty('config.token', token)
  expect(ws.clis().get('airtable')?.config).toHaveProperty('token', token)
}

async function addLiveReviews(): Promise<void> {
  const made = await app.inject({
    method: 'POST',
    url: '/v1/workspaces',
    payload: { id: 'demo', config: { mounts: {} } },
  })
  expect(made.statusCode, made.body).toBe(201)
  const added = await app.inject({
    method: 'POST',
    url: WORKSPACE + '/tools',
    payload: { tools: { reviews: REVIEWS } },
  })
  expect(added.statusCode, added.body).toBe(204)
}

describe('workspace connections', () => {
  it('does not accept SDK auth in a daemon request', async () => {
    const auth = { type: 'token', token: TOKEN }
    const block = { vfs: 'airtable', config: { ...BASES.config, auth } }
    const tool = { source: { cli: 'airtable' }, auth }
    for (const config of [
      { mounts: { '/bases': block } },
      { mounts: {}, tools: { airtable: tool } },
    ]) {
      const refused = await app.inject({
        method: 'POST',
        url: '/v1/workspaces',
        payload: { config },
      })
      expect(refused.statusCode).toBe(400)
      expect(refused.body).not.toContain(TOKEN)
    }
  })

  it('allows a GitHub connection for gh but refuses it for mounts', async () => {
    const saved = await app.inject({
      method: 'POST',
      url: '/v1/connections',
      payload: { type: 'github', name: 'code', fields: { token: TOKEN } },
    })
    expect(saved.statusCode, saved.body).toBe(201)
    const refused = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { config: { mounts: { '/src': { connection: 'code' } } } },
    })
    expect(refused.statusCode, refused.body).toBe(400)
    expect(refused.body).toContain('no default VFS')
    expect(refused.body).not.toContain(TOKEN)
    const gh = { source: { cli: 'gh' }, connection: 'code' }
    const made = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'demo', config: { mounts: {}, tools: { gh } } },
    })
    expect(made.statusCode, made.body).toBe(201)
    const ran = await app.inject({
      method: 'POST',
      url: WORKSPACE + '/shell',
      payload: { command: 'gh auth token' },
    })
    expect(ran.statusCode).toBe(200)
    expect(ran.json<{ stderr: string }>().stderr).toContain('never printed')
    expect(ran.body).not.toContain(TOKEN)
  })

  it('resolves a saved reference at start and live install', async () => {
    const key = 'MIRAGE_TEST_HOST_AIRTABLE_TOKEN'
    vi.stubEnv(key, undefined)
    const fields = { token: { from: 'env', key } }
    const changed = await app.inject({ method: 'PUT', url: CONNECTION, payload: { fields } })
    expect(changed.statusCode, changed.body).toBe(200)
    const detail = await app.inject({ method: 'GET', url: CONNECTION })
    expect(detail.json()).toMatchObject({ credential_sources: { token: 'env' } })
    expect(detail.body).not.toContain(key)
    const config = { mounts: { '/bases': BASES }, tools: { airtable: TABLES } }
    const payload = { id: 'demo', config }
    const missing = await app.inject({ method: 'POST', url: '/v1/workspaces', payload })
    expect(missing.statusCode).toBe(400)
    expect(missing.body).not.toContain(key)
    await expectUsage()

    vi.stubEnv(key, TOKEN)
    const made = await app.inject({ method: 'POST', url: '/v1/workspaces', payload })
    expect(made.statusCode, made.body).toBe(201)
    assertBound(TOKEN)
    expect(await app.registry.savedConfig('demo', null)).toEqual(config)
    vi.stubEnv(key, 'pat_rotated')
    const added = await app.inject({
      method: 'POST',
      url: WORKSPACE + '/tools',
      payload: { tools: { reviews: REVIEWS } },
    })
    expect(added.statusCode, added.body).toBe(204)
    assertBound(TOKEN)
    const ws = app.registry.get('demo').runner.ws
    expect(ws.clis().get('pulls')?.config).toHaveProperty('token', 'pat_rotated')
    expect((await app.inject({ method: 'POST', url: WORKSPACE + '/stop' })).statusCode).toBe(200)
    expect((await app.inject({ method: 'POST', url: WORKSPACE + '/start' })).statusCode).toBe(200)
    assertBound('pat_rotated')
    expect((await store.revealEntry('connection', 'work')).sealed).toEqual(fields)
    await expectUsage('demo')
  })

  it('rejects inline credentials before policy or storage', async () => {
    const refusal = vi.spyOn(app.registry, 'refusal')
    const explain = vi.spyOn(app.registry, 'explanation')
    const config = {
      connections: { local: { type: 'airtable', token: 'inline-test-token' } },
      mounts: {},
    }
    for (const [url, payload] of [
      ['/v1/workspaces', { id: 'demo', config }],
      ['/v1/workspaces?explain=true', { config }],
      ['/v1/templates', { name: 'demo', config }],
      [WORKSPACE + '/clone', { override: config }],
      ['/v1/workspaces/load', { key: 'sample.tar', override: config }],
    ] as const) {
      const response = await app.inject({ method: 'POST', url, payload })
      expect(response.statusCode, response.body).toBe(400)
      expect(response.body).toContain('mirage connection create')
      expect(response.body).not.toContain('inline-test-token')
    }
    expect(refusal).not.toHaveBeenCalled()
    expect(explain).not.toHaveBeenCalled()
    expect(await app.registry.savedConfig('demo', null)).toBeNull()
    expect((await app.inject({ method: 'GET', url: '/v1/templates' })).json()).toEqual({
      items: [],
    })
  })

  it('rechecks the inferred provider after policy', async () => {
    const target = vi.spyOn(store, 'connectionTarget').mockResolvedValue({ type: 'notion' })
    const short = { connection: 'work' }
    const config = { mounts: { '/bases': short, '/mirror': short } }
    const response = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { config },
    })
    expect(response.statusCode, response.body).toBe(400)
    expect(response.body).toContain('connection destination changed')
    expect(response.body).not.toContain(TOKEN)
    expect(target).toHaveBeenCalledExactlyOnceWith('work')
  })

  it('prevents deletion while opening a connection', async () => {
    const reveal = store.revealEntry.bind(store)
    const statuses: number[] = []
    store.revealEntry = async (kind, name) => {
      const credential = await reveal(kind, name)
      statuses.push((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode)
      return credential
    }
    const make = (id: string, mounts: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/v1/workspaces', payload: { id, config: { mounts } } })
    expect((await make('demo', { '/bases': BASES })).statusCode).toBe(201)
    expect((await app.inject({ method: 'DELETE', url: WORKSPACE })).statusCode).toBe(204)
    expect((await make('live', {})).statusCode).toBe(201)
    const tools = '/v1/workspaces/live/tools'
    const added = await app.inject({
      method: 'POST',
      url: tools,
      payload: { tools: { airtable: TABLES } },
    })
    expect(added.statusCode, added.body).toBe(204)
    expect(statuses).toEqual([409, 409])
    expect((await app.inject({ method: 'DELETE', url: tools + '/airtable' })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(204)
  })

  it.each([
    ['airtable', 'airtable', 'token', { base_ids: ['appExample'] }],
    ['discord', 'discord', 'token', { start_time: '2026-01-01T00:00:00Z' }],
    ['notion', 'ntn', 'api_key', {}],
    ['slack', 'slack', 'token', { end_time: '2026-02-01T00:00:00Z' }],
  ] as const)('binds one %s account to both consumers', async (type, cli, field, settings) => {
    const saved = await app.inject({
      method: 'POST',
      url: '/v1/connections',
      payload: { type, name: 'team', fields: { [field]: TOKEN } },
    })
    expect(saved.statusCode, saved.body).toBe(201)
    const detail = await app.inject({ method: 'GET', url: '/v1/connections/team' })
    expect(detail.json<{ sealed: string[] }>().sealed).toEqual([field])
    expect(detail.body).not.toContain(TOKEN)
    expect(saved.body).not.toContain(TOKEN)
    const config = {
      mounts: { '/data': { vfs: type, connection: 'team', config: settings } },
      tools: { work: { source: { cli }, connection: 'team' } },
    }
    const made = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'demo', config },
    })
    expect(made.statusCode, made.body).toBe(201)
    expect(made.body).not.toContain(TOKEN)
    const ws = app.registry.get('demo').runner.ws
    const key = field === 'api_key' ? 'apiKey' : field
    expect(ws.mount('/data').vfs).toHaveProperty('config.' + key, TOKEN)
    expect(ws.clis().get('work')?.config).toHaveProperty(key, TOKEN)
    expect(await app.registry.savedConfig('demo', null)).toEqual(config)
  })

  it('binds a Linear connection to the scoped CLI only', async () => {
    const saved = await app.inject({
      method: 'POST',
      url: '/v1/connections',
      payload: { type: 'linear', name: 'team', fields: { api_key: TOKEN } },
    })
    expect(saved.statusCode, saved.body).toBe(201)
    expect(saved.body).not.toContain(TOKEN)
    const refused = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'bad', config: { mounts: { '/data': { connection: 'team' } } } },
    })
    expect(refused.statusCode, refused.body).toBe(400)
    expect(refused.body).not.toContain(TOKEN)
    const tool = { source: { cli: 'linear' }, connection: 'team', config: { team_ids: ['team'] } }
    const config = { mounts: {}, tools: { work: tool } }
    const made = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'demo', config },
    })
    expect(made.statusCode, made.body).toBe(201)
    expect(made.body).not.toContain(TOKEN)
    const ws = app.registry.get('demo').runner.ws
    expect(ws.clis().get('work')?.config).toMatchObject({ apiKey: TOKEN, teamIds: ['team'] })
    expect(await app.registry.savedConfig('demo', null)).toEqual(config)
  })

  it('reopens one connection for a mount and a tool on restart', async () => {
    const short = { connection: 'work', config: BASES.config }
    const config = { mounts: { '/bases': short, '/mirror': BASES }, tools: { airtable: TABLES } }
    const made = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'demo', config },
    })
    expect(made.statusCode).toBe(201)
    expect(made.body).not.toContain(TOKEN)
    assertBound(TOKEN)
    await expectUsage('demo')
    const listed = await app.inject({ method: 'GET', url: `${WORKSPACE}/tools` })
    expect(listed.statusCode).toBe(200)
    expect(listed.body).not.toContain(TOKEN)
    const snapshot = await app.inject({ method: 'GET', url: `${WORKSPACE}/snapshot` })
    expect(snapshot.statusCode).toBe(200)
    expect(snapshot.rawPayload.includes(TOKEN)).toBe(false)

    const stopped = await app.inject({ method: 'POST', url: `${WORKSPACE}/stop` })
    expect(stopped.statusCode).toBe(200)
    expect(await app.registry.savedConfig('demo', null)).toEqual(config)
    const detail = await app.inject({ method: 'GET', url: WORKSPACE })
    expect(detail.statusCode).toBe(200)
    expect(detail.json()).toMatchObject({ mounts: [{ vfs: 'airtable' }, { vfs: 'airtable' }] })
    await expectUsage('demo')
    const refused = await app.inject({ method: 'DELETE', url: CONNECTION })
    expect(refused.statusCode).toBe(409)
    expect(refused.json()).toMatchObject({
      error: { message: 'work is used by workspaces demo', param: 'force' },
    })
    const updated = await app.inject({
      method: 'PUT',
      url: CONNECTION,
      payload: { fields: { token: 'pat_rotated' } },
    })
    expect(updated.statusCode).toBe(200)
    expect(updated.json()).toMatchObject({ used_by: 1 })
    expect(updated.json()).not.toHaveProperty('workspaces')
    expect(updated.body).not.toContain('pat_rotated')
    const started = await app.inject({ method: 'POST', url: `${WORKSPACE}/start` })
    expect(started.statusCode).toBe(200)
    expect(started.body).not.toContain('pat_rotated')
    assertBound('pat_rotated')
  })

  it('lets live tools bind a connection but refuses to retarget it', async () => {
    const made = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'demo', config: { mounts: { '/bases': BASES } } },
    })
    expect(made.statusCode).toBe(201)
    const url = `${WORKSPACE}/tools`
    const changed = { ...TABLES, config: { base_url: 'https://other.example' } }
    const refused = await app.inject({
      method: 'POST',
      url,
      payload: { tools: { airtable: changed } },
    })
    expect(refused.statusCode).toBe(400)
    expect(refused.json()).toMatchObject({ error: { code: 'invalid_request' } })
    expect(refused.body).not.toContain(TOKEN)
    const ws = app.registry.get('demo').runner.ws
    expect(ws.clis().has('airtable')).toBe(false)
    const updated = await app.inject({
      method: 'PUT',
      url: CONNECTION,
      payload: { fields: { token: 'pat_rotated' } },
    })
    expect(updated.statusCode).toBe(200)
    const added = await app.inject({
      method: 'POST',
      url,
      payload: { tools: { airtable: TABLES } },
    })
    expect(added.statusCode).toBe(204)
    expect(ws.mount('/bases').vfs).toHaveProperty('config.token', TOKEN)
    expect(ws.clis().get('airtable')?.config).toHaveProperty('token', 'pat_rotated')
  })

  it('tracks only successful live installs by source name', async () => {
    const made = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'demo', config: { mounts: {} } },
    })
    expect(made.statusCode, made.body).toBe(201)
    const url = `${WORKSPACE}/tools`
    const bad = { source: { cli: 'git' }, connection: 'work' }
    const failed = await app.inject({
      method: 'POST',
      url,
      payload: { tools: { reviews: REVIEWS, bad } },
    })
    expect(failed.statusCode).toBe(400)
    await expectUsage()

    const payload = { tools: { reviews: REVIEWS } }
    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: `${url}/pulls` })).statusCode).toBe(404)
    await expectUsage('demo')
    expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(409)
    expect((await app.inject({ method: 'DELETE', url: `${url}/reviews` })).statusCode).toBe(204)
    await expectUsage()

    expect((await app.inject({ method: 'POST', url, payload })).statusCode).toBe(204)
    expect((await app.inject({ method: 'POST', url: `${WORKSPACE}/stop` })).statusCode).toBe(200)
    await expectUsage()
    expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(204)
  })

  it('protects a live tool connection until the runner stops', async () => {
    await addLiveReviews()
    const duringStop = vi.fn(async () => {
      expect(app.registry.visible('demo', null)).toBeNull()
      await expectUsage('demo')
      expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(409)
    })
    app.registry.get('demo').beforeStop = duringStop
    const stopped = await app.inject({ method: 'POST', url: WORKSPACE + '/stop' })
    expect(stopped.statusCode, stopped.body).toBe(200)
    expect(duringStop).toHaveBeenCalledOnce()
    await expectUsage()
    expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(204)
  })

  async function whileRetiringReviews(check: () => Promise<void>): Promise<void> {
    await addLiveReviews()
    const ws = app.registry.get('demo').runner.ws
    const install = ws.registry.tools.bySource('reviews')
    if (!install) throw new Error('expected a live reviews tool')
    const release = install.activity.acquire()
    let stop = (): void => undefined
    const unpublished = new Promise<void>((resolve) => {
      stop = ws.onToolsChanged(resolve)
    })
    const removing = app.inject({ method: 'DELETE', url: WORKSPACE + '/tools/reviews' })
    try {
      await unpublished
      expect(ws.registry.tools.bySource('reviews')).toBeUndefined()
      await expectUsage('demo')
      await check()
      expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(409)
    } finally {
      stop()
      release()
      expect((await removing).statusCode).toBe(204)
    }
  }

  it('keeps the last call protected when a second removal finds no tool', async () => {
    await whileRetiringReviews(async () => {
      const duplicate = await app.inject({ method: 'DELETE', url: WORKSPACE + '/tools/reviews' })
      expect(duplicate.statusCode).toBe(404)
      await expectUsage('demo')
    })
    await expectUsage()
    expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(204)
  })

  it('tracks the retiring tool separately when its source name is reused', async () => {
    const replacement = '/v1/connections/team'
    const usage = async (url: string) => {
      const detail = await app.inject({ method: 'GET', url })
      expect(detail.statusCode).toBe(200)
      return detail.json<{ used_by: number; workspaces: string[] }>()
    }
    await whileRetiringReviews(async () => {
      const saved = await app.inject({
        method: 'POST',
        url: '/v1/connections',
        payload: { type: 'airtable', name: 'team', fields: { token: 'pat_replacement' } },
      })
      expect(saved.statusCode, saved.body).toBe(201)
      const added = await app.inject({
        method: 'POST',
        url: WORKSPACE + '/tools',
        payload: { tools: { reviews: { ...REVIEWS, connection: 'team' } } },
      })
      expect(added.statusCode, added.body).toBe(204)
      expect(await usage(CONNECTION)).toMatchObject({ used_by: 1, workspaces: ['demo'] })
      expect(await usage(replacement)).toMatchObject({ used_by: 1, workspaces: ['demo'] })
    })
    expect(await usage(CONNECTION)).toMatchObject({ used_by: 0, workspaces: [] })
    expect(await usage(replacement)).toMatchObject({ used_by: 1, workspaces: ['demo'] })
    expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: replacement })).statusCode).toBe(409)
  })

  it.each([false, true])(
    'reconciles interrupted tool removal after commit = %s',
    async (committed) => {
      await addLiveReviews()
      const ws = app.registry.get('demo').runner.ws
      const remove = ws.removeTool.bind(ws)
      vi.spyOn(ws, 'removeTool').mockImplementationOnce(async (name) => {
        if (committed) await remove(name)
        throw new HttpError('conflict', 'removal interrupted')
      })
      const response = await app.inject({ method: 'DELETE', url: WORKSPACE + '/tools/reviews' })
      expect(response.statusCode).toBe(409)
      expect(response.body).toContain('removal interrupted')
      expect(ws.clis().has('pulls')).toBe(!committed)
      await expectUsage(...(committed ? [] : ['demo']))
    },
  )

  it('retries a clone if an unreserved binding appears', async () => {
    const made = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'demo', config: { mounts: {} } },
    })
    expect(made.statusCode, made.body).toBe(201)
    const claim = app.registry.claim.bind(app.registry)
    vi.spyOn(app.registry, 'claim').mockImplementationOnce(async (...args) => {
      const result = await claim(...args)
      const added = await app.inject({
        method: 'POST',
        url: WORKSPACE + '/tools',
        payload: { tools: { reviews: REVIEWS } },
      })
      expect(added.statusCode, added.body).toBe(204)
      return result
    })
    const clone = () =>
      app.inject({ method: 'POST', url: WORKSPACE + '/clone', payload: { id: 'copy' } })
    const refused = await clone()
    expect(refused.statusCode, refused.body).toBe(409)
    expect(refused.body).toContain('tool connections changed during clone')
    await expectUsage('demo')
    const retry = await clone()
    expect(retry.statusCode, retry.body).toBe(201)
    await expectUsage('copy', 'demo')
  })

  it('keeps a cloned live binding when the source is removed during rebuild', async () => {
    await addLiveReviews()
    const rebuild = Workspace.fromState.bind(Workspace)
    const restore = vi.spyOn(Workspace, 'fromState').mockImplementationOnce(async (...args) => {
      const removed = await app.inject({ method: 'DELETE', url: WORKSPACE + '/tools/reviews' })
      expect(removed.statusCode, removed.body).toBe(204)
      const refused = await app.inject({ method: 'DELETE', url: CONNECTION })
      expect(refused.statusCode).toBe(409)
      expect(refused.body).toContain('connection change in progress')
      return rebuild(...args)
    })
    try {
      const clone = await app.inject({
        method: 'POST',
        url: WORKSPACE + '/clone',
        payload: { id: 'copy' },
      })
      expect(clone.statusCode, clone.body).toBe(201)
    } finally {
      restore.mockRestore()
    }
    expect(app.registry.get('copy').runner.ws.clis().has('pulls')).toBe(true)
    await expectUsage('copy')
    expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(409)
    expect((await app.inject({ method: 'DELETE', url: '/v1/workspaces/copy' })).statusCode).toBe(
      204,
    )
    expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(204)
  })

  it('counts only the bindings each clone keeps', async () => {
    const config = { mounts: { '/bases': BASES }, tools: { reviews: REVIEWS } }
    const made = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { id: 'demo', config },
    })
    expect(made.statusCode, made.body).toBe(201)
    const mounts = { mounts: { '/bases/': { vfs: 'ram' } } }
    const tools = { tools: { reviews: { config: { token: TOKEN } } } }
    for (const [id, override] of [
      ['kept', {}],
      ['browse', tools],
      ['review', mounts],
      ['replaced', { ...mounts, ...tools }],
    ] as const) {
      const clone = await app.inject({
        method: 'POST',
        url: `${WORKSPACE}/clone`,
        payload: { id, override },
      })
      expect(clone.statusCode, clone.body).toBe(201)
      expect(clone.body).not.toContain(TOKEN)
    }
    await expectUsage('browse', 'demo', 'kept', 'review')
    expect((await app.inject({ method: 'POST', url: `${WORKSPACE}/stop` })).statusCode).toBe(200)
    for (const id of ['demo', 'kept', 'browse']) {
      expect((await app.inject({ method: 'DELETE', url: `/v1/workspaces/${id}` })).statusCode).toBe(
        204,
      )
    }
    await expectUsage('review')
    expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(409)
    const removed = await app.inject({
      method: 'DELETE',
      url: '/v1/workspaces/review/tools/reviews',
    })
    expect(removed.statusCode).toBe(204)
    await expectUsage()
    expect((await app.inject({ method: 'DELETE', url: CONNECTION })).statusCode).toBe(204)
  })

  it('refuses to supply arbitrary fields from a connection', async () => {
    const pointer = { from: 'strukto', ref: 'work', key: 'token' }
    for (const config of [
      { mounts: { '/': { ...BASES, connection: 'missing' } } },
      { mounts: { '/': { vfs: 'ram', connection: 'work' } } },
      { mounts: { '/bases': BASES }, env: { TOKEN: { ...pointer, readonly: true } } },
      {
        mounts: { '/bases': BASES },
        tools: { airtable: { source: { cli: 'airtable' }, config: { token: pointer } } },
      },
    ]) {
      const refused = await app.inject({
        method: 'POST',
        url: '/v1/workspaces',
        payload: { config },
      })
      expect(refused.statusCode).toBe(400)
      expect(refused.body).not.toContain(TOKEN)
    }
  })
})
