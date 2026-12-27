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

import { Agent, RunContext, run } from '@openai/agents'
import { ScriptedModel, assistantMessage, functionCall } from '@openai/agents/testing'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { MountMode } from '@struktoai/mirage-core/types'
import { SessionProfile, Workspace, functionsCli } from '@struktoai/mirage-node'
import { describe, expect, it, vi } from 'vitest'
import { codeMode, codeWait, deferredTools, mirageTools } from './tools.ts'

function mkWs(): Workspace {
  const ram = new RAMVFS()
  return new Workspace({ '/': ram }, { mode: MountMode.WRITE })
}

async function invoke(
  ws: Workspace,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const found = mirageTools(ws).find((t) => t.name === name)
  if (found === undefined) throw new Error(`no tool ${name}`)
  return found.invoke(new RunContext(), JSON.stringify(args))
}

it('preserves the original schema and structured MCP result', async () => {
  const fixture = new URL('../../core/tests/fixtures/mcp_server.ts', import.meta.url)
  const { TOKEN, servedMcp } = (await import(fixture.href)) as {
    TOKEN: string
    servedMcp: (tools: unknown[]) => Promise<{ url: string; close: () => Promise<void> }>
  }
  const name = 'echo_structured'
  const inputSchema = { type: 'object' }
  const server = await servedMcp([{ name, inputSchema }])
  const ws = new Workspace({})
  try {
    await ws.addTools({
      demo: { source: { mcp: server.url }, config: { auth: { type: 'bearer', token: TOKEN } } },
    })
    const provider = deferredTools(ws)
    await provider.callTool('tools_search', { query: name })
    expect((await provider.listTools())[1]?.inputSchema).toEqual(inputSchema)
    expect((await provider.callTool(name, { count: 2 })).structuredContent).toEqual({ count: 2 })
    expect(provider.useStructuredContent).toBe(true)
  } finally {
    await ws.close()
    await server.close()
  }
})

it('loads only the matching operation for the next model turn', async () => {
  const ws = new Workspace({})
  try {
    const provider = deferredTools(ws)
    await provider.connect()
    await ws.addTools({ repo: { source: { cli: 'git' }, interfaces: { mcp: true } } })
    const [search] = await provider.listTools()
    expect(search?.description).toContain('- repo — git (Content tracker)')
    const name = 'mcp__repo__version'
    const model = new ScriptedModel([
      [functionCall('tools_search', { query: 'git version', limit: 1 }, { callId: 'find' })],
      [functionCall(name, {}, { callId: 'version' })],
      [assistantMessage('done')],
    ])
    const agent = new Agent({ name: 'git', model, mcpServers: [provider] })
    const result = await run(agent, 'version')
    const outputs = result.newItems.filter((item) => item.type === 'tool_call_output_item')
    expect(JSON.stringify(outputs.map((item) => item.output))).toContain('git version')
    expect(model.calls.map(({ request }) => request.tools.map((tool) => tool.name))).toEqual([
      ['tools_search'],
      ['tools_search', name],
      ['tools_search', name],
    ])
    await provider.invalidateToolsCache()
    expect((await provider.callTool('unknown', {})).isError).toBe(true)
    await provider.close()
  } finally {
    await ws.close()
  }
})

describe('openai codeMode', () => {
  it('passes JavaScript in the code field with the JS SDK function tool', async () => {
    const ws = new Workspace(
      {},
      { mode: MountMode.EXEC, machines: { js: { provider: 'in_process', runtime: 'quickjs' } } },
    )
    try {
      const code = codeMode(ws)
      expect(code.type).toBe('function')
      expect(code.name).toBe('code_execute')
      expect(code.description).toContain('Pass JavaScript source in the code field.')
      expect(code.parameters).toMatchObject({
        required: ['code', 'yield_time_ms', 'max_output_tokens'],
        additionalProperties: false,
      })
      const execute = vi.spyOn(ws.tools, 'codeExecute').mockResolvedValue({
        content: [{ type: 'text', text: '3\n' }],
      })
      const source = 'const x = await Promise.resolve("a\\nb")\ntext(x.length)'
      expect(await code.invoke(new RunContext(), JSON.stringify({ code: source }))).toBe('3\n')
      expect(execute).toHaveBeenCalledExactlyOnceWith('quickjs', source, undefined)
      await code.invoke(
        new RunContext(),
        JSON.stringify({
          code: source,
          yield_time_ms: 500,
          max_output_tokens: 80,
        }),
      )
      expect(execute).toHaveBeenLastCalledWith('quickjs', source, {
        yieldTimeMs: 500,
        maxOutputTokens: 80,
        signal: undefined,
      })
    } finally {
      await ws.close()
    }
  })

  it('keeps values across SDK calls within one session', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: { py: { provider: 'in_process', runtime: 'monty' } } },
    )
    try {
      const code = codeMode(await ws.session('orders'))
      expect(code.name).toBe('code_execute')
      expect(code.strict).toBe(true)
      expect(code.parameters).toMatchObject({
        required: ['code', 'yield_time_ms', 'max_output_tokens'],
        additionalProperties: false,
      })
      const context = new RunContext()
      await code.invoke(context, JSON.stringify({ code: "store('price', 15)" }))
      const read = JSON.stringify({ code: "print(load('price'))" })
      expect(await code.invoke(context, read)).toBe('15\n')
      const other = codeMode(await ws.session('other'), 'monty')
      expect(await other.invoke(context, read)).toBe('None\n')
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('collects a yielded cell and surfaces errors through strict functions', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: { py: { provider: 'in_process', runtime: 'monty' } } },
    )
    try {
      const code = codeMode(ws)
      const wait = codeWait(ws)
      expect(mirageTools(ws).map((t) => t.name)).toContain('code_wait')
      expect(wait.parameters).toMatchObject({
        required: ['cell_id', 'yield_time_ms', 'max_tokens', 'terminate'],
        properties: { max_tokens: { anyOf: [{ type: 'integer' }, { type: 'null' }] } },
      })
      const context = new RunContext()
      const started = await code.invoke(
        context,
        JSON.stringify({ code: 'print(42)', yield_time_ms: 0, max_output_tokens: null }),
      )
      if (typeof started !== 'string') throw new Error('expected a cell ID')
      const cell = started.split('\n')[0]?.split(' ').at(-1)
      const args = JSON.stringify({
        cell_id: cell,
        yield_time_ms: null,
        max_tokens: null,
        terminate: null,
      })
      expect(await wait.invoke(context, args)).toBe('Script completed\n42\n')
      expect(await wait.invoke(context, args)).toContain('Script failed\ncode_wait:')
      expect(await code.invoke(context, JSON.stringify({ code: '1 / 0' }))).toContain(
        'Script failed\n',
      )
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('keeps both wait bindings available after the session shadows its interpreter', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: { py: { provider: 'in_process', runtime: 'monty' } } },
    )
    try {
      const session = await ws.session('worker')
      const first = await session.tools.codeExecute('monty', "print('one')", { yieldTimeMs: 0 })
      const second = await session.tools.codeExecute('monty', "print('two')", { yieldTimeMs: 0 })
      await session.shell('python3() { :; }')
      const rebuilt = mirageTools(ws, { sessionId: 'worker' })
      expect(rebuilt.map((entry) => entry.name)).not.toContain('code_execute')
      const wait = rebuilt.find((entry) => entry.name === 'code_wait')
      const context = new RunContext()
      expect(await wait?.invoke(context, JSON.stringify({ cell_id: first.cellId }))).toBe(
        'Script completed\none\n',
      )
      expect(
        await codeWait(session).invoke(context, JSON.stringify({ cell_id: second.cellId })),
      ).toBe('Script completed\ntwo\n')
      expect(() => codeWait(session)).toThrow(/unavailable/)
    } finally {
      await ws.close()
    }
  })

  it('rejects an unavailable language or a profile that blocks execution', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: { py: { provider: 'in_process', runtime: 'monty' } } },
    )
    try {
      const session = await ws.session('orders')
      expect(() => codeMode(session, 'quickjs')).toThrow(/code_execute is unavailable/)
      expect(() => codeWait(session, 'quickjs')).toThrow(/unavailable/)
      const reader = await ws.session('reader', {
        profile: SessionProfile({ commands: { python3: 'deny' } }),
      })
      expect(() => codeMode(reader)).toThrow(/code_execute is unavailable/)
    } finally {
      await ws.close()
    }
  })
})

describe('openai mirageTools', () => {
  it('serves the tool table under its names', () => {
    expect(mirageTools(mkWs()).map((t) => t.name)).toEqual([
      'shell',
      'read',
      'write',
      'edit',
      'ls',
      'grep',
      'glob',
    ])
  })

  it('offers installed functions through one strict code tool', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: { py: { provider: 'in_process', runtime: 'monty' } },
        codeMode: 'claude_code',
      },
    )
    try {
      ws.registerCli(
        'orders',
        functionsCli(`
def quote(weight: int) -> dict:
    """Price a shipment."""
    return {"price": weight * 5}
`),
      )
      const code = mirageTools(ws).find((entry) => entry.name === 'code_execute')
      expect(code?.description).toContain('mcp__orders__quote')
      expect(code?.strict).toBe(true)
      expect(code?.parameters).toMatchObject({
        required: ['code', 'yield_time_ms', 'max_output_tokens'],
        additionalProperties: false,
      })
      const result = await invoke(ws, 'code_execute', {
        code: "print((await mcp__orders__quote(weight=3))['price'])",
      })
      expect(result).toBe('15\n')
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('answers as the MCP tools do', async () => {
    const ws = mkWs()
    expect(await invoke(ws, 'write', { path: '/src/a.py', content: 'Needle\n' })).toBe(
      'Written: /src/a.py',
    )
    expect(await invoke(ws, 'read', { path: '/src/a.py' })).toBe('     1\tNeedle\n')
    await invoke(ws, 'edit', { path: '/src/a.py', old_string: 'Needle', new_string: 'pin' })
    expect(await invoke(ws, 'ls', { path: '/src' })).toBe('a.py\n')
    expect(await invoke(ws, 'grep', { pattern: 'PIN', path: '/src', ignore_case: true })).toBe(
      '/src/a.py:1:pin\n',
    )
    expect(await invoke(ws, 'glob', { pattern: '**/*.py' })).toBe('/src/a.py\n')
    expect(await invoke(ws, 'shell', { command: 'echo hello' })).toBe('hello\n')
  })

  it('hands an image to the model as input it can see', async () => {
    const ws = mkWs()
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
    await ws.vfs.write('/photo.png', png)
    const out = (await invoke(ws, 'read', { path: '/photo.png' })) as {
      type: string
      image: { mediaType: string }
    }
    expect(out.type).toBe('image')
    expect(out.image.mediaType).toBe('image/png')
  })

  it('sniffs a PDF whose name has no extension', async () => {
    const ws = mkWs()
    await ws.vfs.write('/document', new TextEncoder().encode('%PDF-1.4\n%%EOF\n'))
    const out = (await invoke(ws, 'read', { path: '/document' })) as {
      type: string
      file: { mediaType: string; filename: string }
    }
    expect(out.type).toBe('file')
    expect(out.file).toMatchObject({ mediaType: 'application/pdf', filename: 'document' })
  })
})
