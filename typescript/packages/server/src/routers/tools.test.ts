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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../app.ts'
import * as mcp from '../mcp/server.ts'

const apps: ReturnType<typeof buildApp>[] = []

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})

async function workspace(monty = false): Promise<{ app: ReturnType<typeof buildApp>; id: string }> {
  const app = buildApp()
  apps.push(app)
  const res = await app.inject({
    method: 'POST',
    url: '/v1/workspaces',
    payload: {
      config: {
        mounts: { '/': { vfs: 'ram', mode: monty ? 'exec' : 'write' } },
        ...(monty ? { machines: { py: { provider: 'in_process', runtime: 'monty' } } } : {}),
      },
    },
  })
  expect(res.statusCode).toBe(201)
  return { app, id: res.json<{ id: string }>().id }
}

async function tool(
  app: ReturnType<typeof buildApp>,
  id: string,
  name: string,
  payload: Record<string, unknown>,
): Promise<{ text: string; is_error: boolean; cell_id?: string }> {
  const res = await app.inject({
    method: 'POST',
    url: `/v1/workspaces/${id}/tools/${name}`,
    payload,
  })
  expect(res.statusCode).toBe(200)
  return res.json()
}

describe('the tool routes', () => {
  it('joins a code cell from the previous request and consumes it once', async () => {
    const { app, id } = await workspace(true)
    const other = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${id}/sessions`,
      payload: { session_id: 'other' },
    })
    expect(other.statusCode).toBe(201)
    const started = await tool(app, id, 'code_execute', { code: 'print(42)', yield_time_ms: 0 })
    expect(started.cell_id).toBeTruthy()
    expect(started.text).toContain(started.cell_id)
    const wait = { cell_id: started.cell_id }
    expect(
      await tool(app, id, 'code_wait?session_id=other', { ...wait, terminate: true }),
    ).toMatchObject({ is_error: true })
    expect(await tool(app, id, 'code_wait', wait)).toEqual({
      text: 'Script completed\n42\n',
      is_error: false,
    })
    expect(await tool(app, id, 'call', { name: 'code_wait', arguments: wait })).toMatchObject({
      is_error: true,
    })
  })
  it('answer every tool over HTTP', async () => {
    const { app, id } = await workspace()
    const written = await tool(app, id, 'write', { path: '/src/a.py', content: 'Needle\n' })
    const read = await tool(app, id, 'read', { path: '/src/a.py' })
    const edited = await tool(app, id, 'edit', {
      path: '/src/a.py',
      old_string: 'Needle',
      new_string: 'pin',
    })
    const listed = await tool(app, id, 'ls', { path: '/src' })
    const found = await tool(app, id, 'grep', { pattern: 'PIN', path: '/src', ignore_case: true })
    const globbed = await tool(app, id, 'glob', { pattern: '**/*.py' })
    const shelled = await tool(app, id, 'shell', { command: 'echo hi' })
    expect(written).toEqual({ text: 'Written: /src/a.py', is_error: false })
    expect(read).toEqual({ text: '     1\tNeedle\n', is_error: false })
    expect(edited.is_error).toBe(false)
    expect(listed.text).toBe('a.py\n')
    expect(found).toEqual({ text: '/src/a.py:1:pin\n', is_error: false })
    expect(globbed).toEqual({ text: '/src/a.py\n', is_error: false })
    expect(shelled).toEqual({ text: 'hi\n', is_error: false })
  })

  it('keep the session stamps across requests', async () => {
    const { app, id } = await workspace()
    await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${id}/shell`,
      payload: { command: 'echo one > /a' },
    })
    const refused = await tool(app, id, 'write', { path: '/a', content: 'x' })
    await tool(app, id, 'read', { path: '/a' })
    const written = await tool(app, id, 'write', { path: '/a', content: 'x' })
    expect(refused.is_error).toBe(true)
    expect(written.is_error).toBe(false)
  })

  it('refuse bad arguments and unknown targets', async () => {
    const { app, id } = await workspace()
    const bad = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${id}/tools/read`,
      payload: {},
    })
    const ws = await app.inject({
      method: 'POST',
      url: '/v1/workspaces/nope/tools/read',
      payload: { path: '/a' },
    })
    const session = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${id}/tools/read?session_id=nope`,
      payload: { path: '/a' },
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json()).toEqual({
      error: {
        code: 'invalid_request',
        message: "arguments do not fit tool read's input schema",
      },
    })
    expect(ws.statusCode).toBe(404)
    expect(ws.json()).toEqual({ error: { code: 'not_found', message: 'workspace not found' } })
    expect(session.statusCode).toBe(404)
    expect(session.json()).toEqual({ error: { code: 'not_found', message: 'session not found' } })
  })
  it('cancel the shell when the caller disconnects', async () => {
    const app = buildApp({ allowedHosts: ['*'] })
    apps.push(app)
    const res = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { config: { mounts: { '/': { vfs: 'ram', mode: 'write' } } } },
    })
    const id = res.json<{ id: string }>().id
    const base = await app.listen({ host: '127.0.0.1', port: 0 })
    const stop = new AbortController()
    const calling = fetch(`${base}/v1/workspaces/${id}/tools/shell`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: 'sleep 20' }),
      signal: stop.signal,
    })
    const job = await vi.waitFor(() => {
      const entry = app.jobs.requests().find((request) => request.workspaceId === id)
      if (entry?.line.record.state !== 'running') throw new Error('the shell never started')
      return entry
    })
    stop.abort()
    await expect(calling).rejects.toThrow()
    await vi.waitFor(() => {
      expect(job.line.record.signal).toBe(2)
    })
  })

  it('describes only installed GraphQL queries over HTTP', async () => {
    const app = buildApp()
    apps.push(app)
    const config = { base_url: 'https://example.invalid/graphql' }
    const query = 'query ListTeams($first: Int!) { groups: teams(first: $first) { id } }'
    const tracker = { source: { graphql: query }, config, interfaces: { cli: 'work', mcp: true } }
    const created = await app.inject({
      method: 'POST',
      url: '/v1/workspaces',
      payload: { config: { mounts: {}, tools: { tracker } } },
    })
    expect(created.statusCode, created.body).toBe(201)
    const url = `/v1/workspaces/${created.json<{ id: string }>().id}/tools`
    const invalid = {
      source: { graphql: query + ' mutation RemoveTeam { removeTeam }' },
      config,
    }
    const rejected = await app.inject({ method: 'POST', url, payload: { tools: { invalid } } })
    expect(rejected.statusCode, rejected.body).toBe(400)
    const found = await app.inject({
      method: 'POST',
      url: `${url}/search`,
      payload: { query: 'ListTeams' },
    })
    expect(found.statusCode, found.body).toBe(200)
    expect(found.json()).toMatchObject({
      items: [
        {
          source: 'tracker',
          cli: 'work list-teams',
          mcp: 'mcp__tracker__list_teams',
          readOnlyHint: true,
          inputSchema: {
            type: 'object',
            properties: { first: { type: 'integer' } },
            required: ['first'],
          },
          outputSchema: { type: 'object', properties: { groups: {} } },
        },
      ],
    })
  })

  it.each(['work', false])('rebuilds GraphQL results on HTTP clone with cli=%s', async (cli) => {
    const { app, id } = await workspace()
    const root = `/v1/workspaces/${id}`
    const endpoint = { base_url: 'https://example.invalid/graphql' }
    const tracker = {
      source: { graphql: 'query Scores { score }' },
      config: { ...endpoint, schema_sdl: 'type Query { score: Int! }' },
      interfaces: { cli, mcp: true },
    }
    const added = await app.inject({
      method: 'POST',
      url: `${root}/tools`,
      payload: { tools: { tracker } },
    })
    expect(added.statusCode, added.body).toBe(204)
    for (const [config, expected] of [
      [{ ...endpoint, schema_sdl: 'type Query { score: String! }' }, { type: 'string' }],
      [endpoint, {}],
      [{ ...endpoint, schema_sdl: 'type Query { other: Int }' }, null],
    ] as const) {
      const override = { tools: { tracker: { config } } }
      const clone = await app.inject({
        method: 'POST',
        url: `${root}/clone`,
        payload: { override },
      })
      if (expected === null) {
        expect(clone.statusCode, clone.body).toBe(400)
        continue
      }
      expect(clone.statusCode, clone.body).toBe(201)
      const found = await app.inject({
        method: 'POST',
        url: `/v1/workspaces/${clone.json<{ id: string }>().id}/tools/search`,
        payload: { query: 'Scores' },
      })
      expect(found.statusCode, found.body).toBe(200)
      const [hit] = found.json<{ items: { cli?: string; mcp: string; outputSchema: unknown }[] }>()
        .items
      expect(hit?.outputSchema).toEqual({ type: 'object', properties: { score: expected } })
      expect(hit?.cli).toBe(cli ? 'work scores' : undefined)
      expect(hit?.mcp).toBe('mcp__tracker__scores')
    }
  })

  it('uses live registrations and profiles for discovery and calls', async () => {
    const { app, id } = await workspace(true)
    const root = `/v1/workspaces/${id}`
    const tools = `${root}/tools`
    expect((await app.inject({ method: 'GET', url: tools })).json()).toEqual({ items: [] })
    const registered = await app.inject({
      method: 'POST',
      url: tools,
      payload: {
        tools: {
          repo: { source: { cli: 'git' }, interfaces: { cli: false, mcp: true, code_mode: false } },
          private: {
            source: { cli: 'git' },
            interfaces: { cli: false, mcp: false, code_mode: true },
          },
        },
      },
    })
    expect(registered.statusCode, registered.body).toBe(204)
    const entries = (await app.inject({ method: 'GET', url: tools })).json<{
      items: { name: string }[]
    }>().items
    expect(entries).toContainEqual({
      name: 'repo',
      kind: 'cli',
      cli: null,
      mcp: true,
      code_mode: false,
    })
    const search = { query: ' version ', mcp: true, limit: 1 }
    const found = await app.inject({ method: 'POST', url: `${tools}/search`, payload: search })
    const { items } = found.json<{ items: { source: string; mcp: string }[] }>()
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({
      source: 'repo',
      mcp: 'mcp__repo__version',
      inputSchema: { type: 'object' },
    })
    expect(items[0]).not.toHaveProperty('cli')
    expect(items[0]).not.toHaveProperty('code_mode')
    const call = { name: items[0]?.mcp, arguments: {} }
    const result = await tool(app, id, 'call', call)
    expect(result.text).toMatch(/^git version /)
    expect(result.is_error).toBe(false)
    const coding = await app.inject({
      method: 'POST',
      url: `${tools}/search`,
      payload: { query: 'version', code_mode: true, limit: 1 },
    })
    const code = coding.json<{ items: { code_mode: { monty: string } }[] }>().items[0]
    expect(code?.code_mode).toEqual({ monty: 'mcp__private__version' })
    expect(code).not.toHaveProperty('mcp')
    const hidden = { name: code?.code_mode.monty, arguments: {} }
    expect(
      (await app.inject({ method: 'POST', url: `${tools}/call`, payload: hidden })).statusCode,
    ).toBe(404)
    const created = await app.inject({
      method: 'POST',
      url: `${root}/sessions`,
      payload: { session_id: 'agent' },
    })
    expect(created.statusCode).toBe(201)
    const query = { session_id: 'agent' }
    expect((await app.inject({ method: 'GET', url: tools, query })).json()).toEqual({
      items: entries,
    })
    const restricted = await app.inject({
      method: 'PATCH',
      url: `${root}/sessions/agent`,
      payload: { profile: { commands: { repo: 'deny' } } },
    })
    expect(restricted.statusCode).toBe(200)
    const listed = (await app.inject({ method: 'GET', url: tools, query })).json<{
      items: { name: string }[]
    }>()
    expect(listed.items.map((item) => item.name)).not.toContain('repo')
    const restrictedSearch = await app.inject({
      method: 'POST',
      url: `${tools}/search`,
      query,
      payload: search,
    })
    expect(restrictedSearch.json()).toEqual({ items: [] })
    const denied = await app.inject({ method: 'POST', url: `${tools}/call`, query, payload: call })
    expect(denied.statusCode).toBe(404)
    for (const [method, params] of [
      ['tools/list', {}],
      ['tools/call', call],
      ['tools/call', hidden],
    ] as const) {
      const response = await app.inject({
        method: 'POST',
        url: `${root}/rpc`,
        query,
        payload: { jsonrpc: '2.0', id: 1, method, params },
      })
      if (method === 'tools/list') {
        const { result } = response.json<{ result: { tools: { name: string }[] } }>()
        expect(result.tools.some((t) => t.name.startsWith('mcp__'))).toBe(false)
      } else {
        expect(response.json()).toMatchObject({ error: { code: -32602 } })
      }
    }
    expect(
      await tool(app, id, 'call', { name: 'shell', arguments: { command: 'echo hi' } }),
    ).toEqual({ text: 'hi\n', is_error: false })
  })

  it('keeps the source name for search and calls when the CLI has an alias', async () => {
    const { app, id } = await workspace()
    const url = `/v1/workspaces/${id}/tools`
    const repo = {
      source: { cli: 'git' },
      interfaces: { cli: 'vcs', mcp: true, code_mode: false },
    }
    const added = await app.inject({ method: 'POST', url, payload: { tools: { repo } } })
    expect(added.statusCode, added.body).toBe(204)
    const [source] = (await app.inject({ method: 'GET', url })).json<{
      items: { name: string }[]
    }>().items
    expect(source).toEqual({ name: 'repo', kind: 'cli', cli: 'vcs', mcp: true, code_mode: false })
    const found = await app.inject({
      method: 'POST',
      url: `${url}/search`,
      payload: { query: 'vcs version', limit: 1 },
    })
    const [match] = found.json<{ items: { mcp: string }[] }>().items
    expect(match).toMatchObject({
      source: source?.name,
      cli: 'vcs version',
      mcp: 'mcp__repo__version',
    })
    const result = await tool(app, id, 'call', { name: match?.mcp, arguments: {} })
    expect(result.text).toMatch(/^git version /)
    expect((await app.inject({ method: 'DELETE', url: `${url}/vcs` })).statusCode).toBe(404)
    const removed = await app.inject({ method: 'DELETE', url: `${url}/repo` })
    expect([removed.statusCode, removed.body]).toEqual([204, ''])
    expect((await app.inject({ method: 'GET', url })).json()).toEqual({ items: [] })
    const empty = await app.inject({
      method: 'POST',
      url: `${url}/search`,
      payload: { query: 'version' },
    })
    expect(empty.json()).toEqual({ items: [] })
    const stale = await app.inject({
      method: 'POST',
      url: `${url}/call`,
      payload: { name: match?.mcp, arguments: {} },
    })
    expect(stale.statusCode).toBe(404)
    const missing = await app.inject({ method: 'DELETE', url: `${url}/repo` })
    expect(missing.statusCode).toBe(404)
    expect(missing.json()).toEqual({
      error: { code: 'not_found', message: 'tool source not found' },
    })
  })

  it('does not send a resolved call to a reinstalled source', async () => {
    const { app, id } = await workspace()
    const ws = app.registry.get(id).runner.ws
    const tools = { repo: { source: { cli: 'git' }, interfaces: { mcp: true } } }
    await ws.addTools(tools)
    const resolve = mcp.resolveTool
    const swap = vi.spyOn(mcp, 'resolveTool').mockImplementationOnce(async (operations, name) => {
      const resolved = await resolve(operations, name)
      await ws.removeTool('repo')
      await ws.addTools(tools)
      return resolved
    })
    const request = { name: 'mcp__repo__version', arguments: {} }
    try {
      expect(await tool(app, id, 'call', request)).toEqual({
        text: 'mcp__repo__version: tool unavailable',
        is_error: true,
      })
    } finally {
      swap.mockRestore()
    }
    expect((await tool(app, id, 'call', request)).text).toMatch(/^git version /)
  })

  it('validates the discovery and call requests', async () => {
    const { app, id } = await workspace()
    const tools = `/v1/workspaces/${id}/tools`
    expect(
      (await app.inject({ method: 'GET', url: `${tools}?session_id=absent` })).statusCode,
    ).toBe(404)
    for (const payload of [
      {},
      { query: ' ' },
      { query: 'x'.repeat(257) },
      { query: 'x', limit: 0 },
      { query: 'x', limit: 101 },
      { query: 'x', limit: 1.5 },
      { query: 'x', mcp: 'yes' },
      { query: 'x', unknown: true },
    ]) {
      const r = await app.inject({ method: 'POST', url: `${tools}/search`, payload })
      expect(r.statusCode, r.body).toBe(400)
    }
    for (const payload of [
      {},
      { name: 'read' },
      { name: 'read', arguments: [] },
      { name: 'read', arguments: {} },
      { name: 'read', arguments: { path: '/a' }, extra: true },
    ]) {
      const r = await app.inject({ method: 'POST', url: `${tools}/call`, payload })
      expect(r.statusCode, r.body).toBe(400)
    }
  })
})
