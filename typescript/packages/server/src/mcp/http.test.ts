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

import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../app.ts'
import type { AuthConfig } from '../auth/index.ts'

const CONFIG = { config: { mounts: { '/': { vfs: 'ram', mode: 'write' } } } }
const apps: ReturnType<typeof buildApp>[] = []
const clients: Client[] = []

async function daemon(
  authConfig?: AuthConfig,
): Promise<{ base: string; app: ReturnType<typeof buildApp> }> {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-mcp-http-'))
  const app = buildApp({
    allowedHosts: ['*'],
    pidFile: join(dir, 'daemon.pid'),
    ...(authConfig === undefined ? {} : { authConfig }),
  })
  apps.push(app)
  await app.listen({ host: '127.0.0.1', port: 0 })
  const address = app.server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { base: `http://127.0.0.1:${String(address.port)}`, app }
}

async function createWorkspace(
  base: string,
  headers: Record<string, string> = {},
): Promise<string> {
  const created = await fetch(`${base}/v1/workspaces`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(CONFIG),
  })
  expect(created.status).toBe(201)
  return ((await created.json()) as { id: string }).id
}

async function connect(url: string, headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: 'mirage-test', version: '1.0.0' })
  clients.push(client)
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }),
  )
  return client
}

async function call(url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const result = await (await connect(url)).callTool({ name, arguments: args })
  const first = (result.content as { text?: string }[])[0]
  return first?.text ?? ''
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close()
  for (const app of apps.splice(0)) await app.close()
})

describe('the MCP endpoint over HTTP', () => {
  it('flushes code progress before replying and buffers notifications after timeout', async () => {
    const { base } = await daemon()
    const created = await fetch(`${base}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        config: {
          mounts: { '/': { vfs: 'ram', mode: 'EXEC' } },
          machines: { py: { provider: 'in_process', runtime: 'monty' } },
        },
      }),
    })
    const { id } = (await created.json()) as { id: string }
    const client = await connect(`${base}/v1/workspaces/${id}/mcp`)
    const updates: string[] = []
    const onprogress = (update: { message?: string | undefined }) => {
      updates.push(update.message ?? '')
    }
    const result = await client.callTool(
      { name: 'code_execute', arguments: { code: "notify('ready')\nprint(42)" } },
      { onprogress },
    )
    expect(result.content).toEqual([{ type: 'text', text: '[Notification] ready\n42\n' }])
    expect(updates).toEqual(['[Notification] ready'])
    const started = await client.callTool(
      { name: 'code_execute', arguments: { code: "notify('after')", yield_time_ms: 0 } },
      { onprogress },
    )
    const cell = started.structuredContent as { cell_id: string }
    const done = await client.callTool({ name: 'code_wait', arguments: { cell_id: cell.cell_id } })
    expect(done.content).toEqual([
      { type: 'text', text: 'Script completed\n[Notification] after\n' },
    ])
    expect(updates).toEqual(['[Notification] ready'])
  })

  it('serves the tools', async () => {
    const { base } = await daemon()
    const client = await connect(`${base}/v1/workspaces/${await createWorkspace(base)}/mcp`)
    const tools = (await client.listTools()).tools.map((t) => t.name).sort()
    const written = await client.callTool({
      name: 'write',
      arguments: { path: '/a.txt', content: 'hi\n' },
    })
    const read = await client.callTool({ name: 'read', arguments: { path: '/a.txt' } })
    expect(tools).toEqual([
      'edit',
      'glob',
      'grep',
      'ls',
      'read',
      'shell',
      'tools_list',
      'tools_search',
      'write',
    ])
    expect(written.isError).not.toBe(true)
    expect((read.content as { text: string }[])[0]?.text).toBe('     1\thi\n')
  })

  it('keeps the session between requests', async () => {
    const { base } = await daemon()
    const url = `${base}/v1/workspaces/${await createWorkspace(base)}/mcp`
    await call(url, 'shell', { command: 'mkdir /d && cd /d' })
    expect(await call(url, 'shell', { command: 'pwd' })).toBe('/d\n')
  })

  it('runs in the session session_id names', async () => {
    const { base } = await daemon()
    const id = await createWorkspace(base)
    await fetch(`${base}/v1/workspaces/${id}/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: 'agent' }),
    })
    const url = `${base}/v1/workspaces/${id}/mcp`
    await call(`${url}?session_id=agent`, 'shell', { command: 'mkdir /d && cd /d' })
    expect(await call(`${url}?session_id=agent`, 'shell', { command: 'pwd' })).toBe('/d\n')
    expect(await call(url, 'shell', { command: 'pwd' })).toBe('/\n')
  })

  it("guards the next request's edit with this request's read", async () => {
    const { base, app } = await daemon()
    const id = await createWorkspace(base)
    const url = `${base}/v1/workspaces/${id}/mcp`
    await call(url, 'write', { path: '/a.txt', content: 'first' })
    await call(url, 'read', { path: '/a.txt' })
    await app.registry.get(id).runner.ws.vfs.write('/a.txt', 'external')
    const stale = await call(url, 'edit', {
      path: '/a.txt',
      old_string: 'external',
      new_string: 'x',
    })
    expect(stale).toContain('changed since it was read')
  })

  it('answers an unknown workspace or session with 404', async () => {
    const { base } = await daemon()
    const id = await createWorkspace(base)
    const post = (path: string): Promise<Response> =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    const workspace = await post('/v1/workspaces/nope/mcp')
    const session = await post(`/v1/workspaces/${id}/mcp?session_id=nope`)
    expect(workspace.status).toBe(404)
    expect(await workspace.json()).toEqual({
      error: { code: 'not_found', message: 'workspace not found' },
    })
    expect(session.status).toBe(404)
    expect(await session.json()).toEqual({
      error: { code: 'not_found', message: 'session not found' },
    })
  })

  it('applies workspace admission before installing tools over MCP', async () => {
    const { base, app } = await daemon()
    const root = `${base}/v1/workspaces/${await createWorkspace(base)}`
    const client = await connect(`${root}/mcp?manage_tools=true`)
    const args = { tools: { repo: { source: { cli: 'git' } } } }
    const refusal = vi
      .spyOn(app.registry, 'refusal')
      .mockResolvedValueOnce({ kind: 'deny', reason: 'private-value' })
    const failed = await client.callTool({ name: 'tools_add', arguments: args })
    expect(refusal).toHaveBeenCalledWith(args, null)
    expect(failed.isError).toBe(true)
    const text = (failed.content as { text: string }[])[0]?.text
    expect(text).toContain('policy_refused')
    expect(text).not.toContain('private-value')
    expect(
      (await client.callTool({ name: 'tools_list', arguments: {} })).structuredContent,
    ).toEqual({ items: [] })
  })

  it('keeps tool management opt-in for each connection sharing a session', async () => {
    const { base } = await daemon()
    const url = `${base}/v1/workspaces/${await createWorkspace(base)}/mcp`
    const manager = await connect(`${url}?calls=all&manage_tools=true`)
    const reader = await connect(`${url}?calls=all`)
    const repo = { source: { cli: 'git' }, interfaces: { cli: 'vcs', mcp: true } }
    const add = { name: 'tools_add', arguments: { tools: { repo } } }
    const remove = { name: 'tools_remove', arguments: { name: 'repo' } }
    const names = (await manager.listTools()).tools.map((t) => t.name)
    expect(names).toEqual(expect.arrayContaining(['tools_add', 'tools_remove', 'vfs_read']))
    for (const request of [add, remove]) {
      await expect(reader.callTool(request)).rejects.toThrow(/not found/)
    }
    const gh = { source: { cli: 'gh' }, connection: 'work' }
    const refused = await manager.callTool({ name: 'tools_add', arguments: { tools: { gh } } })
    expect(refused).toMatchObject({
      isError: true,
      content: [{ text: 'Only the host can attach a connection.' }],
    })
    expect((await manager.callTool(add)).isError).not.toBe(true)
    expect((await manager.callTool(add)).isError).toBe(true)
    const result = await reader.callTool({ name: 'tools_list', arguments: {} })
    const payload: unknown = JSON.parse((result.content as { text: string }[])[0]?.text ?? '')
    expect(result.structuredContent).toEqual(payload)
    expect(payload).toMatchObject({ items: [{ name: 'repo' }] })
    const search = {
      name: 'tools_search',
      arguments: { query: 'vcs version', mcp: true, limit: 1 },
    }
    const match = await reader.callTool(search)
    const [row] = (match.structuredContent as { items: { mcp: string }[] }).items
    if (!row) throw new Error('Expected a version tool')
    expect(row.mcp).toBe('mcp__repo__version')
    expect(row).not.toHaveProperty('cli')
    const called = await reader.callTool({ name: row.mcp, arguments: {} })
    expect((called.content as { text: string }[])[0]?.text).toMatch(/^git version /)
    expect(
      (await manager.callTool({ name: 'tools_remove', arguments: { name: 'vcs' } })).isError,
    ).toBe(true)
    expect((await manager.callTool(remove)).isError).not.toBe(true)
    expect((await reader.callTool(search)).structuredContent).toEqual({ items: [] })
    for (const value of ['yes', 'false&manage_tools=true']) {
      const refused = await fetch(`${url}?manage_tools=${value}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      expect(refused.status).toBe(400)
    }
  })

  it('ends an active subscription before the daemon waits for HTTP connections', async () => {
    const { app, base } = await daemon()
    const client = new Client(
      { name: 'mirage-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    )
    clients.push(client)
    const url = `${base}/v1/workspaces/${await createWorkspace(base)}/mcp`
    await client.connect(new StreamableHTTPClientTransport(new URL(url)))
    const subscription = await client.listen({ toolsListChanged: true })
    await app.close()
    expect(await subscription.closed).toBe('graceful')
  })

  it('shows live registrations in an existing MCP session', async () => {
    const { base } = await daemon()
    const root = `${base}/v1/workspaces/${await createWorkspace(base)}`
    const client = new Client(
      { name: 'mirage-test', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    )
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(`${root}/mcp`)))
    expect(client.getServerCapabilities()?.tools?.listChanged).toBe(true)
    const listen = await client.listen({ toolsListChanged: true })
    expect(listen.honoredFilter.toolsListChanged).toBe(true)
    const changed = () =>
      new Promise<void>((resolve) => {
        client.setNotificationHandler('notifications/tools/list_changed', () => {
          resolve()
        })
      })
    const name = 'mcp__repo__version'
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(name)
    const repo = { source: { cli: 'git' }, interfaces: { cli: false, mcp: true } }
    const added = changed()
    const res = await fetch(`${root}/tools`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tools: { repo } }),
    })
    expect(res.status).toBe(204)
    await added
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(name)
    const result = await client.callTool({ name, arguments: {} })
    expect((result.content as { text: string }[])[0]?.text).toMatch(/^git version /)
    const deleted = changed()
    const removed = await fetch(`${root}/tools/repo`, { method: 'DELETE' })
    expect(removed.status).toBe(204)
    await deleted
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(name)
    await expect(client.callTool({ name, arguments: {} })).rejects.toThrow(/not found/)
    await listen.close()
  })

  it('exposes MCP tools per install without requiring a sandbox', async () => {
    const { base } = await daemon()
    const git = { source: { cli: 'git' } }
    const config = {
      ...CONFIG.config,
      tools: { git: { ...git, interfaces: { mcp: true } }, other: git },
    }
    const created = await fetch(`${base}/v1/workspaces`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config }),
    })
    const body = (await created.json()) as { id: string }
    expect(created.status, JSON.stringify(body)).toBe(201)
    const id = body.id
    const direct = await connect(`${base}/v1/workspaces/${id}/mcp`)
    const names = (await direct.listTools()).tools.map((t) => t.name)
    expect(names).toContain('mcp__git__version')
    expect(names).not.toContain('mcp__other__version')
    expect(names).not.toContain('code_execute')
    expect(names).not.toContain('vfs_read')
    const result = await direct.callTool({ name: 'mcp__git__version', arguments: {} })
    expect((result.content as { text: string }[])[0]?.text).toMatch(/^git version /)
    await expect(direct.callTool({ name: 'mcp__other__version', arguments: {} })).rejects.toThrow(
      /not found/,
    )
  })

  it('serves the VFS calls and explain with calls=all', async () => {
    const { base } = await daemon()
    const url = `${base}/v1/workspaces/${await createWorkspace(base)}/mcp`
    const client = await connect(`${url}?calls=all`)
    const names = (await client.listTools()).tools.map((t) => t.name)
    await client.callTool({ name: 'vfs_write', arguments: { path: '/a.txt', data: 'aGk=' } })
    const read = await client.callTool({ name: 'vfs_read', arguments: { path: '/a.txt' } })
    const said = await client.callTool({
      name: 'shell',
      arguments: { command: 'rm /a.txt', explain: true },
    })
    const doctor = await client.callTool({ name: 'doctor', arguments: {} })
    const refused = await fetch(`${url}?calls=some`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const text = (result: typeof read): string =>
      (result.content as { text: string }[])[0]?.text ?? ''
    expect([names.length, names.includes('doctor')]).toEqual([33, true])
    expect(
      (JSON.parse(text(doctor)) as { items: { check: string }[] }).items.map((f) => f.check),
    ).toEqual(['reachable'])
    expect(JSON.parse(text(read))).toEqual({ data: 'aGk=' })
    expect(JSON.parse(text(said))).toMatchObject({ outcome: 'allow' })
    expect(refused.status).toBe(400)
    expect(await refused.json()).toEqual({
      error: { code: 'invalid_value', message: 'calls must be one of tools, all', param: 'calls' },
    })
  })

  it('rejects an unknown tool as a protocol error', async () => {
    const { base } = await daemon()
    const client = await connect(`${base}/v1/workspaces/${await createWorkspace(base)}/mcp`)
    await expect(client.callTool({ name: 'nope', arguments: {} })).rejects.toMatchObject({
      code: -32602,
      message: 'Tool nope not found',
    })
  })

  it('sits behind auth', async () => {
    const { base } = await daemon({ mode: 'local', localToken: 'secret' })
    const auth = { authorization: 'Bearer secret' }
    const url = `${base}/v1/workspaces/${await createWorkspace(base, auth)}/mcp`
    const refused = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    const client = await connect(url, auth)
    expect(refused.status).toBe(401)
    expect((await client.listTools()).tools).toHaveLength(9)
  })

  it('starts a fresh tool table for a recreated session', async () => {
    const { base, app } = await daemon()
    const id = await createWorkspace(base)
    const sessions = `${base}/v1/workspaces/${id}/sessions`
    const json = { 'content-type': 'application/json' }
    const url = `${base}/v1/workspaces/${id}/mcp?session_id=agent`
    await fetch(sessions, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ session_id: 'agent' }),
    })
    await call(url, 'write', { path: '/a.txt', content: 'first' })
    await call(url, 'read', { path: '/a.txt' })
    await app.registry.get(id).runner.ws.vfs.write('/a.txt', 'external')
    await fetch(`${sessions}/agent`, { method: 'DELETE' })
    await fetch(sessions, {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ session_id: 'agent' }),
    })
    const edited = await call(url, 'edit', {
      path: '/a.txt',
      old_string: 'external',
      new_string: 'x',
    })
    expect(edited).toBe('Edited: /a.txt (1 occurrence(s))')
  })

  it('takes a write larger than a mebibyte', async () => {
    const { base, app } = await daemon()
    const id = await createWorkspace(base)
    const content = 'x'.repeat(2 * 1024 * 1024)
    const written = await call(`${base}/v1/workspaces/${id}/mcp`, 'write', {
      path: '/big.txt',
      content,
    })
    expect(written).toBe('Written: /big.txt')
    expect(
      new TextDecoder().decode(await app.registry.get(id).runner.ws.vfs.read('/big.txt')).length,
    ).toBe(content.length)
  })

  it('runs shell as a daemon job', async () => {
    const { base, app } = await daemon()
    const id = await createWorkspace(base)
    await call(`${base}/v1/workspaces/${id}/mcp`, 'shell', { command: 'echo from-mcp' })
    const lines = app.registry.get(id).runner.ws.lineTable.lines()
    expect(lines.map((line) => line.command)).toContain('echo from-mcp')
  })
})

async function jobStatus(workspaceId: string, command: string): Promise<string> {
  let status = 'missing'
  for (let i = 0; i < 100; i++) {
    const lines = apps.flatMap((app) =>
      app.registry.has(workspaceId)
        ? app.registry.get(workspaceId).runner.ws.lineTable.lines()
        : [],
    )
    const line = lines.find((held) => held.command === command)
    status = line === undefined ? 'missing' : line.signal !== null ? 'canceled' : line.state
    if (status === 'canceled') break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return status
}

describe('cancelling an MCP shell call', () => {
  it("a client's cancel reaches its shell job", async () => {
    const { base } = await daemon()
    const id = await createWorkspace(base)
    const client = await connect(`${base}/v1/workspaces/${id}/mcp`)
    const stop = new AbortController()
    const running = client.callTool(
      { name: 'shell', arguments: { command: 'sleep 20' } },
      { signal: stop.signal },
    )
    setTimeout(() => {
      stop.abort()
    }, 500)
    await expect(running).rejects.toThrow()
    expect(await jobStatus(id, 'sleep 20')).toBe('canceled')
  })

  it('a dropped request cancels its shell job', async () => {
    const { base } = await daemon()
    const id = await createWorkspace(base)
    const stop = new AbortController()
    const running = fetch(`${base}/v1/workspaces/${id}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'shell', arguments: { command: 'sleep 20' } },
      }),
      signal: stop.signal,
    })
    setTimeout(() => {
      stop.abort()
    }, 500)
    await expect(running).rejects.toThrow()
    expect(await jobStatus(id, 'sleep 20')).toBe('canceled')
  })

  it('refuses a body over the limit', async () => {
    const { base, app } = await daemon()
    const id = await createWorkspace(base)
    const refused = await app.inject({
      method: 'POST',
      url: `/v1/workspaces/${id}/mcp`,
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      payload: ' '.repeat(4 * 1024 * 1024 + 1),
    })
    expect(refused.statusCode).toBe(413)
  })

  it('cancels a job whose call was cancelled while it was submitted', async () => {
    const { base, app } = await daemon()
    const id = await createWorkspace(base)
    const operations = await app.mcp.tools(id, null, null)
    if (typeof operations === 'string') throw new Error(operations)
    const result = await operations.shell('sleep 20', AbortSignal.abort())
    expect(result).toEqual({ content: [{ type: 'text', text: 'job canceled' }], isError: true })
    expect(app.registry.get(id).runner.ws.lineTable.lines()).toEqual([])
  })

  it('lets go of a call once its answer is read', async () => {
    const { base, app } = await daemon()
    const id = await createWorkspace(base)
    const added = vi.spyOn(app.mcp.inflight, 'add')
    const discarded = vi.spyOn(app.mcp.inflight, 'discard')
    const response = await fetch(`${base}/v1/workspaces/${id}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'shell', arguments: { command: 'echo hi' } },
      }),
    })
    expect(await response.text()).toContain('hi')
    expect(added).toHaveBeenCalledTimes(1)
    expect(discarded).toHaveBeenCalledWith(...(added.mock.calls[0] ?? []))
  })
})
