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

import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Client,
  INVALID_PARAMS,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  ProtocolError,
} from '@modelcontextprotocol/client'
import { trace, SpanStatusCode, type Tracer } from '@opentelemetry/api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  bearerConfig,
  API_KEY,
  expire,
  type FakeMCP,
  opens,
  servedMcp,
} from '../../../tests/fixtures/mcp_server.ts'
import { LocalMachine, PlainMachine, STDIO_SERVER } from '../../../tests/fixtures/mcp_stdio.ts'
import { buildCli, mcpSource } from '../../commands/cli/mcp/build.ts'
import { mcpCli } from '../../commands/cli/mcp/index.ts'
import { MCPConfig } from './config.ts'
import { shellJoin } from '../../shell/join.ts'
import { Future } from '../../stdlib/asyncio.ts'
import { captureLogs } from '../../test-utils.ts'
import { parseConfigWithSchema } from '../../vfs/secrets.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import { CLOSE_TIMEOUT, MAX_REPLY, REPLY_ENCODING, REPLY_TOO_LARGE } from './constants.ts'
import { answered, MCPClient, refusal, replyCap } from './client.ts'

async function kept(use: (ws: Workspace, fake: FakeMCP) => Promise<void>): Promise<FakeMCP> {
  const fake = await servedMcp()
  const config = bearerConfig(fake)
  const ws = new Workspace({ '/data': new RAMVFS() })
  try {
    const source = await mcpSource(config)
    const tools = source.tools.map((tool) =>
      tool.name === 'echo_args'
        ? { ...tool, inputSchema: { type: 'object', additionalProperties: true } }
        : tool,
    )
    ws.registerCli('fx', buildCli({ ...source, tools }), config)
    fake.requests.length = 0
    await use(ws, fake)
  } finally {
    await ws.close()
    await fake.close()
  }
  return fake
}

describe('MCPClient', () => {
  it.each([
    [{ type: 'bearer', token: 't' }, { Authorization: 'Bearer t' }],
    [{ type: 'header', name: 'x-api-key', token: 't' }, { 'x-api-key': 't' }],
    [{ type: 'basic', username: 'pk', token: 'sk' }, { Authorization: 'Basic cGs6c2s=' }],
    [undefined, {}],
  ])('turns auth %j into one header', (auth, headers) => {
    const config = parseConfigWithSchema(MCPConfig, {
      url: 'https://x/mcp',
      ...(auth === undefined ? {} : { auth }),
    })
    expect(new MCPClient(config).headers()).toEqual(headers)
  })

  it('puts configured headers first and lets auth replace one in any case', () => {
    const config = parseConfigWithSchema(MCPConfig, {
      url: 'https://x/mcp',
      headers: { 'DD-API-KEY': 'a', authorization: 'stale' },
      auth: { type: 'bearer', token: 't' },
    })
    expect(new MCPClient(config).headers()).toEqual({
      'DD-API-KEY': 'a',
      Authorization: 'Bearer t',
    })
  })

  it('refuses to follow a redirect with a custom credential', async () => {
    const fake = await servedMcp()
    try {
      const url = fake.url.replace(/\/mcp$/, '/redirect')
      const auth = { type: 'header', name: 'x-api-key', token: API_KEY }
      await expect(mcpCli({ url, auth })).rejects.toThrow(/^(?!.*fixture-key).+$/)
      expect(fake.requests.map((r) => r['x-api-key'])).toEqual([API_KEY])
    } finally {
      await fake.close()
    }
  })

  it('carries the header on list and call', async () => {
    const fake = await servedMcp()
    const config = { url: fake.url, auth: { type: 'header', name: 'x-api-key', token: API_KEY } }
    const ws = new Workspace({ '/data': new RAMVFS() })
    try {
      ws.registerCli('fx', await mcpCli(config), config)
      const listed = fake.requests.length
      const result = await ws.shell('fx list-items')
      expect(result.exitCode).toBe(0)
      expect(listed).toBeGreaterThan(0)
      expect(fake.requests.length).toBeGreaterThan(listed)
      expect(new Set(fake.requests.map((r) => r['x-api-key']))).toEqual(new Set([API_KEY]))
      expect(new Set(fake.requests.map((r) => r.authorization))).toEqual(new Set(['']))
    } finally {
      await ws.close()
      await fake.close()
    }
  })

  it('shares one client across calls', async () => {
    const fake = await kept(async (ws) => {
      for (let i = 0; i < 3; i++) expect((await ws.shell('fx list-items')).exitCode).toBe(0)
    })
    expect(opens(fake)).toBe(1)
  })

  it('drops the client on a failed call and reopens it on the next', async () => {
    const fake = await kept(async (ws, fake) => {
      expect((await ws.shell('fx list-items')).exitCode).toBe(0)
      expire(fake)
      expect((await ws.shell('fx list-items')).exitCode).toBe(1)
      expect((await ws.shell('fx list-items')).exitCode).toBe(0)
    })
    expect(opens(fake)).toBe(2)
  })

  it('follows a failed open with a successful call', async () => {
    await kept(async (ws, fake) => {
      fake.down = true
      expect((await ws.shell('fx list-items')).exitCode).toBe(1)
      fake.down = false
      expect((await ws.shell('fx list-items')).exitCode).toBe(0)
    })
  })

  it('traces MCP call failures without payloads', async () => {
    const span = { setStatus: vi.fn(), setAttribute: vi.fn(), end: vi.fn() }
    const startSpan = vi.fn(() => span)
    const stub = vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan } as unknown as Tracer)
    try {
      await kept(async (ws) => {
        const client = ws.clis().get('fx')?.client as MCPClient
        expect((await client.callTool('echo_args', { text: 'private' })).isError).not.toBe(true)
        expect(span.setAttribute).not.toHaveBeenCalled()
        expect((await client.callTool('fail_always', {})).isError).toBe(true)
        await expect(client.callTool('no_tool', {})).rejects.toThrow(/no tool/)
      })
      expect(startSpan.mock.calls).toEqual(Array(3).fill(['mcp.call', { attributes: {} }]))
      expect(span.setAttribute.mock.calls).toEqual(Array(2).fill(['mirage.operation.failed', true]))
      expect(span.setStatus.mock.calls).toEqual(Array(2).fill([{ code: SpanStatusCode.ERROR }]))
      expect(span.end).toHaveBeenCalledTimes(3)
    } finally {
      stub.mockRestore()
    }
  })

  it('keeps the client on an error the server answered', async () => {
    const fake = await kept(async (ws) => {
      expect((await ws.shell('fx list-items')).exitCode).toBe(0)
      const client = ws.clis().get('fx')?.client as MCPClient
      await expect(client.callTool('no_tool', {})).rejects.toThrow(/no tool/)
      expect((await ws.shell('fx list-items')).exitCode).toBe(0)
    })
    expect(opens(fake)).toBe(1)
  })

  it('lets a call go while its client is still opening', async () => {
    const fake = await servedMcp()
    fake.stalling = true
    const config = bearerConfig(fake)
    const client = new MCPClient(parseConfigWithSchema(MCPConfig, config))
    const abort = new AbortController()
    const call = client.callTool('list_items', {}, abort.signal)
    abort.abort()
    await expect(call).rejects.toMatchObject({ name: 'AbortError' })
    await fake.close()
    await client.close()
  })

  it.each([
    [new ProtocolError(INVALID_PARAMS, 'x'), true],
    [new ProtocolError(METHOD_NOT_FOUND, 'x'), true],
    [new ProtocolError(5, 'x'), true],
    [new ProtocolError(-32001, 'x'), false],
    [new ProtocolError(-32000, 'x'), false],
    [new ProtocolError(INVALID_REQUEST, 'x'), false],
    [new Error('x'), false],
  ])('keeps the client only for an error the server answered: %s', async (error, kept) => {
    expect(await answered(error)).toBe(kept)
  })

  it.each([
    [new ProtocolError(-32603, REPLY_TOO_LARGE), REPLY_TOO_LARGE],
    [new Error(`x: ${REPLY_ENCODING}`), REPLY_ENCODING],
    [new AggregateError([new Error('x'), new Error(REPLY_TOO_LARGE)]), REPLY_TOO_LARGE],
    [new AggregateError([new Error('x')]), undefined],
    [new ProtocolError(-32000, 'x'), undefined],
  ])('finds a refused reply inside any aggregate: %s', (error, reason) => {
    expect(refusal(error)).toBe(reason)
  })

  it('joins a dropped client still closing when it closes', async () => {
    const fake = await servedMcp()
    const client = new MCPClient(parseConfigWithSchema(MCPConfig, bearerConfig(fake)))
    try {
      const held = client.callTool('echo_args', { delay: 300 })
      for (let i = 0; i < 500 && fake.started.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      fake.down = true
      await expect(client.callTool('list_items', {})).rejects.toThrow()
      fake.down = false
      fake.stalling = true
      await held
      let closed = false
      const closing = client.close().then(() => {
        closed = true
      })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(closed).toBe(false)
      await fake.close()
      await closing
    } finally {
      await fake.close()
    }
  })

  it.each(['initialize', 'notifications/initialized'])('closes during a hung %s', async (rpc) => {
    const fake = await servedMcp()
    const client = new MCPClient(parseConfigWithSchema(MCPConfig, bearerConfig(fake)))
    try {
      fake.hungRpc = rpc
      const call = client.callTool('list_items', {})
      const arrived = await vi.waitFor(() => {
        const match = fake.requests.find((request) => request.rpc === rpc)
        expect(match).toBeDefined()
        return match
      })
      await Promise.all([
        expect(call).rejects.toMatchObject({ message: 'the MCP client closed' }),
        client.close(),
      ])
      const deletes = fake.requests
        .filter((request) => request.method === 'DELETE')
        .map((request) => request.session)
      expect(deletes).toEqual(rpc === 'notifications/initialized' ? [arrived?.session] : [])
    } finally {
      await fake.close()
    }
  })

  it('bounds a hung DELETE when closed during notifications/initialized', async () => {
    const fake = await servedMcp()
    const client = new MCPClient(parseConfigWithSchema(MCPConfig, bearerConfig(fake)))
    try {
      fake.hungRpc = 'notifications/initialized'
      fake.hungDelete = true
      const call = client.callTool('list_items', {})
      await vi.waitFor(() => {
        expect(fake.requests.map((request) => request.rpc)).toContain('notifications/initialized')
      })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let closed = false
      const failed = expect(call).rejects.toMatchObject({ message: 'the MCP client closed' })
      const closing = client.close().then(() => {
        closed = true
      })
      await vi.waitFor(() => {
        expect(fake.requests.map((request) => request.method)).toContain('DELETE')
      })
      expect(closed).toBe(false)
      await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT * 1000)
      await Promise.all([closing, failed])
    } finally {
      vi.useRealTimers()
      await fake.close()
    }
  })

  it('logs a close failure at debug during a failed connect', async () => {
    const fake = await servedMcp()
    const client = new MCPClient(parseConfigWithSchema(MCPConfig, bearerConfig(fake)))
    const closeSpy = vi.spyOn(Client.prototype, 'close').mockImplementation(async function (
      this: Client,
    ) {
      closeSpy.mockRestore()
      await this.close()
      throw new Error('close boom')
    })
    const logs = captureLogs()
    try {
      fake.hungRpc = 'notifications/initialized'
      const call = client.callTool('list_items', {})
      await vi.waitFor(() => {
        expect(fake.requests.map((request) => request.rpc)).toContain('notifications/initialized')
      })
      await Promise.all([
        expect(call).rejects.toMatchObject({ message: 'the MCP client closed' }),
        client.close(),
      ])
      expect(logs.records).toContainEqual({
        name: 'mirage.core.mcp.client',
        level: 'debug',
        message: 'MCP client close failed: Error: close boom',
      })
    } finally {
      logs.restore()
      closeSpy.mockRestore()
      await fake.close()
    }
  })

  it.each(['listTools', 'close'])('bounds a hung DELETE in %s by the close timeout', async (op) => {
    const fake = await servedMcp()
    const client = new MCPClient(parseConfigWithSchema(MCPConfig, bearerConfig(fake)))
    try {
      if (op === 'close') await client.callTool('list_items', {})
      fake.hungDelete = true
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const closing = op === 'close' ? client.close() : client.listTools()
      await vi.waitFor(() => {
        expect(fake.requests.map((r) => r.method)).toContain('DELETE')
      })
      await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT * 1000)
      await closing
    } finally {
      vi.useRealTimers()
      await fake.close()
    }
  })

  it('closes the client when the CLI is removed', async () => {
    await kept(async (ws, fake) => {
      expect((await ws.shell('fx list-items')).exitCode).toBe(0)
      expect(fake.requests.map((r) => r.method)).not.toContain('DELETE')
      await ws.unregisterCli('fx')
      expect(fake.requests.map((r) => r.method).at(-1)).toBe('DELETE')
    })
  })

  it('lets the calls in flight on a dropped client run on', async () => {
    const fake = await kept(async (ws, fake) => {
      ws.createSession('other')
      let done = false
      const line = ws.shell('fx wait-forever').finally(() => {
        done = true
      })
      for (let i = 0; i < 500 && fake.started.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      fake.down = true
      expect((await ws.shell('fx list-items', { sessionId: 'other' })).exitCode).toBe(1)
      fake.down = false
      expect((await ws.shell('fx list-items', { sessionId: 'other' })).exitCode).toBe(0)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(done).toBe(false)
      expect(fake.requests.map((r) => r.method)).not.toContain('DELETE')
      await ws.cancel()
      await expect(line).rejects.toMatchObject({ name: 'AbortError' })
      const deletes = (): number => fake.requests.filter((r) => r.method === 'DELETE').length
      for (let i = 0; i < 500 && deletes() === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(deletes()).toBe(1)
    })
    expect(opens(fake)).toBe(2)
  })

  it('answers the last call on a dropped client without waiting for its close', async () => {
    await kept(async (ws, fake) => {
      ws.createSession('other')
      const line = ws.shell(`fx echo-args '{"delay": 1000}'`)
      for (let i = 0; i < 500 && fake.started.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      fake.down = true
      expect((await ws.shell('fx list-items', { sessionId: 'other' })).exitCode).toBe(1)
      fake.down = false
      fake.stalling = true
      expect((await line).exitCode).toBe(0)
      fake.stalling = false
    })
  })

  it('keeps the client open when a call is cancelled', async () => {
    const fake = await kept(async (ws, fake) => {
      const line = ws.shell('fx wait-forever')
      for (let i = 0; i < 500 && fake.started.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      await ws.cancel()
      await expect(line).rejects.toMatchObject({ name: 'AbortError' })
      expect((await ws.shell('fx list-items')).exitCode).toBe(0)
      for (let i = 0; i < 500 && fake.cancelled.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
    })
    expect(opens(fake)).toBe(1)
    expect(fake.cancelled).toEqual(['wait_forever'])
  })
})

describe('MCPClient listings', () => {
  it('ends the session even when the caller aborts the listing', async () => {
    const fake = await servedMcp()
    const client = new MCPClient(parseConfigWithSchema(MCPConfig, bearerConfig(fake)))
    const caller = new AbortController()
    try {
      fake.hungRpc = 'tools/list'
      const listing = client.listTools(caller.signal)
      const request = await vi.waitFor(() => {
        const found = fake.requests.find((r) => r.rpc === 'tools/list')
        expect(found?.session).toBeTruthy()
        return found
      })
      caller.abort(new Error('caller stopped listing'))
      await expect(listing).rejects.toThrow('caller stopped listing')
      expect(fake.requests.filter((r) => r.method === 'DELETE').map((r) => r.session)).toEqual([
        request?.session,
      ])
    } finally {
      await fake.close()
    }
  })

  it('lists no resource templates from a server that serves none', async () => {
    const fake = await servedMcp()
    const client = new MCPClient(parseConfigWithSchema(MCPConfig, bearerConfig(fake)))
    try {
      expect(await client.listResourceTemplates()).toEqual([])
    } finally {
      await client.close()
      await fake.close()
    }
  })
})

describe('replyCap', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  async function read(size: number): Promise<ArrayBuffer> {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response(new Uint8Array(size), { headers: { 'content-type': 'application/json' } }),
      ),
    )
    const response = await replyCap(false)('http://x/mcp', { method: 'POST', body: '{"id":1}' })
    return response.arrayBuffer()
  }

  it('passes a body of exactly the cap', async () => {
    expect((await read(MAX_REPLY)).byteLength).toBe(MAX_REPLY)
  })

  it('refuses the first byte past the cap', async () => {
    await expect(read(MAX_REPLY + 1)).rejects.toThrow(REPLY_TOO_LARGE)
  })
})

describe('MCPClient with oauth', () => {
  const oauth = { client_id: 'fixture-client', client_secret: 'fixture-secret' }

  it('discovers the token endpoint and sends its token', async () => {
    const fake = await servedMcp()
    const client = new MCPClient(parseConfigWithSchema(MCPConfig, { url: fake.url, oauth }))
    try {
      const [, tools] = await client.listTools()
      expect(tools.length).toBeGreaterThan(0)
    } finally {
      await client.close()
      await fake.close()
    }
    expect(fake.grants).toEqual([
      `grant_type=client_credentials&resource=${encodeURIComponent(fake.url)}`,
    ])
    expect(new Set(fake.requests.map((r) => r.authorization))).toEqual(
      new Set(['Bearer fixture-token']),
    )
  })

  it('renews a refused token and sends the request again', async () => {
    const fake = await servedMcp()
    fake.issue.push('stale-token')
    const config = parseConfigWithSchema(MCPConfig, {
      url: fake.url,
      oauth: { ...oauth, token_url: fake.url.replace(/\/mcp$/, '/token') },
    })
    const client = new MCPClient(config)
    try {
      await client.listTools()
    } finally {
      await client.close()
      await fake.close()
    }
    expect(fake.grants.length).toBe(2)
    expect(fake.requests[0]?.authorization).toBe('Bearer stale-token')
    expect(fake.requests[fake.requests.length - 1]?.authorization).toBe('Bearer fixture-token')
  })

  it('fails to list with a wrong secret', async () => {
    const fake = await servedMcp()
    try {
      await expect(
        mcpCli({ url: fake.url, oauth: { ...oauth, client_secret: 'nope' } }),
      ).rejects.toThrow("cannot list the server's tools")
    } finally {
      await fake.close()
    }
  })
})

describe('a command a machine runs', () => {
  it('preserves the program and each argument over stdio', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'mcp-stdio-'))
    try {
      const program = join(folder, "server's shell")
      symlinkSync('/bin/sh', program)
      const args = [
        ...STDIO_SERVER.args,
        '',
        '--stdio',
        'two words',
        `it's "quoted"`,
        'one\ntwo',
        '$HOME; $(printf expanded) *',
      ]
      const report = 'printf "%s\\0" "$@" >seen; exec "$0" "$@"'
      const config = parseConfigWithSchema(MCPConfig, {
        command: program,
        args: ['-c', report, STDIO_SERVER.command, ...args],
        cwd: folder,
        machine: 'box',
      })
      await mcpSource(config, new LocalMachine())
      expect(readFileSync(join(folder, 'seen'), 'utf8').split('\0')).toEqual([...args, ''])
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it("starts in its cwd with its env over the machine's", async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'mcp-stdio-')))
    const report =
      'printf "%s\\n%s\\n%s\\n%s\\n" "$(pwd -P)" "$TOKEN" "$PLACE" "$BASE" >seen; exec "$0" "$@"'
    const machine = new LocalMachine('box', null, { PLACE: 'machine', BASE: 'b' })
    const config = parseConfigWithSchema(MCPConfig, {
      command: '/bin/sh',
      args: ['-c', report, STDIO_SERVER.command, ...STDIO_SERVER.args],
      cwd: folder,
      env: { TOKEN: 't-1', PLACE: 'server' },
      machine: 'box',
    })
    try {
      const source = await mcpSource(config, machine)
      expect(source.tools.map((tool) => tool.name)).toEqual(['shout'])
      expect(readFileSync(join(folder, 'seen'), 'utf8')).toBe(`${folder}\nt-1\nserver\nb\n`)
    } finally {
      rmSync(folder, { recursive: true, force: true })
    }
  })

  it('serves MCP over its stdin and stdout', async () => {
    const machine = new LocalMachine()
    const config = parseConfigWithSchema(MCPConfig, { ...STDIO_SERVER, machine: 'box' })
    const source = await mcpSource(config, machine)
    expect([source.title, source.tools.map((tool) => tool.name)]).toEqual(['local', ['shout']])
    const client = new MCPClient(config, machine)
    try {
      for (const text of ['hi', 'again']) {
        const result = await client.callTool('shout', { text })
        expect(result.content).toEqual([{ type: 'text', text: text.toUpperCase() }])
      }
    } finally {
      await client.close()
    }
    const line = shellJoin(['exec', STDIO_SERVER.command, ...STDIO_SERVER.args])
    expect(machine.commands).toEqual([line, line])
    expect(machine.stopped).toBe(2)
  })

  it.each([
    ['plain', new PlainMachine()],
    ['none', null],
  ])('is refused on a machine that cannot hold it open (%s)', async (_, machine) => {
    const config = parseConfigWithSchema(MCPConfig, { command: 'server', machine: 'box' })
    await expect(mcpSource(config, machine)).rejects.toThrow(
      "machine 'box' cannot run an MCP server's command",
    )
  })

  it.each([
    ['open', ''],
    ['ended', '; echo'],
  ])('refuses a line past the reply cap (%s)', async (_, end) => {
    const fill = `head -c ${String(MAX_REPLY + 1)} /dev/zero | tr '\\0' x`
    const flood = `${fill}${end}; cat >/dev/null`
    const config = parseConfigWithSchema(MCPConfig, {
      command: '/bin/sh',
      args: ['-c', flood],
      machine: 'box',
    })
    const machine = new LocalMachine()
    await expect(mcpSource(config, machine)).rejects.toThrow(REPLY_TOO_LARGE)
    expect(machine.stopped).toBe(1)
  })

  it('holds every line of a listing to one reply cap', async () => {
    const half = `head -c ${String(MAX_REPLY / 2 + 1)} /dev/zero | tr '\\0' x; echo`
    const config = parseConfigWithSchema(MCPConfig, {
      command: '/bin/sh',
      args: ['-c', `${half}; ${half}; cat >/dev/null`],
      machine: 'box',
    })
    await expect(mcpSource(config, new LocalMachine())).rejects.toThrow(REPLY_TOO_LARGE)
  })

  it('closes while the machine is connecting', async () => {
    const machine = new LocalMachine()
    const connecting = new Future()
    const connect = vi.spyOn(machine, 'connect').mockReturnValue(connecting.promise)
    const config = parseConfigWithSchema(MCPConfig, { ...STDIO_SERVER, machine: 'box' })
    const client = new MCPClient(config, machine)
    try {
      const call = client.callTool('shout', { text: 'hello' })
      await vi.waitFor(() => {
        expect(connect).toHaveBeenCalled()
      })
      await Promise.all([
        expect(call).rejects.toMatchObject({ message: 'the MCP client closed' }),
        client.close(),
      ])
      expect(machine.commands).toEqual([])
    } finally {
      connecting.resolve()
    }
  })

  function silentServer(machine: LocalMachine): { config: MCPConfig; initializing: Promise<void> } {
    const sent = new Future()
    const open = machine.openPipe.bind(machine)
    machine.openPipe = async (...args) => {
      const pipe = await open(...args)
      const write = pipe.writer.write.bind(pipe.writer)
      pipe.writer.write = (data) => {
        write(data)
        sent.resolve()
      }
      return pipe
    }
    const config = parseConfigWithSchema(MCPConfig, {
      command: '/bin/sh',
      args: ['-c', 'exec cat >/dev/null'],
      machine: 'box',
    })
    return { config, initializing: sent.promise }
  }

  it('waits for the command to stop when closed during initialize', async () => {
    const held = new Future()
    const machine = new LocalMachine('box', held.promise)
    const { config, initializing } = silentServer(machine)
    const client = new MCPClient(config, machine)
    try {
      const call = client.callTool('shout', {})
      await initializing
      const failed = expect(call).rejects.toMatchObject({ message: 'the MCP client closed' })
      let closed = false
      const closing = client.close().then(() => {
        closed = true
      })
      await vi.waitFor(() => {
        expect(machine.stopping).toBe(1)
      })
      expect(closed).toBe(false)
      held.resolve()
      await Promise.all([closing, failed])
      expect(machine.stopped).toBe(1)
    } finally {
      held.resolve()
    }
  })

  it('does not wait for a hung initialize stop past the listing deadline', async () => {
    const held = new Future()
    const machine = new LocalMachine('box', held.promise)
    const { config, initializing } = silentServer(machine)
    const deadline = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
    try {
      const listing = mcpSource(config, machine)
      await initializing
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      deadline.abort(new DOMException('expired', 'TimeoutError'))
      await expect(listing).rejects.toMatchObject({
        message: "cannot list the server's tools: MCP server timed out",
      })
      expect(machine.stopping).toBe(1)
      expect(machine.stopped).toBe(0)
    } finally {
      timeout.mockRestore()
      vi.useRealTimers()
      held.resolve()
      await vi.waitFor(() => {
        expect(machine.stopped).toBe(1)
      })
    }
  })

  it('waits one close timeout for a hung command stop', async () => {
    const held = new Future()
    const machine = new LocalMachine('box', held.promise)
    const config = parseConfigWithSchema(MCPConfig, { ...STDIO_SERVER, machine: 'box' })
    const client = new MCPClient(config, machine)
    try {
      await client.callTool('shout', { text: 'hello' })
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let closed = false
      const closing = client.close().then(() => {
        closed = true
      })
      await vi.advanceTimersByTimeAsync(CLOSE_TIMEOUT * 1000 - 1)
      expect(machine.stopping).toBe(1)
      expect(closed).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await closing
      expect(machine.stopped).toBe(0)
    } finally {
      vi.useRealTimers()
      held.resolve()
      await vi.waitFor(() => {
        expect(machine.stopped).toBe(1)
      })
    }
  })

  it('returns immediately when the signal has aborted before the command stop', async () => {
    const held = new Future()
    const machine = new LocalMachine('box', held.promise)
    const config = parseConfigWithSchema(MCPConfig, { ...STDIO_SERVER, machine: 'box' })
    const deadline = new AbortController()
    try {
      const tools = await new MCPClient(config, machine).session(async (client) => {
        const listed = await client.listTools()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        deadline.abort()
        return listed.tools
      }, deadline.signal)
      expect(tools.map((tool) => tool.name)).toEqual(['shout'])
      expect(machine.stopping).toBe(1)
      expect(machine.stopped).toBe(0)
    } finally {
      vi.useRealTimers()
      held.resolve()
    }
    await vi.waitFor(() => {
      expect(machine.stopped).toBe(1)
    })
  })

  it('stops a command that opens past its deadline', async () => {
    const machine = new LocalMachine()
    const open = machine.openPipe.bind(machine)
    let asked = (): void => undefined
    const opening = new Promise<void>((resolve) => {
      asked = resolve
    })
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    machine.openPipe = async (command) => {
      asked()
      await gate
      return open(command)
    }
    const config = parseConfigWithSchema(MCPConfig, { ...STDIO_SERVER, machine: 'box' })
    const deadline = new AbortController()
    const connecting = new MCPClient(config, machine).connect(deadline.signal)
    await opening
    deadline.abort()
    await expect(connecting).rejects.toThrow()
    release()
    await vi.waitFor(() => {
      expect(machine.stopped).toBe(1)
    })
  })
})
