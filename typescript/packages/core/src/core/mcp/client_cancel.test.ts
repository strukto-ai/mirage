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

import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  LATEST_PROTOCOL_VERSION,
  type JSONRPCMessage,
  type Transport,
  type TransportSendOptions,
} from '@modelcontextprotocol/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ABORT_JOIN_MS } from '../../utils/constants.ts'
import { parseConfigWithSchema } from '../../vfs/secrets.ts'
import { closeCancelled, MCPClient } from './client.ts'
import { MCPConfig } from './config.ts'
import { CANCEL_NOTICE_SECONDS } from './constants.ts'

interface Call {
  id: number
  tool: string
  res: ServerResponse
}

/** Holds every call open until the test answers it, whatever it is told. */
let server: Server
let client: MCPClient
let calls: Call[]
let log: string[]
let sse: boolean
let notices: ServerResponse[]
let answersNotices: boolean

function reply(call: Call, id: unknown = call.id): void {
  const message = JSON.stringify({ jsonrpc: '2.0', id, result: { content: [] } })
  if (sse) call.res.end(`event: message\ndata: ${message}\n\n`)
  else call.res.writeHead(200, { 'content-type': 'application/json' }).end(message)
}

beforeEach(async () => {
  calls = []
  log = []
  notices = []
  sse = false
  answersNotices = true
  server = createServer((req, res) => {
    if (req.method !== 'POST') {
      log.push(req.method ?? '')
      res.writeHead(405).end()
      return
    }
    const parts: Buffer[] = []
    req.on('data', (part: Buffer) => parts.push(part))
    req.on('end', () => {
      const message = JSON.parse(Buffer.concat(parts).toString()) as {
        id?: number
        method: string
        params: { name?: string; requestId?: number }
      }
      if (message.method === 'initialize') {
        const result = {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: 'held', version: '1' },
        }
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
        return
      }
      if (message.method === 'notifications/cancelled') {
        log.push(`notice ${String(calls.find((c) => c.id === message.params.requestId)?.tool)}`)
        if (answersNotices) res.writeHead(202).end()
        else {
          notices.push(res)
          res.on('close', () => log.push('notice closed'))
        }
        return
      }
      if (message.id === undefined) {
        res.writeHead(202).end()
        return
      }
      const call = { id: message.id, tool: message.params.name ?? '', res }
      calls.push(call)
      res.on('close', () => {
        if (!res.writableEnded) log.push(`closed ${call.tool}`)
      })
      if (sse) res.writeHead(200, { 'content-type': 'text/event-stream' }).write('id: 1\ndata:\n\n')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`
  client = new MCPClient(parseConfigWithSchema(MCPConfig, { url }))
})

afterEach(async () => {
  vi.useRealTimers()
  answersNotices = true
  for (const notice of notices) notice.end()
  server.closeAllConnections()
  await client.close()
  await new Promise((resolve) => server.close(resolve))
})

describe('a cancelled MCP call', () => {
  it.each([
    ['JSON', false],
    ['SSE', true],
  ])('closes its own request after one notice, over %s', async (_name, stream) => {
    sse = stream
    const abort = new AbortController()
    const cancelled = client.callTool('a', {}, abort.signal)
    const refused = expect(cancelled).rejects.toThrow('aborted')
    await expect.poll(() => calls.length).toBe(1)
    const beside = client.callTool('b', {})
    await expect.poll(() => calls.length).toBe(2)
    log.length = 0
    abort.abort()
    await refused
    await expect.poll(() => log).toEqual(['notice a', 'closed a'])
    for (const call of calls) if (call.tool === 'b') reply(call)
    await expect(beside).resolves.toMatchObject({ content: [] })
    const next = client.callTool('c', {})
    await expect.poll(() => calls.length).toBe(3)
    for (const call of calls) if (call.tool === 'c') reply(call)
    await expect(next).resolves.toMatchObject({ content: [] })
    expect(log).toEqual(['notice a', 'closed a'])
  })
  it('closes both when the server never answers the notice', async () => {
    answersNotices = false
    const abort = new AbortController()
    const cancelled = client.callTool('a', {}, abort.signal)
    const refused = expect(cancelled).rejects.toThrow('aborted')
    await expect.poll(() => calls.length).toBe(1)
    log.length = 0
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    abort.abort()
    await refused
    await vi.waitFor(() => {
      expect(log).toEqual(['notice a'])
    })
    await vi.advanceTimersByTimeAsync(ABORT_JOIN_MS)
    await vi.waitFor(() => {
      expect(log).toEqual(['notice a', 'closed a'])
    })
    await vi.advanceTimersByTimeAsync(CANCEL_NOTICE_SECONDS * 1000)
    await vi.waitFor(() => {
      expect(log).toEqual(['notice a', 'closed a', 'notice closed'])
    })
  })
})

describe('closeCancelled', () => {
  const sent: [JSONRPCMessage, TransportSendOptions | undefined][] = []
  const wrapped = (send?: () => Promise<void>): Transport => {
    sent.length = 0
    const transport: Transport = {
      start: () => Promise.resolve(),
      close: () => Promise.resolve(),
      send: (message, options) => {
        sent.push([message, options])
        return send?.() ?? Promise.resolve()
      },
    }
    closeCancelled(transport)
    return transport
  }
  const request = { jsonrpc: '2.0', id: 5, method: 'tools/call' } as const
  const notice = {
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 5 },
  } as const

  it.each([5, '5'])('forgets a request its server answered as %j', async (id) => {
    const transport = wrapped()
    await transport.send(request)
    transport.onmessage?.({ jsonrpc: '2.0', id, result: {} })
    await transport.send(notice)
    expect(sent[0]?.[1]?.requestSignal?.aborted).toBe(false)
    expect(sent[1]?.[1]).toBeUndefined()
  })

  it('forgets a request that failed, and one it cancelled', async () => {
    const failing = wrapped(() => Promise.reject(new Error('down')))
    await expect(failing.send(request)).rejects.toThrow('down')
    await expect(failing.send(notice)).rejects.toThrow('down')
    expect(sent[1]?.[1]).toBeUndefined()

    const transport = wrapped()
    await transport.send(request)
    await transport.send(notice)
    expect(sent[0]?.[1]?.requestSignal?.aborted).toBe(true)
    await transport.send(notice)
    expect(sent[2]?.[1]).toBeUndefined()
  })

  it("keeps the SDK's own signal", async () => {
    const transport = wrapped()
    const { signal } = new AbortController()
    await transport.send(request, { requestSignal: signal })
    expect(sent[0]?.[1]?.requestSignal).toBe(signal)
  })
})
