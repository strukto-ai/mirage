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

import { expect, it } from 'vitest'
import '../../clis/git.ts'
import { DeferredTools } from '../../agents/deferred.ts'
import { bearerConfig, servedMcp } from '../../../tests/fixtures/mcp_server.ts'
import { functionsCli } from '../../commands/cli/functions/index.ts'
import { CLI } from '../../commands/cli/types.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { QuickJsRuntime } from '../../runtime/js/quickjs/runtime.ts'
import { MontyRuntime } from '../../runtime/python/monty/index.ts'
import { ScriptSource } from '../../runtime/types.ts'
import { MountMode } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'

it('rejects an invalid source before MCP discovery', async () => {
  const ws = new Workspace({})
  try {
    for (const options of [{}, { cli: 'wiki' }]) {
      await expect(ws.registerMcp('a/b', {}, options)).rejects.toThrow('invalid tool source name')
    }
    expect(await ws.tools.list()).toEqual([])
  } finally {
    await ws.close()
  }
})

it('keeps each installation distinct under command policy', async () => {
  const ws = new Workspace({})
  try {
    const git = { source: { cli: 'git' }, interfaces: { mcp: true } }
    await ws.addTools({ work: git, personal: git })
    const agent = await ws.session('agent', {
      profile: SessionProfile({ commands: { personal: 'deny' } }),
    })
    expect((await agent.tools.list()).map((row) => row.name)).toEqual(['work'])
    for (const target of ['code', 'mcp'] as const) {
      const visible = agent.toolFunctions(target)
      expect(visible.has('mcp__personal__version')).toBe(false)
      const version = visible.get('mcp__work__version')
      expect(version?.sourceName).toBe('work')
      expect(version?.words).toEqual(['work', 'version'])
      expect(version?.owner).toBe(ws.clis().get('work')?.activity)
    }
    expect(ws.tools.mcp.has('mcp__personal__version')).toBe(true)
  } finally {
    await ws.close()
  }
})

it('returns callable names and schemas from search', async () => {
  const ws = new Workspace({})
  try {
    await expect(ws.registerMcp('unused', {}, { mcp: false, codeMode: false })).rejects.toThrow(
      'enable at least one',
    )
    await ws.addTools({
      repo: { source: { cli: 'git' }, interfaces: { cli: 'vcs', mcp: true, code_mode: false } },
    })
    expect(await ws.tools.list()).toEqual([
      { name: 'repo', kind: 'cli', cli: 'vcs', mcp: true, code_mode: false },
    ])
    const name = 'mcp__repo__version'
    const tool = ws.tools.mcp.get(name)
    const expected = {
      source: 'repo',
      description: tool?.description,
      inputSchema: tool?.inputSchema,
      readOnlyHint: true,
      mcp: name,
    }
    expect(await ws.tools.search(name, { mcp: true, limit: 1 })).toEqual([expected])
    expect(await ws.tools.search('vcs version', { mcp: true, limit: 1 })).toEqual([expected])
    expect(await ws.tools.search('vcs version')).toEqual([{ ...expected, cli: 'vcs version' }])
    expect((await ws.tools.call(name, {})).content[0]?.text).toContain('git version')
    expect(await ws.tools.search('vcs', { code_mode: true })).toEqual([])
    expect(await ws.tools.search('vcs')).toHaveLength(8)
    await expect(ws.removeTool('vcs')).rejects.toThrow('not installed')
    await expect(
      ws.addTools({ repo: { source: { cli: 'git' }, interfaces: { cli: 'other' } } }),
    ).rejects.toThrow('already installed')
    const copied = await ws.copy()
    try {
      expect(await copied.tools.list()).toEqual(await ws.tools.list())
      expect(copied.tools.mcp.has(name)).toBe(true)
      await copied.removeTool('repo')
      expect((await copied.shell('vcs version')).exitCode).toBe(127)
    } finally {
      await copied.close()
    }
    await ws.removeTool('repo')
    expect(await ws.tools.list()).toEqual([])
    await expect(ws.tools.call(name, {})).rejects.toThrow('unknown tool')
    await ws.addTools({ repo: { source: { cli: 'git' }, interfaces: { cli: 'new', mcp: true } } })
    expect(ws.tools.mcp.has(name)).toBe(true)
    expect((await tool?.execute({}))?.isError).toBe(true)
  } finally {
    await ws.close()
  }
})

it('prefers a callable name over an unrequested CLI alias', async () => {
  const server = await servedMcp([{ name: 'ping', inputSchema: { type: 'object' } }])
  const ws = new Workspace(
    {},
    { mode: MountMode.EXEC, machines: [new MontyRuntime()], codeMode: 'claude_code' },
  )
  try {
    const script = new CLI({
      spec: new CommandSpec({ name: 'ping' }),
      script: new ScriptSource("print('local')", 'python'),
    })
    ws.registerCli('ping', script, null, { mcp: true })
    await ws.registerMcp('vendor', bearerConfig(server))
    const [cli] = await ws.tools.search('ping', { cli: true })
    const [mcp] = await ws.tools.search('ping', { mcp: true, limit: 1 })
    const code = await ws.tools.search('ping', { code_mode: true })
    expect(cli?.source).toBe('ping')
    expect(mcp?.mcp).toBe('ping')
    expect(code.map((hit) => hit.code_mode)).toEqual([{ monty: 'ping' }])
  } finally {
    await ws.close()
    await server.close()
  }
})

it('uses the active profile and interpreters for discovery', async () => {
  const ws = new Workspace(
    {},
    { mode: MountMode.EXEC, machines: [new MontyRuntime(), new QuickJsRuntime()] },
  )
  try {
    const tree = functionsCli(`
def quote(weight: int):
    """Price a shipment."""
    return weight

def cancel():
    """Cancel a shipment."""
    return "cancelled"
`)
    ws.registerCli('orders', tree, null, { shell: false })
    ws.registerCli('shop', tree, null, { codeMode: false })
    const agent = await ws.session('agent', {
      profile: SessionProfile({ commands: { orders: { cancel: 'deny' }, shop: 'deny' } }),
    })
    expect(await agent.tools.list()).toEqual([
      { name: 'orders', kind: 'functions', cli: null, mcp: false, code_mode: true },
    ])
    const [hit] = await agent.tools.search('weight')
    const name = 'mcp__orders__quote'
    expect(hit?.code_mode).toEqual({ monty: name, quickjs: name })
    expect(hit?.mcp).toBeUndefined()
    expect(hit?.cli).toBeUndefined()
    expect(await agent.tools.search('price', { cli: true, mcp: true })).toEqual([])
    expect(await agent.tools.search('cancel')).toEqual([])
    expect(await ws.tools.search('shipment', { cli: true, code_mode: true })).toHaveLength(4)
    await expect(agent.tools.call(name, { weight: 2 })).rejects.toThrow('unknown tool')
    await expect(ws.tools.call('mcp__shop__quote', { weight: 2 })).rejects.toThrow('unknown tool')
    await ws.setSessionProfile(
      'agent',
      SessionProfile({ commands: { python3: 'deny', node: 'deny' } }),
    )
    expect(await agent.tools.search('orders')).toEqual([])
  } finally {
    await ws.close()
  }
})

it('qualifies MCP management names only for direct tools', async () => {
  const names = ['tools_list', 'tools_search', 'tools_add', 'tools_remove']
  const native = [...names, 'tool_search']
  const server = await servedMcp(native.map((name) => ({ name, inputSchema: { type: 'object' } })))
  const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
  try {
    const offered = await ws.tools.offered()
    expect(names.filter((name) => offered.includes(name))).toEqual([])
    expect(ws.tools.mcp.size).toBe(0)
    await ws.registerMcp('vendor', bearerConfig(server))
    const direct = ws.tools.mcp
    expect([...direct.keys()].sort()).toEqual(native.map((name) => 'mcp__vendor__' + name).sort())
    for (const name of native) {
      const qualified = 'mcp__vendor__' + name
      const [hit] = await ws.tools.search(qualified, { limit: 1 })
      expect(hit?.mcp).toBe(qualified)
      expect(hit?.code_mode).toEqual({ monty: qualified })
      expect(direct.get(qualified)?.definition?.name).toBe(qualified)
      expect((await ws.tools.call(qualified, {})).content[0]?.text).toBe('{}')
      await expect(ws.tools.call(name, {})).rejects.toThrow('unknown tool')
    }
    const program = await ws.tools.codeExecute(
      'monty',
      'hits = await tool_search(query="tools_search", limit=1)\n' +
        'print(hits["tools"][0]["name"])\n' +
        'print((await mcp__vendor__tool_search())["content"][0]["text"])',
    )
    expect(program.content[0]?.text).toBe('mcp__vendor__tools_search\n{}\n')
    const agent = await ws.session('agent', {
      profile: SessionProfile({ commands: { vendor: 'deny' } }),
    })
    expect(await agent.tools.search('tools_remove')).toEqual([])
    await expect(agent.tools.call('mcp__vendor__tools_remove', {})).rejects.toThrow('unknown tool')
    expect(server.started).toEqual([...native, 'tool_search'])
  } finally {
    await ws.close()
    await server.close()
  }
})

it('keeps qualified native names and rechecks access', async () => {
  const server = await servedMcp()
  const ws = new Workspace(
    {},
    { mode: MountMode.EXEC, machines: [new QuickJsRuntime()], codeMode: 'codex' },
  )
  try {
    await ws.registerMcp('fruit', bearerConfig(server), { cli: 'market' })
    const [first] = await ws.tools.search('list_items', { limit: 1 })
    expect(first?.mcp).toBe('list_items')
    expect(first?.cli).toBe('market list-items')
    expect(first?.code_mode).toEqual({ quickjs: 'mcp__fruit__list_items' })
    const invalid = await ws.tools.call('add_item', {})
    expect(invalid.isError).toBe(true)
    expect(invalid.content[0]?.text).toContain('invalid MCP arguments')
    await ws.registerMcp('other', bearerConfig(server))
    const agent = await ws.session('agent', {
      profile: SessionProfile({ commands: { other: 'deny' } }),
    })
    const name = 'mcp__fruit__list_items'
    const [hit] = await agent.tools.search(name, { mcp: true, limit: 1 })
    expect(hit?.mcp).toBe(name)
    expect(hit?.inputSchema).toEqual(agent.tools.mcp.get(name)?.inputSchema)
    expect(server.started).toEqual([])
    const result = await agent.tools.call(name, {})
    expect(result.mcp).toBeDefined()
    expect(result.content[0]?.text).toBe('apple\nbanana')
    await ws.setSessionProfile('agent', SessionProfile({ commands: { market: 'deny' } }))
    await expect(agent.tools.call(name, {})).rejects.toThrow('unknown tool')
    expect(server.started).toEqual(['list_items'])
  } finally {
    await ws.close()
    await server.close()
  }
})

it.each([
  [' ', 1],
  ['x'.repeat(257), 1],
  ['x', 0],
  ['x', 101],
  ['x', 1.1],
] as const)('validates search bounds for %s with limit %d', async (query, limit) => {
  const ws = new Workspace({})
  try {
    await expect(ws.tools.search(query, { limit })).rejects.toThrow()
  } finally {
    await ws.close()
  }
})

it('indexes only public MCP titles and drops them on replacement', async () => {
  const quote = {
    name: 'quote',
    title: 'Freight\nUnlisted',
    annotations: { title: 'Legacy' },
    _meta: { 'example.org/tag': 'restricted' },
    inputSchema: { type: 'object' as const },
  }
  const server = await servedMcp([
    quote,
    { name: 'lookup', title: 'https://internal.invalid', inputSchema: { type: 'object' } },
  ])
  const ws = new Workspace({})
  try {
    await ws.registerMcp('orders', bearerConfig(server))
    expect((await ws.tools.search('freight')).map((hit) => hit.mcp)).toEqual(['quote'])
    for (const term of ['unlisted', 'internal', 'restricted', 'legacy'])
      expect(await ws.tools.search(term)).toEqual([])

    await ws.removeTool('orders')
    expect(await ws.tools.search('freight')).toEqual([])
    quote.title = 'Postage'
    await ws.registerMcp('orders', bearerConfig(server))
    expect(await ws.tools.search('freight')).toEqual([])
    expect((await ws.tools.search('postage')).map((hit) => hit.mcp)).toEqual(['quote'])
    expect(server.started).toEqual([])
  } finally {
    await ws.close()
    await server.close()
  }
})

it('filters warm title matches before applying the limit after a profile change', async () => {
  const server = await servedMcp([
    { name: 'cancel', annotations: { title: 'Refund shipment' }, inputSchema: { type: 'object' } },
    { name: 'quote', annotations: { title: 'Shipment' }, inputSchema: { type: 'object' } },
  ])
  const ws = new Workspace({})
  try {
    await ws.registerMcp('orders', bearerConfig(server))
    const agent = await ws.session('agent')
    const query = 'refund shipment'
    const [first] = await agent.tools.search(query, { limit: 1 })
    expect(first?.mcp).toBe('cancel')
    await ws.setSessionProfile(
      'agent',
      SessionProfile({ commands: { orders: { cancel: 'deny' } } }),
    )
    expect(await agent.tools.search('refund')).toEqual([])
    const [next] = await agent.tools.search(query, { limit: 1 })
    expect(next?.mcp).toBe('quote')
    expect((await ws.tools.search('refund')).map((hit) => hit.mcp)).toEqual(['cancel'])
    expect(server.started).toEqual([])
  } finally {
    await ws.close()
    await server.close()
  }
})

it('isolates discovery schemas across profiles and repeated listings', async () => {
  const schema = { type: 'object' as const, properties: { unit: { type: 'string' } } }
  const server = await servedMcp([
    { name: 'quote', inputSchema: schema, outputSchema: schema },
    { name: 'cancel', inputSchema: schema },
  ])
  const ws = new Workspace({})
  try {
    await ws.registerMcp('orders', bearerConfig(server))
    const reader = await ws.session('reader', {
      profile: SessionProfile({ commands: { orders: { cancel: 'deny' } } }),
    })
    const editor = await ws.session('editor')
    expect(await editor.tools.search('unit')).toHaveLength(2)
    const [hit] = await reader.tools.search('unit', { limit: 1 })
    expect(hit?.mcp).toBe('quote')
    expect(await reader.tools.search('cancel')).toEqual([])
    for (const field of [hit?.inputSchema, hit?.outputSchema]) {
      Reflect.deleteProperty(field?.properties as Record<string, unknown>, 'unit')
    }
    const fn = reader.toolFunctions('mcp').get('quote')
    if (fn) Reflect.set(fn.words, 0, 'other')
    expect(editor.toolFunctions('mcp').get('quote')?.words[0]).toBe('orders')
    Reflect.deleteProperty(fn?.inputSchema.properties as Record<string, unknown>, 'unit')
    Reflect.deleteProperty(fn?.mcpTool?.inputSchema.properties as Record<string, unknown>, 'unit')
    const direct = reader.tools.mcp.get('quote')
    const deferred = new DeferredTools(reader)
    await deferred.call('tools_search', { query: 'quote' })
    for (const tool of [direct, ...(await deferred.list())]) {
      const properties = tool?.inputSchema.properties as Record<string, unknown>
      expect(Object.keys(properties).length).toBeGreaterThan(0)
      for (const key of Object.keys(properties)) Reflect.deleteProperty(properties, key)
      if (tool?.definition)
        Reflect.deleteProperty(
          tool.definition.outputSchema as Record<string, unknown>,
          'properties',
        )
    }
    const [search, selected] = await deferred.list()
    expect(search?.inputSchema.properties).toHaveProperty('query')
    expect(selected?.inputSchema).toEqual(schema)
    for (const agent of [reader, editor]) {
      const [fresh] = await agent.tools.search('quote')
      expect(fresh?.inputSchema).toEqual(schema)
      expect(fresh?.outputSchema).toEqual(schema)
      expect(agent.tools.mcp.get('quote')?.inputSchema).toEqual(schema)
    }
    await ws.setSessionProfile('reader', SessionProfile({ commands: { orders: 'deny' } }))
    expect((await direct?.execute({}))?.isError).toBe(true)
    expect(await reader.tools.search('unit')).toEqual([])
    expect((await deferred.list()).map((t) => t.name)).toEqual(['tools_search'])
    expect(await editor.tools.search('unit')).toHaveLength(2)
    expect(server.started).toEqual([])
  } finally {
    await ws.close()
    await server.close()
  }
})

it('prevents an old MCP handle from calling a sibling under a reused alias', async () => {
  const dash = { name: 'a-b', description: 'dash', inputSchema: { type: 'object' as const } }
  const underscore = {
    name: 'a_b',
    description: 'underscore',
    inputSchema: { type: 'object' as const },
  }
  const vendor = await servedMcp([dash, underscore])
  const other = await servedMcp([underscore])
  const third = await servedMcp([dash])
  const ws = new Workspace({})
  try {
    await ws.registerMcp('vendor', bearerConfig(vendor))
    await ws.registerMcp('other', bearerConfig(other))
    const alias = 'mcp__vendor__a_b'
    const old = ws.tools.mcp.get(alias)
    expect(old?.description).toBe('underscore')
    const tools = new DeferredTools(ws)
    await tools.call('tools_search', { query: alias })
    expect((await tools.list()).map((t) => t.name)).toEqual(['tools_search', alias])
    await ws.registerMcp('third', bearerConfig(third))
    expect(ws.tools.mcp.get(alias)?.description).toBe('dash')
    expect((await old?.execute({}))?.isError).toBe(true)
    expect((await tools.call(alias, {})).isError).toBe(true)
    expect((await tools.list()).map((t) => t.name)).toEqual(['tools_search'])
    expect(vendor.started).toEqual([])
    await tools.call('tools_search', { query: alias })
    await tools.call(alias, {})
    expect(vendor.started).toEqual(['a-b'])
  } finally {
    await ws.close()
    await Promise.all([vendor.close(), other.close(), third.close()])
  }
})
