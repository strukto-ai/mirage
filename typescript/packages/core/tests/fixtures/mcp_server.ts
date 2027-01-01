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

import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import {
  createMcpHandler,
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  type Tool,
  WebStandardStreamableHTTPServerTransport,
} from '@modelcontextprotocol/server'
import * as z from 'zod'
import { MAX_REPLY, SKILLS_EXTENSION } from '../../src/core/mcp/constants.ts'
import type { JsonValue } from '../../src/types.ts'

export const TOKEN = 'fixture-token'
export const API_KEY = 'fixture-key'
export const PAGE = 2
export const TITLE = 'Fixture Tools'

export const TOOLS: Tool[] = [
  {
    name: 'list_items',
    description: 'List the items.\nEvery item, oldest first.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'add_item',
    description: 'Add an item.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
    },
  },
  { name: 'fail_always', description: 'Always fails.', inputSchema: { type: 'object' } },
  { name: 'wait_forever', description: 'Never answers.', inputSchema: { type: 'object' } },
  { name: 'echo_args', description: 'Echo the arguments back.', inputSchema: { type: 'object' } },
]

/** A tool whose structured answer, the `value` it is given, need not be an object. */
export const ECHO_VALUE = {
  name: 'echo_value',
  description: 'Echo one value back.',
  inputSchema: { type: 'object' as const, properties: { value: {} } },
  outputSchema: {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    anyOf: [{ type: 'array', items: { $ref: '#/$defs/item' } }, { type: 'object' }],
    $defs: { item: { type: 'number' } },
  },
}

/** A running fixture server and what it saw. */
export interface FakeMCP {
  url: string
  /** One entry per HTTP request: its method, path, JSON-RPC method, MCP session id and auth headers. */
  requests: {
    method: string
    path: string
    rpc: string
    session: string
    authorization: string
    'x-api-key': string
  }[]
  /** Tools whose call began. */
  started: string[]
  /** Tools whose call was abandoned. */
  cancelled: string[]
  /** MCP session ids answered 404 from now on. */
  expired: Set<string>
  /**
   * What it speaks: the 2025 handshake with a session per client, that
   * protocol with no sessions and no heed to the version a request names, or
   * the 2026-07-28 protocol beside the handshake.
   */
  speaks: 'sessions' | 'stateless' | 'newest'
  /** JSON-RPC methods answered in the newest protocol with just this result. */
  results: Record<string, Record<string, JsonValue>>
  /** It has a listing of resource templates where it serves resources. */
  templates: boolean
  /**
   * JSON-RPC methods answered with a bare HTTP status, with a 400 that carries
   * a JSON-RPC error under the request's id, for a negative code, or never, for 0.
   */
  refused: Record<string, number>
  /** The status a server with sessions refuses a request with that is in none. */
  outside: number
  /**
   * The sessions it opened for such requests and nobody ended, as the Python
   * SDK's servers before 2026-07-28 open one for each; null opens none.
   */
  orphans: Set<string> | null
  /** A header without which the newest protocol has it refuse a call, having run nothing. */
  header: string | null
  /** List the tools over exactly this many pages, empty past the last tool. */
  pages: number | null
  /** Milliseconds each tool page waits before it answers. */
  pageDelay: number
  /** A DELETE, which ends an MCP session, is never answered. */
  hungDelete: boolean
  /** A JSON-RPC method whose POST is never answered. */
  hungRpc: string | null
  /** Requests are never answered. */
  stalling: boolean
  /** Every request is answered 503. */
  down: boolean
  /** JSON-RPC methods answered with a body past the reply cap, of the content type each maps to. */
  oversized: Record<string, string>
  /** `tools/call` is answered with the text `inflated`, gzip-compressed and labelled with this content encoding. */
  encoding: string | null
  /** Access tokens `/token` hands out first, in order, before `TOKEN`; one that is not `TOKEN` is refused. */
  issue: string[]
  /** Each token request's form body, as sent. */
  grants: string[]
  /** Bytes of `_meta` padding in that answer, which no rendering prints. */
  padding: number
  close: () => Promise<void>
}

/** An MCP CLI config that reaches `fake` with its token. */
export function bearerConfig(fake: FakeMCP): {
  url: string
  auth: { type: string; token: string }
} {
  return { url: fake.url, auth: { type: 'bearer', token: TOKEN } }
}

/** How many clients connected: each sends `initialize` once. */
export function opens(fake: FakeMCP): number {
  return fake.requests.filter((r) => r.rpc === 'initialize').length
}

/** The JSON-RPC methods it was sent, in order. */
export function methods(fake: FakeMCP): string[] {
  return fake.requests.filter((r) => r.method === 'POST').map((r) => r.rpc)
}

/** Answer 404 to every MCP session seen so far, as a server that restarted or timed them out does. */
export function expire(fake: FakeMCP): void {
  for (const r of fake.requests) if (r.session !== '') fake.expired.add(r.session)
}

function text(
  value: string,
  isError = false,
): { content: { type: 'text'; text: string }[]; isError: boolean } {
  return { content: [{ type: 'text', text: value }], isError }
}

function sortedJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(', ')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}: ${sortedJson(v)}`).join(', ')}}`
}

/** The PNG blob `items://logo.png` serves, and the image `summarize` answers with. */
export const LOGO = 'iVBORw=='

/**
 * What a server served with `skills` answers to `skills/list` (SEP-2640), and
 * reads: one skill with a supporting file that no resource listing names,
 * one at a nested path whose files the server does not list. Mirrors
 * Python's `SKILL_TEXTS` and `SKILLS`.
 */
export const SKILL_TEXTS: Record<string, string> = {
  'skill://triage/SKILL.md': '# triage\n',
  'skill://triage/notes/labels.md': 'bug\n',
  'skill://acme/billing/refunds/SKILL.md': '# refunds\n',
}

export const SKILLS = [
  {
    uri: 'skill://triage/SKILL.md',
    resources: ['skill://triage/SKILL.md', 'skill://triage/notes/labels.md'].map((uri) => ({
      uri,
      size: (SKILL_TEXTS[uri] ?? '').length,
    })),
  },
  { uri: 'skill://acme/billing/refunds/SKILL.md', resources: 'dynamic' },
]

/**
 * Serve two resources (one text, one a PNG blob), a template and one prompt
 * beside the tools. Mirrors Python's `served_mcp(catalog=True)`.
 */
function catalog(fake: FakeMCP, server: McpServer): void {
  server.server.registerCapabilities({ resources: {}, prompts: {} })
  server.server.setRequestHandler('resources/list', () => ({
    resources: [
      { uri: 'items://catalog/apple.txt', name: 'apple', mimeType: 'text/plain', size: 6 },
      { uri: 'items://logo.png', name: 'logo', mimeType: 'image/png' },
    ],
  }))
  if (fake.templates) {
    server.server.setRequestHandler('resources/templates/list', () => ({
      resourceTemplates: [{ uriTemplate: 'items://catalog/{name}.txt', name: 'item' }],
    }))
  }
  server.server.setRequestHandler('resources/read', (request) => {
    const uri = request.params.uri
    if (uri === 'items://logo.png') {
      return { contents: [{ uri, mimeType: 'image/png', blob: LOGO }] }
    }
    const skill = SKILL_TEXTS[uri]
    if (skill !== undefined) return { contents: [{ uri, mimeType: 'text/markdown', text: skill }] }
    if (uri.startsWith('items://catalog/')) {
      const name = uri.slice('items://catalog/'.length).replace(/\.txt$/, '')
      return { contents: [{ uri, mimeType: 'text/plain', text: `${name}!\n` }] }
    }
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, `no resource ${uri}`)
  })
  server.server.setRequestHandler('prompts/list', () => ({
    prompts: [
      {
        name: 'summarize',
        description: 'Summarize an item.',
        arguments: [{ name: 'item', required: true }, { name: 'tone' }],
      },
    ],
  }))
  server.server.setRequestHandler('prompts/get', (request) => {
    const given = request.params.arguments ?? {}
    if (request.params.name !== 'summarize' || given.item === undefined) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'summarize takes an item')
    }
    return {
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: `Summarize ${given.item}, ${given.tone ?? 'plain'}.`,
          },
        },
        {
          role: 'assistant' as const,
          content: { type: 'image' as const, data: LOGO, mimeType: 'image/png' },
        },
      ],
    }
  })
}

function mcpServer(fake: FakeMCP, tools: Tool[], served = false, skills = false): McpServer {
  const server = new McpServer({ name: 'fixture', title: TITLE, version: '1.0.0' })
  server.server.registerCapabilities({ tools: {} })
  if (served || skills) catalog(fake, server)
  if (skills) {
    server.server.registerCapabilities({ extensions: { [SKILLS_EXTENSION]: {} } })
    // One skill a page, so a listing reads every page.
    server.server.setRequestHandler(
      'skills/list',
      { params: z.looseObject({ cursor: z.string().optional() }) },
      (params) => {
        const start = Number(params.cursor ?? '0')
        return {
          skills: SKILLS.slice(start, start + 1),
          ...(start + 1 < SKILLS.length ? { nextCursor: String(start + 1) } : {}),
        }
      },
    )
  }
  server.server.setRequestHandler('tools/list', async (request) => {
    await new Promise((resolve) => setTimeout(resolve, fake.pageDelay))
    const cursor = request.params?.cursor
    const start = cursor === undefined ? 0 : Number(cursor)
    if (fake.pages !== null) {
      return {
        tools: tools.slice(start * PAGE, (start + 1) * PAGE),
        ...(start + 1 < fake.pages ? { nextCursor: String(start + 1) } : {}),
      }
    }
    const end = start + PAGE
    return {
      tools: tools.slice(start, end),
      ...(end < tools.length ? { nextCursor: String(end) } : {}),
    }
  })
  server.server.setRequestHandler('tools/call', async (request, ctx) => {
    const name = request.params.name
    const args = request.params.arguments ?? {}
    if (!tools.some((tool) => tool.name === name)) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, `no tool ${name}`)
    }
    fake.started.push(name)
    if (name === 'echo_structured') return { content: [], structuredContent: args }
    if (name === 'echo_value') {
      const answer = { content: [], structuredContent: args.value }
      return server.server.projectCallToolResult(answer, ECHO_VALUE.outputSchema)
    }
    if (name === 'list_items') return text('apple\nbanana')
    if (name === 'add_item') return text(`added ${String(args.name)}`)
    if (name === 'fail_always') {
      return args.quiet === true ? { content: [], isError: true } : text('boom', true)
    }
    if (name === 'wait_forever') {
      const signal = ctx.mcpReq.signal
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve()
        signal.addEventListener('abort', () => {
          resolve()
        })
      })
      fake.cancelled.push(name)
      return text('cancelled', true)
    }
    if (typeof args.delay === 'number') {
      await new Promise((resolve) => setTimeout(resolve, args.delay as number))
    }
    return text(sortedJson(args))
  })
  return server
}

/** Answer with a body past the reply cap, in 1 MiB chunks, as one unfinished SSE event for SSE. */
function flood(res: ServerResponse, contentType: string): void {
  res.writeHead(200, { 'content-type': contentType })
  res.write('event: message\ndata: ')
  const chunk = Buffer.alloc(1024 * 1024, 'x')
  let left = Math.floor(MAX_REPLY / chunk.length) + 1
  const more = (): void => {
    while (left > 0) {
      left -= 1
      if (!res.write(chunk)) {
        res.once('drain', more)
        return
      }
    }
    res.end('\n\n')
  }
  more()
}

/** The OAuth client the fixture's token endpoint takes, as basic auth. */
export const OAUTH_CLIENT = 'fixture-client:fixture-secret'

/**
 * Answer the OAuth paths: the server's resource metadata, the authorization
 * server's metadata, and a client-credentials token endpoint; false for any
 * other path. Mirrors Python's `_oauth`.
 */
function oauthRoute(
  fake: FakeMCP,
  req: IncomingMessage,
  res: ServerResponse,
  header: (name: string) => string,
): boolean {
  const origin = `http://${header('host')}`
  const path = (req.url ?? '/').split('?')[0]
  const json = (status: number, value: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  }
  if (path === '/.well-known/oauth-protected-resource/mcp') {
    json(200, { resource: `${origin}/mcp`, authorization_servers: [origin] })
    return true
  }
  if (path === '/.well-known/oauth-authorization-server') {
    json(200, { issuer: origin, token_endpoint: `${origin}/token` })
    return true
  }
  if (path !== '/token') return false
  const chunks: Buffer[] = []
  req.on('data', (chunk: Buffer) => chunks.push(chunk))
  req.on('end', () => {
    fake.grants.push(Buffer.concat(chunks).toString())
    const basic = header('authorization').replace(/^Basic /, '')
    if (Buffer.from(basic, 'base64').toString() !== OAUTH_CLIENT) {
      json(401, { error: 'invalid_client' })
      return
    }
    json(200, { access_token: fake.issue.shift() ?? TOKEN, token_type: 'bearer', expires_in: 3600 })
  })
  return true
}

/** The request as a server of an older protocol reads it, which knows nothing of the version it names. */
async function unversioned(request: Request): Promise<Request> {
  const headers = new Headers(request.headers)
  headers.delete('mcp-protocol-version')
  const message = (await request.json()) as { params?: Record<string, unknown> }
  delete message.params?._meta
  const body = JSON.stringify(message)
  return new Request(request.url, { method: 'POST', headers, body, signal: request.signal })
}

/**
 * Serve the fixture MCP server over streamable HTTP on a free port.
 *
 * It accepts `Authorization: Bearer fixture-token` or
 * `x-api-key: fixture-key` and answers 401 otherwise. It serves the
 * 2025 handshake with an MCP session per client, as hosted servers do, until
 * `speaks` says otherwise. Mirrors Python's `tests/fixtures/mcp_server.py`.
 */
export async function servedMcp(
  tools: Tool[] = TOOLS,
  served = false,
  skills = false,
): Promise<FakeMCP> {
  const fake: FakeMCP = {
    url: '',
    requests: [],
    started: [],
    cancelled: [],
    expired: new Set(),
    speaks: 'sessions',
    results: {},
    templates: true,
    refused: {},
    outside: 400,
    orphans: null,
    header: null,
    pages: null,
    pageDelay: 0,
    hungDelete: false,
    hungRpc: null,
    stalling: false,
    down: false,
    oversized: {},
    encoding: null,
    issue: [],
    grants: [],
    padding: 0,
    close: () => Promise.resolve(),
  }
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>()
  const handler = createMcpHandler(() => mcpServer(fake, tools, served, skills))
  const serve = async (request: Request, session: string): Promise<Response> => {
    const version = request.headers.get('mcp-protocol-version') ?? ''
    if (fake.speaks === 'newest' && version >= '2026') {
      const result = fake.results[request.headers.get('mcp-method') ?? '']
      if (result === undefined) return handler.fetch(request)
      const { id } = (await request.json()) as { id: number }
      return Response.json({ jsonrpc: '2.0', id, result })
    }
    if (fake.speaks === 'stateless') {
      return handler.fetch(request.method === 'POST' ? await unversioned(request) : request)
    }
    let transport = sessions.get(session)
    if (transport === undefined) {
      const opened: WebStandardStreamableHTTPServerTransport =
        new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: randomUUID,
          onsessioninitialized: (id) => {
            sessions.set(id, opened)
          },
          onsessionclosed: (id) => {
            sessions.delete(id)
          },
        })
      await mcpServer(fake, tools, served, skills).connect(opened)
      transport = opened
    }
    return transport.handleRequest(request)
  }
  const http = createServer((req, res) => {
    const header = (name: string): string => {
      const value = req.headers[name]
      return Array.isArray(value) ? value.join(', ') : (value ?? '')
    }
    if (oauthRoute(fake, req, res, header)) return
    const session = header('mcp-session-id')
    const entry = {
      method: req.method ?? '',
      path: req.url ?? '',
      rpc: '',
      session,
      authorization: header('authorization'),
      'x-api-key': header('x-api-key'),
    }
    fake.requests.push(entry)
    if (fake.stalling) return
    if (fake.hungDelete && req.method === 'DELETE') return
    if (req.url === '/redirect') {
      res.writeHead(307, { location: '/mcp' }).end()
      return
    }
    if (fake.down) {
      res.writeHead(503).end('down')
      return
    }
    if (header('authorization') !== `Bearer ${TOKEN}` && header('x-api-key') !== API_KEY) {
      res.writeHead(401).end('denied')
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      if (chunks.length > 0) {
        const message = JSON.parse(Buffer.concat(chunks).toString()) as { method?: string }
        entry.rpc = message.method ?? ''
        if (entry.rpc === fake.hungRpc) return
      }
      if (fake.expired.has(session)) {
        res.writeHead(404).end('expired')
        return
      }
      const headless = fake.header !== null && header(fake.header) === ''
      const refused = headless && entry.rpc === 'tools/call' ? -32020 : fake.refused[entry.rpc]
      if (refused !== undefined) {
        if (refused > 0) res.writeHead(refused).end('refused')
        if (refused >= 0) return
        const { id } = JSON.parse(Buffer.concat(chunks).toString()) as { id: number }
        const error = { code: refused, message: 'refused' }
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id, error }))
        return
      }
      if (req.method === 'DELETE' && fake.orphans?.delete(session) === true) {
        res.writeHead(200).end()
        return
      }
      const inNone = session === '' && !['', 'initialize'].includes(entry.rpc)
      if (fake.speaks === 'sessions' && inNone && (fake.outside !== 400 || fake.orphans !== null)) {
        const opened = randomUUID()
        fake.orphans?.add(opened)
        const headers = fake.orphans === null ? {} : { 'mcp-session-id': opened }
        res.writeHead(fake.outside, headers).end('no session')
        return
      }
      const oversized = fake.oversized[entry.rpc]
      if (oversized !== undefined) {
        flood(res, oversized)
        return
      }
      if (fake.encoding !== null && entry.rpc === 'tools/call') {
        const { id } = JSON.parse(Buffer.concat(chunks).toString()) as { id: number }
        const reply = {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: 'inflated' }],
            _meta: { padding: 'x'.repeat(fake.padding) },
          },
        }
        res
          .writeHead(200, { 'content-type': 'application/json', 'content-encoding': fake.encoding })
          .end(gzipSync(JSON.stringify(reply)))
        return
      }
      const gone = new AbortController()
      res.once('close', () => {
        if (!res.writableFinished) gone.abort()
      })
      const headers = new Headers()
      for (const [name, value] of Object.entries(req.headers)) {
        if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(', ') : value)
      }
      const body = chunks.length > 0 ? Buffer.concat(chunks) : null
      const request = new Request(`http://${header('host')}${req.url ?? '/'}`, {
        method: req.method ?? 'GET',
        headers,
        body: req.method === 'GET' || req.method === 'HEAD' ? null : body,
        signal: gone.signal,
      })
      void (async () => {
        const response = await serve(request, session)
        res.writeHead(response.status, Object.fromEntries(response.headers))
        if (response.body !== null) {
          for await (const chunk of response.body) res.write(chunk)
        }
        res.end()
      })().catch(() => {
        res.destroy()
      })
    })
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  const { port } = http.address() as AddressInfo
  fake.url = `http://127.0.0.1:${String(port)}/mcp`
  fake.close = async () => {
    http.closeAllConnections()
    await new Promise<void>((resolve) =>
      http.close(() => {
        resolve()
      }),
    )
    await Promise.all([...sessions.values()].map((transport) => transport.close()))
    await handler.close()
  }
  return fake
}
