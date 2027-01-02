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

/** The one operation of a Swagger 2.0 document. */
function one(operation: Doc, document: Doc = {}, item: Doc = {}): OpenAPIOperation {
  const paths = { '/pets/{id}': { ...item, post: { summary: 's', ...operation } } }
  const [op] = buildSource({ swagger: '2.0', paths, ...document }).operations
  if (op === undefined) throw new Error('no operation')
  return op
}

const ID = { name: 'id', in: 'path', type: 'string', required: true }
const TAGS = { type: 'array', items: { type: 'string' } }

describe('a Swagger 2.0 document', () => {
  it('reads parameters, whose schemas are written among their own keys', () => {
    const limit = {
      name: 'limit',
      in: 'query',
      description: 'How many.',
      type: 'integer',
      maximum: 10,
      exclusiveMaximum: true,
      'x-nullable': true,
      allowEmptyValue: true,
    }
    const op = one(
      { parameters: [{ $ref: '#/parameters/Limit' }] },
      { parameters: { Limit: limit } },
    )
    expect(op.inputSchema).toEqual({
      type: 'object',
      properties: {
        limit: { type: ['integer', 'null'], description: 'How many.', exclusiveMaximum: 10 },
        id: { type: 'string', description: 'The {id} part of the path.' },
      },
      required: ['id'],
    })
  })

  it.each([
    ['query', undefined, 'tags=a%2Cb,c'],
    ['query', 'csv', 'tags=a%2Cb,c'],
    ['query', 'ssv', 'tags=a%2Cb%20c'],
    ['query', 'pipes', 'tags=a%2Cb%7Cc'],
    ['query', 'multi', 'tags=a%2Cb&tags=c'],
    ['header', 'csv', 'a,b,c'],
  ])('writes a %s list as its collectionFormat says (%s)', (location, collectionFormat, sent) => {
    const tags = { name: 'tags', in: location, ...TAGS, collectionFormat }
    const request = requestOf(one({ parameters: [ID, tags] }), { id: '1', tags: ['a,b', 'c'] })
    const query = request.query.map((pair) => pair.join('=')).join('&')
    expect(location === 'query' ? query : request.headers.tags).toBe(sent)
  })

  it.each([
    ['query', 'tsv', "parameter 'tags' in query uses style 'tsv'"],
    ['path', 'pipes', "parameter 'tags' in path uses style 'pipeDelimited'"],
  ])('skips a %s list no style writes (%s)', (location, collectionFormat, reason) => {
    const tags = { name: 'tags', in: location, ...TAGS, collectionFormat }
    expect(() => one({ parameters: [tags] })).toThrow(`post-pets-id (${reason})`)
  })

  it('sends a body parameter as the type the operation consumes', () => {
    const pet = {
      type: 'object',
      properties: { name: { type: 'string' }, owner: { $ref: '#/definitions/Owner' } },
      required: ['name'],
    }
    const owner = { type: 'object', properties: { age: { type: 'integer' } } }
    const body = { name: 'pet', in: 'body', required: true, schema: { $ref: '#/definitions/Pet' } }
    const definitions = { Pet: pet, Owner: owner }
    const op = one({ parameters: [body] }, { definitions }, { parameters: [ID] })
    expect(op.body).toBe('application/json')
    expect(op.inputSchema).toEqual({
      type: 'object',
      properties: { id: { type: 'string' }, name: { type: 'string' }, owner },
      required: ['id', 'name'],
    })
    const consumes = ['application/xml', 'application/vnd.api+json']
    expect(one({ parameters: [body] }, { definitions, consumes }).body).toBe(
      'application/vnd.api+json',
    )
    expect(
      one({ parameters: [body], consumes: ['text/csv'] }, { definitions, consumes }).body,
    ).toBe('text/csv')
  })

  it('sends formData parameters as a form', () => {
    const parameters = [
      ID,
      { name: 'name', in: 'formData', type: 'string', required: true, description: 'Its name.' },
      { name: 'tags', in: 'formData', ...TAGS, collectionFormat: 'multi' },
      { name: 'codes', in: 'formData', ...TAGS },
    ]
    const op = one({ parameters })
    expect(op.body).toBe('application/x-www-form-urlencoded')
    expect(op.inputSchema.required).toEqual(['id', 'name'])
    expect(op.inputSchema.properties).toMatchObject({
      name: { type: 'string', description: 'Its name.' },
      tags: TAGS,
    })
    const args = { id: '1', name: 'Rex', tags: ['a', 'b'], codes: ['x', 'y'] }
    expect(requestOf(op, args).form?.map((pair) => pair.join('='))).toEqual([
      'name=Rex',
      'tags=a',
      'tags=b',
      'codes=x,y',
    ])
  })

  it.each([
    [{}, { type: 'file' }, 'file'],
    [{ consumes: ['multipart/form-data'] }, { type: 'string' }, null],
  ])(
    'sends a form that holds a file, or only multipart, as multipart (%j)',
    (extra, type, style) => {
      const parameters = [ID, { name: 'photo', in: 'formData', ...type }]
      const op = one({ parameters, ...extra })
      expect(op.body).toBe('multipart/form-data')
      expect(op.bindings[1]).toEqual({
        key: 'photo',
        location: 'body',
        name: 'photo',
        style,
        explode: false,
      })
    },
  )

  it.each([
    [undefined, ['a b,c']],
    ['csv', ['a b,c']],
    ['ssv', ['a b c']],
    ['pipes', ['a b|c']],
    ['multi', ['a b', 'c']],
  ])('writes a list beside a file as its collectionFormat says (%s)', (collectionFormat, sent) => {
    const photo = { name: 'photo', in: 'formData', type: 'file' }
    const tags = { name: 'tags', in: 'formData', ...TAGS, collectionFormat }
    const request = requestOf(one({ parameters: [ID, photo, tags] }), {
      id: '1',
      tags: ['a b', 'c'],
    })
    expect(request.parts?.map(({ data }) => new TextDecoder().decode(data))).toEqual(sent)
  })

  it('skips a list beside a file that no style writes', () => {
    const photo = { name: 'photo', in: 'formData', type: 'file' }
    const tags = { name: 'tags', in: 'formData', ...TAGS, collectionFormat: 'tsv' }
    expect(() => one({ parameters: [ID, photo, tags] })).toThrow(
      "post-pets-id (form field 'tags' uses style 'tsv')",
    )
  })

  it('reads the answer a JSON operation gives', () => {
    const pet = { type: 'object', properties: { secret: { type: 'string', 'x-nullable': true } } }
    const responses = { '200': { $ref: '#/responses/Pet' }, '404': { description: 'None.' } }
    const document = { responses: { Pet: { description: 'A pet.', schema: pet } } }
    expect(one({ responses }, document).outputSchema).toEqual({
      type: 'object',
      properties: { secret: { type: ['string', 'null'] } },
    })
    expect(one({ responses, produces: ['text/csv'] }, document).outputSchema).toBeUndefined()
    expect(one({ responses: { '204': { description: 'Done.' } } }).outputSchema).toBeUndefined()
  })

  it.each([2, '2.0'])('reads the version %j, as JSON and YAML write it', (swagger) => {
    const source = buildSource({ swagger, paths: { '/x': { get: {} } } })
    expect(source.operations.map((op) => op.name)).toEqual(['get-x'])
  })
})
