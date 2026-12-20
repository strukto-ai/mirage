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
import { bearerConfig, servedMcp } from '../../../tests/fixtures/mcp_server.ts'
import { functionsCli } from '../../commands/cli/functions/index.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { QuickJsRuntime } from '../../runtime/js/quickjs/runtime.ts'
import { MontyRuntime } from '../../runtime/python/monty/index.ts'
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

it('keeps deferred tools local to one conversation and revokes stale handlers', async () => {
  const ws = new Workspace({})
  try {
    const agent = await ws.session('agent')
    const tools = agent.tools.deferred()
    const other = agent.tools.deferred()
    const search = 'tools_search'
    const [find] = await tools.list()
    expect(find?.name).toBe(search)
    const repo = { repo: { source: { cli: 'git' }, interfaces: { mcp: true } } }
    await ws.addTools(repo)
    const name = 'mcp__repo__version'
    const query = { query: name, limit: 1 }
    for (const bad of [
      { query: ' ' },
      { query: name, cli: true },
      { query: name, limit: 0 },
      { query: name, limit: null },
    ]) {
      expect((await tools.call(search, bad)).isError).toBe(true)
    }
    expect((await tools.call(name, {})).isError).toBe(true)
    expect((await find?.execute(query))?.content[0]?.text).toBe(
      '{"items":[{"mcp":"mcp__repo__version"}]}',
    )
    await tools.call(search, query)
    await tools.call(search, { query: 'mcp__repo__status', limit: 1 })
    expect((await tools.list()).map((t) => t.name)).toEqual([search, name, 'mcp__repo__status'])
    expect((await other.list()).map((t) => t.name)).toEqual([search])
    expect((await other.call(name, {})).isError).toBe(true)
    await ws.removeTool('repo')
    await ws.addTools(repo)
    expect((await tools.call(name, {})).isError).toBe(true)
    expect((await tools.list()).map((t) => t.name)).toEqual([search])
    await tools.call(search, query)
    expect((await tools.call(name, {})).content[0]?.text).toContain('git version')
    await ws.setSessionProfile('agent', SessionProfile({ commands: { repo: 'deny' } }))
    expect((await tools.call(name, {})).isError).toBe(true)
    expect((await tools.call(search, query)).content[0]?.text).toBe('{"items":[]}')
    expect((await tools.list()).map((t) => t.name)).toEqual([search])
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
    expect(await ws.tools.search('vcs version', { limit: 1 })).toEqual([
      { ...expected, cli: 'vcs version' },
    ])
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
