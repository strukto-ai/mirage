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
                },
              },
              encoding: { metadata: { style: 'deepObject', explode: true } },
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
  },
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
// name `moved` a 301 to itself with a trailing slash and its query.
async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const raw = req.url ?? '/'
  const cut = raw.indexOf('?')
  const path = cut === -1 ? raw : raw.slice(0, cut)
  if (path === '/openapi.json') {
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(SPEC))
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
  if (/\/moved$/.test(path)) {
    res.writeHead(301, { location: `${path}/?${seen.query}` }).end()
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
