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

import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { MAX_REPLY } from '../../src/core/api/constants.ts'

export const TITLE = 'Fixture Items'
/** The client `/oauth/token` takes, as basic auth, and the token it issues; a token starting `stale` is answered 401. */
export const OAUTH_BASIC = 'Basic Zml4dHVyZS1jbGllbnQ6Zml4dHVyZS1zZWNyZXQ='
export const OAUTH_TOKEN = 'oauth-token'
/** Where a path ending in /moved redirects: a port nothing listens on. */
export const MOVED_TO = 'http://127.0.0.1:9/elsewhere'
/** The query auth key a path ending in /slash keeps in its redirect. */
export const SECRET = 'sk-live-SECRET-TOKEN-123'
/** What a path ending in /malformed answers: a redirect whose Location keeps SECRET before a NUL no parser accepts. */
const MALFORMED = `HTTP/1.1 301 Moved\r\nLocation: /?api_key=${SECRET}\x00\r\n\r\n`
/** What a path ending in /binary answers: bytes that are not UTF-8. */
export const BINARY = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff, 0xfe, 0x00])
/** What a path ending in /picture answers, as image/png. */
export const PICTURE = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
/** What a path ending in /utf16 answers, as application/xml in UTF-16. */
export const UTF16 = new Uint8Array([0xff, 0xfe, 0x3c, 0x00, 0x78, 0x00, 0x2f, 0x00, 0x3e, 0x00])
/** What a path ending in /cjk answers: 中 in UTF-16LE, with no NUL byte. */
export const CJK = new Uint8Array([0x2d, 0x4e])
const ECHOED = ['authorization', 'x-api-key', 'x-trace', 'x-tenant', 'content-type']

// Mirrors python's SPEC in tests/fixtures/openapi_server.py.
export const SPEC = {
  openapi: '3.0.3',
  info: { title: TITLE, version: '1' },
  servers: [{ url: 'https://elsewhere.example' }],
  paths: {
    '/items': {
      get: {
        operationId: 'listItems',
        description: 'List the items.',
        parameters: [
          { name: 'limit', in: 'query', description: 'How many.', schema: { type: 'integer' } },
          { name: 'X-Trace', in: 'header', description: 'A trace id.', schema: { type: 'string' } },
        ],
      },
      post: {
        operationId: 'createItem',
        summary: 'Create an item.',
        description: 'Stores it.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name'],
                properties: {
                  name: { type: 'string' },
                  tags: { type: 'array', items: { type: 'string' } },
                },
              },
            },
          },
        },
      },
    },
    '/items/{id}': {
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      put: {
        operationId: 'replaceItem',
        description: 'Replace an item.',
        requestBody: {
          content: {
            'application/x-www-form-urlencoded': {
              schema: {
                type: 'object',
                properties: { id: { type: 'string' }, metadata: { type: 'object' } },
              },
              encoding: { metadata: { style: 'deepObject', explode: true } },
            },
          },
        },
      },
    },
    '/uploads': {
      post: {
        operationId: 'upload',
        summary: 'Upload a file.',
        requestBody: {
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                required: ['file'],
                properties: {
                  file: { type: 'string', format: 'binary' },
                  title: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    '/avatars': {
      post: {
        operationId: 'setAvatar',
        summary: 'Set an avatar.',
        requestBody: {
          content: {
            'multipart/form-data': {
              schema: {
                type: 'object',
                properties: {
                  constructor: { type: 'string', format: 'binary' },
                  notes: { type: 'string' },
                  label: { type: 'string' },
                },
              },
              encoding: {
                constructor: { contentType: 'image/*, image/png' },
                notes: { contentType: 'text/csv' },
                label: { contentType: 'application/json' },
              },
            },
          },
        },
      },
    },
    '/blobs': {
      put: {
        operationId: 'putBlob',
        summary: 'Store bytes.',
        requestBody: { content: { 'application/octet-stream': {} } },
      },
    },
    '/pages': {
      get: {
        operationId: 'listPages',
        summary: 'List records a page at a time.',
        parameters: [
          { name: 'cursor', in: 'query', schema: {} },
          { name: 'linked', in: 'query', schema: {} },
          { name: 'X-Tenant', in: 'header', schema: { type: 'string' } },
          { name: 'pad', in: 'query', schema: { type: 'integer' } },
          { name: 'fault', in: 'query', schema: { type: 'string' } },
        ],
      },
    },
  },
}

/**
 * The records /pages serves, two a page; `pad` adds that many bytes to each
 * page, up to MAX_REPLY.
 */
export const RECORDS = ['r1', 'r2', 'r3', 'r4', 'r5']

/**
 * One page of `RECORDS` after `cursor`: its next cursor in the body, or with
 * `linked` a relative Link header. Answers the body and its headers.
 */
function pageOf(query: URLSearchParams, served = 0): [number, string, Record<string, string>] {
  const start = Number(query.get('cursor') ?? '0')
  const end = start + 2
  const more = end < RECORDS.length
  const fault = query.get('fault')
  if (fault === 'text') return [200, 'not json', { 'content-type': 'text/plain' }]
  if (fault === 'broken' && start > 0) {
    return [503, '{"error":"broken"}', { 'content-type': 'application/json' }]
  }
  const body: Record<string, unknown> = { data: RECORDS.slice(start, end) }
  if (query.has('pad')) {
    const pad = Number(query.get('pad'))
    if (pad > MAX_REPLY) return [400, '{"error":"pad"}', { 'content-type': 'application/json' }]
    body.pad = 'x'.repeat(pad)
  }
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (query.has('linked')) {
    if (fault === 'repeat') {
      body.served = served
      headers.link = `</pages?linked=1&fault=repeat&cursor=${String(start)}>; rel="next"`
    } else if (more) headers.link = `</pages?linked=1&cursor=${String(end)}>; rel="next"`
  } else {
    body.next_cursor = fault === 'repeat' ? String(start) : more ? String(end) : null
  }
  return [200, JSON.stringify(body), headers]
}

export interface Seen {
  method: string
  path: string
  query: string
  headers: Record<string, string>
  body: string
}

/** A served copy of SPEC: every call answers with what it received; a path ending in `/missing` answers 404, `/gone` 404 with no body, `/refused` a 422 quoting the headers sent, `/down` a 502 web page, `/items/slash` a 301 to `/items/slash/` keeping `SECRET`. */
export interface FakeAPI {
  url: string
  specUrl: string
  requests: Seen[]
  /** Access tokens `/oauth/token` hands out first, in order, before `OAUTH_TOKEN`. */
  issue: string[]
  /** Each token request's form body, as sent. */
  grants: string[]
  specAuth: (string | null)[]
  specTenant: (string | null)[]
  close: () => Promise<void>
}

async function bodyOf(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

export async function servedOpenapi(document: Record<string, unknown> = SPEC): Promise<FakeAPI> {
  const fake: FakeAPI = {
    url: '',
    specUrl: '',
    requests: [],
    issue: [],
    grants: [],
    specAuth: [],
    specTenant: [],
    close: () => Promise.resolve(),
  }
  const http = createServer((req, res) => {
    void (async () => {
      const raw = req.url ?? '/'
      const cut = raw.indexOf('?')
      const path = cut === -1 ? raw : raw.slice(0, cut)
      if (path === '/openapi.json') {
        fake.specAuth.push(req.headers.authorization ?? null)
        const tenant = req.headers['x-tenant']
        fake.specTenant.push(typeof tenant === 'string' ? tenant : null)
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(document))
        return
      }
      if (path === '/oauth/token') {
        fake.grants.push(await bodyOf(req))
        if (req.headers.authorization !== OAUTH_BASIC) {
          res
            .writeHead(401, { 'content-type': 'application/json' })
            .end('{"error":"invalid_client"}')
          return
        }
        const issued = fake.issue.shift() ?? OAUTH_TOKEN
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ access_token: issued, token_type: 'bearer', expires_in: 3600 }))
        return
      }
      if ((req.headers.authorization ?? '').startsWith('Bearer stale')) {
        res.writeHead(401).end('{"error":"stale"}')
        return
      }
      const headers: Record<string, string> = {}
      for (const name of ECHOED) {
        const value = req.headers[name]
        if (typeof value === 'string') headers[name] = value
      }
      const seen: Seen = {
        method: req.method ?? '',
        path,
        query: cut === -1 ? '' : raw.slice(cut + 1),
        headers,
        body: await bodyOf(req),
      }
      fake.requests.push(seen)
      if (path === '/pages') {
        const [status, page, pageHeaders] = pageOf(
          new URLSearchParams(seen.query),
          fake.requests.length,
        )
        res.writeHead(status, pageHeaders).end(page)
        return
      }
      if (path.endsWith('/octets')) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(Buffer.from([0, 1]))
        return
      }
      if (path.endsWith('/drop')) {
        req.socket.destroy()
        return
      }
      if (path.endsWith('/cjk')) {
        res
          .writeHead(200, {
            'content-type': 'text/plain; note="x;charset=utf-8"; charset=utf-16le',
          })
          .end(Buffer.from(CJK))
        return
      }
      if (path.endsWith('/quoted')) {
        res
          .writeHead(200, {
            'content-type': 'application/xml; note="x;charset=utf-8"; charset=utf-16le',
          })
          .end(Buffer.from(UTF16.subarray(2)))
        return
      }
      if (path.endsWith('/decoy')) {
        res
          .writeHead(200, { 'content-type': 'application/xml; xcharset=utf-8; charset=utf-16le' })
          .end(Buffer.from(UTF16.subarray(2)))
        return
      }
      if (path.endsWith('/utf16le')) {
        res
          .writeHead(200, { 'content-type': 'application/xml; charset=utf-16le' })
          .end(Buffer.from(UTF16.subarray(2)))
        return
      }
      if (path.endsWith('/utf16')) {
        res
          .writeHead(200, { 'content-type': 'application/xml; charset=utf-16' })
          .end(Buffer.from(UTF16))
        return
      }
      if (path.endsWith('/binary')) {
        res.writeHead(200).end(Buffer.from(BINARY))
        return
      }
      if (path.endsWith('/nul')) {
        res.writeHead(200, { 'content-type': 'text/plain' }).end(Buffer.from('a\0b'))
        return
      }
      if (path.endsWith('/latin1')) {
        res
          .writeHead(200, { 'content-type': 'text/plain' })
          .end(Buffer.from([0x63, 0x61, 0x66, 0xe9]))
        return
      }
      if (path.endsWith('/huge')) {
        res.writeHead(200).end(Buffer.alloc(MAX_REPLY + 1, 0x78))
        return
      }
      if (path.endsWith('/moved')) {
        res.writeHead(302, { location: MOVED_TO }).end()
        return
      }
      if (path.endsWith('/slash')) {
        res.writeHead(301, { location: `/items/slash/?api_key=${SECRET}` }).end()
        return
      }
      if (path.endsWith('/malformed')) {
        req.socket.end(MALFORMED)
        return
      }
      if (path.endsWith('/missing')) {
        res.writeHead(404).end('{"error":"no such item"}')
        return
      }
      if (path.endsWith('/refused')) {
        const said = { error: 'name taken', sent: headers }
        res.writeHead(422, { 'retry-after': '30' }).end(JSON.stringify(said))
        return
      }
      if (path.endsWith('/down')) {
        res.writeHead(502).end('<!DOCTYPE html>\n<html><body>Bad gateway</body></html>')
        return
      }
      if (path.endsWith('/picture')) {
        res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from(PICTURE))
        return
      }
      if (path.endsWith('/gone')) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200).end(JSON.stringify(seen))
    })()
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  fake.url = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`
  fake.specUrl = `${fake.url}/openapi.json`
  fake.close = async () => {
    http.closeAllConnections()
    await new Promise<void>((resolve) =>
      http.close(() => {
        resolve()
      }),
    )
  }
  return fake
}
