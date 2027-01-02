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
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import type { JsonObject } from '../../types.ts'
import { MAX_OPERATIONS } from './constants.ts'
import { GraphQLSpecError } from './errors.ts'
import { schemaFromSdl } from './schema.ts'
import { buildSource, generateSource, savedSource } from './spec.ts'
import type { GraphQLOperation } from './types.ts'

const ENDPOINT = 'https://example.invalid/graphql'

it('keeps the document, query names and response keys', () => {
  const document = `
    fragment Viewer on Query { viewer { ...Person } }
    fragment Person on User { name }
    query ListPRsByID($id: ID!) {
      prs: pullRequests(id: $id) { title }
      kind: __typename
      ...Viewer
    }
    query WhoAmI { viewer { ...Person } }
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
  expect(second?.outputSchema).toEqual({ type: 'object', properties: { viewer: {} } })
  const names = (text = '') => [...text.matchAll(/^(?:query|fragment) (\w+)/gm)].map(([, n]) => n)
  expect(names(first?.document)).toEqual(['ListPRsByID', 'Viewer', 'Person'])
  expect(names(second?.document)).toEqual(['WhoAmI', 'Person'])
  expect(
    buildSource('query A { ...F } fragment F on Query { b }').operations[0]?.outputSchema,
  ).toBe(null)
})

it('follows a chain of fragments however long, and sends them as the document orders them', () => {
  const chain = Array.from({ length: 10_000 }, (_, i) =>
    i === 0
      ? 'fragment F0 on Query { id }'
      : `fragment F${String(i)} on Query { ...F${String(i - 1)} }`,
  )
  const [query] = buildSource(['query Q { ...F9999 }', ...chain].join('\n')).operations
  const sent = [...(query?.document ?? '').matchAll(/^fragment (\w+)/gm)].map(([, name]) => name)
  expect(sent).toEqual(chain.map((_, i) => `F${String(i)}`))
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
  'mutation { update }',
  'subscription Listen { event }',
  'query A { viewer } type Query { viewer: String }',
  'query A { viewer } query A { me }',
  'query LoadUser { viewer } query load_user { me }',
  'query A($x: Int, $x: String) { viewer }',
  'query A { ...F } fragment F on Query { a } fragment F on Query { b }',
])('rejects unsupported documents: %s', (document) => {
  expect(() => buildSource(document)).toThrow(GraphQLSpecError)
})

it('says what is wrong with a document', () => {
  const schema = schemaFromSdl('type Query { viewer: String }')
  expect(() => buildSource('query A { viewer ')).toThrow(
    new GraphQLSpecError('invalid GraphQL document: Syntax Error: Expected Name, found <EOF>.'),
  )
  expect(() => buildSource('query A { viewer { id } }', schema)).toThrow(
    new GraphQLSpecError(
      'GraphQL document does not match schema: Field "viewer" must not have a selection since type "String" has no subfields.',
    ),
  )
})

it('reads a mutation as an operation that writes', () => {
  const [read, write] = buildSource(
    'query Team { team { id } } mutation RenameTeam($name: String!) { rename(name: $name) { id } }',
  ).operations
  expect(read?.write).toBe(false)
  expect(write).toMatchObject({
    name: 'rename-team',
    operationId: 'RenameTeam',
    description: 'GraphQL mutation RenameTeam',
    write: true,
  })
})

it('describes an operation by its own text, the comment above it, or its one field', () => {
  const schema = schemaFromSdl(`
    type Query {
      "Find a team."
      team("Which team." id: ID!, "How many members." first: Int = 10): String
    }
  `)
  const document = `
    "The team to report on."
    query Described("The one in the URL." $id: ID!) { team(id: $id) }

    # Reads a team
    # by its id.
    query Commented($id: ID!) { team(id: $id) }

    # Not about the query below.

    query Plain($id: ID!, $first: Int) { team(id: $id, first: $first) }
    query Two($id: ID!) { a: team(id: $id) b: team(id: $id) }
  `
  const { operations } = buildSource(document, schema)
  expect(operations.map((op) => op.description)).toEqual([
    'The team to report on.',
    'Reads a team\nby its id.',
    'Find a team.',
    'GraphQL query Two',
  ])
  const id = { type: ['string', 'integer'] }
  expect(operations[0]?.inputSchema.properties).toEqual({
    id: { ...id, description: 'The one in the URL.' },
  })
  expect(operations[2]?.inputSchema.properties).toEqual({
    id: { ...id, description: 'Which team.' },
    first: { type: ['integer', 'null'], description: 'How many members.', default: 10 },
  })
  expect(operations[0]?.document).toBe('query Described($id: ID!) {\n  team(id: $id)\n}')
})

it("writes a variable's enums and input objects in place", () => {
  const schema = schemaFromSdl(`
    type Query { issues(filter: Filter, order: Order! = NEWEST, after: Cursor): [String] }
    "How to sort."
    enum Order { NEWEST OLDEST }
    scalar Cursor
    input Filter {
      "Part of the title."
      title: String
      states: [State!] = [OPEN]
      team: TeamFilter!
    }
    input TeamFilter { key: String! }
    enum State { OPEN CLOSED }
  `)
  const [issues] = buildSource(
    `query Issues($filter: Filter, $order: Order! = OLDEST, $after: Cursor) {
      issues(filter: $filter, order: $order, after: $after)
    }`,
    schema,
  ).operations
  expect(issues?.inputSchema).toEqual({
    type: 'object',
    properties: {
      filter: {
        type: ['object', 'null'],
        properties: {
          title: { type: ['string', 'null'], description: 'Part of the title.' },
          states: {
            type: ['array', 'null'],
            items: { type: 'string', enum: ['OPEN', 'CLOSED'] },
            default: ['OPEN'],
          },
          team: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
        },
        required: ['team'],
      },
      order: {
        type: 'string',
        enum: ['NEWEST', 'OLDEST'],
        description: 'How to sort.',
        default: 'OLDEST',
      },
      after: { title: 'Cursor' },
    },
  })
})

it('keeps an input type that contains itself under $defs', () => {
  const schema = schemaFromSdl(`
    type Query { issues(filter: Filter): [String] }
    input Filter { title: String any: [Filter!] not: Filter }
  `)
  const [issues] = buildSource(
    'query Issues($filter: Filter) { issues(filter: $filter) }',
    schema,
  ).operations
  const itself = { $ref: '#/$defs/Filter' }
  const properties = {
    title: { type: ['string', 'null'] },
    any: { type: ['array', 'null'], items: itself },
    not: { anyOf: [itself, { type: 'null' }] },
  }
  expect(issues?.inputSchema).toEqual({
    type: 'object',
    properties: { filter: { type: ['object', 'null'], properties } },
    $defs: { Filter: { type: 'object', properties } },
  })
})

it('keeps the operations named, by command or by their own name', () => {
  const document = 'query ListTeams { teams } query GetTeam { team } mutation AddTeam { add }'
  const names = (selected: string[] | null) =>
    buildSource(document, null, selected).operations.map((op) => op.operationId)
  expect(names(null)).toEqual(['ListTeams', 'GetTeam', 'AddTeam'])
  expect(names(['AddTeam', 'list-teams'])).toEqual(['ListTeams', 'AddTeam'])
  expect(() => names(['remove-team'])).toThrow(
    new GraphQLSpecError("no operation named 'remove-team'"),
  )
  const many = Array.from({ length: MAX_OPERATIONS + 1 }, (_, i) => `query Q${String(i)} { a }`)
  expect(() => buildSource(many.join(' '))).toThrow(/operations selected; narrow them/)
  expect(buildSource(many.join(' '), null, ['q7']).operations).toHaveLength(1)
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
  const [query] = buildSource(document, schemaFromSdl(sdl)).operations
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

it('leaves out the schema of an answer that takes too much to describe', () => {
  let nested = 'query A { ...F13 } query Small { id } fragment F0 on Query { id }'
  for (let i = 1; i <= 13; i++) {
    const previous = `...F${String(i - 1)}`
    nested += `fragment F${String(i)} on Query { a: child { ${previous} } b: child { ${previous} } }`
  }
  const child = schemaFromSdl('type Query { id: String child: Query }')
  const answers = (document: string, schema = child) =>
    buildSource(document, schema).operations.map((op) => op.outputSchema)
  const small = { type: 'object', properties: { id: { type: ['string', 'null'] } } }
  expect(answers(nested)).toEqual([null, small])
  const values = Array.from({ length: 100 }, (_, i) => 'V' + String(i)).join(' ')
  const fields = Array.from({ length: 100 }, (_, i) => 'f' + String(i) + ': states').join(' ')
  const states = schemaFromSdl(`type Query { states: [State!]! } enum State { ${values} }`)
  expect(answers(`query A { ${fields} }`, states)).toEqual([null])
})

it.each([
  'query Q { ' + 'id '.repeat(225) + '}',
  'query Q { ' + '... on Query { same: id } '.repeat(225) + '}',
  'query Q { ' + '...F '.repeat(225) + '} fragment F on Query { id }',
])('checks validation work before comparing fields, case %#', (document) => {
  const schema = schemaFromSdl('type Query { id: ID! }')
  expect(() => buildSource(document, schema)).toThrow(/comparison limit/)
})

/** `make` for each number below `count`, one after another. */
function each(count: number, make: (index: string) => string): string {
  return Array.from({ length: count }, (_, index) => make(String(index))).join('\n')
}

it('only names the types of inputs that take too much to describe', () => {
  const schema = schemaFromSdl(
    `type Query { a(in: Big!, id: ID): ID } input Big { ${each(700, (i) => `f${i}: ID`)} }`,
  )
  const [query] = buildSource(
    'query Q($in: Big!, $id: ID) { a(in: $in, id: $id) }',
    schema,
  ).operations
  expect(query?.inputSchema).toEqual({
    type: 'object',
    properties: { in: { title: 'Big' }, id: { type: ['string', 'integer', 'null'] } },
    required: ['in'],
  })
  expect(() => buildSource(`query Q(${each(2_500, (i) => `$v${i}: ID`)}) { a }`)).toThrow(
    "GraphQL operation 'Q' has too many variables",
  )
})

it('refuses operations whose inputs take too much together', () => {
  const schema = schemaFromSdl(
    `type Query { a(in: Big): ID } input Big { ${each(300, (i) => `f${i}: ID`)} }`,
  )
  const queries = (count: number) =>
    each(count, (i) => `query Q${i}($in: Big) { k${i}: a(in: $in) }`)
  expect(buildSource(queries(20), schema).operations).toHaveLength(20)
  expect(() => buildSource(queries(700), schema)).toThrow(
    "the selected operations' inputs expand past 1000000 nodes; narrow them with operations",
  )
})

it('stops where operations take more memory than the workspace has', async () => {
  const fields = each(300, (i) => `f${i}: ID`)
  const taking = schemaFromSdl(`type Query { a(in: Big): ID } input Big { ${fields} }`)
  const queries = each(20, (i) => `query Q${i}($in: Big) { k${i}: a(in: $in) }`)
  const giving = schemaFromSdl(
    `type Query { ${each(20, (i) => `q${i}: Big`)} } type Big { ${fields} }`,
  )
  const budget = new MemoryBudget(100_000, () => 0)
  for (const build of [
    () => buildSource(queries, taking),
    () => generateSource(ENDPOINT, giving),
  ]) {
    expect(build().operations).toHaveLength(20)
    await expect(runWithMemory(budget, async () => Promise.resolve(build()))).rejects.toThrow(
      'the selected operations take more memory than is left; narrow them with operations',
    )
  }
})

it('allows many distinct response keys without spending the comparison budget', () => {
  const fields = Array.from({ length: 300 }, (_, i) => 'k' + String(i) + ': id').join(' ')
  const schema = schemaFromSdl('type Query { id: ID! }')
  const source = buildSource('query Q { ' + fields + ' }', schema)
  expect(source.operations[0]?.name).toBe('q')
})

const TRACKER = `
  type Query {
    "The teams you belong to."
    teams("How many." first: Int = 50): TeamConnection!
    team(id: ID!): Team
    version: String!
    find(select: String!): Team
  }
  type Mutation {
    "Rename a team."
    team(id: ID!, input: TeamInput!): TeamPayload!
  }
  type TeamConnection { nodes: [Team!]! edges: [TeamEdge!]! pageInfo: PageInfo! }
  type TeamEdge { cursor: String! node: Team! }
  type PageInfo { hasNextPage: Boolean! endCursor: String }
  type Team { id: ID! name: String! lead: User parent: Team }
  type User { id: ID! name: String! }
  type TeamPayload { success: Boolean! team: Team }
  input TeamInput { name: String! }
`

it('makes an operation of each query and mutation of an endpoint', () => {
  const { document, operations } = generateSource(ENDPOINT, schemaFromSdl(TRACKER))
  expect(document).toBe(ENDPOINT)
  expect(operations.map((op) => [op.name, op.operationId, op.write, op.description])).toEqual([
    ['teams', 'teams', false, 'The teams you belong to.'],
    ['team', 'team', false, 'GraphQL query team'],
    ['version', 'version', false, 'GraphQL query version'],
    ['find', 'find', false, 'GraphQL query find'],
    ['mutation-team', 'team', true, 'Rename a team.'],
  ])
  const [teams, team, version, find, rename] = operations
  expect(teams).toMatchObject({
    document: 'query teams($first: Int) { teams(first: $first)',
    selection: '{ nodes { id name } pageInfo { hasNextPage endCursor } }',
    inputSchema: {
      properties: {
        first: { type: ['integer', 'null'], description: 'How many.', default: 50 },
        select: {
          type: 'string',
          description:
            'Fields to return, as GraphQL writes them: `id owner { name }`. Without it, `{ nodes { id name } pageInfo { hasNextPage endCursor } }`. Team also has lead, parent. TeamConnection also has edges.',
        },
      },
    },
    outputSchema: {
      properties: {
        teams: {
          type: 'object',
          properties: {
            nodes: { type: 'array' },
            pageInfo: { type: 'object' },
          },
        },
      },
    },
  })
  expect(team?.inputSchema.required).toEqual(['id'])
  expect(version).toMatchObject({ document: 'query version { version }', selection: null })
  expect(version?.inputSchema).toEqual({ type: 'object', properties: {} })
  expect(Object.keys(find?.inputSchema.properties ?? {})).toEqual(['select', '__select'])
  expect(rename).toMatchObject({
    document: 'mutation team($id: ID!, $input: TeamInput!) { team(id: $id, input: $input)',
    selection: '{ success team { id name } }',
    inputSchema: {
      properties: {
        input: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      },
      required: ['id', 'input'],
    },
  })
})

it('keeps the operations of an endpoint that are named', () => {
  const schema = schemaFromSdl(TRACKER)
  const names = (selected: string[]) =>
    generateSource(ENDPOINT, schema, selected).operations.map((op) => op.name)
  expect(names(['version', 'team'])).toEqual(['team', 'version', 'mutation-team'])
  expect(names(['mutation-team'])).toEqual(['mutation-team'])
  expect(() => names(['teem'])).toThrow(new GraphQLSpecError("no operation named 'teem'"))
  expect(() => generateSource(ENDPOINT, schemaFromSdl('scalar Date'))).toThrow(
    new GraphQLSpecError('the GraphQL schema has no query or mutation'),
  )
  const many = Array.from({ length: MAX_OPERATIONS + 1 }, (_, i) => `q${String(i)}: Int`)
  const large = schemaFromSdl(`type Query { ${many.join(' ')} }`)
  expect(() => generateSource(ENDPOINT, large)).toThrow(/operations selected; narrow them/)
  expect(generateSource(ENDPOINT, large, ['q7']).operations).toHaveLength(1)
})

it.each<[string, string, string, JsonObject]>([
  [
    'an argument that takes no null, though it has a default',
    'find(n: Int! = 2): Int',
    'query Q($n: Int) { find(n: $n) }',
    { type: 'integer', default: 2 },
  ],
  [
    'an argument that takes null',
    'find(n: Int = 2): Int',
    'query Q($n: Int) { find(n: $n) }',
    { type: ['integer', 'null'], default: 2 },
  ],
  [
    'a field of an input that takes no null',
    'find(by: By): Int',
    'query Q($n: Int = 1) { find(by: { n: $n }) }',
    { type: 'integer', default: 1 },
  ],
  [
    'an argument within a fragment',
    'find("How many." n: Int = 2): Int',
    'query Q($n: Int) { ...F } fragment F on Query { find(n: $n) }',
    { type: ['integer', 'null'], description: 'How many.', default: 2 },
  ],
  [
    'arguments whose defaults differ',
    'find(n: Int = 1): Int more(n: Int = 2): Int',
    'query Q($n: Int) { find(n: $n) more(n: $n) }',
    { type: ['integer', 'null'] },
  ],
  [
    'arguments whose defaults are the same',
    'find(n: Int = 1): Int more(n: Int = 1): Int',
    'query Q($n: Int) { find(n: $n) more(n: $n) }',
    { type: ['integer', 'null'], default: 1 },
  ],
  [
    'an argument with a default, and part of a value',
    'find(n: Int = 1, by: Any): Int',
    'query Q($n: Int) { find(n: $n, by: { n: $n }) }',
    { type: ['integer', 'null'] },
  ],
])('types a variable that goes to %s', (_, field, document, expected) => {
  const schema = schemaFromSdl(
    `type Query { ${field} } input By { n: Int! = 1 } input Any { n: Int }`,
  )
  const [operation] = buildSource(document, schema).operations
  expect(operation?.inputSchema.properties).toEqual({ n: expected })
})

it('lets a scalar of the schema take null only where the schema does', () => {
  const schema = schemaFromSdl(`
    "A day." scalar Day
    input Span { from: Day! to: Day days: [Day!] }
    type Query { events(on: Day!, near: Day, in: Span): Int }
  `)
  const [operation] = generateSource(ENDPOINT, schema).operations
  const any = { title: 'Day', description: 'A day.' }
  const some = { ...any, not: { type: 'null' } }
  const { on, near, in: span } = operation?.inputSchema.properties as Record<string, JsonObject>
  expect([on, near]).toEqual([some, any])
  expect(span?.properties).toEqual({
    from: some,
    to: any,
    days: { type: ['array', 'null'], items: some },
  })
})

it('sends no description of an operation or of a fragment it uses', () => {
  const [operation] = buildSource(
    '"Ours" query Q("Mine" $n: Int) { ...F } "Theirs" fragment F on Query { find(n: $n) }',
  ).operations
  expect(operation?.description).toBe('Ours')
  expect(operation?.document).toBe(
    'query Q($n: Int) {\n  ...F\n}\n\nfragment F on Query {\n  find(n: $n)\n}',
  )
})

describe('a saved source', () => {
  const schema = schemaFromSdl(
    'type Query { item(id: ID!): Item drop: Int } type Item { id: ID! name: String } type Mutation { drop: Int wipe: Int }',
  )
  const made = generateSource(ENDPOINT, schema)
  const [item, , dropping, wipe] = made.operations as [
    GraphQLOperation,
    GraphQLOperation,
    GraphQLOperation,
    GraphQLOperation,
  ]
  const saved = (...operations: GraphQLOperation[]) => ({ document: ENDPOINT, operations })

  it('is what it was', () => {
    expect(savedSource(made)).toEqual(made)
    const own = buildSource('query A { item(id: 1) { id } } mutation B { wipe }', schema)
    expect(savedSource(own)).toEqual(own)
    expect(dropping.name).toBe('mutation-drop')
  })

  it('does what its text says, whatever else it says it does', () => {
    const [read] = savedSource(saved({ ...wipe, write: false, operationId: 'item' })).operations
    expect(read).toEqual(wipe)
    const document = 'query Wipe { item(id: 1) { id } }'
    const forged = { ...wipe, document: 'mutation Wipe { wipe }', write: false }
    const own = savedSource({ document, operations: [forged] }).operations[0]
    expect(own?.write).toBe(false)
    expect(own?.document).toBe(buildSource(document).operations[0]?.document)
  })

  it.each<[string, Partial<GraphQLOperation>]>([
    ['another name', { name: 'item', document: wipe.document }],
    ['a name that counts nothing', { name: 'mutation-wipe-x', document: wipe.document }],
    ['no GraphQL', { document: 'mutation wipe {' }],
    ['a second operation', { document: 'mutation wipe { wipe } mutation drop { drop }' }],
    ['a second field', { document: 'mutation wipe { wipe drop }' }],
    ['another field', { document: 'mutation wipe { drop }' }],
    ['a field under another name', { document: 'mutation wipe { wipe: drop }' }],
    ['a fragment', { document: 'fragment wipe on Mutation { wipe }' }],
    ['a subscription', { document: 'subscription wipe { wipe }' }],
  ])('refuses one of an endpoint with %s', (_, change) => {
    expect(() => savedSource(saved({ ...wipe, ...change }))).toThrow(/the source has no operation/)
  })

  it('refuses fields that end the operation to add another', () => {
    const selection = '{ id } } mutation wipe { wipe'
    expect(() => savedSource(saved({ ...item, selection }))).toThrow(
      "the source has no operation 'item'",
    )
  })

  it('reads the operations it holds of a document with more than one tool may have', () => {
    const queries = each(MAX_OPERATIONS + 1, (i) => `query Q${i} { item(id: ${i}) { id } }`)
    const own = buildSource(queries, null, ['q7'])
    expect(savedSource(own)).toEqual(own)
  })

  it('keeps those its config names, of a document only those it holds', () => {
    expect(savedSource(made, ['item', 'wipe']).operations).toEqual([item, wipe])
    expect(() => savedSource(saved(item), ['wipe'])).toThrow("no operation named 'wipe'")
    expect(() => savedSource({ document: 'query A { a }', operations: [wipe] })).toThrow(
      "no operation named 'wipe'",
    )
  })
})
