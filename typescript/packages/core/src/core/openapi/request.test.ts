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

import { describe, expect, it } from 'vitest'
import { requestOf } from './request.ts'
import { buildSource } from './spec.ts'
import type { OpenAPIOperation } from './types.ts'

type Doc = Record<string, unknown>

// Mirrors python's ITEMS in tests/core/openapi/conftest.py.
const ITEMS: Doc = {
  openapi: '3.0.3',
  info: {
    title: 'Items',
    version: '1',
  },
  paths: {
    '/items': {
      get: {
        operationId: 'listItems',
        description: 'List the items.',
        tags: ['items'],
        parameters: [
          {
            name: 'limit',
            in: 'query',
            description: 'How many.',
            schema: {
              type: 'integer',
            },
          },
          {
            name: 'Accept',
            in: 'header',
            schema: {},
          },
          {
            name: 'X-Trace',
            in: 'header',
            description: 'A trace id.',
            schema: {
              type: 'string',
            },
          },
        ],
      },
      post: {
        operationId: 'createItem',
        summary: 'Create an item.',
        description: 'Stores it.',
        tags: ['items'],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                $ref: '#/components/schemas/Item',
              },
            },
          },
        },
      },
    },
    '/items/{id}': {
      parameters: [
        {
          name: 'id',
          in: 'path',
          required: true,
          schema: {
            type: 'string',
          },
        },
      ],
      put: {
        operationId: 'replaceItem',
        description: 'Replace an item.',
        tags: ['admin'],
        requestBody: {
          content: {
            'application/x-www-form-urlencoded': {
              schema: {
                type: 'object',
                properties: {
                  id: {
                    type: 'string',
                  },
                  name: {
                    type: 'string',
                  },
                },
              },
            },
          },
        },
      },
    },
    '/items/{id}/tags': {
      post: {
        description: 'Tag an item.',
        parameters: [
          {
            name: 'id',
            in: 'path',
            required: true,
            schema: {
              type: 'string',
            },
          },
        ],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'array',
                items: {
                  type: 'string',
                },
              },
            },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Item: {
        type: 'object',
        required: ['name'],
        properties: {
          name: {
            type: 'string',
            description: 'Its name.',
          },
          parent: {
            $ref: '#/components/schemas/Item',
          },
        },
      },
    },
  },
}

function operation(name: string): OpenAPIOperation {
  const found = buildSource(structuredClone(ITEMS)).operations.find((op) => op.name === name)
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
                    properties: { tags: {}, meta: {}, spread: {}, csv: {} },
                  },
                  encoding: {
                    meta: { style: 'deepObject', explode: true },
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
        spread: { k: 'v' },
        csv: ['a,b', 'c'],
      }).form,
    ).toEqual([
      ['tags', 'a%20b'],
      ['tags', 'c'],
      ['meta%5Bplan%5D', 'pro'],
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
