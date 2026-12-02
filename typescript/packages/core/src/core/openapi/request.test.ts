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

  it('sends a JSON body even when empty', () => {
    expect(requestOf(operation('create-item'), {}).jsonBody).toEqual({})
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
      ['created[gt]', '5'],
      ['created[lt]', '9'],
      ['pipes', 'x|y'],
    ])
    expect(request.headers).toEqual({ 'X-Ids': 'p,q' })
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
                  schema: { type: 'object', properties: { tags: {}, meta: {}, spread: {} } },
                  encoding: { meta: { style: 'deepObject', explode: true } },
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
      requestOf(post, { tags: ['a', 'b'], meta: { plan: 'pro' }, spread: { k: 'v' } }).form,
    ).toEqual([
      ['tags', 'a'],
      ['tags', 'b'],
      ['meta[plan]', 'pro'],
      ['k', 'v'],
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
