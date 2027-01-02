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
import { ERROR_CHARS } from '../api/constants.ts'
import { GraphQLClient } from './client.ts'
import { schemaFromSdl } from './schema.ts'
import { buildSource, generateSource } from './spec.ts'
import type { GraphQLOperation } from './types.ts'

/** The operation named `name` in a document, or its first. */
function operationOf(document: string, name?: string): GraphQLOperation {
  const { operations } = buildSource(document)
  const found = operations.find((op) => name === undefined || op.operationId === name)
  if (found === undefined) throw new Error('expected an operation')
  return found
}

const FIND = operationOf('query Find($id: ID!) { user(id: $id) { name } }')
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
        ...(status === 429 ? { 'Retry-After': '30' } : {}),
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
      [200, '{"data":{"user":null},"errors":[{"message":"private-error"}]}'],
    )
    const client = new GraphQLClient(parseConfigWithSchema(GraphQLConfig, { base_url: endpoint }))
    const span = { setStatus: vi.fn(), setAttribute: vi.fn(), end: vi.fn() }
    const startSpan = vi.fn(() => span)
    const stub = vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan } as unknown as Tracer)
    try {
      const run = () => client.execute(FIND, { id: 'private-id' })
      await run()
      await expect(run()).rejects.toThrow(GraphQLRequestError)
      await expect(run()).rejects.toThrow(GraphQLRequestError)
      expect((await run()).data).toEqual({ user: null })
      for (const { headers } of seen) {
        expect(headers.traceparent).toBeUndefined()
        expect(headers.tracestate).toBeUndefined()
      }
      expect(startSpan.mock.calls).toEqual(
        Array.from({ length: 4 }, () => [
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
        ['http.response.status_code', 200],
        ['mirage.operation.failed', true],
      ])
      expect(span.setStatus.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [{ code: SpanStatusCode.ERROR }]),
      )
      expect(span.end).toHaveBeenCalledTimes(4)
    } finally {
      stub.mockRestore()
    }
  })

  it('posts the named query and variables and returns its data', async () => {
    const { endpoint, seen } = await served([200, RESULT])
    const client = new GraphQLClient(
      parseConfigWithSchema(GraphQLConfig, {
        base_url: endpoint,
        auth: { type: 'bearer', token: 'token' },
        headers: { authorization: 'stale', 'X-Org': 'example' },
      }),
    )
    const variables = { id: 'u"1' }
    const result = await client.execute(FIND, variables)
    expect(result).toEqual({ data: { user: { name: 'Ada' } }, errors: null })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.path).toBe('/api/graphql')
    expect(seen[0]?.headers).toMatchObject({
      authorization: 'Bearer token',
      'x-org': 'example',
      'content-type': 'application/json',
      accept: 'application/graphql-response+json, application/json',
    })
    expect(JSON.parse(seen[0]?.body ?? '')).toEqual({
      query: FIND.document,
      operationName: 'Find',
      variables,
    })
  })

  it('sends one operation of a document, with the fragments it uses', async () => {
    const schema = buildSchema('type Query { id: ID!, name: String! }')
    const document = `
      "The first." query First { id }
      query Second($show: Boolean!) { ...Name @include(if: $show) }
      fragment Name on Query { name }
    `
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
    const result = await client.execute(operationOf(document, 'Second'), { show: true })
    expect(result).toEqual({ data: { name: 'Ada' }, errors: null })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.body).not.toContain('First')
  })

  it.each<[number, string | Buffer, string]>([
    [307, 'moved', 'HTTP 307: redirect not followed'],
    [403, 'secret-token', 'HTTP 403: ***'],
    [403, '{"errors":[{"message":"no \\u0073ecret-token"}]}', 'HTTP 403: [{"message":"no ***"}]'],
    [429, '{"errors":[{"message":"slow"}]}', 'HTTP 429 (Retry-After: 30): [{"message":"slow"}]'],
    [502, '<!DOCTYPE html><p>down</p>', 'HTTP 502'],
    [
      400,
      '{"errors":[{"message":"no field","locations":[{"line":1,"column":1}],"path":["a"]}]}',
      'HTTP 400: [{"message":"no field","path":["a"]}]',
    ],
    [
      200,
      '{"errors":[{"message":"no secret-token"}],"data":null}',
      'GraphQL errors: [{"message":"no ***"}]',
    ],
    [200, 'secret-token', 'invalid GraphQL response'],
    [200, '[]', 'invalid GraphQL response'],
    [200, '{"data":null}', 'invalid GraphQL response'],
    [200, '{"data":[1]}', 'invalid GraphQL response'],
    [200, '{"errors":[]}', 'invalid GraphQL response'],
    [200, '{"data":{"n":NaN}}', 'invalid GraphQL response'],
    [200, '{"data":{"n":NaN,"n":1}}', 'invalid GraphQL response'],
    [200, Buffer.from('{"data":{"n":"\xff"}}', 'latin1'), 'invalid GraphQL response'],
    [200, Buffer.from(`\ufeff${RESULT}`, 'utf16le'), 'invalid GraphQL response'],
    [200, '['.repeat(200_000), 'invalid GraphQL response'],
  ])(
    'says why a call failed, without following redirects or quoting its key, for %i %s',
    async (status, body, message) => {
      const { endpoint, seen } = await served([status, body])
      const client = new GraphQLClient(
        parseConfigWithSchema(GraphQLConfig, {
          base_url: endpoint,
          auth: { type: 'query', name: 'key', token: 'secret-token' },
        }),
      )
      await expect(client.execute(FIND, { id: 'u1' })).rejects.toEqual(
        new GraphQLRequestError(message),
      )
      expect(seen.map(({ path }) => path)).toEqual(['/api/graphql?key=secret-token'])
    },
  )

  it('returns what an answer holds beside what went wrong', async () => {
    const reply = { data: { user: null }, errors: [{ message: 'no secret-token', path: ['user'] }] }
    const { endpoint } = await served([200, JSON.stringify(reply)], [200, '{"data":{},"x":[]}'])
    const auth = { type: 'bearer', token: 'secret-token' }
    const client = new GraphQLClient(
      parseConfigWithSchema(GraphQLConfig, { base_url: endpoint, auth }),
    )
    expect(await client.execute(FIND, { id: 'u1' })).toEqual({
      data: { user: null },
      errors: 'GraphQL errors: [{"message":"no ***","path":["user"]}]',
    })
    expect(await client.execute(FIND, { id: 'u1' })).toEqual({ data: {}, errors: null })
  })

  it('hides a basic credential an answer echoes', async () => {
    const sent = Buffer.from('ada:secret-token').toString('base64')
    const said = JSON.stringify({ data: {}, errors: [{ message: `Basic ${sent}, or ${sent}` }] })
    const { endpoint } = await served([200, said])
    const auth = { type: 'basic', username: 'ada', token: 'secret-token' }
    const client = new GraphQLClient(
      parseConfigWithSchema(GraphQLConfig, { base_url: endpoint, auth }),
    )
    const { errors } = await client.execute(FIND, { id: 'u1' })
    expect(errors).toBe('GraphQL errors: [{"message":"***, or ***"}]')
  })

  it('hides the tokens of a grant an answer echoes, the one before the last too', async () => {
    const said = JSON.stringify({ data: {}, errors: [{ message: 'not granted-1 or granted-2' }] })
    const { endpoint } = await served(
      [200, '{"access_token":"granted-1"}'],
      [401, 'expired'],
      [200, '{"access_token":"granted-2"}'],
      [200, said],
    )
    const client = new GraphQLClient(
      parseConfigWithSchema(GraphQLConfig, {
        base_url: endpoint,
        oauth: { client_id: 'c', client_secret: 's', token_url: `${endpoint}/token` },
      }),
    )
    const { errors } = await client.execute(FIND, { id: 'u1' })
    expect(errors).toBe('GraphQL errors: [{"message":"not *** or ***"}]')
  })

  it('cuts what went wrong to the characters an answer quotes', async () => {
    const reply = JSON.stringify({ errors: [{ message: 'x'.repeat(ERROR_CHARS * 2) }] })
    const { endpoint } = await served([200, reply])
    const client = new GraphQLClient(parseConfigWithSchema(GraphQLConfig, { base_url: endpoint }))
    const error = await client.execute(FIND, { id: 'u1' }).catch((caught: unknown) => caught)
    expect((error as Error).message.length).toBeLessThan(ERROR_CHARS + 50)
    expect((error as Error).message).toContain('GraphQL errors: [{"message":"xxx')
  })

  it('refuses a select input that is not fields before it sends anything', async () => {
    const { endpoint, seen } = await served()
    const client = new GraphQLClient(parseConfigWithSchema(GraphQLConfig, { base_url: endpoint }))
    const schema = schemaFromSdl('type Query { user: User } type User { name: String }')
    const [user] = generateSource(endpoint, schema).operations
    if (user === undefined) throw new Error('expected an operation')
    await expect(client.execute(user, { select: 'name }' })).rejects.toEqual(
      new GraphQLRequestError('select: Syntax Error: Unexpected "}".'),
    )
    expect(seen).toEqual([])
  })

  it('reads a reply as JSON.parse does', async () => {
    const { endpoint } = await served([200, '\ufeff{"data":{"face":"\\ud83d\\ude00","n":1,"n":2}}'])
    const client = new GraphQLClient(parseConfigWithSchema(GraphQLConfig, { base_url: endpoint }))
    const result = await client.execute(FIND, { id: 'u1' })
    expect(result).toEqual({ data: { face: '\u{1f600}', n: 2 }, errors: null })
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
    expect(await client.execute(FIND, { id: 'u1' })).toEqual({
      data: { user: { name: 'Ada' } },
      errors: null,
    })
    expect(seen).toHaveLength(4)
    expect(seen[1]?.headers.authorization).toBe('Bearer first')
    expect(seen[3]?.headers.authorization).toBe('Bearer second')
    expect(seen[1]?.body).toBe(seen[3]?.body)
  })

  it('keeps the lower workspace limit on downloaded bytes', async () => {
    const { endpoint } = await served([200, RESULT])
    const client = new GraphQLClient(parseConfigWithSchema(GraphQLConfig, { base_url: endpoint }))
    await expect(runWithMemory(null, () => client.execute(FIND, { id: 'u1' }), 16)).rejects.toThrow(
      new GraphQLRequestError('GraphQL response too large'),
    )
  })
})
