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

import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { GraphQLClient } from '../../../core/graphql/client.ts'
import { GraphQLRequestError, GraphQLSpecError } from '../../../core/graphql/errors.ts'
import { captureLogs } from '../../../test-utils.ts'
import {
  type FakeGraphQL,
  SDL,
  servedGraphQL,
  TOKEN,
} from '../../../../tests/fixtures/graphql_server.ts'
import { discoverSource } from './discover.ts'

const AUTH = { type: 'bearer', token: TOKEN }
const FIND = `
  query Find($filter: IssueFilter) { issues(filter: $filter) { nodes { id state } } }
`

let api: FakeGraphQL
let logs: ReturnType<typeof captureLogs>

beforeAll(async () => {
  api = await servedGraphQL()
})
afterAll(() => api.close())
beforeEach(() => {
  api.requests.length = 0
  logs = captureLogs()
})
afterEach(() => {
  logs.restore()
})

it('makes the operations of an endpoint from the schema it describes', async () => {
  const url = `${api.url}/private/graphql`
  const source = await discoverSource({ base_url: url, auth: AUTH }, ` ${url} `)
  expect(source.document).toBe(url)
  expect(
    source.operations.map(({ name, description, write }) => [name, description, write]),
  ).toEqual([
    ['issues', 'Find issues.', false],
    ['issue', 'GraphQL query issue', false],
    ['version', 'GraphQL query version', false],
    ['create-issue', 'Create an issue.', true],
  ])
  expect(source.operations[3]?.inputSchema.properties).toMatchObject({
    input: {
      properties: { state: { enum: ['OPEN', 'DONE'], default: 'OPEN' } },
      required: ['title'],
    },
  })
  expect(api.requests).toHaveLength(1)
})

it("types a document by its endpoint's schema", async () => {
  const { document, operations } = await discoverSource({ base_url: `${api.url}/graphql` }, FIND)
  expect(document).toBe(FIND)
  expect(operations).toHaveLength(1)
  const properties = {
    state: { anyOf: [{ type: 'string', enum: ['OPEN', 'DONE'] }, { type: 'null' }] },
    title: { type: ['string', 'null'], description: 'Part of the title.' },
  }
  expect(operations[0]?.inputSchema.properties).toEqual({
    filter: { type: ['object', 'null'], properties, description: 'Which issues to find.' },
  })
  expect(operations[0]?.outputSchema).toMatchObject({
    properties: { issues: { properties: { nodes: { type: 'array' } } } },
  })
})

it.each([
  ['/closed/graphql', FIND, 'the endpoint does not describe its schema: HTTP 400'],
  ['/private/graphql', FIND, 'the endpoint does not describe its schema: HTTP 401'],
  ['/graphql', 'query Find($filter: Gone) { gone(filter: $filter) { id } }', 'Unknown type "Gone"'],
])('keeps a document untyped where %s does not describe it', async (path, document, said) => {
  const auth = { type: 'bearer', token: 'sk-live-WRONG-TOKEN' }
  const { operations } = await discoverSource({ base_url: api.url + path, auth }, document)
  expect(operations.map(({ name, inputSchema }) => [name, inputSchema.properties])).toEqual([
    ['find', { filter: {} }],
  ])
  const [line, ...others] = logs.records.filter(({ name }) => name.endsWith('graphql.discover'))
  expect(others).toEqual([])
  expect(line).toMatchObject({ level: 'debug' })
  expect(line?.message).toContain(said)
  expect(line?.message).not.toContain('WRONG')
})

it('says why the schema of an endpoint cannot be read', async () => {
  const read = (path: string) => discoverSource({ base_url: api.url + path }, api.url + path)
  await expect(read('/closed/graphql')).rejects.toEqual(
    new GraphQLSpecError(
      'cannot read the schema: HTTP 400: [{"message":"introspection is not allowed"}]',
    ),
  )
  await expect(
    discoverSource(
      { base_url: `${api.url}/private/graphql`, auth: { type: 'bearer', token: `${TOKEN}-old` } },
      `${api.url}/private/graphql`,
    ),
  ).rejects.toEqual(
    new GraphQLSpecError('cannot read the schema: HTTP 401: [{"message":"not signed in as ***"}]'),
  )
})

it('reads no schema from an answer that says something went wrong', async () => {
  const answer = { data: { __schema: {} }, errors: 'GraphQL errors: [{"message":"too deep"}]' }
  const query = vi.spyOn(GraphQLClient.prototype, 'query').mockResolvedValue(answer)
  try {
    const url = `${api.url}/graphql`
    await expect(discoverSource({ base_url: url }, url)).rejects.toThrow(
      `cannot read the schema: ${answer.errors}`,
    )
  } finally {
    query.mockRestore()
  }
})

it('reads the schema it is given, and asks no endpoint', async () => {
  const config = { base_url: `${api.url}/closed/graphql`, schema_sdl: SDL }
  const made = await discoverSource({ ...config, operations: ['version'] }, config.base_url)
  expect(made.operations.map(({ name }) => name)).toEqual(['version'])
  const typed = await discoverSource({ ...config, operations: ['Find'] }, FIND)
  expect(typed.operations[0]?.inputSchema.properties).toMatchObject({
    filter: { properties: { title: {} } },
  })
  await expect(discoverSource(config, 'query Find { gone }')).rejects.toThrow(
    new GraphQLSpecError(
      'GraphQL document does not match schema: Cannot query field "gone" on type "Query".',
    ),
  )
  expect(api.requests).toEqual([])
})

it('stops when it is cancelled', async () => {
  const reason = new DOMException('cancelled', 'AbortError')
  const url = `${api.url}/graphql`
  await expect(discoverSource({ base_url: url }, FIND, AbortSignal.abort(reason))).rejects.toBe(
    reason,
  )
  const unanswered = discoverSource({ base_url: 'http://127.0.0.1:9/graphql' }, url)
  await expect(unanswered).rejects.toThrow('cannot read the schema: GraphQL request failed')
  await expect(unanswered).rejects.not.toBeInstanceOf(GraphQLRequestError)
})
