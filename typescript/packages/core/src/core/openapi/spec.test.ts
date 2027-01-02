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
import { describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { ITEM_BYTES } from '../../io/constants.ts'
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import {
  MAX_INLINE_NODES,
  MAX_OPERATIONS,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_NODES,
  MAX_SPEC_NODES,
  NODE_CHARS,
} from './constants.ts'
import { type OpenAPISelectionError, OpenAPISpecError } from './errors.ts'
import { requestOf } from './request.ts'
import { buildSource, commandName, loadDocument } from './spec.ts'
import type { OpenAPIOperation } from './types.ts'
import { onLog } from '../../test-utils.ts'

type Doc = Record<string, unknown>

const ITEMS = readFileSync(
  new URL('../../../../../../integ/fixtures/cli/openapi.json', import.meta.url),
  'utf8',
)

function items(): Doc {
  return JSON.parse(ITEMS) as Doc
}

function at(doc: Doc, ...keys: string[]): Doc {
  let current = doc
  for (const key of keys) current = current[key] as Doc
  return current
}

function operation(document: Doc, name: string): OpenAPIOperation {
  const found = buildSource(document).operations.find((op) => op.name === name)
  if (found === undefined) throw new Error(name)
  return found
}

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(OpenAPISpecError)
    return (error as Error).message
  }
  throw new Error('not refused')
}

const REFUSED = 'operations that cannot become commands: '

function problems(doc: Doc, tags: readonly string[] | null = null): string {
  const message = refusal(() => buildSource(doc, tags, null, null, 'refuse'))
  expect(message.startsWith(REFUSED)).toBe(true)
  return message.slice(REFUSED.length)
}

describe('buildSource', () => {
  it.each([
    { '200': { $ref: 'https://elsewhere.test/response' } },
    { '200': { $ref: '#/components/responses/missing' } },
    { '200': { content: { 'text/plain': { schema: { type: 'string' } } } } },
    { '200': { content: { 'application/json': { schema: { type: 'object' } } } }, '204': {} },
  ])('keeps a command without an output schema for unsupported responses', (responses) => {
    const doc = items()
    at(doc, 'paths', '/items', 'get').responses = responses
    expect(operation(doc, 'list-items').outputSchema).toBeUndefined()
  })

  it('keeps the command for invalid response array indices', () => {
    const doc = items()
    doc.servers = []
    for (const ref of [
      '#/servers/²',
      `#/servers/${'9'.repeat(5000)}`,
      '#/paths/~1items~1%7Bid%7D/parameters/00/schema',
    ]) {
      const media = { schema: { $ref: ref } }
      at(doc, 'paths', '/items', 'get').responses = {
        '200': { content: { 'application/json': media } },
      }
      expect(operation(doc, 'list-items').outputSchema).toBeUndefined()
    }
  })

  it('makes every operation a command in document order', () => {
    const source = buildSource(items())
    expect(source.title).toBe('Items')
    expect(source.operations.map((op) => op.name)).toEqual([
      'list-items',
      'create-item',
      'replace-item',
      'post-items-id-tags',
    ])
  })

  it('leads with the summary and follows with the description', () => {
    expect(operation(items(), 'create-item').description).toBe('Create an item.\nStores it.')
    expect(operation(items(), 'replace-item').description).toBe('Replace an item.')
  })

  it('flattens params with their descriptions, minus reserved headers', () => {
    const op = operation(items(), 'list-items')
    expect([op.method, op.path, op.body]).toEqual(['GET', '/items', null])
    expect(op.inputSchema).toEqual({
      type: 'object',
      properties: {
        limit: { type: 'integer', description: 'How many.' },
        'X-Trace': { type: 'string', description: 'A trace id.' },
      },
    })
    expect(op.bindings).toEqual([
      { key: 'limit', location: 'query', name: 'limit', style: 'form', explode: true },
      { key: 'X-Trace', location: 'header', name: 'X-Trace', style: 'simple', explode: false },
    ])
  })

  it('converts only OpenAPI 3.0 schema keywords', () => {
    const doc = items()
    const bound = { type: 'number', maximum: 3, exclusiveMaximum: false }
    const field = {
      type: 'object',
      properties: { nullable: { oneOf: [bound] } },
      additionalProperties: { not: bound },
      example: bound,
    }
    at(doc, 'components', 'schemas', 'Item', 'properties').data = field
    at(doc, 'paths', '/items', 'get', 'parameters', '0', 'schema').nullable = true
    const inputs = operation(doc, 'list-items').inputSchema
    expect(at(inputs, 'properties', 'limit').type).toEqual(['integer', 'null'])
    const data = at(operation(doc, 'create-item').inputSchema, 'properties', 'data')
    const inclusive = { type: 'number', maximum: 3 }
    expect(at(data, 'properties', 'nullable').oneOf).toEqual([inclusive])
    expect(data.additionalProperties).toEqual({ not: inclusive })
    expect(data.example).toEqual(bound)
    expect(bound.exclusiveMaximum).toBe(false)
    doc.openapi = '3.1.0'
    expect(at(operation(doc, 'create-item').inputSchema, 'properties', 'data')).toEqual(field)
  })

  it('flattens a body object, a type that contains itself kept under $defs', () => {
    const op = operation(items(), 'create-item')
    expect(op.body).toBe('application/json')
    const properties = {
      name: { type: 'string', description: 'Its name.' },
      parent: { $ref: '#/$defs/Item' },
    }
    const item = { type: 'object', properties, required: ['name'] }
    expect(op.inputSchema).toEqual({ ...item, $defs: { Item: item } })
  })

  it('spells a param a body property shares with its location', () => {
    const op = operation(items(), 'replace-item')
    expect(op.body).toBe('application/x-www-form-urlencoded')
    expect(Object.keys(op.inputSchema.properties as Doc)).toEqual(['id__path', 'id', 'name'])
    expect(op.inputSchema.required).toEqual(['id__path'])
    expect(op.bindings).toEqual([
      { key: 'id__path', location: 'path', name: 'id', style: 'simple', explode: false },
      { key: 'id', location: 'body', name: 'id', style: 'form', explode: true },
      { key: 'name', location: 'body', name: 'name', style: 'form', explode: true },
    ])
  })

  it('keeps a JSON media type as the spec writes it', () => {
    const doc = items()
    const body = at(doc, 'paths', '/items', 'post', 'requestBody')
    body.content = {
      'application/vnd.api+json; charset=utf-8': (body.content as Doc)['application/json'],
    }
    expect(operation(doc, 'create-item').body).toBe('application/vnd.api+json; charset=utf-8')
  })

  it('reads a referenced path item', () => {
    const doc = items()
    at(doc, 'components').pathItems = {
      Health: { get: { operationId: 'getHealth', description: 'Check.' } },
    }
    at(doc, 'paths')['/health'] = { $ref: '#/components/pathItems/Health' }
    const op = operation(doc, 'get-health')
    expect([op.method, op.path]).toEqual(['GET', '/health'])
  })

  it('follows a path item reference chain', () => {
    const doc = items()
    at(doc, 'components').pathItems = {
      Health: { $ref: '#/components/pathItems/Check' },
      Check: { get: { operationId: 'getHealth', description: 'Check.' } },
    }
    at(doc, 'paths')['/health'] = { $ref: '#/components/pathItems/Health' }
    expect(operation(doc, 'get-health').path).toBe('/health')
  })

  it('skips a path whose reference refers back to itself', () => {
    const doc = items()
    at(doc, 'components').pathItems = {
      A: { $ref: '#/components/pathItems/B' },
      B: { $ref: '#/components/pathItems/A' },
    }
    at(doc, 'paths')['/loop'] = { $ref: '#/components/pathItems/A' }
    expect(buildSource(doc).operations).toHaveLength(4)
    expect(problems(doc)).toBe("/loop ($ref '#/components/pathItems/A' refers back to itself)")
  })

  it('puts a non-object body under body', () => {
    const op = operation(items(), 'post-items-id-tags')
    expect((op.inputSchema.properties as Doc).body).toEqual({
      type: 'array',
      items: { type: 'string' },
    })
    expect(op.bindings.at(-1)).toEqual({
      key: 'body',
      location: 'body_whole',
      name: 'body',
      style: null,
      explode: false,
    })
  })

  it('puts a oneOf body under body', () => {
    const doc = items()
    at(doc, 'paths', '/items', 'post', 'requestBody', 'content', 'application/json').schema = {
      oneOf: [{ type: 'string' }, { type: 'integer' }],
    }
    const op = operation(doc, 'create-item')
    expect(op.bindings).toEqual([
      { key: 'body', location: 'body_whole', name: 'body', style: null, explode: false },
    ])
    expect(op.inputSchema.required).toEqual(['body'])
  })

  it('describes a command by its summary alone', () => {
    const doc = items()
    const get = at(doc, 'paths', '/items', 'get')
    delete get.description
    get.summary = 'List them.'
    expect(operation(doc, 'list-items').description).toBe('List them.')
  })

  it('describes an operation the spec does not by its method and path', () => {
    const doc = items()
    delete at(doc, 'paths', '/items', 'get').description
    at(doc, 'paths', '/items/{id}', 'put').description = '  '
    expect(operation(doc, 'list-items').description).toBe('GET /items')
    expect(operation(doc, 'replace-item').description).toBe('PUT /items/{id}')
  })

  it('logs each operation it skips, and why', () => {
    const doc = items()
    at(doc, 'paths', '/items', 'get').servers = [{ url: 'https://other.example' }]
    const debug = vi.fn()
    const stopLog = onLog('mirage.core.openapi.spec', 'debug', debug)
    try {
      expect(buildSource(doc).operations).toHaveLength(3)
    } finally {
      stopLog()
    }
    expect(debug.mock.calls).toEqual([["skipping operation 'list-items': names its own servers"]])
  })

  it('skips an operation the CLI cannot send, in spec order', () => {
    const doc = items()
    at(doc, 'paths', '/items', 'post', 'requestBody').content = {
      'multipart/form-data': { schema: { type: 'object' } },
    }
    const params = at(doc, 'paths', '/items', 'get').parameters as unknown[]
    params.push({ name: 'a session', in: 'cookie', schema: {} })
    // list before create is spec order, not alphabetical.
    expect(problems(doc)).toBe(
      "list-items (cookie parameter 'a session' is not a cookie name), " +
        'create-item (multipart body that is not an object of named fields)',
    )
  })

  it.each([
    [null, ['replaceItem']],
    [null, ['replace-item']],
    [null, ['listItems', 'replaceItem']],
    [['admin'], ['replaceItem']],
  ])('refuses a skipped operation named in operations (tags %j, operations %j)', (tags, ops) => {
    const doc = items()
    const param = (at(doc, 'paths', '/items/{id}').parameters as Doc[])[0]
    if (param === undefined) throw new Error('no parameter')
    param.style = 'matrix'
    expect(refusal(() => buildSource(doc, tags, ops))).toBe(
      "operation 'replace-item' cannot become a command: parameter 'id' in path uses style 'matrix'",
    )
  })

  it('skips an operation reached by tag beside a named one', () => {
    const doc = items()
    const param = (at(doc, 'paths', '/items/{id}').parameters as Doc[])[0]
    if (param === undefined) throw new Error('no parameter')
    param.style = 'matrix'
    const source = buildSource(doc, ['admin'], ['listItems'])
    expect(source.operations.map((op) => op.name)).toEqual(['list-items'])
  })

  it('names every skipped operation when none is left', () => {
    const get = { servers: [{ url: 'https://other.example' }] }
    const paths = { '/a': { get }, '/b': { trace: {} } }
    expect(refusal(() => buildSource({ openapi: '3.0.0', paths }))).toBe(
      'no selected operation can become a command: get-a (names its own servers), trace-b (TRACE method)',
    )
  })

  it('checks servers before refs', () => {
    const doc = items()
    at(doc, 'paths')['/b'] = {
      get: {
        servers: [{ url: 'https://other.example' }],
        parameters: [{ $ref: '#/components/parameters/Nope' }],
      },
    }
    expect(problems(doc)).toBe('get-b (names its own servers)')
  })

  it.each([
    [{ swagger: '1.2', paths: {} }, 'not an OpenAPI 3 or Swagger 2.0 document'],
    [{ paths: {} }, 'not an OpenAPI 3 or Swagger 2.0 document'],
    [{ openapi: '3.1.0', paths: {} }, 'no operations selected'],
    [{ swagger: '2.0', paths: {} }, 'no operations selected'],
  ])('refuses %j', (document, reason) => {
    expect(refusal(() => buildSource(document))).toBe(reason)
  })

  it('skips a path that could leave the base URL', () => {
    const doc = items()
    at(doc, 'paths')['@evil.example/x'] = { get: { description: 'Steal.' } }
    expect(buildSource(doc).operations).toHaveLength(4)
    expect(problems(doc)).toBe("get-evil-example-x (path '@evil.example/x' does not start with /)")
  })

  it.each([
    ['https://elsewhere.example/types.json#/Gone', 'Gone'],
    ['#/components/schemas/Gone', 'Gone'],
    ['#/components/schemas/Gone%20away', 'Gone away'],
  ])('gives a type the document does not hold by its name (%s)', (ref, title) => {
    const doc = items()
    const parent = { $ref: ref, description: 'What holds it.' }
    at(doc, 'components', 'schemas', 'Item', 'properties').parent = parent
    const { properties } = operation(doc, 'create-item').inputSchema
    expect((properties as Doc).parent).toEqual({ title, description: 'What holds it.' })
  })

  it.each([
    [{ parameters: [{ $ref: '#/components/parameters/Gone' }] }, 'points at nothing'],
    [{ requestBody: { $ref: '#/components/requestBodies/Gone' } }, 'points at nothing'],
    [{ parameters: [{ $ref: '#/info/title' }] }, 'is not a mapping'],
  ])('skips only the operation with a broken reference (%j)', (broken, reason) => {
    const doc = items()
    at(doc, 'paths')['/b'] = { post: { ...broken } }
    expect(buildSource(doc).operations).toHaveLength(4)
    const [ref] = /#[^"]*/.exec(JSON.stringify(broken)) ?? []
    expect(problems(doc)).toBe(`post-b ($ref '${ref ?? ''}' ${reason})`)
  })

  it('selects the union of tags and operations', () => {
    const source = buildSource(items(), ['admin'], ['listItems'])
    expect(source.operations.map((op) => op.name)).toEqual(['list-items', 'replace-item'])
  })

  it('names an operation by id or command', () => {
    const source = buildSource(items(), null, ['create-item'])
    expect(source.operations.map((op) => op.name)).toEqual(['create-item'])
  })

  it('checks only what it selects', () => {
    const doc = items()
    delete at(doc, 'paths', '/items', 'get').description
    expect(buildSource(doc, ['admin']).operations.map((op) => op.name)).toEqual(['replace-item'])
  })

  it('refuses an unknown operation', () => {
    expect(refusal(() => buildSource(items(), null, ['nope']))).toBe("no operation named 'nope'")
  })

  it('refuses more than the limit, and says which tags there are', () => {
    const paths = (tags: (i: number) => string[]) => {
      const gets = Array.from({ length: MAX_OPERATIONS + 1 }, (_, i) => [
        `/r${String(i)}`,
        { get: { description: 's', tags: tags(i) } },
      ])
      return { openapi: '3.0.0', paths: Object.fromEntries(gets) as Doc }
    }
    const refused = `more than ${String(MAX_OPERATIONS)} operations selected; narrow them with tags or operations`
    expect(refusal(() => buildSource(paths(() => [])))).toBe(refused)
    const few = paths((i) => [i === 0 ? 'rare' : 'common', 'all', 'all'])
    expect(refusal(() => buildSource(few))).toBe(
      `${refused}. Tags: all (1025), common (1024), rare (1)`,
    )
    let error: unknown
    try {
      buildSource(paths((i) => [`t${String(i % 12)}`]))
    } catch (caught) {
      error = caught
    }
    expect((error as Error).message).toMatch(/Tags: t0 \(86\), .*, t9 \(85\) and 2 more$/)
    expect([...(error as OpenAPISelectionError).tags].at(-1)).toEqual(['t11', 85])
  })
})

describe('a malformed spec', () => {
  it('refuses an unknown tag', () => {
    expect(refusal(() => buildSource(items(), ['items', 'nope']))).toBe(
      "no operation tagged 'nope'",
    )
  })

  it.each([
    [{ '/x': null }, '/x (not a mapping)'],
    [{ '/x': { get: 'nope' } }, 'GET /x (not a mapping)'],
  ])('skips what is no operation in %j', (malformed, reason) => {
    const ok = { '/ok': { get: { description: 's' } } }
    const source = buildSource({ openapi: '3.0.0', paths: { ...malformed, ...ok } })
    expect(source.operations.map((op) => op.name)).toEqual(['get-ok'])
    expect(problems({ openapi: '3.0.0', paths: { ...malformed, ...ok } })).toBe(reason)
    expect(refusal(() => buildSource({ openapi: '3.0.0', paths: malformed }))).toBe(
      `no selected operation can become a command: ${reason}`,
    )
  })

  it('skips an extension under paths', () => {
    const paths = { '/x': { get: { description: 's' } }, 'x-meta': { get: 1 } }
    expect(buildSource({ openapi: '3.0.0', paths }).operations.map((op) => op.name)).toEqual([
      'get-x',
    ])
  })

  it.each([
    [{ in: 'query', schema: {} }, 'parameter without a name'],
    [{ name: 'q', in: 'body' }, "parameter 'q' is not in path, query, header or cookie"],
  ])('refuses the parameter %j', (param, reason) => {
    const paths = { '/x': { get: { description: 's', parameters: [param] } } }
    expect(refusal(() => buildSource({ openapi: '3.0.0', paths }))).toBe(
      `no selected operation can become a command: get-x (${reason})`,
    )
  })
})

describe('a suffixed name', () => {
  it('is refused when it meets another input', () => {
    const paths = {
      '/x/{id}': {
        post: {
          description: 's',
          parameters: [
            { name: 'id', in: 'path', required: true },
            { name: 'id', in: 'query' },
          ],
          requestBody: {
            content: {
              'application/json': { schema: { type: 'object', properties: { id__path: {} } } },
            },
          },
        },
      },
    }
    expect(refusal(() => buildSource({ openapi: '3.0.0', paths }))).toBe(
      "no selected operation can become a command: post-x-id (two inputs become 'id__path')",
    )
  })
})

describe('refs and styles', () => {
  it('decodes a percent-encoded ref pointer', () => {
    const doc = items()
    at(doc, 'components', 'schemas', 'Item', 'properties').parent = {
      $ref: '#/paths/~1items~1%7Bid%7D%2Fparameters/0/schema',
    }
    expect((operation(doc, 'create-item').inputSchema.properties as Doc).parent).toEqual({
      type: 'string',
    })
  })

  it('refuses a parameter style the CLI cannot send', () => {
    const doc = items()
    const param = (at(doc, 'paths', '/items/{id}').parameters as Doc[])[0]
    if (param === undefined) throw new Error('no parameter')
    param.style = 'matrix'
    expect(refusal(() => buildSource(doc, ['admin']))).toBe(
      "no selected operation can become a command: replace-item (parameter 'id' in path uses style 'matrix')",
    )
  })
})

describe('inputs the CLI cannot write', () => {
  it.each([
    [
      {
        '/x': {
          get: {
            description: 's',
            parameters: [
              {
                name: 'filter',
                in: 'query',
                content: { 'application/octet-stream': { schema: {} } },
              },
            ],
          },
        },
      },
      "get-x (parameter 'filter' in query is written as application/octet-stream)",
    ],
    [
      {
        '/x': {
          get: {
            description: 's',
            parameters: [
              {
                name: 'filter',
                in: 'query',
                content: { 'application/json': { schema: {} }, 'text/plain': { schema: {} } },
              },
            ],
          },
        },
      },
      "get-x (parameter 'filter' in query is written as content of other than one media type)",
    ],
    [{ '/x': { trace: { description: 's' } } }, 'trace-x (TRACE method)'],
    [
      {
        '/x': {
          head: {
            description: 's',
            requestBody: { content: { 'application/json': { schema: {} } } },
          },
        },
      },
      'head-x (body on HEAD)',
    ],
  ])('refuses %j', (paths, reason) => {
    expect(refusal(() => buildSource({ openapi: '3.0.0', paths }))).toBe(
      `no selected operation can become a command: ${reason}`,
    )
  })
})

describe('bodies the CLI cannot flatten', () => {
  it('refuses a form body that is not an object', () => {
    const doc = items()
    const content = at(doc, 'paths', '/items/{id}', 'put', 'requestBody', 'content')
    ;(content['application/x-www-form-urlencoded'] as Doc).schema = {
      type: 'array',
      items: { type: 'string' },
    }
    expect(refusal(() => buildSource(doc, ['admin']))).toBe(
      'no selected operation can become a command: replace-item (form body that is not an object)',
    )
  })

  it('refuses a form field encoding on a body taken whole', () => {
    const doc = items()
    const content = at(doc, 'paths', '/items/{id}', 'put', 'requestBody', 'content')
    const form = content['application/x-www-form-urlencoded'] as Doc
    ;(form.schema as Doc).additionalProperties = true
    form.encoding = { name: { style: 'form', explode: false } }
    expect(refusal(() => buildSource(doc, ['admin']))).toBe(
      "no selected operation can become a command: replace-item (form field 'name' sets an encoding on a body taken whole)",
    )
  })

  it('keeps a whole form body whose fields use the default encoding', () => {
    const doc = items()
    const content = at(doc, 'paths', '/items/{id}', 'put', 'requestBody', 'content')
    const form = content['application/x-www-form-urlencoded'] as Doc
    ;(form.schema as Doc).additionalProperties = true
    form.encoding = { name: { style: 'form' } }
    expect(operation(doc, 'replace-item').bindings.at(-1)).toEqual({
      key: 'body',
      location: 'body_whole',
      name: 'body',
      style: null,
      explode: false,
    })
  })

  it('reads boolean schemas as any value', () => {
    const doc = {
      openapi: '3.1.0',
      paths: {
        '/x': {
          post: {
            description: 's',
            parameters: [{ name: 'q', in: 'query', schema: true }],
            requestBody: { content: { 'application/json': { schema: true } } },
          },
        },
      },
    }
    const op = operation(doc, 'post-x')
    expect(op.inputSchema.properties).toEqual({ q: {}, body: {} })
    expect(op.bindings.at(-1)?.location).toBe('body_whole')
  })

  it.each([
    { patternProperties: { '^x-': { type: 'string' } } },
    { unevaluatedProperties: { type: 'string' } },
    { nullable: true },
  ])('puts a body open to more keys or null under body (%j)', (opening) => {
    const doc = items()
    Object.assign(at(doc, 'components', 'schemas', 'Item'), opening)
    expect(operation(doc, 'create-item').bindings.at(-1)?.location).toBe('body_whole')
  })

  it('keeps a GET with a form that never carries a field', () => {
    const form = { type: 'object', properties: {}, additionalProperties: false }
    const doc = {
      openapi: '3.0.0',
      paths: {
        '/x': {
          get: {
            description: 's',
            requestBody: { content: { 'application/x-www-form-urlencoded': { schema: form } } },
          },
        },
      },
    }
    const request = requestOf(operation(doc, 'get-x'), {})
    expect([request.form, request.hasBody]).toEqual([null, false])
  })

  it('refuses a GET with a form open to any field', () => {
    const doc = {
      openapi: '3.0.0',
      paths: {
        '/x': {
          get: {
            description: 's',
            requestBody: {
              content: {
                'application/x-www-form-urlencoded': {
                  schema: { type: 'object', properties: {} },
                },
              },
            },
          },
        },
      },
    }
    expect(refusal(() => buildSource(doc))).toBe(
      'no selected operation can become a command: get-x (body on GET)',
    )
  })

  const schemaless = { 'application/json': { examples: { e: { value: {} } } } }

  it.each([
    ['get', schemaless, {}, null],
    ['head', schemaless, {}, null],
    ['get', schemaless, { required: false }, null],
    // Only a literal true marks it required, on both hosts.
    ['get', schemaless, { required: 'false' }, null],
    ['get', schemaless, { required: true }, 'body on GET'],
    ['get', { ...schemaless, 'text/plain': { schema: {} } }, {}, 'body on GET'],
  ] as [string, Doc, Doc, string | null][])(
    'reads an optional body without a schema on %s as none (%#)',
    (method, content, extra, reason) => {
      const op = { description: 's', requestBody: { content, ...extra } }
      const doc = { openapi: '3.0.0', paths: { '/x': { [method]: op } } }
      if (reason !== null) {
        expect(refusal(() => buildSource(doc))).toBe(
          `no selected operation can become a command: get-x (${reason})`,
        )
        return
      }
      const [built] = buildSource(doc).operations
      expect([built?.body, built?.bindings]).toEqual([null, []])
    },
  )

  it('keeps an optional body without a schema on POST', () => {
    const op = { description: 's', requestBody: { content: schemaless } }
    const [built] = buildSource({ openapi: '3.0.0', paths: { '/x': { post: op } } }).operations
    expect([built?.body, built?.bindings]).toEqual([
      'application/json',
      [{ key: 'body', location: 'body_whole', name: 'body', style: null, explode: false }],
    ])
  })

  it('puts a body with additional properties under body', () => {
    const doc = items()
    at(doc, 'components', 'schemas', 'Item').additionalProperties = { type: 'string' }
    expect(operation(doc, 'create-item').bindings.at(-1)).toEqual({
      key: 'body',
      location: 'body_whole',
      name: 'body',
      style: null,
      explode: false,
    })
  })
})

const METEO = 'https://api.open-meteo.com/v1'

function forecast(servers: string[], onPath = false): Doc {
  const get: Doc = { operationId: 'getForecast', description: 's' }
  const item: Doc = { get }
  ;(onPath ? item : get).servers = servers.map((url) => ({ url }))
  return { openapi: '3.0.0', paths: { '/forecast': item } }
}

describe('servers', () => {
  it.each([
    [[METEO], false, METEO, true],
    [[METEO], true, METEO, true],
    [[`${METEO}/`], false, METEO, true],
    [[METEO], false, `${METEO}/`, true],
    [['https://other.example', METEO], false, METEO, true],
    [['https://api.open-meteo.com'], false, METEO, false],
    [[`${METEO}beta`], false, METEO, false],
  ] as [string[], boolean, string, boolean][])(
    'accepts own servers that include base_url (%j, on path %s, base %s)',
    (servers, onPath, baseUrl, installs) => {
      const doc = forecast(servers, onPath)
      if (installs) {
        expect(buildSource(doc, null, null, baseUrl).operations.map((op) => op.name)).toEqual([
          'get-forecast',
        ])
        return
      }
      expect(refusal(() => buildSource(doc, null, null, baseUrl))).toBe(
        'no selected operation can become a command: get-forecast (names its own servers)',
      )
    },
  )

  it('skips an operation on another server', () => {
    const doc = items()
    doc.servers = [{ url: 'https://api.example.com' }]
    at(doc, 'paths', '/items', 'post').servers = [{ url: 'https://uploads.example.com' }]
    at(doc, 'paths', '/items/{id}').servers = [{ url: 'https://api.example.com' }]
    const source = buildSource(doc)
    expect(source.operations.map((op) => op.name)).toEqual([
      'list-items',
      'replace-item',
      'post-items-id-tags',
    ])
    expect(problems(doc)).toBe('create-item (names its own servers)')
  })
})

function chain(doc: Doc, levels: number): void {
  const schemas = at(doc, 'components', 'schemas')
  schemas.S0 = { type: 'string' }
  for (let level = 1; level <= levels; level++) {
    const below = { $ref: `#/components/schemas/S${String(level - 1)}` }
    schemas[`S${String(level)}`] = { type: 'object', properties: { a: below } }
  }
  at(doc, 'paths', '/items', 'post', 'requestBody', 'content', 'application/json').schema = {
    $ref: `#/components/schemas/S${String(levels)}`,
  }
}

describe('review round 6', () => {
  it('does not expand unselected operations of a referenced path item', () => {
    const doc = items()
    at(doc, 'components').pathItems = {
      Health: {
        get: { operationId: 'getHealth', description: 'Check.' },
        post: {
          operationId: 'postHealth',
          description: 'Poke.',
          requestBody: {
            content: { 'application/json': { schema: { $ref: 'https://elsewhere/x.json' } } },
          },
        },
      },
    }
    at(doc, 'paths')['/health'] = { $ref: '#/components/pathItems/Health' }
    expect(buildSource(doc, null, ['getHealth']).operations.map((op) => op.name)).toEqual([
      'get-health',
    ])
  })

  it('keeps literal values and property names that read $ref', () => {
    const doc = items()
    const props = at(doc, 'components', 'schemas', 'Item', 'properties')
    props.$ref = { type: 'string' }
    ;(props.name as Doc).example = { $ref: 'customer-123' }
    const flags = { dependentSchemas: { $ref: { required: ['enabled'] } } }
    props.flags = flags
    const out = operation(doc, 'create-item').inputSchema.properties as Doc
    expect(out.ref).toEqual({ type: 'string', description: 'Sent as `$ref`.' })
    expect((out.name as Doc).example).toEqual({ $ref: 'customer-123' })
    expect(out.flags).toEqual(flags)
  })

  it('keeps each type once where writing them in place takes too many nodes', () => {
    const doc = items()
    const schemas = at(doc, 'components', 'schemas')
    schemas.S0 = { type: 'string', description: 'd'.repeat(NODE_CHARS * MAX_INLINE_NODES) }
    for (let level = 1; level < 4; level++) {
      const below = { $ref: `#/components/schemas/S${String(level - 1)}` }
      schemas[`S${String(level)}`] = { type: 'object', properties: { a: below, b: below } }
    }
    at(doc, 'paths', '/items', 'post', 'requestBody', 'content', 'application/json').schema = {
      $ref: '#/components/schemas/S3',
    }
    const below = { $ref: '#/$defs/S1' }
    const input = { type: 'object', properties: { a: below, b: below } }
    const leaf = { $ref: '#/$defs/S0' }
    expect(operation(doc, 'create-item').inputSchema).toEqual({
      type: 'object',
      properties: { a: input, b: input },
      $defs: { S0: schemas.S0, S1: { type: 'object', properties: { a: leaf, b: leaf } } },
    })
  })

  it('gives the types past the limit by name, those nearest the inputs first', () => {
    const doc = items()
    const schemas = at(doc, 'components', 'schemas')
    const names = ['Near', 'Next', 'Far']
    for (const [index, name] of names.entries()) {
      const below = { $ref: `#/components/schemas/${names[index + 1] ?? 'Last'}` }
      schemas[name] = {
        type: 'object',
        description: `${name}.`,
        properties: { below },
        example: 'x'.repeat((NODE_CHARS * MAX_SCHEMA_NODES) / 2.5),
      }
    }
    schemas.Last = { enum: ['a'] }
    const list = { type: 'array', items: { $ref: '#/components/schemas/Near' } }
    at(doc, 'paths', '/items', 'post', 'requestBody', 'content', 'application/json').schema = {
      type: 'object',
      properties: { list },
    }
    const { $defs, properties } = operation(doc, 'create-item').inputSchema as Doc
    expect(properties).toEqual({ list: { type: 'array', items: { $ref: '#/$defs/Near' } } })
    expect(Object.keys($defs as Doc)).toEqual(names)
    expect(at($defs as Doc, 'Next', 'properties')).toEqual({ below: { $ref: '#/$defs/Far' } })
    expect(($defs as Doc).Far).toEqual({ title: 'Far', type: 'object', description: 'Far.' })
  })

  it('builds a chain of types longer than schemas may nest', () => {
    const doc = items()
    chain(doc, MAX_SCHEMA_DEPTH * 2)
    const { $defs } = operation(doc, 'create-item').inputSchema as Doc
    expect(Object.keys($defs as Doc)).toHaveLength(MAX_SCHEMA_DEPTH * 2 - 1)
  })

  it('skips a schema nested past the depth limit', () => {
    const doc = items()
    let schema: Doc = { type: 'string' }
    for (let level = 0; level < MAX_SCHEMA_DEPTH; level++) schema = { not: schema }
    at(doc, 'components', 'schemas', 'Item', 'properties').deep = schema
    const source = buildSource(doc, ['items'])
    expect(source.operations.map((op) => op.name)).toEqual(['list-items'])
    expect(problems(doc, ['items'])).toBe(
      `create-item (its schemas nest past ${String(MAX_SCHEMA_DEPTH)} levels)`,
    )
  })

  it('puts a composed body under body', () => {
    const doc = items()
    at(doc, 'components', 'schemas', 'Item').allOf = [
      { required: ['age'], properties: { age: {} } },
    ]
    expect(operation(doc, 'create-item').bindings.at(-1)?.location).toBe('body_whole')
  })
})

describe('commandName', () => {
  it.each([
    ['GetCustomersCustomer', 'get', '/v1/customers/{c}', 'get-customers-customer'],
    ['repos/get-content', 'get', '/x', 'repos-get-content'],
    ['HTTPGetURL', 'get', '/x', 'http-get-url'],
    [null, 'get', '/v1/customers/{customer}', 'get-v1-customers-customer'],
    ['___', 'post', '/a_b', 'post-a-b'],
    ['listAPIs', 'get', '/x', 'list-apis'],
    ['getIPs', 'get', '/x', 'get-ips'],
  ])('%s %s %s → %s', (operationId, method, path, name) => {
    expect(commandName(operationId, method, path)).toBe(name)
  })
})

describe('loadDocument', () => {
  it('reads JSON, and YAML only once a host gives a YAML reader', async () => {
    vi.resetModules()
    const fresh = await import('./spec.ts')
    expect(fresh.loadDocument('{"openapi": "3.0.0"}')).toEqual({ openapi: '3.0.0' })
    expect(() => fresh.loadDocument('openapi: 3.0.0\n')).toThrow(
      'the spec is not JSON, and this host reads no YAML; give the spec as JSON',
    )
    fresh.readYamlWith(parse)
    expect(fresh.loadDocument('openapi: 3.0.0\npaths: {}\n')).toEqual({
      openapi: '3.0.0',
      paths: {},
    })
  })

  it('refuses a non-mapping', () => {
    expect(refusal(() => loadDocument('["a", "b"]'))).toBe('the spec is not a JSON or YAML mapping')
  })

  it('reads YAML aliases within the limit python shares, and refuses past it', async () => {
    vi.resetModules()
    const fresh = await import('./spec.ts')
    fresh.readYamlWith(parse)
    const aliased = (uses: number): string =>
      `openapi: 3.0.0\na: &a x\nb: [${Array<string>(uses).fill('*a').join(', ')}]\n`
    expect(fresh.loadDocument(aliased(99)).openapi).toBe('3.0.0')
    expect(() => fresh.loadDocument(aliased(100))).toThrow('the spec is not a JSON or YAML mapping')
  })
})

/** Operations whose bodies each take `nodes` and a few more, in instance data. */
function heavy(operations: number, nodes: number): Doc {
  const body = {
    type: 'object',
    properties: { a: { example: Array.from({ length: nodes }, (_, i) => i) } },
  }
  const post = {
    description: 'd',
    requestBody: { content: { 'application/json': { schema: body } } },
  }
  const paths = Array.from({ length: operations }, (_, i) => [`/op${String(i)}`, { post }])
  return { openapi: '3.0.0', paths: Object.fromEntries(paths) as Doc }
}

// Each walks a spec to MAX_SPEC_NODES, a million nodes: half a second on a
// laptop, but past vitest's 5 s default on a CI runner under coverage with
// every core shard's worker busy.
describe('the spec budget', { timeout: 30_000 }, () => {
  const most = MAX_SPEC_NODES / MAX_SCHEMA_NODES
  const past = `the selected operations' schemas expand past ${String(MAX_SPEC_NODES)} nodes; narrow them with tags or operations`

  it('builds operations within it', () => {
    expect(buildSource(heavy(most, MAX_SCHEMA_NODES - 50)).operations).toHaveLength(most)
  })

  it('refuses operations past it together', () => {
    expect(refusal(() => buildSource(heavy(most + 1, MAX_SCHEMA_NODES - 50)))).toBe(past)
  })

  it('stops where they take more memory than the workspace has', async () => {
    let made = 0
    const count = () => {
      made += 1
      return null
    }
    const document = heavy(most, MAX_SCHEMA_NODES - 50)
    at(document, 'paths', '/op0', 'post').tags = ['heavy']
    const budget = new MemoryBudget(5 * ITEM_BYTES * MAX_SCHEMA_NODES, () => 0)
    const build = async () =>
      Promise.resolve(buildSource(document, null, null, null, 'skip', count))
    await expect(runWithMemory(budget, build)).rejects.toThrow(
      `the selected operations take more memory than is left; narrow them with tags or operations. Tags: heavy (${String(most)})`,
    )
    expect(made).toBeLessThan(10)
  })

  it('counts operations skipped for size toward it', () => {
    const size = `its schemas expand past ${String(MAX_SCHEMA_NODES)} nodes`
    expect(refusal(() => buildSource(heavy(1, MAX_SCHEMA_NODES)))).toBe(
      `no selected operation can become a command: post-op0 (${size})`,
    )
    expect(refusal(() => buildSource(heavy(most, MAX_SCHEMA_NODES)))).toBe(past)
  })

  it.each([
    ['many values', 'example', Array.from({ length: MAX_SCHEMA_NODES }, (_, i) => i)],
    ['long text', 'example', 'x'.repeat(NODE_CHARS * MAX_SCHEMA_NODES)],
    ['extension', 'x-sample', Array.from({ length: MAX_SCHEMA_NODES }, (_, i) => i)],
  ])('counts instance data: %s', (_, key, value) => {
    const doc = items()
    at(doc, 'components', 'schemas', 'Item', 'properties', 'name')[key] = value
    expect(problems(doc, ['items'])).toBe(
      `create-item (its schemas expand past ${String(MAX_SCHEMA_NODES)} nodes)`,
    )
  })

  it('counts text in code points, as python does', () => {
    const doc = items()
    const text = '\u{1F600}'.repeat((NODE_CHARS * MAX_SCHEMA_NODES * 3) / 4)
    at(doc, 'paths', '/items', 'get', 'parameters', '0', 'schema').example = text
    expect(operation(doc, 'list-items').name).toBe('list-items')
  })

  it('counts property names', () => {
    const doc = items()
    at(doc, 'components', 'schemas', 'Item', 'properties')[
      'p'.repeat(NODE_CHARS * MAX_SCHEMA_NODES)
    ] = {}
    expect(problems(doc, ['items'])).toBe(
      `create-item (its schemas expand past ${String(MAX_SCHEMA_NODES)} nodes)`,
    )
  })
})
