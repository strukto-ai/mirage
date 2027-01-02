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

import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { buildSchema, graphqlSync } from 'graphql'

// The token both doors authenticate with: the code door as a bearer, the
// YAML door as an X-Api-Key header. A call without it answers 401.
const TOKEN = 'integ-token'

const SPEC = {
  openapi: '3.0.3',
  info: { title: 'Integ Items API', version: '1' },
  servers: [{ url: 'https://elsewhere.example' }],
  paths: {
    '/items': {
      get: {
        operationId: 'listItems',
        description: 'List the items.',
        parameters: [
          { name: 'limit', in: 'query', description: 'How many.', schema: { type: 'integer' } },
          {
            name: 'tags',
            in: 'query',
            description: 'Tags, joined by commas.',
            explode: false,
            schema: { type: 'array', items: { type: 'string' } },
          },
          { name: 'X-Trace', in: 'header', description: 'A trace id.', schema: { type: 'string' } },
        ],
      },
      post: {
        operationId: 'createItem',
        summary: 'Create an item.',
        description: 'Stores it under its name.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name'],
                properties: {
                  name: { type: 'string', description: 'Its name.' },
                  tags: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
    '/items/{name}': {
      parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
      put: {
        operationId: 'renameItem',
        description: 'Rename an item.',
        requestBody: {
          content: {
            'application/x-www-form-urlencoded': {
              schema: {
                type: 'object',
                properties: {
                  name: { type: 'string', description: 'The new name.' },
                  metadata: { type: 'object' },
                  expand: { type: 'array', items: { type: 'string' } },
                },
              },
              encoding: {
                metadata: { style: 'deepObject', explode: true },
                expand: { style: 'deepObject', explode: true },
              },
            },
          },
        },
      },
      delete: { operationId: 'deleteItem', description: 'Delete an item.' },
    },
    '/items/{name}/tags': {
      post: {
        operationId: 'tagItem',
        description: 'Tag an item.',
        parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          content: {
            'application/json': { schema: { type: 'array', items: { type: 'string' } } },
          },
        },
      },
    },
    '/health': { get: { operationId: 'getHealth', summary: 'Check health.' } },
    '/version': { get: { operationId: 'getVersion' } },
    '/cookies': {
      get: {
        operationId: 'readCookies',
        summary: 'Read the cookies sent.',
        parameters: [
          { name: 'session', in: 'cookie', schema: { type: 'string' } },
          { name: 'ids', in: 'cookie', schema: { type: 'array', items: { type: 'string' } } },
        ],
      },
    },
    '/search': {
      get: {
        operationId: 'searchItems',
        summary: 'Search with a JSON filter.',
        parameters: [
          {
            name: 'filter',
            in: 'query',
            description: 'The filter, as JSON.',
            content: { 'application/json': { schema: { type: 'object' } } },
          },
        ],
      },
    },
    '/repos/{owner}/{repo}': {
      get: {
        operationId: 'getRepo',
        summary: 'Read a repository.',
        parameters: [{ name: 'repo', in: 'path', required: true, schema: { type: 'string' } }],
      },
    },
    '/uploads': {
      post: {
        operationId: 'uploadFile',
        summary: 'Upload a file.',
        requestBody: {
          required: true,
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                properties: {
                  file: { type: 'string', format: 'binary', description: 'The file.' },
                  title: { type: 'string' },
                  tags: { type: 'array', items: { type: 'string' } },
                  link: { type: 'object', description: 'A link to make.' },
                },
              },
              encoding: { link: { style: 'deepObject', explode: true } },
            },
          },
        },
      },
    },
    '/blobs/{name}': {
      put: {
        operationId: 'putBlob',
        summary: 'Store bytes under a name.',
        parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: { content: { 'application/octet-stream': {} } },
      },
    },
    '/reports': {
      post: {
        operationId: 'importReport',
        summary: 'Import a CSV report.',
        requestBody: { required: true, content: { 'text/csv': { schema: { type: 'string' } } } },
      },
    },
    '/pictures/{name}': {
      get: {
        operationId: 'getPicture',
        summary: 'Read a picture.',
        parameters: [{ name: 'name', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { 200: { description: 'The picture.', content: { 'image/png': {} } } },
      },
    },
    ...pagedPaths(),
  },
}

// The same kind of API as Swagger 2.0 describes one: its base path, a body
// whose id is the service's own, a type that holds itself, and a query
// parameter no tool input may be named after.
const SWAGGER = {
  swagger: '2.0',
  info: { title: 'Integ Orders API', version: '1' },
  basePath: '/v1',
  consumes: ['application/json'],
  paths: {
    '/orders': {
      get: {
        operationId: 'listOrders',
        summary: 'List the orders.',
        parameters: [
          {
            name: 'filter[state]',
            in: 'query',
            description: 'Keep these.',
            type: 'string',
            enum: ['open', 'paid'],
          },
          {
            name: 'ids',
            in: 'query',
            type: 'array',
            items: { type: 'string' },
            collectionFormat: 'multi',
          },
        ],
      },
      post: {
        operationId: 'createOrder',
        summary: 'Create an order.',
        parameters: [
          { name: 'order', in: 'body', required: true, schema: { $ref: '#/definitions/Order' } },
        ],
      },
    },
  },
  definitions: {
    Order: {
      type: 'object',
      required: ['id', 'total'],
      properties: {
        id: { type: 'string', readOnly: true },
        total: { type: 'integer', description: 'In cents.' },
        note: { type: 'string', 'x-nullable': true },
        parent: { $ref: '#/definitions/Order' },
      },
    },
  },
}

// A GraphQL API that describes itself, at /graphql.
const BOARD = buildSchema(`
  type Query {
    "Find issues."
    issues("How many." first: Int = 2, filter: IssueFilter): IssueConnection!
    issue(id: ID!): Issue
  }
  type Mutation {
    "Create an issue."
    createIssue(input: CreateIssue!): IssuePayload!
  }
  type IssueConnection { nodes: [Issue!]! hasMore: Boolean! }
  type Issue { id: ID! title: String! state: State! parent: Issue }
  type IssuePayload { success: Boolean! issue: Issue }
  enum State { OPEN DONE }
  input IssueFilter { state: State "Part of the title." title: String }
  input CreateIssue { title: String! state: State! = OPEN }
`)

interface Issue {
  id: string
  title: string
  state: string
  parent?: Issue
}

const CRASH: Issue = { id: 'i1', title: 'Crash on start', state: 'OPEN' }
const ISSUES: readonly Issue[] = [
  CRASH,
  { id: 'i2', title: 'Slow search', state: 'DONE', parent: CRASH },
  { id: 'i3', title: 'Crash on exit', state: 'OPEN' },
]

// What each query and mutation of BOARD answers. Nothing is kept: a created
// issue is only in its own answer.
const RESOLVED = {
  issues: ({ first, filter }: { first: number; filter?: { state?: string; title?: string } }) => {
    const found = ISSUES.filter(
      (issue) =>
        (filter?.state ?? issue.state) === issue.state && issue.title.includes(filter?.title ?? ''),
    )
    return { nodes: found.slice(0, first), hasMore: found.length > first }
  },
  issue: ({ id }: { id: string }) => {
    const found = ISSUES.find((issue) => issue.id === id)
    if (found === undefined) throw new Error(`no issue ${id}`)
    return found
  },
  createIssue: ({ input }: { input: { title: string; state: string } }) => ({
    success: true,
    issue: { id: 'i4', ...input },
  }),
}

function queried(text: string): unknown {
  const { query, operationName, variables } = JSON.parse(text) as {
    query: string
    operationName: string
    variables: Record<string, unknown>
  }
  return graphqlSync({
    schema: BOARD,
    source: query,
    rootValue: RESOLVED,
    operationName,
    variableValues: variables,
  })
}

// The records every /pages/ path serves, PAGE_SIZE a page unless a limit
// says otherwise.
const RECORDS = ['r1', 'r2', 'r3', 'r4', 'r5'].map((id) => ({ id }))
const PAGE_SIZE = 2

// One GET a paging style, each named after how it says where the next page
// is: a cursor in the body, a page count, an offset, the last id, a Link
// header, a next URL in the body, a nested cursor.
function pagedPaths(): Record<string, unknown> {
  const get = (operationId: string, parameters: unknown[]): unknown => ({
    get: { operationId, summary: `List records (${operationId}).`, parameters },
  })
  const query = (name: string, schema: unknown = {}): unknown => ({ name, in: 'query', schema })
  const INT = { type: 'integer' }
  return {
    '/pages/cursor': get('listByCursor', [query('cursor'), query('limit', INT)]),
    '/pages/number': get('listByPage', [query('page', INT), query('limit', INT)]),
    '/pages/offset': get('listByOffset', [query('offset', INT), query('limit', INT)]),
    '/pages/after': get('listAfter', [query('starting_after'), query('limit', INT)]),
    '/pages/link': get('listByLink', [query('cursor')]),
    '/pages/next-url': get('listByNextUrl', [query('p', INT)]),
    '/pages/nested': get('listByNestedCursor', [query('page[cursor]'), query('page[limit]', INT)]),
  }
}

// One page of RECORDS for a /pages/ path: its body, and its headers.
function paged(
  path: string,
  query: URLSearchParams,
  host: string,
): [unknown, Record<string, string>] {
  const size = Number(query.get('limit') ?? query.get('page[limit]') ?? PAGE_SIZE)
  const style = path.slice('/pages/'.length)
  let start = 0
  if (style === 'cursor' || style === 'link') start = Number(query.get('cursor') ?? 0)
  if (style === 'number') start = (Number(query.get('page') ?? 1) - 1) * size
  if (style === 'offset') start = Number(query.get('offset') ?? 0)
  if (style === 'next-url') start = (Number(query.get('p') ?? 1) - 1) * size
  if (style === 'nested') start = Number(query.get('page[cursor]') ?? 0)
  if (style === 'after') {
    const after = query.get('starting_after')
    start = after === null ? 0 : RECORDS.findIndex((record) => record.id === after) + 1
  }
  const end = start + size
  const data = RECORDS.slice(start, end)
  const more = end < RECORDS.length
  const json = { 'content-type': 'application/json' }
  if (style === 'cursor') return [{ data, next_cursor: more ? String(end) : null }, json]
  if (style === 'number') {
    const page = Math.floor(start / size) + 1
    const totalPages = Math.ceil(RECORDS.length / size)
    return [{ data, meta: { page, limit: size, totalItems: RECORDS.length, totalPages } }, json]
  }
  if (style === 'offset') return [data, json]
  if (style === 'after') return [{ objects: data, has_more: more }, json]
  if (style === 'link') {
    const next = `<http://${host}/pages/link?cursor=${String(end)}>; rel="next"; results="${String(more)}"`
    return [data, { ...json, link: next }]
  }
  if (style === 'next-url') {
    const page = Math.floor(start / size) + 1
    return [
      { items: data, links: { next: more ? `/pages/next-url?p=${String(page + 1)}` : null } },
      json,
    ]
  }
  return [{ data, meta: { page: { after: more ? String(end) : null } } }, json]
}

// The parts of a multipart body, each its name, file name, type and text.
function partsOf(type: string, text: string): unknown[] {
  const boundary = /boundary=([^;]+)/.exec(type)?.[1]
  if (boundary === undefined) return []
  return text
    .split(`--${boundary}`)
    .slice(1, -1)
    .map((part) => {
      const cut = part.indexOf('\r\n\r\n')
      const head = part.slice(2, cut)
      const disposition = /name="([^"]*)"(?:; filename="([^"]*)")?/.exec(head)
      return {
        name: disposition?.[1] ?? null,
        filename: disposition?.[2] ?? null,
        type: /Content-Type: (.*)/i.exec(head)?.[1] ?? null,
        body: part.slice(cut + 4, -2),
      }
    })
}

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

function authorized(req: IncomingMessage): boolean {
  return req.headers.authorization === `Bearer ${TOKEN}` || req.headers['x-api-key'] === TOKEN
}

// Every call answers with what it received, its query and Content-Type as
// sent; a name `missing` answers 404, a name `gone` 404 with no body, a
// name `moved` a 301 to `/items/moved/` with its query, a name `limited` a
// 429 that quotes the token it was sent.
async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = req.url ?? '/'
  const cut = raw.indexOf('?')
  const path = cut === -1 ? raw : raw.slice(0, cut)
  if (path === '/openapi.json') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(SPEC))
    return
  }
  if (path === '/swagger.json') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(SWAGGER))
    return
  }
  // A client-credentials token endpoint for the integ OAuth client, issuing
  // the token every call checks.
  if (path === '/oauth/token') {
    await body(req)
    const basic = (req.headers.authorization ?? '').replace(/^Basic /, '')
    const ok = Buffer.from(basic, 'base64').toString() === 'integ-client:integ-secret'
    res
      .writeHead(ok ? 200 : 401, { 'content-type': 'application/json' })
      .end(
        JSON.stringify(
          ok
            ? { access_token: TOKEN, token_type: 'bearer', expires_in: 3600 }
            : { error: 'invalid_client', error_description: 'The OAuth client was not found.' },
        ),
      )
    return
  }
  if (!authorized(req)) {
    res.writeHead(401).end('{"error":"unauthorized"}')
    return
  }
  const seen = {
    method: req.method ?? '',
    path,
    query: cut === -1 ? '' : raw.slice(cut + 1),
    trace: req.headers['x-trace'] ?? null,
    type: req.headers['content-type'] ?? '',
    body: await body(req),
  }
  if (/\/missing(\/|$)/.test(path)) {
    res.writeHead(404).end('{"error":"no such item"}')
    return
  }
  if (/\/gone(\/|$)/.test(path)) {
    res.writeHead(404).end()
    return
  }
  if (/\/limited(\/|$)/.test(path)) {
    const said = { error: 'slow down', token: TOKEN }
    res.writeHead(429, { 'retry-after': '30' }).end(JSON.stringify(said))
    return
  }
  if (path === '/graphql') {
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(queried(seen.body)))
    return
  }
  if (path.startsWith('/pictures/')) {
    res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from('89504e470d0a', 'hex'))
    return
  }
  if (/\/moved$/.test(path)) {
    res.writeHead(301, { location: `/items/moved/?${seen.query}` }).end()
    return
  }
  if (path.startsWith('/pages/')) {
    const [page, headers] = paged(path, new URLSearchParams(seen.query), req.headers.host ?? '')
    res.writeHead(200, headers).end(JSON.stringify(page))
    return
  }
  if (path === '/cookies') {
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ cookie: req.headers.cookie ?? null }))
    return
  }
  if (path === '/uploads') {
    const type = seen.type.split(';')[0]
    res
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ type, parts: partsOf(seen.type, seen.body) }))
    return
  }
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(seen))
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
  console.log(`OPENAPI_URL=http://127.0.0.1:${bound}`)
})
