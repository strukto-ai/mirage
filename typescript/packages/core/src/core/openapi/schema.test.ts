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
import { buildSource } from './spec.ts'
import { safeNames } from './schema.ts'

type Doc = Record<string, unknown>

/** The one operation of a document whose POST takes `schema` as JSON and answers it, with `schemas` beside it. */
function posted(schema: Doc, schemas: Doc = {}, openapi = '3.1.0', media = 'application/json') {
  const answer = { content: { 'application/json': { schema } } }
  const requestBody = { required: true, content: { [media]: { schema } } }
  const post = { description: 'd', requestBody, responses: { '200': answer } }
  const document = { openapi, paths: { '/x': { post } }, components: { schemas } }
  const [op] = buildSource(document).operations
  if (op === undefined) throw new Error('no operation')
  return op
}

const ID = { type: 'string', readOnly: true }
const SECRET = { type: 'string', writeOnly: true }
const NAME = { type: 'string' }

describe('read-only and write-only properties', () => {
  it('asks for none the service sets, and answers none it takes', () => {
    const properties = { id: ID, secret: SECRET, name: NAME }
    const op = posted({ type: 'object', properties, required: ['id', 'secret', 'name'] })
    expect(op.inputSchema).toEqual({
      type: 'object',
      properties: { secret: SECRET, name: NAME },
      required: ['secret', 'name'],
    })
    expect(op.outputSchema).toEqual({
      type: 'object',
      properties: { id: ID, name: NAME },
      required: ['id', 'name'],
    })
  })

  it('drops them at any depth, and a list of required names left empty', () => {
    const owner = { type: 'object', properties: { id: ID, name: NAME }, required: ['id'] }
    const schema = {
      type: 'object',
      properties: {
        owner,
        list: { type: 'array', items: owner },
        map: { type: 'object', additionalProperties: owner },
        either: { oneOf: [owner, NAME] },
      },
    }
    const left = { type: 'object', properties: { name: NAME } }
    expect(posted(schema).inputSchema.properties).toEqual({
      owner: left,
      list: { type: 'array', items: left },
      map: { type: 'object', additionalProperties: left },
      either: { oneOf: [left, NAME] },
    })
  })

  it('drops one from every schema that makes up the same object', () => {
    const base = { type: 'object', properties: { id: ID, kind: NAME }, required: ['id', 'kind'] }
    const more = { properties: { name: NAME }, required: ['id', 'name'] }
    const pet = { allOf: [{ $ref: '#/components/schemas/Base' }, more], required: ['id'] }
    const branch = { required: ['id', 'kind'] }
    const item = { ...base, anyOf: [branch] }
    const input = { type: 'object', properties: { pet, item } }
    expect(posted(input, { Base: base }).inputSchema.properties).toEqual({
      pet: {
        allOf: [
          { type: 'object', properties: { kind: NAME }, required: ['kind'] },
          { properties: { name: NAME }, required: ['name'] },
        ],
      },
      item: {
        type: 'object',
        properties: { kind: NAME },
        required: ['kind'],
        anyOf: [{ required: ['kind'] }],
      },
    })
  })

  it('keeps one some part of the object declares without the mark', () => {
    const base = { properties: { id: ID }, required: ['id'] }
    const pet = { allOf: [base, { properties: { id: NAME } }] }
    expect(posted({ type: 'object', properties: { pet } }).inputSchema.properties).toEqual({ pet })
  })

  it('reads the mark of a property written as a reference', () => {
    const marked = { $ref: '#/components/schemas/Id' }
    const described = { allOf: [marked], description: 'Its id.' }
    const schema = { type: 'object', properties: { a: marked, b: described, c: NAME } }
    expect(posted(schema, { Id: ID }).inputSchema.properties).toEqual({ c: NAME })
  })

  it('keeps a parameter whose own schema is read-only', () => {
    const parameters = [{ name: 'id', in: 'path', required: true, schema: ID }]
    const paths = { '/x/{id}': { get: { parameters } } }
    const [op] = buildSource({ openapi: '3.1.0', paths }).operations
    expect(op?.inputSchema.required).toEqual(['id'])
  })

  it('drops them from a type kept under $defs', () => {
    const child = { $ref: '#/components/schemas/Node' }
    const node = { type: 'object', properties: { id: ID, name: NAME, child }, required: ['id'] }
    const left = { type: 'object', properties: { name: NAME, child: { $ref: '#/$defs/Node' } } }
    expect(posted(child, { Node: node }).inputSchema).toEqual({ ...left, $defs: { Node: left } })
  })

  it('reads the mark of a type that one kept under $defs refers to', () => {
    const child = { $ref: '#/components/schemas/Node' }
    const properties = {
      id: { $ref: '#/components/schemas/Alias' },
      key: { $ref: '#/components/schemas/Id', readOnly: false },
      other: { $ref: '#/components/schemas/Gone' },
      child,
    }
    const node = { type: 'object', properties, required: ['id', 'key'] }
    const Alias = { $ref: '#/components/schemas/Id' }
    const { $defs } = posted(child, { Node: node, Id: ID, Alias }).inputSchema
    expect(($defs as Doc).Node).toEqual({
      type: 'object',
      properties: {
        key: { readOnly: false, $ref: '#/$defs/Id' },
        other: { title: 'Gone' },
        child: { $ref: '#/$defs/Node' },
      },
      required: ['key'],
    })
  })

  it('asks for none that a type one kept under $defs is made of leaves out', () => {
    const child = { $ref: '#/components/schemas/Node' }
    const base = { $ref: '#/components/schemas/Base' }
    const schemas = {
      Root: { type: 'object', properties: { id: ID } },
      Base: { allOf: [{ $ref: '#/components/schemas/Root' }], properties: { at: NAME } },
      Plain: { type: 'object', properties: { label: NAME } },
      Node: {
        allOf: [base, { $ref: '#/components/schemas/Plain' }],
        properties: {
          name: NAME,
          child,
          within: { allOf: [base, { required: ['id', 'at'] }, { required: ['id'] }] },
          beside: { ...base, required: ['id', 'at'] },
          open: { allOf: [base, { properties: { id: NAME } }], required: ['id'] },
        },
        required: ['id', 'name'],
      },
    }
    const read = { $ref: '#/$defs/Base' }
    expect(posted(child, schemas).inputSchema.$defs).toEqual({
      Node: {
        allOf: [read, { $ref: '#/$defs/Plain' }],
        properties: {
          name: NAME,
          child: { $ref: '#/$defs/Node' },
          within: { allOf: [read, { required: ['at'] }, {}] },
          beside: { ...read, required: ['at'] },
          open: { allOf: [read, { properties: { id: NAME } }], required: ['id'] },
        },
        required: ['name'],
      },
      Base: { allOf: [{ $ref: '#/$defs/Root' }], properties: { at: NAME } },
      Plain: schemas.Plain,
      Root: { type: 'object', properties: {} },
    })
  })

  it('reads marks and what is required under $defs as it does in place', () => {
    const ref = (name: string, beside: Doc = {}) => ({
      $ref: `#/components/schemas/${name}`,
      ...beside,
    })
    const schemas = {
      Plain: NAME,
      Alias: { allOf: [ref('Plain', { readOnly: false }), { readOnly: true }] },
      Base: { properties: { id: ID } },
      Marked: { properties: { id: ref('Alias'), child: ref('Marked') }, required: ['id'] },
      Open: {
        allOf: [ref('Base', { required: ['id'] }), { properties: { id: NAME } }],
        properties: { child: ref('Open') },
      },
    }
    const marked = posted(ref('Marked'), schemas).inputSchema
    const left = { properties: { child: { $ref: '#/$defs/Marked' } } }
    expect(marked.properties).toEqual(left.properties)
    expect((marked.$defs as Doc).Marked).toEqual(left)
    const open = posted(ref('Open'), schemas).inputSchema
    expect((open.$defs as Doc).Open).toEqual({
      allOf: [{ $ref: '#/$defs/Base', required: ['id'] }, { properties: { id: NAME } }],
      properties: { child: { $ref: '#/$defs/Open' } },
    })
  })

  it('names a type nested too deep, and keeps the operations beside it', () => {
    let deep: Doc = {}
    for (let depth = 0; depth < 3_000; depth += 1) deep = { allOf: [deep] }
    const value = { $ref: '#/components/schemas/Deep' }
    const nested = { type: 'object', properties: { value } }
    const body = { type: 'object', properties: { nested } }
    const post = { requestBody: { content: { 'application/json': { schema: body } } } }
    const { operations } = buildSource({
      openapi: '3.1.0',
      paths: { '/x': { get: {}, post } },
      components: { schemas: { Deep: deep } },
    })
    expect(operations.map((op) => op.name)).toEqual(['get-x', 'post-x'])
    expect(operations[1]?.inputSchema.$defs).toEqual({ Deep: { title: 'Deep' } })
  })

  it('looks once at each type that others are made of, and counts it', () => {
    const level = (index: number) => ({
      allOf: Array.from({ length: 12 }, () => ({ $ref: `#/components/schemas/L${String(index)}` })),
    })
    const levels = Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [`L${String(i)}`, i === 8 ? {} : level(i + 1)]),
    )
    const child = { $ref: '#/components/schemas/Node' }
    const nodes = { type: 'array', items: { type: 'object', properties: { child } } }
    const Node = { allOf: [{ $ref: '#/components/schemas/L0' }], properties: { child } }
    const holder = { type: 'object', properties: { nodes } }
    const { $defs } = posted(holder, { ...levels, Node }).inputSchema
    expect(($defs as Doc).Node).toEqual({
      allOf: [{ $ref: '#/$defs/L0' }],
      properties: { child: { $ref: '#/$defs/Node' } },
    })

    const Wide = { allOf: Array.from({ length: 20_000 }, () => ({})) }
    const Big = { type: 'object', properties: { wide: { $ref: '#/components/schemas/Wide' } } }
    const big = { type: 'array', items: { $ref: '#/components/schemas/Big' } }
    expect(
      posted({ type: 'object', properties: { big } }, { Big, Wide }).inputSchema.$defs,
    ).toEqual({ Big: { title: 'Big', type: 'object' } })
  })
})

describe('values OpenAPI 3.0 lets be null', () => {
  const pet = { type: 'object', properties: { name: NAME } }
  const ref = { $ref: '#/components/schemas/Pet' }
  const nothing = { type: 'null' }

  function nested(schema: Doc, openapi = '3.0.3'): unknown {
    const input = { type: 'object', properties: { in: { type: 'object', properties: { schema } } } }
    const { properties } = posted(input, { Pet: pet }, openapi).inputSchema as Doc
    return ((properties as Doc).in as Doc & { properties: Doc }).properties.schema
  }

  it.each([
    [{ type: 'string' }, { type: ['string', 'null'] }],
    [
      { type: 'string', enum: ['a'] },
      { type: ['string', 'null'], enum: ['a', null] },
    ],
    [{ enum: ['a', null] }, { enum: ['a', null] }],
    [
      { allOf: [ref], description: 'Its pet.' },
      { description: 'Its pet.', anyOf: [{ allOf: [pet] }, nothing] },
    ],
    [
      { oneOf: [ref, NAME], default: null },
      { default: null, anyOf: [{ oneOf: [pet, NAME] }, nothing] },
    ],
    [{ type: 'object', anyOf: [ref] }, { anyOf: [{ type: 'object', anyOf: [pet] }, nothing] }],
  ])('reads %j as null too', (schema, read) => {
    expect(nested({ ...schema, nullable: true })).toEqual(read)
    expect(nested({ ...schema, nullable: false })).not.toHaveProperty('nullable')
  })

  it('leaves a 3.1 document as written', () => {
    expect(nested({ type: 'string', nullable: true }, '3.1.0')).toEqual({
      type: 'string',
      nullable: true,
    })
  })

  it('lets the option of a JSON field send one', () => {
    const schema = { type: 'object', properties: { note: { type: 'string', nullable: true } } }
    const { properties } = posted(schema, {}, '3.0.3').inputSchema
    expect(properties).toEqual({ note: { anyOf: [{ type: 'string' }, { const: null }] } })
    const form = posted(schema, {}, '3.0.3', 'application/x-www-form-urlencoded').inputSchema
    expect(form.properties).toEqual({ note: { type: ['string', 'null'] } })
  })
})

it('reads a type and keys named as an object is built', () => {
  const proto = JSON.parse('{"__proto__": {"title": "P"}}') as Doc
  const child = { $ref: '#/components/schemas/__proto__' }
  const type = { type: 'object', properties: { ...proto, child }, patternProperties: proto }
  const schemas = JSON.parse(JSON.stringify({ T: type }).replace('"T"', '"__proto__"')) as Doc
  const { properties, $defs } = posted(child, schemas).inputSchema as Doc
  expect(Object.keys(properties as Doc)).toEqual(['body'])
  expect(Object.keys($defs as Doc)).toEqual(['__proto__'])
})

describe('safeNames', () => {
  it.each([
    [
      ['a', 'B-2', 'x.y', '_id'],
      ['a', 'B-2', 'x.y', '_id'],
    ],
    [
      ['ids[]', 'filter[status]', 'f[a][gte]', '$top', '@type'],
      ['ids', 'filter_status', 'f_a_gte', 'top', 'type'],
    ],
    [
      ['ids[]', 'ids', 'ids{}'],
      ['ids_2', 'ids', 'ids_3'],
    ],
    [
      ['日本', '[]'],
      ['input', 'input_2'],
    ],
    [
      ['x'.repeat(65), 'x'.repeat(66)],
      ['x'.repeat(60), `${'x'.repeat(60)}_2`],
    ],
  ])('names %j', (names, safe) => {
    expect(safeNames(names)).toEqual(safe)
  })

  it('numbers thousands that read alike', () => {
    const names = Array.from({ length: 30_000 }, (_, i) => String.fromCodePoint(0x4e00 + i))
    expect(safeNames(names).at(-1)).toBe('input_30000')
  })

  it('keeps the name the service takes in the binding and the description', () => {
    const query = { in: 'query', schema: { type: 'array', items: NAME } }
    const parameters = [
      { name: 'ids[]', ...query, description: 'Which.' },
      { name: 'ids', ...query },
    ]
    const [op] = buildSource({
      openapi: '3.1.0',
      paths: { '/x': { get: { parameters } } },
    }).operations
    expect(op?.inputSchema.properties).toEqual({
      ids_2: { ...query.schema, description: 'Which. Sent as `ids[]`.' },
      ids: query.schema,
    })
    expect(op?.bindings.map(({ key, name }) => [key, name])).toEqual([
      ['ids_2', 'ids[]'],
      ['ids', 'ids'],
    ])
  })
})
