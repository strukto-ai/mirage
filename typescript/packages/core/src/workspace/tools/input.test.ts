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
import { servedMcp, TOKEN, TOOLS } from '../../../tests/fixtures/mcp_server.ts'
import type { Auth } from '../../auth/types.ts'
import { MCPToolsError } from '../../commands/cli/mcp/errors.ts'
import { MCPVFS } from '../../vfs/direct/mcp.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import { MontyRuntime } from '../../runtime/python/monty/index.ts'
import { MountMode } from '../../types.ts'
import { Tool } from '../../tools/base.ts'
import { CLITool, GraphQLTool, MCPTool, OpenAPITool } from '../../tools/sources.ts'

it('applies MCP credentials to discovery and the CLI alias', async () => {
  const server = await servedMcp()
  const ws = new Workspace({})
  try {
    await expect(ws.addTools({ fruit: new MCPTool(server.url) })).rejects.toThrow(MCPToolsError)
    expect(new Set(server.requests.map((r) => r.authorization))).toEqual(new Set(['']))
    expect(await ws.tools.list()).toEqual([])
    server.requests.length = 0

    const fruit: Tool = new MCPTool(server.url, {
      auth: { type: 'bearer', token: TOKEN },
      interfaces: { cli: 'market' },
    })
    await ws.addTools({ fruit })
    const hits = await ws.tools.search('list_items', { limit: 1 })
    expect(hits[0]).toMatchObject({ mcp: 'list_items', cli: 'market list-items' })
    expect(JSON.stringify(hits)).not.toContain(TOKEN)
    expect((await ws.shell('market list-items')).exitCode).toBe(0)
    expect(server.started).toEqual(['list_items'])
    expect(new Set(server.requests.map((r) => r.authorization))).toEqual(
      new Set([`Bearer ${TOKEN}`]),
    )
  } finally {
    await ws.close()
    await server.close()
  }
})

it('needs an explicit mount for MCP files', async () => {
  const server = await servedMcp(TOOLS, true)
  const auth: Auth = { type: 'bearer', token: TOKEN }
  const ws = new Workspace({})
  try {
    const before = ws.mounts()
    await ws.addTools({ fruit: new MCPTool(server.url, { auth }) })
    expect(ws.mounts()).toEqual(before)
    const files = new MCPVFS({ url: server.url, auth })
    ws.addMount('/fruit', files)
    const result = await ws.shell('cat /fruit/resources/items/catalog/apple.txt')
    expect(result.stdoutText).toBe('apple!\n')
  } finally {
    await ws.close()
    await server.close()
  }
})

it('keeps sources on tool declarations and validates at install', async () => {
  expect(new OpenAPITool('spec.json').source).toEqual({ openapi: 'spec.json' })
  const query = 'query Orders { orders { total } }'
  expect(new GraphQLTool(query).source).toEqual({ graphql: query })
  const gh = new CLITool('gh', { auth: { type: 'token', token: TOKEN }, connection: 'work' })
  expect(gh.source).toEqual({ cli: 'gh' })
  const ws = new Workspace({})
  try {
    await expect(ws.addTools({ repo: gh })).rejects.toThrow('give auth or a connection')
    expect(await ws.tools.list()).toEqual([])
  } finally {
    await ws.close()
  }
})

it('runs host tools through shell and discovery', async () => {
  class Echo extends Tool {
    override readonly description = 'Echo text'
    override readonly write = false
    override execute(...args: string[]): Promise<string> {
      return Promise.resolve(args.join(' '))
    }
  }
  const ws = new Workspace({}, { mode: MountMode.EXEC, machines: [new MontyRuntime()] })
  try {
    const session = await ws.session('before')
    await ws.addTools({ repeat: new Echo({ interfaces: { mcp: true }, auth: null }) })
    expect((await ws.shell('repeat one two')).stdoutText).toBe('one two')
    const [hit] = await ws.tools.search('repeat', { mcp: true })
    expect(hit?.readOnlyHint).toBe(true)
    if (!hit?.mcp) throw new Error('missing MCP operation')
    const result = await ws.tools.call(hit.mcp, { args: ['hello world'] })
    expect(result.content[0]?.text).toBe('hello world')
    const code = await session.tools.codeExecute(
      'monty',
      'answer = await mcp__repeat__repeat(args=["from", "code"])\nprint(answer["content"][0]["text"])',
    )
    expect(code.content[0]?.text).toBe('from code\n')
    await ws.removeTool('repeat')
    expect(await ws.tools.list()).toEqual([])
    const after = await session.tools.codeExecute('monty', 'print(len(ALL_TOOLS))')
    expect(after.content[0]?.text).toBe('0\n')
  } finally {
    await ws.close()
  }
})

it('preserves shell bytes in host tool text and escapes them in JSON', async () => {
  class Echo extends Tool {
    override execute(...args: string[]): Promise<string | string[]> {
      return Promise.resolve(args.length === 1 ? (args[0] ?? '') : args)
    }
  }
  const ws = new Workspace({})
  try {
    await ws.addTools({ repeat: new Echo() })
    expect((await ws.shell("repeat $'A\\xff'")).stdout).toEqual(new Uint8Array([65, 255]))
    const result = await ws.shell("repeat a $'A\\xff'")
    expect(result.stdoutText).toBe('["a","A\\udcff"]')
  } finally {
    await ws.close()
  }
})

it.each(['shell', 'mcp', 'code'])(
  'invalidates cached reads after host tool writes via %s',
  async (via) => {
    class CachedRAM extends RAMVFS {
      override readonly cachesReads = true
    }
    const ram = new CachedRAM()
    const { files } = ram.store
    const encoder = new TextEncoder()
    files.set('/file', encoder.encode('old'))
    class Update extends Tool {
      override execute(): Promise<string> {
        files.set('/file', encoder.encode('new'))
        return Promise.resolve('ok')
      }
    }
    class Inspect extends Tool {
      override readonly write = false
      override execute(): Promise<string> {
        return Promise.resolve('ok')
      }
    }
    const ws = new Workspace(
      { '/data': ram },
      { cache: {}, mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    async function invoke(name: string): Promise<void> {
      if (via === 'shell') {
        expect((await ws.shell(name)).stdoutText).toBe('ok')
      } else if (via === 'mcp') {
        const [hit] = await ws.tools.search(name, { mcp: true })
        if (!hit?.mcp) throw new Error('missing MCP operation')
        expect((await ws.tools.call(hit.mcp, {})).content[0]?.text).toBe('ok')
      } else {
        const result = await ws.tools.codeExecute(
          'monty',
          `answer = await mcp__${name}__${name}()\nprint(answer["content"][0]["text"])`,
        )
        expect(result.content[0]?.text).toBe('ok\n')
      }
    }
    try {
      await ws.addTools({
        inspectdata: new Inspect({ interfaces: { mcp: true } }),
        updatedata: new Update({ interfaces: { mcp: true } }),
      })
      expect((await ws.shell('cat /data/file')).stdoutText).toBe('old')
      files.set('/file', encoder.encode('other'))
      await invoke('inspectdata')
      expect((await ws.shell('cat /data/file')).stdoutText).toBe('old')
      await invoke('updatedata')
      expect((await ws.shell('cat /data/file')).stdoutText).toBe('new')
    } finally {
      await ws.close()
    }
  },
)
