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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { SPEC, servedOpenapi, type FakeAPI } from '../../tests/fixtures/openapi_server.ts'
import { ApiError } from '../core/api/errors.ts'
import { parseOpenAPIConfig } from '../core/openapi/config.ts'
import { requestOf } from '../core/openapi/request.ts'
import { buildSource } from '../core/openapi/spec.ts'
import { OpenAPIHTTPError } from '../core/openapi/errors.ts'
import { OpenAPIAccessor } from './openapi.ts'

const opened: FakeAPI[] = []

afterEach(async () => {
  for (const fake of opened.splice(0)) await fake.close()
})

async function served(): Promise<FakeAPI> {
  const fake = await servedOpenapi()
  opened.push(fake)
  return fake
}

describe('OpenAPIAccessor', () => {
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
    const accessor = new OpenAPIAccessor(config)
    const { body } = await accessor.send(listItems, requestOf(listItems, {}))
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
    const accessor = new OpenAPIAccessor(
      parseOpenAPIConfig({ spec: fake.specUrl, base_url: fake.url }),
    )
    const { body } = await accessor.send(op, requestOf(op, { csv: ['a,b', 'c'], q: 'a b' }))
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
    const accessor = new OpenAPIAccessor(
      parseOpenAPIConfig({
        spec: fake.specUrl,
        base_url: fake.url,
        auth: { type: 'query', name: 'key', token: 't' },
      }),
    )
    const { body } = await accessor.send(op, requestOf(op, { key: 'mine', Key: 'other' }))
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
    const accessor = new OpenAPIAccessor(
      parseOpenAPIConfig({ spec: fake.specUrl, base_url: fake.url }),
    )
    const { body } = await accessor.send(op, requestOf(op, args))
    const seen = JSON.parse(new TextDecoder().decode(body)) as {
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
    const accessor = new OpenAPIAccessor(
      parseOpenAPIConfig({ spec: fake.specUrl, base_url: fake.url }),
    )
    const { body } = await accessor.send(op, requestOf(op, { data: 'x y' }))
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
    const accessor = new OpenAPIAccessor(config)
    const text = await accessor.fetchSpec()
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
    const accessor = new OpenAPIAccessor(
      parseOpenAPIConfig({
        spec: 'https://api.example.com/o.json',
        base_url: 'https://api.example.com',
        auth: { type: 'bearer', token: 't' },
      }),
    )
    await expect(accessor.send(op, requestOf(op, {}))).rejects.toThrow(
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
    const accessor = new OpenAPIAccessor(config)
    await accessor.fetchSpec()
    const { body } = await accessor.send(listItems, requestOf(listItems, {}))
    const seen = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>
    expect(seen.headers).toEqual({ authorization: 'Bearer t', 'x-tenant': 't1' })
    expect([fake.specAuth, fake.specTenant]).toEqual([['nope'], ['t1']])
  })

  it('sends no headers to a spec on another origin', async () => {
    const fake = await served()
    const config = parseOpenAPIConfig({
      spec: fake.specUrl,
      base_url: fake.url.replace('127.0.0.1', 'localhost'),
      headers: { 'X-Tenant': 't1' },
    })
    await new OpenAPIAccessor(config).fetchSpec()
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
    const { body } = await new OpenAPIAccessor(config).send(listItems, requestOf(listItems, {}))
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
    const error = await new OpenAPIAccessor(config).fetchSpec().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(OpenAPIHTTPError)
    expect((error as OpenAPIHTTPError).status).toBe(302)
    expect((error as OpenAPIHTTPError).message).toBe('HTTP 302: redirect not followed')
  })

  it('does not replay an OAuth call after a transport failure with status 401', async () => {
    const accessor = new OpenAPIAccessor(
      parseOpenAPIConfig({
        spec: 'https://example.org/openapi.json',
        base_url: 'https://example.org',
        oauth: { client_id: 'c', client_secret: 's' },
      }),
    )
    if (accessor.grant === null) throw new Error('missing grant')
    const failure = new ApiError('transport failed', 401)
    const token = vi.spyOn(accessor.grant, 'getToken').mockResolvedValue('token')
    const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(failure)
    try {
      await expect(accessor.follow('https://example.org/items')).rejects.toBe(failure)
      expect(send).toHaveBeenCalledTimes(1)
      expect(token).toHaveBeenCalledTimes(1)
    } finally {
      send.mockRestore()
      token.mockRestore()
    }
  })
})
