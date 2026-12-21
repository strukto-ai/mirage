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
import '../clis/git.ts'
import { SessionProfile } from '../policy/profile.ts'
import { Workspace } from '../workspace/workspace/workspace.ts'
import { DeferredTools } from './deferred.ts'

it('keeps deferred tools local to one conversation and revokes stale handlers', async () => {
  const ws = new Workspace({})
  try {
    const agent = await ws.session('agent')
    const tools = new DeferredTools(agent)
    const other = new DeferredTools(agent)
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

it('shows hints only for sources permitted by the current profile and MCP interface', async () => {
  const ws = new Workspace({})
  try {
    await ws.addTools({
      project: { source: { cli: 'git' }, interfaces: { mcp: true } },
      finance: { source: { cli: 'git' }, interfaces: { mcp: true } },
      localonly: { source: { cli: 'git' }, interfaces: { mcp: false } },
    })
    const agent = await ws.session('reader', {
      profile: SessionProfile({ commands: { finance: 'deny' } }),
    })
    const view = new DeferredTools(agent)
    const [search] = await view.list()
    expect(search?.description).toContain('project')
    expect(search?.description).not.toContain('finance')
    expect(search?.description).not.toContain('localonly')
    expect(search?.description).not.toContain('mcp__project__')
    const matches = await agent.tools.search('working tree status', { mcp: true, limit: 3 })
    expect(matches).toHaveLength(3)
    await view.call('tools_search', { query: 'working tree status', limit: 3 })
    expect((await view.list()).slice(1).map((t) => t.name)).toEqual(matches.map((hit) => hit.mcp))
    await ws.setSessionProfile('reader', SessionProfile({ commands: { project: 'deny' } }))
    const updated = await view.list()
    expect(updated).toHaveLength(1)
    expect(updated[0]?.description).toContain('finance')
    expect(updated[0]?.description).not.toContain('project')
    expect(updated[0]?.description).not.toContain('localonly')
  } finally {
    await ws.close()
  }
})
