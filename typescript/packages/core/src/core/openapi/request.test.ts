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

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { requestOf } from './request.ts'
import { buildSource } from './spec.ts'
import type { OpenAPIOperation } from './types.ts'

type Doc = Record<string, unknown>

const ITEMS = readFileSync(
  new URL('../../../../../../integ/fixtures/cli/openapi.json', import.meta.url),
  'utf8',
)

function operation(name: string): OpenAPIOperation {
  const found = buildSource(JSON.parse(ITEMS) as Doc).operations.find((op) => op.name === name)
  if (found === undefined) throw new Error(name)
  return found
}

describe('requestOf', () => {
  it('sends query and header values where their params live', () => {
    const request = requestOf(operation('list-items'), { limit: 5, 'X-Trace': 't1' })
    expect(request.path).toBe('/items')
    expect(request.query).toEqual([['limit', '5']])
    expect(request.headers).toEqual({ 'X-Trace': 't1' })
    expect([request.jsonBody, request.form]).toEqual([null, null])
  })

  it('encodes a path value whole and builds the body from body keys', () => {
    const request = requestOf(operation('replace-item'), { id__path: 'a/../b', id: 'x', name: 'n' })
    expect(request.path).toBe('/items/a%2F..%2Fb')
    expect(request.form).toEqual([
      ['id', 'x'],
      ['name', 'n'],
    ])
  })

  it('encodes every reserved character of a path value alike', () => {
    expect(requestOf(operation('replace-item'), { id__path: "it's (1)!*~" }).path).toBe(
      '/items/it%27s%20%281%29%21%2A~',
    )
  })

  it('sends a whole body as given', () => {
    const request = requestOf(operation('post-items-id-tags'), { id: 'i1', body: ['a', 'b'] })
    expect([request.path, request.jsonBody]).toEqual(['/items/i1/tags', ['a', 'b']])
  })

  it('repeats lists, reads bools as JSON and leaves null out', () => {
    const request = requestOf(operation('list-items'), { limit: [1, 2], 'X-Trace': true })
    expect(request.query).toEqual([
      ['limit', '1'],
      ['limit', '2'],
    ])
    expect(request.headers).toEqual({ 'X-Trace': 'true' })
    expect(requestOf(operation('list-items'), { limit: null }).query).toEqual([])
  })

  it('spells a number as JavaScript does', () => {
    const request = requestOf(operation('list-items'), { limit: [2.0, 1e-7, 1.5] })
    expect(request.query.map(([, value]) => value)).toEqual(['2', '1e-7', '1.5'])
  })

  it.each([
    [{ nope: 1 }, "unknown argument 'nope'"],
    [{}, "missing 'id__path'"],
  ])('refuses %j', (args, reason) => {
    expect(() => requestOf(operation('replace-item'), args)).toThrow(new Error(reason))
  })

  it.each(['..', '.', ''])('refuses a path value %j that names no segment', (value) => {
    expect(() => requestOf(operation('replace-item'), { id__path: value })).toThrow(
      new Error(`'id__path' cannot be '${value}'`),
    )
  })

  it.each([['a\nb'], ['a\rb'], ['a\u0000b'], [['ok', 'a\nb']]])(
    'refuses a header value %j holding a line break or NUL',
    (value) => {
      expect(() => requestOf(operation('list-items'), { 'X-Trace': value })).toThrow(
        new Error("'X-Trace' cannot hold a line break or NUL"),
      )
    },
  )

  it.each(['', ' a ', 'a\tb'])('sends any other header value %j as it is', (value) => {
    expect(requestOf(operation('list-items'), { 'X-Trace': value }).headers).toEqual({
      'X-Trace': value,
    })
  })

  const required = {
    openapi: '3.0.0',
    paths: {
      '/r/{id}': {
        parameters: [{ name: 'id', in: 'path', required: true }],
        post: {
          description: 's',
          parameters: [
            { name: 'q', in: 'query', required: true },
            { name: 'X-H', in: 'header', required: true },
            { name: 'opt', in: 'query' },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', required: ['name'], properties: { name: {}, note: {} } },
              },
            },
          },
        },
        put: {
          description: 's',
          requestBody: {
            content: {
              'application/json': {
                schema: { type: 'object', required: ['name'], properties: { name: {} } },
              },
            },
          },
        },
      },
    },
  }
  const requiredOp = (name: string): OpenAPIOperation => {
    const op = buildSource(required).operations.find((candidate) => candidate.name === name)
    if (op === undefined) throw new Error(`no operation ${name}`)
    return op
  }
  const given = { id: '1', q: 'x', 'X-H': 'h', name: 'n' }
  const without = (key: string): Record<string, string> =>
    Object.fromEntries(Object.entries(given).filter(([k]) => k !== key))

  it.each([
    [without('q'), 'q'],
    [without('X-H'), 'X-H'],
    [without('name'), 'name'],
    [{ ...given, q: null }, 'q'],
    [{ ...given, 'X-H': null }, 'X-H'],
    [{ ...given, id: null }, 'id'],
    [{ ...given, q: null, id: '..' }, 'q'],
  ])('refuses %j: a required key missing, or null outside the body', (args, key) => {
    expect(() => requestOf(requiredOp('post-r-id'), args)).toThrow(new Error(`missing '${key}'`))
  })

  const defaulted = (schema: Record<string, unknown>) => {
    const doc = {
      openapi: '3.1.0',
      info: { title: 'd', version: '1' },
      paths: {
        '/prompts': {
          get: {
            operationId: 'listPrompts',
            description: 'List prompts.',
            parameters: [{ name: 'limit', in: 'query', required: true, schema }],
          },
        },
      },
    }
    const op = buildSource(doc).operations.find((o) => o.name === 'list-prompts')
    if (op === undefined) throw new Error('list-prompts')
    return op
  }

  it('sends a required key with a default as that default when left out', () => {
    const op = defaulted({ type: 'integer', default: 50 })
    expect(requestOf(op, {}).query).toEqual([['limit', '50']])
    expect(requestOf(op, { limit: 5 }).query).toEqual([['limit', '5']])
  })

  it('still misses a required query key whose default is null', () => {
    const op = defaulted({ type: ['integer', 'null'], default: null })
    for (const given of [{}, { limit: null }])
      expect(() => requestOf(op, given)).toThrow(new Error("missing 'limit'"))
  })

  it('checks unknown keys before required ones', () => {
    expect(() => requestOf(requiredOp('post-r-id'), { nope: 1 })).toThrow(
      new Error("unknown argument 'nope'"),
    )
  })

  it('counts a null body property as given and sends it', () => {
    expect(requestOf(requiredOp('post-r-id'), { ...given, name: null }).jsonBody).toEqual({
      name: null,
    })
  })

  it('counts a null form field as missing, since a form leaves it out', () => {
    const op = buildSource({
      openapi: '3.0.0',
      paths: {
        '/f': {
          post: {
            description: 's',
            requestBody: {
              required: true,
              content: {
                'application/x-www-form-urlencoded': {
                  schema: { type: 'object', required: ['a'], properties: { a: {} } },
                },
              },
            },
          },
        },
      },
    }).operations[0]
    if (op === undefined) throw new Error('no operation')
    expect(() => requestOf(op, { a: null })).toThrow(new Error("missing 'a'"))
  })

  it('does not require a property of an optional body, and sends it empty', () => {
    const request = requestOf(requiredOp('put-r-id'), { id: '1' })
    expect([request.jsonBody, request.hasBody]).toEqual([{}, true])
  })

  it('writes each param in its style', () => {
    const styled = {
      openapi: '3.0.0',
      paths: {
        '/r/{ids}/{pair}': {
          get: {
            description: 's',
            parameters: [
              { name: 'ids', in: 'path', required: true },
              { name: 'pair', in: 'path', required: true },
              { name: 'tags', in: 'query' },
              { name: 'filter', in: 'query' },
              { name: 'symbols', in: 'query', explode: false },
              { name: 'created', in: 'query', style: 'deepObject' },
              { name: 'pipes', in: 'query', style: 'pipeDelimited', explode: false },
              { name: 'X-Ids', in: 'header' },
            ],
          },
        },
      },
    }
    const op = buildSource(styled).operations[0]
    if (op === undefined) throw new Error('no operation')
    const request = requestOf(op, {
      ids: [1, 2],
      pair: { k: 'v' },
      tags: ['a', 'b'],
      filter: { a: 1, b: 'x' },
      symbols: ['USD', 'GBP'],
      created: { gt: 5, lt: 9 },
      pipes: ['x', 'y'],
      'X-Ids': ['p', 'q'],
    })
    expect(request.path).toBe('/r/1%2C2/k%2Cv')
    expect(request.query).toEqual([
      ['tags', 'a'],
      ['tags', 'b'],
      ['a', '1'],
      ['b', 'x'],
      ['symbols', 'USD,GBP'],
      ['created%5Bgt%5D', '5'],
      ['created%5Blt%5D', '9'],
      ['pipes', 'x%7Cy'],
    ])
    expect(request.headers).toEqual({ 'X-Ids': 'p,q' })
  })

  const queried = {
    openapi: '3.0.0',
    paths: {
      '/q': {
        get: {
          description: 's',
          parameters: [
            { name: 'v', in: 'query' },
            { name: 'csv', in: 'query', explode: false },
            { name: 'sp', in: 'query', style: 'spaceDelimited', explode: false },
            { name: 'pp', in: 'query', style: 'pipeDelimited', explode: false },
            { name: 'deep', in: 'query', style: 'deepObject' },
            { name: 'obj', in: 'query', explode: false },
          ],
        },
      },
    },
  }
  const ascii = Array.from({ length: 0x7f - 0x20 }, (_, i) => String.fromCharCode(0x20 + i)).join(
    '',
  )

  it.each([
    [
      { v: ascii },
      [
        [
          'v',
          '%20%21%22%23%24%25%26%27%28%29%2A%2B%2C-' +
            '.%2F0123456789%3A%3B%3C%3D%3E%3F%40ABCDE' +
            'FGHIJKLMNOPQRSTUVWXYZ%5B%5C%5D%5E_%60abcdefghij' +
            'klmnopqrstuvwxyz%7B%7C%7D~',
        ],
      ],
    ],
    [{ csv: ['a,b', 'c'] }, [['csv', 'a%2Cb,c']]],
    [
      { v: ['a,b', 'c'] },
      [
        ['v', 'a%2Cb'],
        ['v', 'c'],
      ],
    ],
    [{ sp: ['a b', 'c'] }, [['sp', 'a%20b%20c']]],
    [{ pp: ['a|b', 'c'] }, [['pp', 'a%7Cb%7Cc']]],
    [{ deep: { a: 'x y' } }, [['deep%5Ba%5D', 'x%20y']]],
    [
      { deep: ['a b', 'c'] },
      [
        ['deep%5B0%5D', 'a%20b'],
        ['deep%5B1%5D', 'c'],
      ],
    ],
    [{ v: '\u00e9' }, [['v', '%C3%A9']]],
    [{ obj: { k: 'a,b' } }, [['obj', 'k,a%2Cb']]],
  ])('encodes a query item by item, then joins: %j', (args, query) => {
    const op = buildSource(queried).operations[0]
    if (op === undefined) throw new Error('no operation')
    expect(requestOf(op, args).query).toEqual(query)
  })

  it('sends no body for an empty form', () => {
    expect(requestOf(operation('replace-item'), { id__path: 'a' }).form).toBeNull()
  })

  it('writes form fields in their encoding and keeps an explicit null in JSON', () => {
    const formed = {
      openapi: '3.0.0',
      paths: {
        '/f': {
          post: {
            description: 's',
            requestBody: {
              content: {
                'application/x-www-form-urlencoded': {
                  schema: {
                    type: 'object',
                    properties: { tags: {}, meta: {}, lines: {}, spread: {}, csv: {} },
                  },
                  encoding: {
                    meta: { style: 'deepObject', explode: true },
                    lines: { style: 'deepObject', explode: true },
                    csv: { style: 'form', explode: false },
                  },
                },
              },
            },
          },
          patch: {
            description: 's',
            requestBody: {
              content: {
                'application/json': {
                  schema: { type: 'object', properties: { name: {}, note: {} } },
                },
              },
            },
          },
        },
      },
    }
    const [post, patch] = buildSource(formed).operations
    if (post === undefined || patch === undefined) throw new Error('no operations')
    expect(
      requestOf(post, {
        tags: ['a b', 'c'],
        meta: { plan: 'pro' },
        lines: [{ price: 'p_1', quantity: 2 }],
        spread: { k: 'v' },
        csv: ['a,b', 'c'],
      }).form,
    ).toEqual([
      ['tags', 'a%20b'],
      ['tags', 'c'],
      ['meta%5Bplan%5D', 'pro'],
      ['lines%5B0%5D%5Bprice%5D', 'p_1'],
      ['lines%5B0%5D%5Bquantity%5D', '2'],
      ['k', 'v'],
      ['csv', 'a%2Cb,c'],
    ])
    expect(requestOf(patch, { name: null }).jsonBody).toEqual({ name: null })
  })
})

describe('keys an object inherits', () => {
  const doc: Doc = {
    openapi: '3.0.3',
    paths: {
      '/x': {
        post: {
          description: 's',
          parameters: [{ name: 'toString', in: 'query', schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: JSON.parse(
                    '{"constructor": {"type": "string"}, "__proto__": {"type": "integer"}}',
                  ) as Doc,
                },
              },
            },
          },
        },
      },
    },
  }

  it('are names like any other', () => {
    const op = buildSource(doc).operations[0]
    if (op === undefined) throw new Error('no operation')
    expect(Object.keys(op.inputSchema.properties as Doc)).toEqual([
      'toString',
      'constructor',
      '__proto__',
    ])
    const left = requestOf(op, {})
    expect([left.query, JSON.stringify(left.jsonBody)]).toEqual([[], '{}'])
    const given = requestOf(op, JSON.parse('{"__proto__": 1}') as Record<string, never>)
    expect(JSON.stringify(given.jsonBody)).toBe('{"__proto__":1}')
  })
})

function one(paths: Doc): OpenAPIOperation {
  const found = buildSource({ openapi: '3.1.0', paths }).operations[0]
  if (found === undefined) throw new Error('no operation')
  return found
}

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

/** An operation that takes a body of one media type. */
function raw(media: string, required: boolean, schema?: Doc): OpenAPIOperation {
  const content = { [media]: schema === undefined ? {} : { schema } }
  const requestBody = { content, required, description: 'What to store.' }
  return one({ '/blob': { put: { summary: 's', requestBody } } })
}

describe('requestOf beyond JSON and forms', () => {
  it('makes an undeclared path placeholder a required string', () => {
    const op = one({ '/repos/{owner}/{repo}': { get: { summary: 's' } } })
    expect(op.inputSchema.required).toEqual(['owner', 'repo'])
    expect((op.inputSchema.properties as Doc).owner).toMatchObject({ type: 'string' })
    expect(requestOf(op, { owner: 'a b', repo: 'r' }).path).toBe('/repos/a%20b/r')
  })

  it('puts cookie params in one Cookie header, each value encoded', () => {
    const op = one({
      '/x': {
        get: {
          summary: 's',
          parameters: [
            { name: 'session', in: 'cookie', schema: {} },
            { name: 'ids', in: 'cookie', schema: { type: 'array' } },
          ],
        },
      },
    })
    expect(requestOf(op, { session: 'a;b c', ids: ['1', '2'] }).headers).toEqual({
      Cookie: 'session=a%3Bb%20c; ids=1; ids=2',
    })
  })

  it.each([
    [true, 'ids=1; ids=2; r=100; g=2%2C0'],
    [false, 'ids=1,2; rgb=r,100,g,2%2C0'],
  ])('writes a cookie list or object as its explode (%s) says', (explode, cookie) => {
    const op = one({
      '/x': {
        get: {
          summary: 's',
          parameters: [
            { name: 'ids', in: 'cookie', explode, schema: { type: 'array' } },
            { name: 'rgb', in: 'cookie', explode, schema: { type: 'object' } },
          ],
        },
      },
    })
    expect(requestOf(op, { ids: ['1', '2'], rgb: { r: 100, g: '2,0' } }).headers).toEqual({
      Cookie: cookie,
    })
  })

  it('sends a param written as JSON content as JSON text', () => {
    const content = { 'application/json': { schema: { type: 'object' } } }
    const op = one({
      '/x/{f}': {
        get: {
          summary: 's',
          parameters: [
            { name: 'q', in: 'query', content },
            { name: 'f', in: 'path', content },
            { name: 'H', in: 'header', content },
          ],
        },
      },
    })
    expect((op.inputSchema.properties as Doc).q).toEqual({ type: 'object' })
    const request = requestOf(op, { q: { a: 1 }, f: { b: 'c' }, H: [1] })
    expect(request.query).toEqual([['q', '%7B%22a%22%3A1%7D']])
    expect(request.path).toBe('/x/%7B%22b%22%3A%22c%22%7D')
    expect(request.headers).toEqual({ H: '[1]' })
  })

  it('takes a string for a param written as text content', () => {
    const op = one({
      '/x': {
        get: {
          summary: 's',
          parameters: [{ name: 'q', in: 'query', content: { 'text/plain': { schema: {} } } }],
        },
      },
    })
    expect((op.inputSchema.properties as Doc).q).toEqual({ type: 'string' })
    expect(requestOf(op, { q: 'a b' }).query).toEqual([['q', 'a%20b']])
  })

  it('sends a multipart body as parts: files, then fields', () => {
    const op = one({
      '/upload': {
        post: {
          summary: 's',
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['file'],
                  properties: {
                    file: { type: 'string', format: 'binary' },
                    images: {
                      type: 'array',
                      items: { type: 'string', contentMediaType: 'image/png' },
                    },
                    scans: {
                      type: ['array', 'null'],
                      items: { type: 'string', contentMediaType: 'image/jpeg' },
                    },
                    title: { type: 'string' },
                    tags: { type: 'array', items: { type: 'string' } },
                    meta: { type: 'object' },
                  },
                },
              },
            },
          },
        },
      },
    })
    expect(Object.fromEntries(op.bindings.map((b) => [b.key, b.style]))).toEqual({
      file: 'file',
      images: 'file',
      scans: 'file',
      title: null,
      tags: null,
      meta: null,
    })
    const request = requestOf(
      op,
      { file: '/a.txt', title: 'T', tags: ['x', 'y'], meta: { k: 1 } },
      {
        file: [['a.txt', bytes('A')]],
        images: [['p.png', bytes('P')]],
        scans: [['s.jpg', bytes('S')]],
      },
    )
    expect(
      (request.parts ?? []).map((p) => [
        p.name,
        new TextDecoder().decode(p.data),
        p.filename,
        p.contentType,
      ]),
    ).toEqual([
      ['file', 'A', 'a.txt', 'application/octet-stream'],
      ['images', 'P', 'p.png', 'image/png'],
      ['scans', 'S', 's.jpg', 'image/jpeg'],
      ['title', 'T', null, null],
      ['tags', 'x', null, null],
      ['tags', 'y', null, null],
      ['meta', '{"k":1}', null, 'application/json'],
    ])
    expect([request.jsonBody, request.form, request.raw]).toEqual([null, null, null])
  })

  it('sends a multipart field in the style its encoding names, as a form would', () => {
    const properties = {
      file: { type: 'string', format: 'binary' },
      expand: { type: 'array', items: { type: 'string' } },
      link: { type: 'object' },
      csv: { type: 'array' },
      piped: { type: 'array' },
      each: { type: 'array' },
    }
    const encoding = {
      file: { style: 'form', contentType: 'image/png' },
      expand: { style: 'deepObject', explode: true },
      link: { style: 'deepObject', explode: true, contentType: 'application/json' },
      csv: { explode: false },
      piped: { style: 'pipeDelimited', explode: false },
      each: { explode: true },
    }
    const content = { 'multipart/form-data': { schema: { type: 'object', properties }, encoding } }
    const op = one({ '/files': { post: { summary: 's', requestBody: { content } } } })
    const args = {
      file: '/a.png',
      expand: ['a b', 'c'],
      link: { create: true },
      csv: ['x', 'y'],
      piped: ['x', 'y'],
      each: ['x', 'y'],
    }
    const { parts } = requestOf(op, args, { file: [['a.png', bytes('P')]] })
    expect(
      parts?.map(({ name, data, contentType }) => [
        name,
        new TextDecoder().decode(data),
        contentType,
      ]),
    ).toEqual([
      ['file', 'P', 'image/png'],
      ['expand[0]', 'a b', null],
      ['expand[1]', 'c', null],
      ['link[create]', 'true', null],
      ['csv', 'x,y', null],
      ['piped', 'x|y', null],
      ['each', 'x', null],
      ['each', 'y', null],
    ])
  })

  const whole = { key: 'body', location: 'body_whole', name: 'body', explode: false }

  it.each([
    ['image/*', 'application/octet-stream'],
    ['application/pdf', 'application/pdf'],
  ])('takes a file for a %s body, or standard input', (media, sent) => {
    const op = raw(media, false, { type: 'string', format: 'binary' })
    expect([op.body, op.bindings]).toEqual([media, [{ ...whole, style: 'file' }]])
    expect(op.inputSchema).toEqual({
      type: 'object',
      properties: {
        body: {
          type: 'string',
          description: `What to store. Sent as ${sent}. (a workspace file)`,
        },
      },
    })
    const files = { body: [['a.png', bytes('PNG')] as const] }
    expect(requestOf(op, { body: '/a.png' }, files).raw).toEqual(bytes('PNG'))
    expect(requestOf(op, {}, {}, bytes('PNG')).raw).toEqual(bytes('PNG'))
    expect(requestOf(op, {}).raw).toBeNull()
  })

  it.each([
    'text/csv',
    'application/xml',
    'application/rss+xml; charset=utf-8',
    'application/yaml',
  ])('takes the text of a %s body', (media) => {
    const op = raw(media, true, { type: 'object', properties: { a: {} } })
    expect([op.body, op.bindings]).toEqual([media, [{ ...whole, style: null }]])
    expect(op.inputSchema.properties).toEqual({
      body: { type: 'string', description: `What to store. Sent as ${media}.` },
    })
    expect(requestOf(op, { body: 'é,1' }).raw).toEqual(bytes('é,1'))
    expect(requestOf(op, {}, {}, bytes('a,1')).raw).toEqual(bytes('a,1'))
    expect(() => requestOf(op, {})).toThrow("missing 'body'")
    expect(() => requestOf(op, { body: null })).toThrow("missing 'body'")
  })

  it('prefers JSON over multipart and multipart over raw', () => {
    const content: Doc = {
      'text/plain': {},
      'multipart/form-data': { schema: { type: 'object', properties: { a: {} } } },
      'application/json': { schema: { type: 'object' } },
    }
    const paths = { '/x': { post: { summary: 's', requestBody: { content } } } }
    expect(one(paths).body).toBe('application/json')
    delete content['application/json']
    expect(one(paths).body).toBe('multipart/form-data')
    delete content['multipart/form-data']
    expect(one(paths).body).toBe('text/plain')
  })
})
