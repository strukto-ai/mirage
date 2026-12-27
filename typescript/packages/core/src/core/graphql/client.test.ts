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

import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { SpanStatusCode, trace, type Tracer } from '@opentelemetry/api'
import { buildSchema, graphqlSync } from 'graphql'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { GraphQLConfig } from './config.ts'
import { GraphQLRequestError } from './errors.ts'
import { runWithMemory } from '../../io/memory.ts'
import { parseConfigWithSchema } from '../../vfs/secrets.ts'
import { GraphQLClient } from './client.ts'

const DOCUMENT = 'query Find($id: ID!) { user(id: $id) { name } }'
const RESULT = '{"data":{"user":{"name":"Ada"}},"extensions":{"cost":1}}'

interface Call {
  path: string
  headers: IncomingHttpHeaders
  body: string
}

async function served(
  ...responses: [number, string | Buffer | ((payload: string) => string)][]
): Promise<{ endpoint: string; seen: Call[] }> {
  const seen: Call[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      body += chunk
    })
    request.on('end', () => {
      const [status, text] = responses[seen.length] ?? [500, 'unexpected call']
      seen.push({ path: request.url ?? '', headers: request.headers, body })
      response.writeHead(request.method === 'POST' ? status : 405, {
        'Content-Type': 'application/json',
        ...(status === 307 ? { Location: '/other' } : {}),
      })
      response.end(typeof text === 'function' ? text(body) : text)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      }),
  )
  const { port } = server.address() as AddressInfo
  return { endpoint: `http://127.0.0.1:${String(port)}/api/graphql`, seen }
}

describe('GraphQLClient', () => {
  it('traces HTTP and GraphQL failures without query data', async () => {
    const { endpoint, seen } = await served(
      [200, RESULT],
      [200, '{"errors":[{"message":"private-error"}]}'],
      [403, 'private-denial'],
    )
    const client = new GraphQLClient(parseConfigWithSchema(GraphQLConfig, { base_url: endpoint }))
    const span = { setStatus: vi.fn(), setAttribute: vi.fn(), end: vi.fn() }
    const startSpan = vi.fn(() => span)
    const stub = vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan } as unknown as Tracer)
    try {
      const run = () => client.execute(DOCUMENT, 'Find', { id: 'private-id' })
      await run()
      await expect(run()).rejects.toThrow(GraphQLRequestError)
      await expect(run()).rejects.toThrow(GraphQLRequestError)
      for (const { headers } of seen) {
        expect(headers.traceparent).toBeUndefined()
        expect(headers.tracestate).toBeUndefined()
      }
      expect(startSpan.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [
          'api.request',
          { attributes: { 'mirage.api.kind': 'graphql', 'http.request.method': 'POST' } },
        ]),
      )
      expect(span.setAttribute.mock.calls).toEqual([
        ['http.response.status_code', 200],
        ['http.response.status_code', 200],
        ['mirage.operation.failed', true],
        ['http.response.status_code', 403],
        ['mirage.operation.failed', true],
      ])
      expect(span.setStatus.mock.calls).toEqual([
        [{ code: SpanStatusCode.ERROR }],
        [{ code: SpanStatusCode.ERROR }],
      ])
      expect(span.end).toHaveBeenCalledTimes(3)
    } finally {
      stub.mockRestore()
    }
  })

  it('posts the named query and variables and returns only data', async () => {
    const { endpoint, seen } = await served([200, RESULT])
    const client = new GraphQLClient(
      parseConfigWithSchema(GraphQLConfig, {
        base_url: endpoint,
        auth: { type: 'bearer', token: 'token' },
        headers: { authorization: 'stale', 'X-Org': 'example' },
      }),
    )
    const variables = { id: 'u"1' }
    const result = await client.execute(DOCUMENT, 'Find', variables)
    expect(result).toEqual({ user: { name: 'Ada' } })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.path).toBe('/api/graphql')
    expect(seen[0]?.headers).toMatchObject({
      authorization: 'Bearer token',
      'x-org': 'example',
      'content-type': 'application/json',
    })
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({
      query: DOCUMENT,
      operationName: 'Find',
      variables,
    })
  })

  it('selects the second query in the document by operationName', async () => {
    const schema = buildSchema('type Query { id: ID!, name: String! }')
    const document = 'query First { id } query Second($show: Boolean!) { name @include(if: $show) }'
    const resolve = (payload: string): string => {
      const { query, operationName, variables } = JSON.parse(payload) as {
        query: string
        operationName?: string
        variables?: Record<string, unknown>
      }
      return JSON.stringify(
        graphqlSync({
          schema,
          source: query,
          rootValue: { id: 'u1', name: 'Ada' },
          operationName,
          variableValues: variables,
        }),
      )
    }
    const { endpoint, seen } = await served([200, resolve])
    const client = new GraphQLClient(parseConfigWithSchema(GraphQLConfig, { base_url: endpoint }))
    const result = await client.execute(document, 'Second', { show: true })
    expect(result).toEqual({ name: 'Ada' })
    expect(seen).toHaveLength(1)
    expect(JSON.parse(seen[0]?.body ?? '')).toMatchObject({ query: document })
  })

  it.each<[number, string | Buffer, string]>([
    [307, RESULT, 'HTTP 307'],
    [403, 'secret-token', 'HTTP 403'],
    [
      200,
      '{"errors":[{"message":"secret-token"}],"data":{"user":null}}',
      'GraphQL response contains errors',
    ],
    [200, 'secret-token', 'invalid GraphQL response'],
    [200, '[]', 'invalid GraphQL response'],
    [200, '{"data":null}', 'invalid GraphQL response'],
    [200, '{"data":[1]}', 'invalid GraphQL response'],
    [200, '{"data":{},"extensions":[]}', 'invalid GraphQL response'],
    [200, '{"data":{},"hasNext":true}', 'invalid GraphQL response'],
    [200, '{"data":{"n":NaN}}', 'invalid GraphQL response'],
    [200, '{"data":{"n":NaN,"n":1}}', 'invalid GraphQL response'],
    [200, Buffer.from('{"data":{"n":"\xff"}}', 'latin1'), 'invalid GraphQL response'],
    [200, Buffer.from(`\ufeff${RESULT}`, 'utf16le'), 'invalid GraphQL response'],
    [200, '['.repeat(200_000), 'invalid GraphQL response'],
  ])(
    'never follows redirects or returns partial or remote errors for %i %s',
    async (status, body, message) => {
      const { endpoint, seen } = await served([status, body])
      const client = new GraphQLClient(
        parseConfigWithSchema(GraphQLConfig, {
          base_url: endpoint,
          auth: { type: 'query', name: 'key', token: 'secret-token' },
        }),
      )
      await expect(client.execute(DOCUMENT, 'Find', { id: 'u1' })).rejects.toEqual(
        new GraphQLRequestError(message),
      )
      expect(seen.map(({ path }) => path)).toEqual(['/api/graphql?key=secret-token'])
    },
  )

  it('reads a reply as JSON.parse does', async () => {
    const { endpoint } = await served([200, '\ufeff{"data":{"face":"\\ud83d\\ude00","n":1,"n":2}}'])
    const client = new GraphQLClient(parseConfigWithSchema(GraphQLConfig, { base_url: endpoint }))
    const result = await client.execute(DOCUMENT, 'Find', { id: 'u1' })
    expect(result).toEqual({ face: '\u{1f600}', n: 2 })
  })

  it('renews OAuth once on 401 and replays the same query', async () => {
    const { endpoint, seen } = await served(
      [200, '{"access_token":"first"}'],
      [401, 'expired'],
      [200, '{"access_token":"second"}'],
      [200, RESULT],
    )
    const client = new GraphQLClient(
      parseConfigWithSchema(GraphQLConfig, {
        base_url: endpoint,
        oauth: { client_id: 'c', client_secret: 's', token_url: `${endpoint}/token` },
      }),
    )
    expect(await client.execute(DOCUMENT, 'Find', { id: 'u1' })).toEqual({ user: { name: 'Ada' } })
    expect(seen).toHaveLength(4)
    expect(seen[1]?.headers.authorization).toBe('Bearer first')
    expect(seen[3]?.headers.authorization).toBe('Bearer second')
    expect(seen[1]?.body).toBe(seen[3]?.body)
  })

  it('keeps the lower workspace limit on downloaded bytes', async () => {
    const { endpoint } = await served([200, RESULT])
    const client = new GraphQLClient(parseConfigWithSchema(GraphQLConfig, { base_url: endpoint }))
    await expect(
      runWithMemory(null, () => client.execute(DOCUMENT, 'Find', { id: 'u1' }), 16),
    ).rejects.toThrow(new GraphQLRequestError('GraphQL response too large'))
  })
})
