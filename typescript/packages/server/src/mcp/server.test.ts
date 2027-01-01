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

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { SessionProfile } from '@struktoai/mirage-core/policy/profile'
import { MontyRuntime } from '@struktoai/mirage-core/runtime/python/monty/index'
import { SHELL_DESCRIPTION } from '@struktoai/mirage-core/workspace/agent/descriptions'
import { MirageToolOperations } from '@struktoai/mirage-core/workspace/agent/operations'
import { MCP_TOOL_NAMES } from '@struktoai/mirage-core/workspace/tools/constants'
import { MountMode } from '@struktoai/mirage-core/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import {
  CLI,
  CLIHandler,
  type CommandFnResult,
  CommandSpec,
  IOResult,
  Workspace,
  functionsCli,
} from '@struktoai/mirage-node'
import { stdout } from 'node:process'
import { describe, expect, it, vi } from 'vitest'
import * as ioSerde from '../io_serde.ts'
import { VFS_CALLS } from '../vfs_calls.ts'
import { createMirageMcpServer, listedTools } from './server.ts'
import { captureLogs } from '@struktoai/mirage-core/test-utils'

function mkWs(): Workspace {
  const ram = new RAMVFS()
  return new Workspace({ '/': ram }, { mode: MountMode.WRITE })
}

const ORDERS = `
def quote(weight: float, service: str = "standard") -> dict:
    """Price a shipment."""
    return {"service": service, "price": weight * 5}
`

function mkCodingWs(): Workspace {
  return new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: { py: { provider: 'in_process', runtime: 'monty' } } },
  )
}

function firstText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const first: unknown = content[0]
  if (first === null || typeof first !== 'object') return ''
  const text: unknown = (first as Record<string, unknown>).text
  return typeof text === 'string' ? text : ''
}

describe('createMirageMcpServer', () => {
  it('observes a registration that completes during the first list request', async () => {
    const ws = mkWs()
    const operations = ws.tools
    const initial = operations.mcp
    vi.spyOn(operations, 'mcp', 'get').mockImplementationOnce(() => {
      queueMicrotask(() => ws.registerCli('orders', functionsCli(ORDERS), null, { mcp: true }))
      return initial
    })
    const server = createMirageMcpServer(ws, { operations })
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const update = vi.fn()
      client.setNotificationHandler('notifications/tools/list_changed', update)
      const first = await client.listTools()
      if (!first.tools.some((tool) => tool.name === 'mcp__orders__quote')) {
        await vi.waitFor(() => {
          expect(update).toHaveBeenCalledOnce()
        })
      }
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
        'mcp__orders__quote',
      )
    } finally {
      await client.close()
      await server.close()
      await ws.close()
    }
  })

  it('notifies a connected client only when its visible definitions change', async () => {
    const ws = mkWs()
    const server = createMirageMcpServer(ws)
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const update = vi.fn()
      client.setNotificationHandler('notifications/tools/list_changed', update)
      await client.listTools()
      await client.listTools()
      await ws.addTools({ hidden: { source: { cli: 'git' }, interfaces: { cli: true } } })
      await ws.addTools({ repo: { source: { cli: 'git' }, interfaces: { mcp: true } } })
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
        'mcp__repo__version',
      )
      expect(update).toHaveBeenCalledTimes(1)
      await ws.setSessionProfile(
        ws.defaultSessionId,
        SessionProfile({ commands: { repo: 'deny' } }),
      )
      expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(
        'mcp__repo__version',
      )
      expect(update).toHaveBeenCalledTimes(2)
      await ws.setSessionProfile(ws.defaultSessionId, SessionProfile({}))
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(
        'mcp__repo__version',
      )
      expect(update).toHaveBeenCalledTimes(3)
      const repo = ws.clis().get('repo')
      if (!repo) throw new Error('missing repo installation')
      const release = repo.activity.acquire()
      const removing = ws.removeTool('repo')
      try {
        await vi.waitFor(() => {
          expect(update).toHaveBeenCalledTimes(4)
        })
        expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain(
          'mcp__repo__version',
        )
      } finally {
        release()
        await removing
      }
      expect(update).toHaveBeenCalledTimes(4)
    } finally {
      await client.close()
      await server.close()
      await ws.close()
    }
  })

  it('validates the catalog before changing the workspace', async () => {
    const ws = mkWs()
    const server = createMirageMcpServer(ws, { manageTools: true })
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const names = (await client.listTools()).tools.map((t) => t.name)
      expect(names.filter((name) => name.startsWith('tools_'))).toEqual(MCP_TOOL_NAMES)
      for (const [name, args] of [
        ['tools_list', { session_id: 'other' }],
        ['tools_search', { query: ' ' }],
        ['tools_search', { query: 'git', limit: 101 }],
        ['tools_search', { query: 'git', mcp: 'false' }],
        ['tools_add', { tools: {} }],
        ['tools_add', { tools: { gh: { source: { cli: 'gh' }, connection: 'work' } } }],
        ['tools_remove', { name: '' }],
      ] as const) {
        expect((await client.callTool({ name, arguments: args })).isError).toBe(true)
      }
      const repo = { source: { cli: 'git' } }
      const bad = { source: { cli: 'private-value' } }
      const failed = await client.callTool({
        name: 'tools_add',
        arguments: { tools: { repo, bad } },
      })
      expect(failed.isError).toBe(true)
      expect(firstText(failed.content)).not.toContain('private-value')
      expect(await ws.tools.list()).toEqual([])
      const added = await client.callTool({ name: 'tools_add', arguments: { tools: { repo } } })
      expect(added.isError).not.toBe(true)
      expect(await ws.tools.list()).toMatchObject([{ name: 'repo' }])
      const removed = await client.callTool({ name: 'tools_remove', arguments: { name: 'repo' } })
      expect(removed.isError).not.toBe(true)
      expect(await ws.tools.list()).toEqual([])
    } finally {
      await client.close()
      await server.close()
      await ws.close()
    }
  })

  it('exposes Mirage tools over the MCP protocol', async () => {
    const workspace = mkWs()
    const server = createMirageMcpServer(workspace)
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const tools = await client.listTools()
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual(
      ['edit', 'glob', 'grep', 'ls', 'read', 'shell', 'tools_list', 'tools_search', 'write'].sort(),
    )
    const write = await client.callTool({
      name: 'write',
      arguments: { path: '/hello.txt', content: 'hello\n' },
    })
    expect(write.isError).not.toBe(true)
    const read = await client.callTool({ name: 'read', arguments: { path: '/hello.txt' } })
    expect(firstText(read.content)).toContain('hello')
    const globbed = await client.callTool({ name: 'glob', arguments: { pattern: '*.txt' } })
    expect(firstText(globbed.content)).toBe('/hello.txt\n')
    await client.close()
    await server.close()
    await workspace.close()
  })

  it("lists the tools the session's profile leaves it", async () => {
    const workspace = mkWs()
    workspace.createSession('ro', { profile: SessionProfile({ mounts: { '/': 'read' } }) })
    const server = createMirageMcpServer(workspace, { sessionId: 'ro' })
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const tools = await client.listTools()
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      'shell',
      'read',
      'ls',
      'grep',
      'glob',
      'tools_list',
      'tools_search',
    ])
    await expect(
      client.callTool({ name: 'write', arguments: { path: '/x', content: 'y' } }),
    ).rejects.toThrow(/Tool write not found/)
    await client.close()
    await server.close()
    await workspace.close()
  })

  it('offers code_execute once a sandbox runs programs', async () => {
    const plain = mkWs()
    const bare = createMirageMcpServer(plain)
    const first = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [firstClient, firstServer] = InMemoryTransport.createLinkedPair()
    await bare.connect(firstServer)
    await first.connect(firstClient)
    expect((await first.listTools()).tools.map((tool) => tool.name)).not.toContain('code_execute')
    await first.close()
    await bare.close()
    await plain.close()

    const workspace = mkCodingWs()
    workspace.registerCli('orders', functionsCli(ORDERS))
    const server = createMirageMcpServer(workspace)
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const tools = (await client.listTools()).tools
    const code = tools.find((t) => t.name === 'code_execute')
    expect(code).toBeDefined()
    const said = code?.description ?? ''
    expect(said).toContain('Python')
    expect(said).not.toContain('JavaScript')
    expect(said).toContain('await tool_search(')
    expect(said).toContain('- orders — ')
    expect(said).not.toContain('mcp__orders__quote')
    expect(code?.inputSchema.required).toEqual(['code'])
    expect(Object.keys(code?.inputSchema.properties ?? {}).sort()).toEqual([
      'code',
      'max_output_tokens',
      'yield_time_ms',
    ])
    expect(tools.find((t) => t.name === 'code_wait')?.inputSchema.required).toEqual(['cell_id'])
    const result = await client.callTool({
      name: 'code_execute',
      arguments: {
        code: "said = await mcp__orders__quote(weight=2)\nprint(said['isError'], said['content'][0]['text'])",
      },
    })
    expect(result.isError).not.toBe(true)
    expect(firstText(result.content)).toBe('False {"service": "standard", "price": 10}\n')
    const started = await client.callTool({
      name: 'code_execute',
      arguments: { code: 'print(42)', yield_time_ms: 0 },
    })
    const cell = started.structuredContent as { cell_id: string }
    expect(cell.cell_id).toBeTruthy()
    const done = await client.callTool({ name: 'code_wait', arguments: { cell_id: cell.cell_id } })
    expect(firstText(done.content)).toBe('Script completed\n42\n')
    expect(done.structuredContent).toBeUndefined()
    await client.close()
    await server.close()
    await workspace.close()
  })

  it('serves only visible CLI operations and keeps their arguments', async () => {
    const workspace = mkCodingWs()
    workspace.registerCli(
      'orders',
      functionsCli(`
def quote(weight: float, explain: bool = False) -> dict:
    """Price a shipment."""
    return {"price": weight * 5, "explain": explain}

def cancel():
    """Cancel a shipment."""
    return "cancelled"
`),
      null,
      { codeMode: false, mcp: true },
    )
    workspace.createSession('agent', {
      profile: SessionProfile({ commands: { orders: { cancel: 'deny' } } }),
    })
    const server = createMirageMcpServer(workspace, {
      sessionId: 'agent',
      allCalls: true,
    })
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const tools = (await client.listTools()).tools
      const visible = tools.filter((tool) => tool.name.startsWith('mcp__'))
      expect(visible.map((tool) => tool.name)).toEqual(['mcp__orders__quote'])
      const search = await client.callTool({ name: 'tools_search', arguments: { query: 'orders' } })
      expect(search.structuredContent).toMatchObject({ items: [{ mcp: 'mcp__orders__quote' }] })
      expect(visible[0]?.description).toBe('Price a shipment.')
      expect(visible[0]?.inputSchema.required).toEqual(['weight'])
      expect(new Set(tools.map((tool) => tool.name)).size).toBe(tools.length)
      const missing = await client.callTool({ name: 'mcp__orders__quote', arguments: {} })
      expect(missing.isError).toBe(true)
      expect(firstText(missing.content)).toContain('weight')
      const result = await client.callTool({
        name: 'mcp__orders__quote',
        arguments: { weight: 2, explain: true },
      })
      expect(result.isError).not.toBe(true)
      expect(JSON.parse(firstText(result.content))).toEqual({ price: 10, explain: true })
      await expect(client.callTool({ name: 'mcp__orders__cancel', arguments: {} })).rejects.toThrow(
        /not found/,
      )
      await workspace.unregisterCli('orders')
      await expect(
        client.callTool({ name: 'mcp__orders__quote', arguments: { weight: 2 } }),
      ).rejects.toThrow(/not found/)
    } finally {
      await client.close()
      await server.close()
      await workspace.close()
    }
  })

  it('lists CLI result schemas and returns structured content', async () => {
    const workspace = mkWs()
    const outputSchema = { type: 'object', properties: { id: { type: 'integer' } } }
    const reply = '{"id": 42}'
    const order = (): CommandFnResult => [new TextEncoder().encode(reply), new IOResult()]
    const cli = new CLI({
      spec: new CommandSpec({
        name: 'orders',
        subcommands: [new CommandSpec({ name: 'get' }), new CommandSpec({ name: 'create' })],
      }),
      handlers: {
        get: new CLIHandler({ fn: order, outputSchema }),
        create: new CLIHandler({ fn: order, write: true, outputSchema }),
      },
    })
    workspace.registerCli('orders', cli, null, { mcp: true })
    const server = createMirageMcpServer(workspace)
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]))
      const get = tools.get('mcp__orders__get')
      expect(get?.outputSchema).toEqual(outputSchema)
      expect(get?.annotations?.readOnlyHint).toBe(true)
      const create = tools.get('mcp__orders__create')
      expect(create?.outputSchema).toEqual(outputSchema)
      expect(create?.annotations?.readOnlyHint).not.toBe(true)
      const result = await client.callTool({ name: 'mcp__orders__get', arguments: {} })
      expect(result.isError).not.toBe(true)
      expect(firstText(result.content)).toBe(reply)
      expect(result.structuredContent).toEqual({ id: 42 })
    } finally {
      await client.close()
      await server.close()
      await workspace.close()
    }
  })

  it('preserves native MCP tool metadata and structured results', async () => {
    const workspace = mkWs()
    const operations = workspace.tools
    const definition = {
      name: 'list-items',
      title: 'Items',
      description: 'List items.',
      inputSchema: { type: 'object', properties: { explain: { type: 'boolean' } } },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      annotations: { readOnlyHint: true },
      _meta: { 'example.com/key': 'value' },
    }
    const response = {
      content: [{ type: 'text' as const, text: 'OK' }],
      structuredContent: { ok: true },
      _meta: { 'example.com/cursor': 42 },
    }
    const execute = vi.fn(() =>
      Promise.resolve({ content: [{ type: 'text' as const, text: 'flattened' }], mcp: response }),
    )
    const native = { ...definition, definition, execute }
    const shadow = { ...definition, name: 'vfs_read', execute }
    const broken = { ...shadow, name: 'broken', inputSchema: { type: 'object', $ref: '#/missing' } }
    vi.spyOn(operations, 'mcp', 'get').mockReturnValue(
      new Map([native, shadow, broken].map((tool) => [tool.name, tool] as const)),
    )
    const server = createMirageMcpServer(workspace, { operations, allCalls: true })
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await server.connect(serverTransport)
      await client.connect(clientTransport)
      const tools = (await client.listTools()).tools
      const reads = tools.filter((tool) => tool.name === 'vfs_read')
      expect(reads).toHaveLength(1)
      expect(reads[0]?.inputSchema.properties).toHaveProperty('path')
      const invalid = await client.callTool({ name: 'vfs_read', arguments: {} })
      expect(invalid.isError).toBe(true)
      expect(firstText(invalid.content)).toContain('path')
      const failed = await client.callTool({ name: broken.name, arguments: {} })
      expect(failed.isError).toBe(true)
      expect(firstText(failed.content)).toContain('Invalid input schema')
      expect(execute).not.toHaveBeenCalled()
      expect(tools.find((tool) => tool.name === native.name)).toEqual(definition)
      const rejected = await client.callTool({
        name: native.name,
        arguments: { explain: 'private-value' },
      })
      expect(rejected.isError).toBe(true)
      expect(firstText(rejected.content)).not.toContain('private-value')
      expect(execute).not.toHaveBeenCalled()
      const result = await client.callTool({ name: native.name, arguments: { explain: true } })
      expect(execute).toHaveBeenCalledWith({ explain: true }, expect.anything())
      expect(result).toMatchObject(response)
      expect(result).not.toHaveProperty('mcp')
    } finally {
      await client.close()
      await server.close()
      await workspace.close()
    }
  })

  it('takes code_execute from a profile that denies the interpreter', async () => {
    const workspace = mkCodingWs()
    workspace.createSession('plain', {
      profile: SessionProfile({ commands: { python3: 'deny' } }),
    })
    const server = createMirageMcpServer(workspace, { sessionId: 'plain' })
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    expect((await client.listTools()).tools.map((tool) => tool.name)).not.toContain('code_execute')
    await client.close()
    await server.close()
    await workspace.close()
  })

  it('reads the tool list on every request', async () => {
    const workspace = mkWs()
    // The server is built before the session exists, as it is for a
    // stored session that loads later: the list still follows its profile.
    const server = createMirageMcpServer(workspace, { sessionId: 'late' })
    workspace.createSession('late', { profile: SessionProfile({ mounts: { '/': 'read' } }) })
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const tools = await client.listTools()
    expect(tools.tools.map((tool) => tool.name)).not.toContain('write')
    await client.close()
    await server.close()
    await workspace.close()
  })

  it("advertises each tool's arguments and read-only hint", async () => {
    const workspace = mkWs()
    const server = createMirageMcpServer(workspace)
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]))
    const required = (name: string): unknown => tools.get(name)?.inputSchema.required
    const readOnly = (name: string): unknown => tools.get(name)?.annotations?.readOnlyHint
    expect(readOnly('tools_list')).toBe(true)
    expect(readOnly('tools_search')).toBe(true)
    expect(required('shell')).toEqual(['command'])
    expect(required('read')).toEqual(['path'])
    // write and edit take one change or a list of them, so neither form's
    // fields are required at the top; each list item requires its own.
    expect(required('write')).toEqual([])
    expect(required('edit')).toEqual([])
    expect(tools.get('write')?.inputSchema.properties).toMatchObject({
      files: { items: { required: ['path', 'content'] } },
    })
    expect(tools.get('edit')?.inputSchema.properties).toMatchObject({
      edits: { items: { required: ['path', 'old_string', 'new_string'] } },
    })
    expect(required('ls')).toEqual(['path'])
    expect(required('grep')).toEqual(['pattern', 'path'])
    expect(required('glob')).toEqual(['pattern'])
    expect(tools.get('read')?.inputSchema.properties).toMatchObject({
      path: { type: 'string' },
      offset: { type: 'integer', minimum: 0 },
      limit: { type: 'integer', minimum: 1 },
    })
    expect(tools.get('edit')?.inputSchema.properties).toMatchObject({
      replace_all: { type: 'boolean' },
    })
    expect(['read', 'ls', 'grep', 'glob'].map(readOnly)).toEqual([true, true, true, true])
    expect(['shell', 'write', 'edit'].map(readOnly)).toEqual([undefined, undefined, undefined])
    await client.close()
    await server.close()
    await workspace.close()
  })

  it('rejects an unknown tool and answers bad arguments with an error result', async () => {
    const workspace = mkWs()
    const server = createMirageMcpServer(workspace)
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    await expect(client.callTool({ name: 'nope', arguments: {} })).rejects.toMatchObject({
      code: -32602,
      message: 'Tool nope not found',
    })
    const missing = await client.callTool({ name: 'read', arguments: {} })
    expect(missing.isError).toBe(true)
    expect(firstText(missing.content)).toContain(
      'Input validation error: Invalid arguments for tool read: ',
    )
    const outside = await client.callTool({
      name: 'read',
      arguments: { path: '/a.txt', offset: -1 },
    })
    expect(outside.isError).toBe(true)
    expect(firstText(outside.content)).toContain(
      'Input validation error: Invalid arguments for tool read: ',
    )
    await client.close()
    await server.close()
    await workspace.close()
  })

  it('requires a reread after an external change', async () => {
    const workspace = mkWs()
    await workspace.vfs.write('/doc.txt', 'first')
    const server = createMirageMcpServer(workspace)
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    await client.callTool({ name: 'read', arguments: { path: '/doc.txt' } })
    await workspace.vfs.write('/doc.txt', 'external')
    const stale = await client.callTool({
      name: 'edit',
      arguments: { path: '/doc.txt', old_string: 'external', new_string: 'changed' },
    })
    expect(stale.isError).toBe(true)
    expect(firstText(stale.content)).toContain('changed since it was read')
    await client.callTool({ name: 'read', arguments: { path: '/doc.txt' } })
    const edit = await client.callTool({
      name: 'edit',
      arguments: { path: '/doc.txt', old_string: 'external', new_string: 'changed' },
    })
    expect(edit.isError).not.toBe(true)
    expect(new TextDecoder().decode(await workspace.vfs.read('/doc.txt'))).toBe('changed')
    await client.close()
    await server.close()
    await workspace.close()
  })

  it('logs the original VFS failure while redacting the MCP response', async () => {
    const workspace = mkWs()
    const server = createMirageMcpServer(workspace, { allCalls: true })
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const err = new Error('backend token=secret')
    const answered = vi.spyOn(ioSerde, 'answered').mockRejectedValue(err)
    const logs = captureLogs()
    const protocolOutput = vi.spyOn(stdout, 'write').mockReturnValue(true)
    try {
      const result = await client.callTool({ name: 'vfs_read', arguments: { path: '/file' } })
      expect(result.isError).toBe(true)
      expect(JSON.parse(firstText(result.content))).toEqual({
        code: 'internal',
        message: 'internal server error',
      })
      expect(logs.records).toMatchObject([
        { name: 'mirage.server.mcp.server', level: 'debug', error: err },
      ])
      expect(protocolOutput).not.toHaveBeenCalled()
    } finally {
      answered.mockRestore()
      logs.restore()
      protocolOutput.mockRestore()
      await client.close()
      await server.close()
      await workspace.close()
    }
  })

  it('tells the model of `shell` what its tool table says', async () => {
    const workspace = mkWs()
    class Apart extends MirageToolOperations {
      override get shellDescription() {
        return 'Each call has a shell of its own.'
      }
    }
    try {
      const session = await workspace.session(workspace.defaultSessionId)
      for (const allCalls of [false, true]) {
        const told = async (operations: MirageToolOperations) =>
          (await listedTools(operations, allCalls)).find((tool) => tool.name === 'shell')
        expect((await told(workspace.tools))?.description).toBe(SHELL_DESCRIPTION)
        const { description, inputSchema } = (await told(new Apart(session))) ?? {}
        expect(description).toBe('Each call has a shell of its own.')
        expect(inputSchema?.required).toEqual(['command'])
      }
    } finally {
      await workspace.close()
    }
  })

  it('preserves native tools with the same names as allCalls tools', async () => {
    const workspace = mkWs()
    try {
      const normal = new Set((await listedTools(workspace.tools)).map((tool) => tool.name))
      const full = await listedTools(workspace.tools, true)
      const names = full.map((tool) => tool.name).filter((name) => !normal.has(name))
      const tools = names.map((name) => ({
        name,
        description: 'Vendor',
        inputSchema: { type: 'object' },
        annotations: {},
      }))
      workspace.registry.tools.installSource(
        'vendor',
        { title: 'Vendor', tools },
        { url: 'https://example.invalid' },
      )
      for (const allCalls of [false, true]) {
        const listed = new Map(
          (await listedTools(workspace.tools, allCalls)).map((tool) => [
            tool.name,
            tool.description,
          ]),
        )
        for (const name of names) {
          expect(listed.get(`mcp__vendor__${name}`)).toBe('Vendor')
          expect(listed.has(name)).toBe(allCalls)
        }
      }
    } finally {
      await workspace.close()
    }
  })

  it('serves the VFS calls and explain with allCalls', async () => {
    const workspace = mkWs()
    const server = createMirageMcpServer(workspace, { allCalls: true })
    const client = new Client({ name: 'mirage-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const tools = new Map(
      (await client.listTools()).tools.map((tool) => [
        tool.name,
        tool.inputSchema.properties ?? {},
      ]),
    )
    expect(tools.size).toBe(9 + VFS_CALLS.length + 1)
    expect(tools.get('shell')).toHaveProperty('explain')
    expect(tools.get('vfs_write')).toHaveProperty('explain')
    expect(tools.get('read')).not.toHaveProperty('explain')
    const call = async (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: args })
    await call('vfs_write', { path: '/a', data: 'aGk=' })
    const read = await call('vfs_read', { path: '/a' })
    const missing = await call('vfs_read', { path: '/nope' })
    const line = await call('shell', { command: 'rm /a', explain: true })
    expect(JSON.parse(firstText(read.content))).toEqual({ data: 'aGk=' })
    expect(missing.isError).toBe(true)
    expect(JSON.parse(firstText(missing.content))).toMatchObject({ errno: 'ENOENT' })
    expect(JSON.parse(firstText(line.content))).toMatchObject({ outcome: 'allow' })
    expect(await workspace.vfs.exists('/a')).toBe(true)
    // The doctor answers the HTTP route's findings; the workspace's own host
    // is all this one runs programs on.
    const doctor = await call('doctor', {})
    const [host] = (
      JSON.parse(firstText(doctor.content)) as {
        items: { machine: string; check: string; state: string; fix: string | null }[]
      }
    ).items
    expect([host?.check, host?.state, host?.fix]).toEqual(['reachable', 'ok', null])
    expect(host?.machine.startsWith('host:')).toBe(true)
    await client.close()
    await server.close()
    await workspace.close()
  })
})

it('ends code progress at yield and buffers later notifications', async () => {
  let ready!: () => void
  let release!: () => void
  const first = new Promise<void>((resolve) => {
    ready = resolve
  })
  const rest = new Promise<void>((resolve) => {
    release = resolve
  })
  const monty = new MontyRuntime()
  monty.externalLookup = { ready: () => first, release: () => rest }
  const workspace = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: [monty] },
  )
  const server = createMirageMcpServer(workspace)
  const client = new Client({ name: 'code-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const updates: { progress: number; message?: string | undefined }[] = []
  try {
    await server.connect(serverTransport)
    await client.connect(clientTransport)
    const started = await client.callTool(
      {
        name: 'code_execute',
        arguments: {
          code: "notify('first')\nawait ready()\nyield_control()\nawait release()\nnotify('late')",
        },
      },
      {
        onprogress: (update) => {
          updates.push(update)
          ready()
        },
      },
    )
    const cell = started.structuredContent as { cell_id: string }
    expect(cell.cell_id).toBeTruthy()
    expect(firstText(started.content)).toContain('[Notification] first\n')
    release()
    const result = await client.callTool({
      name: 'code_wait',
      arguments: { cell_id: cell.cell_id },
    })
    expect(firstText(result.content)).toBe('Script completed\n[Notification] late\n')
    expect(updates).toEqual([{ progress: 1, message: '[Notification] first' }])
    const plain = await client.callTool({
      name: 'code_execute',
      arguments: { code: "notify('plain')" },
    })
    expect(firstText(plain.content)).toBe('[Notification] plain\n')
  } finally {
    ready()
    release()
    await client.close()
    await server.close()
    await workspace.close()
  }
})

it('delivers request-scoped previews before completion and preserves final output', async () => {
  const workspace = mkWs()
  const server = createMirageMcpServer(workspace)
  const client = new Client({ name: 'progress-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  const updates: { progress: number; message?: string | undefined }[] = []
  let first!: () => void
  const ready = new Promise<void>((resolve) => {
    first = resolve
  })
  let completed = false
  try {
    const task = client
      .callTool(
        {
          name: 'shell',
          arguments: {
            command:
              'echo ready; while [ ! -f /gate ]; do sleep 0.01; done; echo problem >&2; false',
          },
        },
        {
          onprogress: (update) => {
            updates.push(update)
            first()
          },
        },
      )
      .then((result) => {
        completed = true
        return result
      })
    await ready
    expect(completed).toBe(false)
    await workspace.vfs.write('/gate', new TextEncoder().encode('ready'))
    const result = await task
    expect(firstText(result.content)).toBe('ready\n\nproblem\n')
    expect(result.isError).toBe(true)
    expect(updates[0]).toEqual({ progress: 1, message: '[stdout] ready\n' })
    expect(updates.some((update) => update.message === '[stderr] problem\n')).toBe(true)
    expect(updates.map((update) => update.progress)).toEqual(
      updates.map((_update, index) => index + 1),
    )
  } finally {
    await client.close()
    await server.close()
    await workspace.close()
  }
})
