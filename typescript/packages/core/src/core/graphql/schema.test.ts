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
import { graphqlSync } from 'graphql/graphql.js'
import { getIntrospectionQuery } from 'graphql/utilities/getIntrospectionQuery.js'
import type { JsonObject } from '../../types.ts'
import { GraphQLSpecError } from './errors.ts'
import { inputTypes, nullable, schemaFromIntrospection, schemaFromSdl } from './schema.ts'
import { generateSource } from './spec.ts'

const SDL = `
  type Query {
    "Find issues."
    issues("Narrow them." filter: Filter, order: Order = NEWEST): [Issue!]!
  }
  type Issue { id: ID! title: String! }
  "A point in time."
  scalar DateTime
  "How to sort."
  enum Order { NEWEST OLDEST }
  "What to keep."
  input Filter {
    "Part of the title."
    title: String
    ids: [ID!]!
    after: DateTime
    order: Order! = OLDEST
    parent: Filter
  }
`

it("writes a schema's input types as JSON Schemas that name each other", () => {
  expect(inputTypes(schemaFromSdl(SDL))).toMatchObject({
    types: {
      DateTime: { title: 'DateTime', description: 'A point in time.' },
      Order: { type: 'string', enum: ['NEWEST', 'OLDEST'], description: 'How to sort.' },
      Filter: {
        type: 'object',
        properties: {
          title: { type: ['string', 'null'], description: 'Part of the title.' },
          ids: { type: 'array', items: { type: ['string', 'integer'] } },
          after: { anyOf: [{ $ref: '#/types/DateTime' }, { type: 'null' }] },
          order: { $ref: '#/types/Order', default: 'OLDEST' },
          parent: { anyOf: [{ $ref: '#/types/Filter' }, { type: 'null' }] },
        },
        required: ['ids'],
        description: 'What to keep.',
      },
    },
  })
})

it('reads from introspection what it reads from the SDL', () => {
  const schema = schemaFromSdl(SDL)
  const { data } = graphqlSync({ schema, source: getIntrospectionQuery() })
  const introspected = schemaFromIntrospection(data as unknown as JsonObject)
  const sorted = (one: typeof schema) =>
    Object.entries(inputTypes(one).types as JsonObject).sort(([a], [b]) => (a < b ? -1 : 1))
  expect(sorted(introspected)).toEqual(sorted(schema))
  const source = (one: typeof schema) => generateSource('https://example.invalid', one)
  expect(source(introspected)).toEqual(source(schema))
})

it.each([
  () => schemaFromSdl('type Query {'),
  () => schemaFromSdl('type Query { a: Missing }'),
  () => schemaFromIntrospection({}),
])('refuses what is no schema, case %#', (read) => {
  expect(read).toThrow(new GraphQLSpecError('invalid GraphQL schema'))
})

it.each([
  [{ type: 'string' }, { type: ['string', 'null'] }],
  [{ type: ['string', 'integer'] }, { type: ['string', 'integer', 'null'] }],
  [
    { type: 'string', enum: ['A'] },
    { type: ['string', 'null'], enum: ['A', null] },
  ],
  [{ $ref: '#/types/A' }, { anyOf: [{ $ref: '#/types/A' }, { type: 'null' }] }],
  [{ not: { type: 'null' } }, {}],
  [{ title: 'Date' }, { title: 'Date' }],
])('lets %j be null too', (schema, expected) => {
  expect(nullable(schema)).toEqual(expected)
})
