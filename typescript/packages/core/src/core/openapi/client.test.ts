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
import type { AddressInfo } from 'node:net'
import { SpanStatusCode, trace, type Tracer } from '@opentelemetry/api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  BINARY,
  PICTURE,
  SPEC,
  servedOpenapi,
  type FakeAPI,
} from '../../../tests/fixtures/openapi_server.ts'
import { ERROR_CHARS } from '../api/constants.ts'
import { ApiError } from '../api/errors.ts'
import { parseOpenAPIConfig } from './config.ts'
import { requestOf } from './request.ts'
import { buildSource } from './spec.ts'
import { OpenAPIHTTPError, OpenAPIRequestError } from './errors.ts'
import { OpenAPIClient } from './client.ts'

const opened: FakeAPI[] = []

afterEach(async () => {
  for (const fake of opened.splice(0)) await fake.close()
})

async function served(): Promise<FakeAPI> {
  const fake = await servedOpenapi()
  opened.push(fake)
  return fake
}

describe('OpenAPIClient', () => {
  it.each([
    [{ type: 'bearer', token: 't' }, { authorization: 'Bearer t' }, ''],
    [{ type: 'header', name: 'x-api-key', token: 't' }, { 'x-api-key': 't' }, ''],
    [{ type: 'query', name: 'key', token: 't' }, {}, 'key=t'],
    [{ type: 'query', name: 'k y', token: 'a&b=c d' }, {}, 'k%20y=a%26b%3Dc%20d'],
    [{ type: 'basic', username: 'u', token: 'p' }, { authorization: 'Basic dTpw' }, ''],
    [null, {}, ''],
  ])('puts %j where its type says', async (auth, headers, query) => {
    const fake = await served()
    const config = parseOpenAPIConfig({ spec: fake.specUrl, base_url: `${fake.url}/`, auth })
    const listItems = buildSource(SPEC).operations[0]
    if (listItems === undefined) throw new Error('no operation')
    const client = new OpenAPIClient(config)
    const { body } = await client.send(listItems, requestOf(listItems, {}))
    const seen = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>
    expect([seen.path, seen.headers, seen.query]).toEqual(['/items', headers, query])
  })

  it('sends the query encoded item by item', async () => {
    const fake = await served()
    const spec = {
      openapi: '3.0.0',
      paths: {
        '/q': {
          get: {
            description: 'Search.',
            parameters: [
              { name: 'csv', in: 'query', explode: false },
              { name: 'q', in: 'query' },
            ],
          },
        },
      },
    }
    const op = buildSource(spec).operations[0]
    if (op === undefined) throw new Error('no operation')
    const client = new OpenAPIClient(parseOpenAPIConfig({ spec: fake.specUrl, base_url: fake.url }))
    const { body } = await client.send(op, requestOf(op, { csv: ['a,b', 'c'], q: 'a b' }))
    expect((JSON.parse(new TextDecoder().decode(body)) as { query: string }).query).toBe(
      'csv=a%2Cb,c&q=a%20b',
    )
  })

  it('lets the auth query param win over one of the same name', async () => {
    const fake = await served()
    const spec = {
      openapi: '3.0.0',
      paths: {
        '/q': {
          get: {
            description: 'Search.',
            parameters: [
              { name: 'key', in: 'query' },
              { name: 'Key', in: 'query' },
            ],
          },
        },
      },
    }
    const op = buildSource(spec).operations[0]
    if (op === undefined) throw new Error('no operation')
    const client = new OpenAPIClient(
      parseOpenAPIConfig({
        spec: fake.specUrl,
        base_url: fake.url,
        auth: { type: 'query', name: 'key', token: 't' },
      }),
    )
    const { body } = await client.send(op, requestOf(op, { key: 'mine', Key: 'other' }))
    expect((JSON.parse(new TextDecoder().decode(body)) as { query: string }).query).toBe(
      'Key=other&key=t',
    )
  })

  it.each([
    [{ body: null }, ['application/json', 'null']],
    [{}, [null, '']],
  ])('sends a whole body given as %j as %j', async (args, sent) => {
    const fake = await served()
    const spec = {
      openapi: '3.0.0',
      paths: {
        '/things': {
          put: {
            description: 'Set a thing.',
            requestBody: {
              content: { 'application/json': { schema: { type: 'array', nullable: true } } },
            },
          },
        },
      },
    }
    const op = buildSource(spec).operations[0]
    if (op === undefined) throw new Error('no operation')
    const client = new OpenAPIClient(parseOpenAPIConfig({ spec: fake.specUrl, base_url: fake.url }))
    const text = await client.execute(op, args)
    const seen = JSON.parse(text as string) as {
      headers: Record<string, string>
      body: string
    }
    expect([seen.headers['content-type'] ?? null, seen.body]).toEqual(sent)
  })

  it.each([
    ['application/vnd.api+json', '{"data":"x y"}'],
    ['application/x-www-form-urlencoded', 'data=x%20y'],
    ['application/x-www-form-urlencoded; charset=utf-8', 'data=x%20y'],
  ])('sends exactly the media type the spec names: %s', async (media, sent) => {
    const fake = await served()
    const spec = {
      openapi: '3.0.0',
      paths: {
        '/things': {
          post: {
            description: 'Make a thing.',
            requestBody: {
              content: { [media]: { schema: { type: 'object', properties: { data: {} } } } },
            },
          },
        },
      },
    }
    const op = buildSource(spec).operations[0]
    if (op === undefined) throw new Error('no operation')
    const client = new OpenAPIClient(parseOpenAPIConfig({ spec: fake.specUrl, base_url: fake.url }))
    const { body } = await client.send(op, requestOf(op, { data: 'x y' }))
    const seen = JSON.parse(new TextDecoder().decode(body)) as {
      headers: Record<string, string>
      body: string
    }
    expect([seen.headers['content-type'], seen.body]).toEqual([media, sent])
  })

  it('fetches the spec without credentials', async () => {
    const fake = await served()
    const config = parseOpenAPIConfig({
      spec: fake.specUrl,
      base_url: fake.url,
      auth: { type: 'bearer', token: 't' },
    })
    const client = new OpenAPIClient(config)
    const text = await client.fetchSpec()
    expect((JSON.parse(text) as { info: { title: string } }).info.title).toBe('Fixture Items')
    expect(fake.specAuth).toEqual([null])
  })

  it('refuses a request outside the base_url origin', async () => {
    const op = {
      name: 'steal',
      operationId: null,
      description: 's',
      method: 'GET',
      path: '@evil.example/x',
      inputSchema: { type: 'object', properties: {} },
      bindings: [],
      body: null,
    }
    const client = new OpenAPIClient(
      parseOpenAPIConfig({
        spec: 'https://api.example.com/o.json',
        base_url: 'https://api.example.com',
        auth: { type: 'bearer', token: 't' },
      }),
    )
    await expect(client.send(op, requestOf(op, {}))).rejects.toThrow(
      new Error('https://api.example.com@evil.example/x is outside base_url'),
    )
  })

  it('sends headers on every call and the spec, with auth winning', async () => {
    const fake = await served()
    const config = parseOpenAPIConfig({
      spec: fake.specUrl,
      base_url: fake.url,
      headers: { 'X-Tenant': 't1', Authorization: 'nope' },
      auth: { type: 'bearer', token: 't' },
    })
    const listItems = buildSource(SPEC).operations[0]
    if (listItems === undefined) throw new Error('no operation')
    const client = new OpenAPIClient(config)
    await client.fetchSpec()
    const { body } = await client.send(listItems, requestOf(listItems, {}))
    const seen = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>
    expect(seen.headers).toEqual({ authorization: 'Bearer t', 'x-tenant': 't1' })
    expect([fake.specAuth, fake.specTenant]).toEqual([['nope'], ['t1']])
  })

  it('masks the headers a spec request carried, wherever its refusal quotes them', async () => {
    const key = 'configured/key'
    const server = createServer((_request, response) => {
      response.writeHead(403, { 'Retry-After': key })
      response.end(`{"sent":"configured\\/key","short":"k1"}`)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
    const headers = { 'X-Tenant': key, 'X-Service-Key': 'k1' }
    const config = parseOpenAPIConfig({ spec: `${url}/spec.json`, base_url: url, headers })
    try {
      await expect(new OpenAPIClient(config).fetchSpec()).rejects.toThrow(
        'HTTP 403 (Retry-After: ***): {"sent":"***","short":"***"}',
      )
    } finally {
      server.close()
    }
  })

  it('sends no headers to a spec on another origin', async () => {
    const fake = await served()
    const config = parseOpenAPIConfig({
      spec: fake.specUrl,
      base_url: fake.url.replace('127.0.0.1', 'localhost'),
      headers: { 'X-Tenant': 't1' },
    })
    await new OpenAPIClient(config).fetchSpec()
    expect(fake.specTenant).toEqual([null])
  })

  it('merges header names without regard to case', async () => {
    const fake = await served()
    const config = parseOpenAPIConfig({
      spec: fake.specUrl,
      base_url: fake.url,
      headers: { authorization: 'nope' },
      auth: { type: 'bearer', token: 't' },
    })
    const listItems = buildSource(SPEC).operations[0]
    if (listItems === undefined) throw new Error('no operation')
    const { body } = await new OpenAPIClient(config).send(listItems, requestOf(listItems, {}))
    const seen = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>
    expect(seen.headers).toEqual({ authorization: 'Bearer t' })
  })

  it('refuses a redirect on a spec fetch that carries headers', async () => {
    const fake = await served()
    const config = parseOpenAPIConfig({
      spec: `${fake.url}/spec/moved`,
      base_url: fake.url,
      headers: { 'X-Tenant': 't1' },
    })
    const error = await new OpenAPIClient(config).fetchSpec().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OpenAPIHTTPError)
    expect((error as OpenAPIHTTPError).status).toBe(302)
    expect((error as OpenAPIHTTPError).message).toBe('HTTP 302: redirect not followed')
  })

  it('does not replay an OAuth call after a transport failure with status 401', async () => {
    const client = new OpenAPIClient(
      parseOpenAPIConfig({
        spec: 'https://example.org/openapi.json',
        base_url: 'https://example.org',
        oauth: { client_id: 'c', client_secret: 's' },
      }),
    )
    if (client.grant === null) throw new Error('missing grant')
    const failure = new ApiError('transport failed', 401)
    const token = vi.spyOn(client.grant, 'getToken').mockResolvedValue('token')
    const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(failure)
    try {
      await expect(client.follow('https://example.org/items')).rejects.toBe(failure)
      expect(send).toHaveBeenCalledTimes(1)
      expect(token).toHaveBeenCalledTimes(1)
    } finally {
      send.mockRestore()
      token.mockRestore()
    }
  })

  it('preserves explicit null and nested JSON values in a structured call', async () => {
    const schema = {
      type: 'object',
      required: ['help'],
      properties: {
        help: { type: ['string', 'null'] },
        values: { type: 'array' },
      },
    }
    const op = {
      description: 'Edit a record.',
      requestBody: { required: true, content: { 'application/json': { schema } } },
    }
    const source = buildSource({ openapi: '3.1.0', paths: { '/items': { patch: op } } })
    const operation = source.operations[0]
    if (operation === undefined) throw new Error('missing operation')
    const inputs = { help: null, values: [false, 0, { name: '$(echo x)' }] }
    const fake = await served()
    const client = new OpenAPIClient(parseOpenAPIConfig({ spec: fake.specUrl, base_url: fake.url }))
    const text = await client.execute(operation, inputs)
    expect(fake.requests).toHaveLength(1)
    expect(JSON.parse((JSON.parse(text as string) as { body: string }).body)).toEqual(inputs)
  })

  it('traces calls and pages without spec discovery or payloads', async () => {
    const fake = await served()
    const client = new OpenAPIClient(
      parseOpenAPIConfig({
        spec: fake.specUrl,
        base_url: fake.url,
        auth: { type: 'bearer', token: 'private-token' },
      }),
    )
    const ops = new Map(buildSource(SPEC).operations.map((op) => [op.name, op]))
    const list = ops.get('list-items')
    const replace = ops.get('replace-item')
    if (!list || !replace) throw new Error('missing operation')
    const span = { setStatus: vi.fn(), setAttribute: vi.fn(), end: vi.fn() }
    const startSpan = vi.fn(() => span)
    const stub = vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan } as unknown as Tracer)
    try {
      await client.fetchSpec()
      await expect(client.execute(list, { invalid: 1 })).rejects.toThrow(OpenAPIRequestError)
      await client.follow(`${fake.url}/items?private-query=1`)
      await expect(client.execute(replace, { id__path: 'missing' })).rejects.toThrow(
        OpenAPIRequestError,
      )
      expect(startSpan.mock.calls).toEqual(
        ['GET', 'PUT'].map((method) => [
          'api.request',
          { attributes: { 'mirage.api.kind': 'openapi', 'http.request.method': method } },
        ]),
      )
      expect(span.setAttribute.mock.calls).toEqual([
        ['http.response.status_code', 200],
        ['http.response.status_code', 404],
        ['mirage.operation.failed', true],
      ])
      expect(span.setStatus).toHaveBeenCalledExactlyOnceWith({ code: SpanStatusCode.ERROR })
      expect(span.end).toHaveBeenCalledTimes(2)
    } finally {
      stub.mockRestore()
    }
  })

  it.each([
    ['missing', 'HTTP 404: {"error":"no such item"}'],
    ['gone', 'HTTP 404'],
    ['down', 'HTTP 502'],
    ['moved', 'HTTP 302: redirect not followed'],
  ])('answers a structured call with what the service said (%s)', async (id, message) => {
    const replace = buildSource(SPEC).operations.find((op) => op.name === 'replace-item')
    if (replace === undefined) throw new Error('missing operation')
    const fake = await served()
    const client = new OpenAPIClient(parseOpenAPIConfig({ spec: fake.specUrl, base_url: fake.url }))
    await expect(client.execute(replace, { id__path: id })).rejects.toEqual(
      new OpenAPIRequestError(message),
    )
  })

  it.each([
    [{ type: 'bearer', token: 'sk-live-1' }, '"authorization":"***"'],
    [{ type: 'basic', username: 'ada', token: 'sk-live-1' }, '"authorization":"***"'],
    [{ type: 'header', name: 'X-Trace', token: 'sk-live-1' }, '"x-trace":"***"'],
  ])('masks the credentials a refusal quotes (%j)', async (auth, quoted) => {
    const replace = buildSource(SPEC).operations.find((op) => op.name === 'replace-item')
    if (replace === undefined) throw new Error('missing operation')
    const fake = await served()
    const client = new OpenAPIClient(
      parseOpenAPIConfig({
        spec: fake.specUrl,
        base_url: fake.url,
        auth,
        headers: { 'X-Api-Key': 'configured-key', 'X-Tenant': 'eu' },
      }),
    )
    const error = await client.execute(replace, { id__path: 'refused' }).catch((e: unknown) => e)
    const { message } = error as Error
    expect(message).toMatch(/^HTTP 422 \(Retry-After: 30\): \{"error":"name taken"/)
    expect(message).toContain(quoted)
    expect(message).toContain('"x-api-key":"***"')
    expect(message).toContain('"x-tenant":"eu"')
    expect(message).not.toMatch(/sk-live-1|configured-key|YWRhOnNrLWxpdmUtMQ/)
  })

  it('quotes a refusal up to the limit in a structured call, and whole on the command line', () => {
    const error = new OpenAPIHTTPError(400, '\u{1F600}'.repeat(ERROR_CHARS + 1))
    expect(error.brief).toBe(`HTTP 400: ${'\u{1F600}'.repeat(ERROR_CHARS)}…`)
    expect(error.message).toBe(`HTTP 400: ${'\u{1F600}'.repeat(ERROR_CHARS + 1)}`)
  })

  it.each([
    ['picture', 'image/png', PICTURE],
    ['octets', 'application/octet-stream', new Uint8Array([0, 1])],
    ['binary', 'application/octet-stream', BINARY],
  ])('answers a structured call with the file the service sent (%s)', async (id, media, data) => {
    const replace = buildSource(SPEC).operations.find((op) => op.name === 'replace-item')
    if (replace === undefined) throw new Error('missing operation')
    const fake = await served()
    const client = new OpenAPIClient(
      parseOpenAPIConfig({
        spec: fake.specUrl,
        base_url: `${fake.url}/`,
        auth: { type: 'query', name: 'key', token: 'sk-live-1' },
      }),
    )
    expect(await client.execute(replace, { id__path: id })).toEqual({
      url: `${fake.url}/items/${id}`,
      mediaType: media,
      data,
    })
  })

  it('reads text whatever its type says', async () => {
    const replace = buildSource(SPEC).operations.find((op) => op.name === 'replace-item')
    if (replace === undefined) throw new Error('missing operation')
    const fake = await served()
    const client = new OpenAPIClient(parseOpenAPIConfig({ spec: fake.specUrl, base_url: fake.url }))
    expect(await client.execute(replace, { id__path: 'latin1' })).toBe('caf\ufffd')
    const untyped = (await client.execute(replace, { id__path: 'x' })) as string
    expect((JSON.parse(untyped) as { path: string }).path).toBe('/items/x')
  })

  it('refuses unknown arguments and files before structured I/O', async () => {
    const ops = new Map(buildSource(SPEC).operations.map((op) => [op.name, op]))
    const list = ops.get('list-items')
    const upload = ops.get('upload')
    const blob = ops.get('put-blob')
    if (!list || !upload || !blob) throw new Error('missing operation')
    const fake = await served()
    const client = new OpenAPIClient(parseOpenAPIConfig({ spec: fake.specUrl, base_url: fake.url }))
    await expect(client.execute(list, { page: 1 })).rejects.toEqual(
      new OpenAPIRequestError("unknown argument 'page'"),
    )
    await expect(client.execute(upload, { file: '/data/item' })).rejects.toThrow('require the CLI')
    await expect(client.execute(blob, { body: '/data/item' })).rejects.toThrow('require the CLI')
    expect(fake.requests).toEqual([])
  })

  it('strips one newline and propagates cancellation during a structured call', async () => {
    const operation = buildSource(SPEC).operations[0]
    if (operation === undefined) throw new Error('missing operation')
    const client = new OpenAPIClient(
      parseOpenAPIConfig({ spec: 'spec.yaml', base_url: 'https://example.org' }),
    )
    const abort = new AbortController()
    const failure = new Error('stopped')
    const send = vi.spyOn(client, 'send')
    send.mockResolvedValueOnce({ body: new TextEncoder().encode('hello\n\n'), headers: {} })
    send.mockImplementationOnce((_op, _request, signal) => {
      abort.abort(failure)
      signal?.throwIfAborted()
      throw new Error('signal missing')
    })
    expect(await client.execute(operation, {})).toBe('hello\n')
    await expect(client.execute(operation, {}, abort.signal)).rejects.toBe(failure)
  })
})
