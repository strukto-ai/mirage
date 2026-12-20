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
import type { JsonValue } from '../../types.ts'
import { argumentsAt, nextPage, recordsOf } from './paginate.ts'
import { buildSource } from './spec.ts'
import type { OpenAPIOperation } from './types.ts'

type Param = string | [string, Record<string, unknown>]

/** A GET whose query takes `params`, each a name or [name, schema]. */
function list(...params: Param[]): OpenAPIOperation {
  const parameters = params.map((param) => ({
    name: typeof param === 'string' ? param : param[0],
    in: 'query',
    schema: typeof param === 'string' ? {} : param[1],
  }))
  const document = {
    openapi: '3.1.0',
    paths: { '/x': { get: { summary: 's', parameters } } },
  }
  const found = buildSource(document).operations[0]
  if (found === undefined) throw new Error('no operation')
  return found
}

const INT = { type: 'integer' }
const url = (target: string): unknown => ({ url: target, arguments: null })
const args = (next: Record<string, JsonValue>): unknown => ({ url: null, arguments: next })

describe('nextPage', () => {
  it('follows a Link header next whatever the body says', () => {
    const headers = {
      link: '<https://a.example/x?page=1>; rel="prev", <https://a.example/x?page=3>; rel="next"',
    }
    expect(nextPage(list('cursor'), {}, { has_more: false }, headers)).toEqual(
      url('https://a.example/x?page=3'),
    )
  })

  it('ends on a Link header without next or with no results', () => {
    const op = list('cursor')
    expect(nextPage(op, {}, [1], { link: '</x?p=1>; rel="prev"' })).toBeNull()
    const sentry = '</x?cursor=0:100:0>; rel="next"; results="false"; cursor="0:100:0"'
    expect(nextPage(op, {}, [1], { link: sentry })).toBeNull()
  })

  it.each([
    [{ data: [1], next: 'https://a.example/x?p=2' }, 'https://a.example/x?p=2'],
    [{ data: [1], links: { next: '/x?p=2' } }, '/x?p=2'],
    [{ value: [1], '@odata.nextLink': '/x?$skip=2' }, '/x?$skip=2'],
    [{ items: [1], next: { href: '/x?p=2' } }, '/x?p=2'],
    [{ data: [1], next: '?page=2' }, '?page=2'],
    [{ data: [1], next: './page2' }, './page2'],
    [{ data: [1], next: '../page2' }, '../page2'],
  ])('follows a next-page URL in the body %j', (page, target) => {
    expect(nextPage(list(), {}, page, {})).toEqual(url(target))
  })

  it.each<[Param[], JsonValue, string, JsonValue]>([
    [['cursor'], { data: [1], next_cursor: 'c2' }, 'cursor', 'c2'],
    [['pageToken'], { items: [1], nextPageToken: 't' }, 'pageToken', 't'],
    [
      ['page[cursor]', 'page[limit]'],
      { data: [1], meta: { page: { after: 'a2' } } },
      'page[cursor]',
      'a2',
    ],
    [['cursor'], { data: [1], next: 'opaque' }, 'cursor', 'opaque'],
    [[['page', INT]], { data: [1], next_page: 4 }, 'page', 4],
    [['cursor'], { data: [1], cursor: 'c1', next_cursor: 'c2' }, 'cursor', 'c2'],
  ])('feeds a next value in the body to the param it names %#', (params, page, key, value) => {
    expect(nextPage(list(...params), { x: 1 }, page, {})).toEqual(args({ x: 1, [key]: value }))
  })

  it('ends on a null or repeated cursor', () => {
    const op = list('cursor', ['page', INT])
    expect(nextPage(op, {}, { data: [1], next_cursor: null }, {})).toBeNull()
    expect(nextPage(op, { cursor: 'c' }, { data: [1], next_cursor: 'c' }, {})).toBeNull()
  })

  it('ends on an empty page or has_more false', () => {
    const op = list('cursor')
    expect(nextPage(op, {}, { data: [], next_cursor: 'c' }, {})).toBeNull()
    expect(nextPage(op, {}, { data: [1], has_more: false, next_cursor: 'c' }, {})).toBeNull()
  })

  it('steps a page number until the page count', () => {
    const op = list(['page', INT], ['limit', INT])
    const meta = { page: 1, limit: 2, totalItems: 5, totalPages: 3 }
    expect(nextPage(op, { limit: 2 }, { data: [1, 2], meta }, {})).toEqual(
      args({ limit: 2, page: 2 }),
    )
    expect(nextPage(op, { page: 3 }, { data: [5], meta: { ...meta, page: 3 } }, {})).toBeNull()
  })

  it('stops a zero-based page number one earlier', () => {
    const op = list(['page', { type: 'integer', minimum: 0 }])
    const page = { items: [1], totalPages: 2 }
    expect(nextPage(op, {}, page, {})).toEqual(args({ page: 1 }))
    expect(nextPage(op, { page: 1 }, page, {})).toBeNull()
  })

  it('moves the arguments a followed URL carries', () => {
    const op = list(['offset', INT], ['limit', INT], 'q')
    expect(
      argumentsAt(op, { offset: 0, limit: 2, q: 'a' }, 'https://h/x?offset=2&q=b&z=1'),
    ).toEqual({ offset: 2, limit: 2, q: 'b' })
  })

  it('moves lists and JSON the way requests write them', () => {
    const parameters = [
      { name: 'ids', in: 'query', schema: { type: 'array', items: { type: 'integer' } } },
      {
        name: 'tags',
        in: 'query',
        explode: false,
        schema: { type: ['array', 'null'], items: { type: 'string' } },
      },
      { name: 'f', in: 'query', content: { 'application/json': { schema: { type: 'boolean' } } } },
      { name: 'o', in: 'query', schema: { type: 'object' } },
    ]
    const op = buildSource({
      openapi: '3.1.0',
      paths: { '/x': { get: { summary: 's', parameters } } },
    }).operations[0]
    if (op === undefined) throw new Error('no operation')
    const before = { ids: [1], tags: ['old'], f: true, o: { a: '1' } }
    expect(argumentsAt(op, before, 'https://h/x?ids=3&ids=4&tags=a%2Cb,c&f=false&o=z')).toEqual({
      ids: [3, 4],
      tags: ['a,b', 'c'],
      f: false,
      o: { a: '1' },
    })
  })

  it('reads a list written as an anyOf or oneOf branch as a list', () => {
    const ints = { type: 'array', items: { type: 'integer' } }
    const oneOrMany = [{ type: 'string' }, { type: 'array', items: { type: 'string' } }]
    const parameters = [
      { name: 'ids', in: 'query', schema: { anyOf: [ints, { type: 'null' }] } },
      { name: 'tags', in: 'query', schema: { oneOf: oneOrMany } },
      { name: 'o', in: 'query', schema: { anyOf: [{ type: 'object' }, { type: 'null' }] } },
    ]
    const op = buildSource({
      openapi: '3.1.0',
      paths: { '/x': { get: { summary: 's', parameters } } },
    }).operations[0]
    if (op === undefined) throw new Error('no operation')
    const before = { ids: [1], tags: 'old', o: { a: '1' } }
    expect(argumentsAt(op, before, 'https://h/x?ids=3&ids=4&tags=a&tags=b&o=z')).toEqual({
      ids: [3, 4],
      tags: ['a', 'b'],
      o: { a: '1' },
    })
  })

  it('carries a JSON null', () => {
    const flag = { 'application/json': { schema: { type: ['boolean', 'null'] } } }
    const op = buildSource({
      openapi: '3.1.0',
      paths: {
        '/x': { get: { summary: 's', parameters: [{ name: 'f', in: 'query', content: flag }] } },
      },
    }).operations[0]
    if (op === undefined) throw new Error('no operation')
    expect(argumentsAt(op, { f: true }, 'https://h/x?f=null')).toEqual({ f: null })
  })

  it('numbers pages from zero for a zero default with no minimum', () => {
    const op = list(['page', { type: 'integer', default: 0 }])
    expect(nextPage(op, {}, { items: [1], page: 1, total_pages: 2 }, {})).toBeNull()
  })

  it('numbers a page count from the first page, not the default', () => {
    const op = list(['page', { type: 'integer', minimum: 1, default: 2 }])
    const body = { items: [1], page: 2, total_pages: 2 }
    expect(nextPage(op, {}, body, {})).toBeNull()
    expect(nextPage(op, {}, { ...body, page: 1 }, {})).toEqual(args({ page: 2 }))
  })

  it('reads a last page as the final page number, not a count', () => {
    const op = list(['page', { type: 'integer', minimum: 0 }])
    const page = { items: [1], last_page: 2 }
    expect(nextPage(op, { page: 1 }, page, {})).toEqual(args({ page: 2 }))
    expect(nextPage(op, { page: 2 }, page, {})).toBeNull()
    const oneBased = list(['page', INT])
    expect(nextPage(oneBased, { page: 2 }, { last_page: 3 }, {})).toEqual(args({ page: 3 }))
    expect(nextPage(oneBased, { page: 3 }, { last_page: 3 }, {})).toBeNull()
  })

  it('advances an offset by the records until a short page', () => {
    const op = list(['offset', INT], ['limit', INT])
    expect(nextPage(op, { limit: 2 }, [{ id: 1 }, { id: 2 }], {})).toEqual(
      args({ limit: 2, offset: 2 }),
    )
    expect(nextPage(op, { limit: 2, offset: 2 }, [{ id: 3 }], {})).toBeNull()
    expect(nextPage(op, { offset: 2 }, { results: [1, 2], total: 4 }, {})).toBeNull()
  })

  it('reads a date named start as no offset', () => {
    const op = list(['start', { type: 'string', format: 'date-time' }])
    expect(nextPage(op, {}, [{ id: 1 }], {})).toBeNull()
  })

  it('takes the last record id for starting_after', () => {
    const op = list('starting_after', ['limit', INT])
    const page = { objects: [{ id: 'a' }, { id: 'b' }] }
    expect(nextPage(op, {}, page, {})).toEqual(args({ starting_after: 'b' }))
    expect(nextPage(op, { starting_after: 'b' }, page, {})).toBeNull()
  })

  it('ends when nothing names a next page', () => {
    expect(nextPage(list('q'), {}, { data: [1, 2] }, {})).toBeNull()
    expect(nextPage(list(['page', INT]), {}, { ok: true }, {})).toBeNull()
  })
})

describe('recordsOf', () => {
  it.each<[JsonValue, JsonValue[] | null]>([
    [
      [1, 2],
      [1, 2],
    ],
    [{ data: [1], meta: { tags: ['x'] } }, [1]],
    [{ result: { items: [3] } }, [3]],
    [{ rows_x: [4], links: [] }, [4]],
    [{ a: [1], b: [2] }, null],
    ['text', null],
  ])('finds the records of %j', (page, records) => {
    expect(recordsOf(page)).toEqual(records)
  })
})
