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
import { MAX_SELECTION_FIELDS } from './constants.ts'
import { type Generated, generated, rootFields } from './generate.ts'
import { schemaFromSdl } from './schema.ts'

/** The operations of a schema. */
function all(sdl: string): Generated[] {
  return rootFields(schemaFromSdl(sdl)).map(generated)
}

/** The fields a generated operation asks for the query `field` of a schema. */
function asked(types: string, field = 'item: Item'): string | null | undefined {
  return all(`type Query { ${field} } ${types}`)[0]?.selection
}

it('takes the arguments of its field as variables', () => {
  const [item, bare] = all(`
    type Query {
      item(id: ID!, size: Int! = 5, tags: [String!]! = [], note: String = "a"): Int
      bare: Int
    }
  `)
  expect(item).toMatchObject({
    document:
      'query item($id: ID!, $size: Int, $tags: [String!], $note: String) { item(id: $id, size: $size, tags: $tags, note: $note)',
    selection: null,
  })
  expect(bare?.document).toBe('query bare { bare')
})

it.each([
  ['its own scalars and enums', 'type Item { id: ID! kind: Kind owner: Item } enum Kind { A B }'],
  ['no field it has retired', 'type Item { id: ID! kind: Int old: Int @deprecated(reason: "x") }'],
  ['no field that needs an argument', 'type Item { id: ID! kind: Int size(unit: String!): Int }'],
])('asks a type for %s', (_, types) => {
  expect(asked(types)).toBe('{ id kind }')
})

it('looks through a type with no id to what it holds', () => {
  const connection = `
    type Items { edges: [Edge] nodes: [Item] total: Int page: Page }
    type Edge { cursor: String node: Item }
    type Page { next: String }
    type Item { id: ID! name: String owner: Owner }
    type Owner { id: ID! }
  `
  expect(asked(connection, 'items: Items')).toBe('{ nodes { id name } total page { next } }')
  expect(asked(connection.replace('nodes: [Item]', ''), 'items: Items')).toBe(
    '{ edges { cursor node { id name } } total page { next } }',
  )
})

it('stops where types with no id hold each other', () => {
  expect(asked('type Item { a: Int next: Next } type Next { b: Int back: Item }')).toBe(
    '{ a next { b } }',
  )
  const deep = Array.from(
    { length: 7 },
    (_, i) => `type T${String(i)} { v${String(i)}: Int next: T${String(i + 1)} }`,
  )
  expect(asked(`${deep.join(' ')} type T7 { v7: Int }`, 'item: T0')).toBe(
    '{ v0 next { v1 next { v2 next { v3 next { v4 } } } } }',
  )
  expect(
    asked('type Item { id: ID @deprecated(reason: "x") in: Inner } type Inner { id: ID }'),
  ).toBe('{ in { id } }')
  expect(asked('type Item { a(x: Int!): Int }')).toBe('{ __typename }')
})

it('asks each member of a union for what all of them have', () => {
  const union = `
    union Item = Issue | Pull
    type Issue { id: ID! title: String! state: IssueState number: Int }
    type Pull { id: ID! title: String! state: PullState number: String }
    enum IssueState { OPEN } enum PullState { MERGED }
  `
  expect(asked(union)).toBe('{ __typename ... on Issue { id title } ... on Pull { id title } }')
  expect(asked('union Item = A | B type A { a: Int } type B { b: Int }')).toBe('{ __typename }')
})

it('says what else each type it asks offers, the nearest to an answer last', () => {
  const [one] = all(`
    type Query { items: Items }
    type Items { nodes: [Item] edges: [Edge] }
    type Edge { node: Item }
    type Item { id: ID! owner: Owner parent: Item }
    type Owner { id: ID! }
  `)
  expect([...(one?.further ?? [])]).toEqual([
    ['Item', ['owner', 'parent']],
    ['Items', ['edges']],
  ])
})

it('asks for so many fields at most, however many a schema would unfold to', () => {
  const fields = (type: string) =>
    Array.from({ length: 20 }, (_, i) => `f${String(i)}: ${type}`).join(' ')
  const wide = Array.from(
    { length: 4 },
    (_, i) => `type T${String(i)} { ${fields(`T${String(i + 1)}`)} }`,
  )
  const [one] = all(`type Query { item: T0 } ${wide.join(' ')} type T4 { ${fields('Int')} }`)
  const asking = one?.selection?.match(/\bf\d+\b(?! \{)/g) ?? []
  expect(asking).toHaveLength(MAX_SELECTION_FIELDS)
  expect(one?.further.get('T0')).toEqual([
    'f1',
    'f2',
    'f3',
    'f4',
    'f5',
    'f6',
    'f7',
    'f8',
    'f9',
    'f10',
    'f11',
    'f12',
    'f13',
    'f14',
    'f15',
    'f16',
    'f17',
    'f18',
    'f19',
  ])

  const members = Array.from({ length: MAX_SELECTION_FIELDS + 1 }, (_, i) => `M${String(i)}`)
  const types = members.map((name) => `type ${name} { id: ID! }`).join(' ')
  expect(asked(`union Item = ${members.join(' | ')} ${types}`)).toBe('{ __typename }')
})

it('leaves subscriptions out', () => {
  const schema = schemaFromSdl(
    'type Query { a: Int } type Mutation { b: Int } type Subscription { c: Int }',
  )
  expect(rootFields(schema).map(({ kind, name }) => [kind, name])).toEqual([
    ['query', 'a'],
    ['mutation', 'b'],
  ])
})
