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

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ErrorCode,
  ReadResourceRequestSchema,
  type CallToolResult,
  type ServerCapabilities,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js'

// A stateless streamable-HTTP MCP server for the `mcp` CLI cases. Every
// request is its own session, so both hosts share one instance. It takes
// the token as a bearer, as `X-Api-Key`, or as basic auth for the user
// `integ`. The public endpoint refuses credentials from another install.

const TOKEN = 'integ-token'
const BASIC = `Basic ${Buffer.from(`integ:${TOKEN}`).toString('base64')}`
const PAGE = 2

const TOOLS: Tool[] = [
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
  {
    name: 'echo_args',
    description: 'Echo the arguments back.',
    inputSchema: { type: 'object', additionalProperties: true },
  },
  {
    name: 'repeat_x',
    description: 'Answer with x repeated count times.',
    inputSchema: { type: 'object', properties: { count: { type: 'integer' } } },
  },
  {
    name: 'echo_query',
    description: 'Echo one query or several back.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          anyOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
          ],
          description: 'One query, or up to 5.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'paint',
    description: 'Paint an item; its schema is a $ref and an allOf, as Pydantic writes them.',
    inputSchema: {
      type: 'object',
      $defs: {
        Named: {
          type: 'object',
          properties: { name: { type: 'string', description: 'The item.' } },
          required: ['name'],
        },
        Color: { type: 'string', enum: ['red', 'green', 'blue'] },
      },
      allOf: [
        { $ref: '#/$defs/Named' },
        {
          type: 'object',
          properties: { color: { $ref: '#/$defs/Color', description: 'The color.' } },
          required: ['color'],
        },
      ],
    },
  },
  {
    name: 'snapshot',
    description: 'Answer with a PNG image alone.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'describe_logo',
    description: 'Answer with text, the logo image and an embedded text resource.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'countItems',
    description:
      'Count them, up to a limit; named and marked as Langfuse names and marks its tools.',
    inputSchema: {
      type: 'object',
      properties: { limit: { type: 'integer', default: 50, description: 'The most to count.' } },
      required: ['limit'],
    },
    annotations: { readOnlyHint: true },
  },
]

// The logo every image answer carries: the eight bytes of a PNG signature.
const LOGO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64')

// The resources the server lists, by URI: each its listing and its contents.
const RESOURCES: { uri: string; name: string; mimeType: string; text?: string; blob?: string }[] = [
  { uri: 'items://catalog/apple.txt', name: 'apple', mimeType: 'text/plain', text: 'apple: red\n' },
  {
    uri: 'items://catalog/banana.txt',
    name: 'banana',
    mimeType: 'text/plain',
    text: 'banana: yellow\n',
  },
  { uri: 'items://logo.png', name: 'logo', mimeType: 'image/png', blob: LOGO },
  {
    uri: 'skill://triage/SKILL.md',
    name: 'triage',
    mimeType: 'text/markdown',
    text: '---\nname: triage\ndescription: Sort items.\n---\nSort the items by color.\n',
  },
  {
    uri: 'items://catalog',
    name: 'catalog',
    mimeType: 'text/plain',
    text: 'the catalog: apple, banana\n',
  },
  { uri: 'file:///docs/readme.txt', name: 'readme', mimeType: 'text/plain', text: 'read me\n' },
  { uri: 'urn:items:pear', name: 'pear', mimeType: 'text/plain', text: 'pear: green\n' },
  { uri: 'items://search?q=red', name: 'red', mimeType: 'text/plain', text: 'apple\n' },
]

// The files only the skills extension's listing names (SEP-2640): the
// triage skill's reference, and a skill at a nested path whose manifest is
// dynamic, so the listing names its SKILL.md alone.
const SKILL_FILES: Record<string, string> = {
  'skill://triage/references/colors.md': 'red, yellow\n',
  'skill://acme/billing/refunds/SKILL.md':
    '---\nname: refunds\ndescription: Refund an order.\n---\nRefund within 30 days.\n',
}

function manifestEntry(uri: string, text: string): { uri: string; digest: string; size: number } {
  const digest = `sha256:${createHash('sha256').update(text).digest('hex')}`
  return { uri, digest, size: Buffer.byteLength(text) }
}

// What `skills/list` answers.
const SKILLS = [
  {
    uri: 'skill://triage/SKILL.md',
    frontmatter: { name: 'triage', description: 'Sort items.' },
    resources: [
      manifestEntry(
        'skill://triage/SKILL.md',
        RESOURCES.find((resource) => resource.uri === 'skill://triage/SKILL.md')?.text ?? '',
      ),
      manifestEntry(
        'skill://triage/references/colors.md',
        SKILL_FILES['skill://triage/references/colors.md'] ?? '',
      ),
    ],
  },
  {
    uri: 'skill://acme/billing/refunds/SKILL.md',
    frontmatter: { name: 'refunds', description: 'Refund an order.' },
    resources: 'dynamic',
  },
]

function text(value: string, isError = false): CallToolResult {
  return { content: [{ type: 'text', text: value }], isError }
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

function mcpServer(isPublic: boolean): Server {
  const capabilities = {
    tools: {},
    resources: {},
    prompts: {},
    extensions: { 'io.modelcontextprotocol/skills': {} },
  }
  const server = new Server(
    { name: 'integ-items', title: 'Integ Items', version: '1.0.0' },
    { capabilities: capabilities as ServerCapabilities },
  )
  server.fallbackRequestHandler = (request) => {
    if (request.method === 'skills/list') return Promise.resolve({ skills: SKILLS })
    return Promise.reject(new McpError(ErrorCode.MethodNotFound, `no method ${request.method}`))
  }
  server.setRequestHandler(ListResourcesRequestSchema, () => ({
    resources: RESOURCES.map(({ uri, name, mimeType, text, blob }) => ({
      uri,
      name,
      mimeType,
      size: text !== undefined ? Buffer.byteLength(text) : Buffer.from(blob ?? '', 'base64').length,
    })),
  }))
  server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({
    resourceTemplates: [
      { uriTemplate: 'items://catalog/{name}.txt', name: 'item', mimeType: 'text/plain' },
    ],
  }))
  server.setRequestHandler(ReadResourceRequestSchema, (request) => {
    const uri = request.params.uri
    const found = RESOURCES.find((resource) => resource.uri === uri)
    if (found !== undefined) {
      const { text, blob, mimeType } = found
      return { contents: [{ uri, mimeType, ...(text !== undefined ? { text } : { blob }) }] }
    }
    const skill = SKILL_FILES[uri]
    if (skill !== undefined) return { contents: [{ uri, mimeType: 'text/markdown', text: skill }] }
    const named = /^items:\/\/catalog\/([^/]+)\.txt$/.exec(uri)
    if (named !== null) {
      return { contents: [{ uri, mimeType: 'text/plain', text: `${named[1] ?? ''}: unknown\n` }] }
    }
    throw new McpError(ErrorCode.InvalidParams, `no resource ${uri}`)
  })
  server.setRequestHandler(ListPromptsRequestSchema, () => ({
    prompts: [
      {
        name: 'summarize',
        description: 'Summarize an item.',
        arguments: [
          { name: 'item', description: 'The item.', required: true },
          { name: 'tone', description: 'How to say it.' },
        ],
      },
    ],
  }))
  server.setRequestHandler(GetPromptRequestSchema, (request) => {
    const args = request.params.arguments ?? {}
    if (request.params.name !== 'summarize') {
      throw new McpError(ErrorCode.InvalidParams, `no prompt ${request.params.name}`)
    }
    if (args.item === undefined)
      throw new McpError(ErrorCode.InvalidParams, 'summarize takes an item')
    return {
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: `Summarize ${args.item}, ${args.tone ?? 'plainly'}.` },
        },
        { role: 'assistant', content: { type: 'image', data: LOGO, mimeType: 'image/png' } },
      ],
    }
  })
  server.setRequestHandler(ListToolsRequestSchema, (request) => {
    const start = Number(request.params?.cursor ?? 0)
    const end = start + PAGE
    return {
      tools: TOOLS.slice(start, end),
      ...(end < TOOLS.length ? { nextCursor: String(end) } : {}),
    }
  })
  server.setRequestHandler(CallToolRequestSchema, (request) => {
    const args = request.params.arguments ?? {}
    switch (request.params.name) {
      case 'list_items':
        return text(isPublic ? 'public catalog' : 'apple\nbanana')
      case 'add_item':
        return text(`added ${String(args.name)}`)
      case 'fail_always':
        return text('boom', true)
      case 'repeat_x':
        return text('x'.repeat(Number(args.count)))
      case 'countItems':
        return text(
          args.limit === undefined ? '2, limit 50 by default' : `2, limit ${String(args.limit)}`,
        )
      case 'paint':
        return text(`painted ${String(args.name)} ${String(args.color)}`)
      case 'snapshot':
        return { content: [{ type: 'image', data: LOGO, mimeType: 'image/png' }] }
      case 'describe_logo':
        return {
          content: [
            { type: 'text', text: 'The logo:' },
            { type: 'image', data: LOGO, mimeType: 'image/png' },
            {
              type: 'resource',
              resource: {
                uri: 'items://catalog/apple.txt',
                mimeType: 'text/plain',
                text: 'apple: red',
              },
            },
          ],
        }
      default:
        return text(JSON.stringify(sorted(args)))
    }
  })
  return server
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return chunks.length === 0 ? undefined : JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// The OAuth client the token endpoint takes, as basic auth; it issues TOKEN.
const OAUTH_CLIENT = 'integ-client:integ-secret'

// Answer the OAuth paths: the resource's metadata, the authorization server's
// metadata and a client-credentials token endpoint, which issues a token only
// for this server's own endpoint as the request's RFC 8707 resource; false for
// any other path.
// Each metadata document lives only where a client finds it last: the
// resource's at the origin, not under its path, and the authorization server
// (an issuer with a path) only by OpenID Connect discovery, as Microsoft
// Entra ID serves it.
async function oauth(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
  const origin = `http://${req.headers.host ?? ''}`
  const path = (req.url ?? '/').split('?')[0]
  const json = (status: number, value: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value))
  }
  if (path === '/.well-known/oauth-protected-resource') {
    json(200, { resource: `${origin}/mcp`, authorization_servers: [`${origin}/auth`] })
    return true
  }
  if (path === '/auth/.well-known/openid-configuration') {
    json(200, { issuer: `${origin}/auth`, token_endpoint: `${origin}/token` })
    return true
  }
  if (path !== '/token') return false
  let form = ''
  for await (const chunk of req) form += String(chunk)
  const basic = (req.headers.authorization ?? '').replace(/^Basic /, '')
  if (Buffer.from(basic, 'base64').toString() !== OAUTH_CLIENT) {
    json(401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' })
    return true
  }
  if (new URLSearchParams(form).get('resource') !== `${origin}/mcp`) {
    json(400, { error: 'invalid_target', error_description: 'A token is only for this server.' })
    return true
  }
  json(200, { access_token: TOKEN, token_type: 'bearer', expires_in: 3600 })
  return true
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (await oauth(req, res)) return
  const authorization = req.headers.authorization
  const key = req.headers['x-api-key']
  const isPublic = req.url === '/mcp/public'
  const accepted = isPublic
    ? authorization === undefined && key === undefined
    : authorization === `Bearer ${TOKEN}` || authorization === BASIC || key === TOKEN
  if (!accepted) {
    res.writeHead(401).end('denied')
    return
  }
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  } as unknown as ConstructorParameters<typeof StreamableHTTPServerTransport>[0])
  const server = mcpServer(isPublic)
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport as Parameters<typeof server.connect>[0])
  await transport.handleRequest(req, res, req.method === 'POST' ? await body(req) : undefined)
}

const flag = process.argv.indexOf('--port')
const port = flag === -1 ? 0 : Number(process.argv[flag + 1])
const http = createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    console.error(error)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  })
})
http.listen(port, '127.0.0.1', () => {
  const address = http.address()
  const bound = typeof address === 'object' && address !== null ? address.port : port
  console.log(`MCP_URL=http://127.0.0.1:${bound}/mcp`)
})
