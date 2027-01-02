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
import { requestOf } from './request.ts'
import { schemaFromSdl } from './schema.ts'
import { buildSource, generateSource } from './spec.ts'
import type { GraphQLOperation } from './types.ts'

/** The first operation made of a schema's queries. */
function first(sdl: string): GraphQLOperation {
  const [operation] = generateSource('https://example.invalid', schemaFromSdl(sdl)).operations
  if (operation === undefined) throw new Error('expected an operation')
  return operation
}

it('sends the document of an operation the host wrote as it is', async () => {
  const [operation] = buildSource('query Find($select: Int) { find(a: $select) }').operations
  if (operation === undefined) throw new Error('expected an operation')
  expect(await requestOf(operation, { select: 1 })).toEqual({
    document: operation.document,
    variables: { select: 1 },
  })
})

it('asks for the fields its select input names', async () => {
  const team = first('type Query { team(id: ID!): Team } type Team { id: ID! lead: Team }')
  const start = 'query team($id: ID!) { team(id: $id)'
  for (const args of [{ id: 'a' }, { id: 'a', select: null }])
    expect(await requestOf(team, args)).toEqual({
      document: `${start} { id } }`,
      variables: { id: 'a' },
    })
  const { document, variables } = await requestOf(team, { id: 'a', select: 'lead { id }' })
  expect(document.replace(/\s+/g, ' ')).toBe(`${start} { lead { id } } }`)
  expect(variables).toEqual({ id: 'a' })
  await expect(requestOf(team, { id: 'a', select: 'lead {' })).rejects.toThrow(
    'select: Syntax Error: Expected Name, found "}".',
  )
})

it('keeps an argument named select apart', async () => {
  const find = first('type Query { find(select: String): Team } type Team { id: ID! name: Int }')
  const { document, variables } = await requestOf(find, { select: 'a', __select: 'name' })
  expect(document.replace(/\s+/g, ' ')).toBe(
    'query find($select: String) { find(select: $select) { name } }',
  )
  expect(variables).toEqual({ select: 'a' })
})
