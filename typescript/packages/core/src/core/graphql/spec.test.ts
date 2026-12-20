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

import { expect, it } from 'vitest'
import { GraphQLSpecError } from './errors.ts'
import { buildSource } from './spec.ts'

it('keeps the document, query names and response keys', () => {
  const document = `
    fragment Viewer on Query { viewer { name } }
    query ListPRsByID($id: ID!) {
      prs: pullRequests(id: $id) { title }
      kind: __typename
      ...Viewer
    }
    query WhoAmI { ...Viewer }
  `
  const source = buildSource(document)
  expect(source.document).toBe(document)
  expect(source.operations).toHaveLength(2)
  const [first, second] = source.operations
  expect(first?.name).toBe('list-prs-by-id')
  expect(first?.operationId).toBe('ListPRsByID')
  expect(first?.description).toBe('GraphQL query ListPRsByID')
  expect(first?.inputSchema).toEqual({
    type: 'object',
    properties: { id: { type: ['string', 'integer'] } },
    required: ['id'],
  })
  expect(first?.outputSchema).toEqual({
    type: 'object',
    properties: { prs: {}, kind: { type: 'string' } },
  })
  expect(second?.operationId).toBe('WhoAmI')
  expect(second?.inputSchema).toEqual({ type: 'object', properties: {} })
  expect(second?.outputSchema).toBeNull()
})

it('preserves variable defaults and JSON inputs', () => {
  const [query] = buildSource(`
    query Search(
      $tags: [String!]!, $criteria: Criteria!, $limit: Int! = 0,
      $active: Boolean = false, $points: [[Float]!] = null,
      $order: Order = {by: CREATED, priorities: [2, 1]}
    ) {
      items(tags: $tags, criteria: $criteria, limit: $limit, active: $active,
            points: $points, order: $order) { id }
    }
  `).operations
  expect(query?.inputSchema).toEqual({
    type: 'object',
    properties: {
      tags: { type: 'array', items: { type: 'string' } },
      criteria: { not: { type: 'null' } },
      limit: { type: 'integer', default: 0 },
      active: { type: ['boolean', 'null'], default: false },
      points: {
        type: ['array', 'null'],
        items: { type: 'array', items: { type: ['number', 'null'] } },
        default: null,
      },
      order: { default: { by: 'CREATED', priorities: [2, 1] } },
    },
    required: ['tags', 'criteria'],
  })
  expect(query?.outputSchema).toEqual({ type: 'object', properties: { items: {} } })
})

it('keeps list and item nullability independent of default values', () => {
  const [query] = buildSource(`
    query Search(
      $term: String = null, $ids: [ID] = ["id", null], $filter: Filter = null,
      $levels: [Int]! = [1, null], $labels: [String!]
    ) {
      items(term: $term, ids: $ids, filter: $filter,
            levels: $levels, labels: $labels) { id }
    }
  `).operations
  expect(query?.inputSchema).toEqual({
    type: 'object',
    properties: {
      term: { type: ['string', 'null'], default: null },
      ids: {
        type: ['array', 'null'],
        items: { type: ['string', 'integer', 'null'] },
        default: ['id', null],
      },
      filter: { default: null },
      levels: { type: 'array', items: { type: ['integer', 'null'] }, default: [1, null] },
      labels: { type: ['array', 'null'], items: { type: 'string' } },
    },
  })
})

it('keeps variable names local and object keys literal', () => {
  const [first, second] = buildSource(`
    query One($constructor: String!) { __proto__: item(id: $constructor) }
    query Two($constructor: toString) { constructor: item(id: $constructor) }
  `).operations
  expect(first?.outputSchema).toEqual({ type: 'object', properties: { ['__proto__']: {} } })
  expect(second?.inputSchema.properties).toEqual({ constructor: {} })
})

it.each([
  '{ viewer }',
  'query { viewer }',
  'query _ { viewer }',
  'fragment Viewer on Query { viewer }',
  'query A { viewer } mutation B { update }',
  'subscription Listen { event }',
  'query A { viewer } type Query { viewer: String }',
  'query A { viewer } query A { me }',
  'query LoadUser { viewer } query load_user { me }',
  'query A($x: Int, $x: String) { viewer }',
  'query A { ...F } fragment F on Query { a } fragment F on Query { b }',
])('rejects unsupported documents: %s', (document) => {
  expect(() => buildSource(document)).toThrow(GraphQLSpecError)
})

it.each([
  'query A { item(value: "private-value" }',
  '"Description" query A { viewer }',
  'query A("Description" $id: ID!) { item(id: $id) }',
  'query A { ...F } "Description" fragment F on Query { viewer }',
])('rejects unsupported syntax without echoing the document: %s', (document) => {
  expect(() => buildSource(document)).toThrow(new GraphQLSpecError('invalid GraphQL document'))
})

it('types only selected fields and merges fragments with a supplied schema', () => {
  const sdl = `
    type Query { users: [User]!, user: User }
    enum Status { OPEN CLOSED }
    scalar Date
    type User {
      id: ID!, status: Status, updated: Date!, scores: [[Float!]!]
      active: Boolean!, age: Int, hidden: String
    }
  `
  const document = `
    fragment Details on User { id scores updated }
    query Users($show: Boolean!) {
      members: users { ...Details }
      members: users { ... on User { key: id status } ...Details }
      user @include(if: $show) { __typename active age }
    }
  `
  const [query] = buildSource(document, sdl).operations
  expect(query?.outputSchema).toEqual({
    type: 'object',
    properties: {
      members: {
        type: 'array',
        items: {
          type: ['object', 'null'],
          properties: {
            id: { type: 'string' },
            scores: {
              type: ['array', 'null'],
              items: { type: 'array', items: { type: 'number' } },
            },
            updated: { not: { type: 'null' } },
            key: { type: 'string' },
            status: { type: ['string', 'null'], enum: ['OPEN', 'CLOSED', null] },
          },
        },
      },
      user: {
        type: ['object', 'null'],
        properties: {
          __typename: { type: 'string' },
          active: { type: 'boolean' },
          age: { type: ['integer', 'null'] },
        },
      },
    },
  })
})

it.each([
  'type Query { private_value: Missing }',
  'type Query { private_value: String }',
  'type Query { private_value: }',
  'type Query { viewer: String }',
])('validates without quoting the document or schema: %s', (sdl) => {
  const build = () => buildSource('query PrivateQuery { viewer { id } }', sdl)
  expect(build).toThrow(GraphQLSpecError)
  expect(build).toThrow(/schema/)
  expect(build).not.toThrow(/private/i)
})

it('limits fragment expansion in result schemas', () => {
  let document = 'query A { ...F13 } fragment F0 on Query { id }'
  for (let i = 1; i <= 13; i++) {
    const previous = `...F${String(i - 1)}`
    document += `fragment F${String(i)} on Query { a: child { ${previous} } b: child { ${previous} } }`
  }
  expect(() => buildSource(document, 'type Query { id: String child: Query }')).toThrow(/too large/)
})

it('charges repeated enum values against the result schema budget', () => {
  const values = Array.from({ length: 100 }, (_, i) => 'V' + String(i)).join(' ')
  const fields = Array.from({ length: 100 }, (_, i) => 'f' + String(i) + ': states').join(' ')
  const sdl = 'type Query { states: [State!]! } enum State { ' + values + ' }'
  expect(() => buildSource('query A { ' + fields + ' }', sdl)).toThrow(/too large/)
})

it.each([
  'query Q { ' + 'id '.repeat(225) + '}',
  'query Q { ' + '... on Query { same: id } '.repeat(225) + '}',
  'query Q { ' + '...F '.repeat(225) + '} fragment F on Query { id }',
])('checks validation work before comparing fields, case %#', (document) => {
  expect(() => buildSource(document, 'type Query { id: ID! }')).toThrow(/comparison limit/)
})

it('allows many distinct response keys without spending the comparison budget', () => {
  const fields = Array.from({ length: 300 }, (_, i) => 'k' + String(i) + ': id').join(' ')
  const source = buildSource('query Q { ' + fields + ' }', 'type Query { id: ID! }')
  expect(source.operations[0]?.name).toBe('q')
})
