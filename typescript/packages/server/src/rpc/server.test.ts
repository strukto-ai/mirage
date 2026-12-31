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

import { Readable } from 'node:stream'
import { stdout } from 'node:process'
import { MountMode } from '@struktoai/mirage-core/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Workspace } from '@struktoai/mirage-node'
import { describe, expect, it, vi } from 'vitest'
import * as ioSerde from '../io_serde.ts'
import * as mcp from '../mcp/server.ts'
import { MirageRpcServer } from './server.ts'
import { captureLogs } from '@struktoai/mirage-core/test-utils'

function server(): MirageRpcServer {
  return new MirageRpcServer(new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE }))
}

async function call(
  rpc: MirageRpcServer,
  method: string,
  params: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await rpc.handle({ jsonrpc: '2.0', id: 1, method, params })
  if (response === null) throw new Error('no response')
  return response
}

const b64 = (text: string): string => Buffer.from(text).toString('base64')

describe('MirageRpcServer', () => {
  it('initialize names the session and the methods', async () => {
    const rpc = server()
    const result = (await call(rpc, 'initialize', {})).result as Record<string, unknown>
    expect(result.protocol_version).toBe('1')
    expect(result.session_id).toBe(rpc.sessionId)
    expect(result.methods).toContain('vfs/read')
  })

  it('open_stdin reads what stdin/write sends', async () => {
    const rpc = server()
    const running = rpc.handle({
      jsonrpc: '2.0',
      id: 7,
      method: 'shell',
      params: { command: 'cat', open_stdin: true },
    })
    for (const word of ['one\n', 'two\n']) {
      expect((await call(rpc, 'stdin/write', { id: 7, data: b64(word) })).result).toBeNull()
    }
    expect((await call(rpc, 'stdin/close', { id: 7 })).result).toBeNull()
    const response = await running
    expect((response?.result as Record<string, unknown>).stdout).toBe('one\ntwo\n')
    const gone = await call(rpc, 'stdin/write', { id: 7, data: b64('x') })
    expect((gone.error as { code: number }).code).toBe(-32004)
  })

  it('stops a stdin/write whose request is cancelled', async () => {
    const rpc = server()
    const running = rpc.handle({
      jsonrpc: '2.0',
      id: 7,
      method: 'shell',
      params: { command: 'sleep 0.2; cat', open_stdin: true },
    })
    const stop = new AbortController()
    const write = rpc.handle(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'stdin/write',
        params: { id: 7, data: b64('x'.repeat(1024 * 1024)) },
      },
      stop.signal,
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    stop.abort()
    expect(((await write)?.error as { code: number }).code).toBe(-32800)
    await call(rpc, 'stdin/close', { id: 7 })
    await running
  })

  it('open_stdin refuses stdin and explain', async () => {
    const rpc = server()
    const both = await call(rpc, 'shell', { command: 'cat', open_stdin: true, stdin: b64('x') })
    expect((both.error as { code: number }).code).toBe(-32602)
    const explained = await call(rpc, 'shell', { command: 'cat', open_stdin: true, explain: true })
    expect((explained.error as { code: number }).code).toBe(-32602)
  })

  it('shell answers like session.shell', async () => {
    const rpc = server()
    const result = (await call(rpc, 'shell', { command: 'echo hi; echo err >&2' }))
      .result as Record<string, unknown>
    expect([result.exit_code, result.stdout, result.stderr]).toEqual([0, 'hi\n', 'err\n'])
    const stdin = (await call(rpc, 'shell', { command: 'wc -c', stdin: b64('abc') })).result as {
      stdout: string
    }
    expect(stdin.stdout.trim()).toBe('3')
  })

  it('vfs methods mirror the ops', async () => {
    const rpc = server()
    expect((await call(rpc, 'vfs/mkdir', { path: '/d' })).result).toEqual({})
    await call(rpc, 'vfs/write', { path: '/d/a.txt', data: b64('one\n') })
    await call(rpc, 'vfs/append', { path: '/d/a.txt', data: b64('two\n') })
    const read = ((await call(rpc, 'vfs/read', { path: '/d/a.txt' })).result as { data: string })
      .data
    expect(Buffer.from(read, 'base64').toString()).toBe('one\ntwo\n')
    const sliced = (
      (await call(rpc, 'vfs/read', { path: '/d/a.txt', offset: 4, size: 3 })).result as {
        data: string
      }
    ).data
    expect(Buffer.from(sliced, 'base64').toString()).toBe('two')
    const stat = (
      (await call(rpc, 'vfs/stat', { path: '/d/a.txt' })).result as {
        entry: Record<string, unknown>
      }
    ).entry
    expect([stat.type, stat.size]).toEqual(['file', 8])
    await call(rpc, 'vfs/rename', { src: '/d/a.txt', dst: '/d/b.txt' })
    await call(rpc, 'vfs/truncate', { path: '/d/b.txt', length: 3 })
    expect((await call(rpc, 'vfs/exists', { path: '/d/b.txt' })).result).toEqual({ exists: true })
    await call(rpc, 'vfs/unlink', { path: '/d/b.txt' })
    await call(rpc, 'vfs/rmdir', { path: '/d' })
    expect((await call(rpc, 'vfs/exists', { path: '/d' })).result).toEqual({ exists: false })
  })

  it('lists and runs the session code tool', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: { py: { provider: 'in_process', runtime: 'monty' } } },
    )
    try {
      const rpc = new MirageRpcServer(ws)
      const listed = (await call(rpc, 'tools/list', {})).result as {
        tools: { description: string }[]
      }
      expect(listed.tools.at(-1)).toMatchObject({ name: 'code_wait' })
      expect(listed.tools.at(-2)?.description).toContain('print(value)')
      expect(listed.tools.at(-2)).toMatchObject({
        name: 'code_execute',
        inputSchema: { required: ['code'] },
      })
      expect((await call(rpc, 'tools/code_execute', { code: 'print(42)' })).result).toEqual({
        text: '42\n',
        is_error: false,
      })
    } finally {
      await ws.close()
    }
  })

  it('tools are the MCP tools', async () => {
    const rpc = server()
    const tools = ((await call(rpc, 'tools/list', {})).result as { tools: { name: string }[] })
      .tools
    expect(tools.map((tool) => tool.name)).toEqual([
      'shell',
      'read',
      'write',
      'edit',
      'ls',
      'grep',
      'glob',
    ])
    const written = await call(rpc, 'tools/call', {
      name: 'write',
      arguments: { path: '/n.txt', content: 'x\n' },
    })
    expect(written.result).toEqual({ text: 'Written: /n.txt', is_error: false })
    const bad = await call(rpc, 'tools/call', { name: 'read', arguments: {} })
    expect((bad.error as { code: number }).code).toBe(-32602)
  })

  it('does not send a validated call to a reinstalled source', async () => {
    const ws = new Workspace({})
    const rpc = new MirageRpcServer(ws)
    const tools = { repo: { source: { cli: 'git' }, interfaces: { mcp: true } } }
    const validate = mcp.toolInputError
    const swap = vi.spyOn(mcp, 'toolInputError').mockImplementationOnce(async (tool, given) => {
      const issue = await validate(tool, given)
      await ws.removeTool('repo')
      await ws.addTools(tools)
      return issue
    })
    const request = { name: 'mcp__repo__version', arguments: {} }
    try {
      await ws.addTools(tools)
      expect((await call(rpc, 'tools/call', request)).result).toEqual({
        text: 'mcp__repo__version: tool unavailable',
        is_error: true,
      })
      const fresh = (await call(rpc, 'tools/call', request)).result as { text: string }
      expect(fresh.text).toMatch(/^git version /)
    } finally {
      swap.mockRestore()
      await ws.close()
    }
  })

  it('errors carry codes and the errno', async () => {
    const rpc = server()
    const missing = (await call(rpc, 'vfs/read', { path: '/nope' })).error as {
      code: number
      data: { errno: string }
    }
    expect([missing.code, missing.data.errno]).toEqual([-32004, 'ENOENT'])
    expect(((await call(rpc, 'nope', {})).error as { code: number }).code).toBe(-32601)
    expect(((await call(rpc, 'vfs/read', { path: 3 })).error as { code: number }).code).toBe(-32602)
    expect(await rpc.handle({ jsonrpc: '2.0', method: 'shell' })).toBeNull()
  })

  it('redacts unknown failures in both message and data', async () => {
    const err = new Error('token=secret')
    const answered = vi.spyOn(ioSerde, 'answered').mockRejectedValue(err)
    const logs = captureLogs()
    const protocolOutput = vi.spyOn(stdout, 'write').mockReturnValue(true)
    try {
      expect((await call(server(), 'vfs/read', { path: '/x' })).error).toEqual({
        code: -32603,
        message: 'internal server error',
        data: { code: 'internal', message: 'internal server error' },
      })
      expect(logs.records).toMatchObject([
        { name: 'mirage.server.rpc.server', level: 'debug', error: err },
      ])
      expect(protocolOutput).not.toHaveBeenCalled()
    } finally {
      answered.mockRestore()
      logs.restore()
      protocolOutput.mockRestore()
    }
  })

  it('runs nothing for a message without jsonrpc 2.0', async () => {
    const rpc = server()
    await call(rpc, 'vfs/write', { path: '/keep.txt', data: b64('x') })
    const refused = await rpc.handle({
      id: 2,
      method: 'vfs/unlink',
      params: { path: '/keep.txt' },
    })
    expect((refused?.error as { code: number } | undefined)?.code).toBe(-32600)
    expect((await call(rpc, 'vfs/exists', { path: '/keep.txt' })).result).toEqual({ exists: true })
  })

  it('starts nothing for a request cancelled before it runs', async () => {
    const rpc = server()
    const cancelled = await rpc.handle(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'vfs/write',
        params: { path: '/late.txt', data: b64('x') },
      },
      AbortSignal.abort(),
    )
    expect((cancelled?.error as { code: number } | undefined)?.code).toBe(-32800)
    expect((await call(rpc, 'vfs/exists', { path: '/late.txt' })).result).toEqual({ exists: false })
  })

  it('serve answers lines and cancels a running request', async () => {
    const rpc = server()
    const out: Record<string, unknown>[] = []
    async function* lines(): AsyncGenerator<string> {
      yield JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'shell',
        params: { command: 'sleep 20' },
      })
      await new Promise((resolve) => setTimeout(resolve, 300))
      yield JSON.stringify({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id: 1 } })
      yield 'not json'
    }
    await rpc.serve(Readable.from(lines()), (text) => {
      out.push(JSON.parse(text) as Record<string, unknown>)
    })
    const byId = new Map(out.map((message) => [message.id ?? null, message]))
    expect((byId.get(1)?.error as { code: number }).code).toBe(-32800)
    expect((byId.get(null)?.error as { code: number }).code).toBe(-32700)
  })
})
