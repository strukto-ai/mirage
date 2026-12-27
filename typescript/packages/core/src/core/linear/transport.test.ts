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

import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

import { GRAPHQL, LinearAccount } from '../../../tests/core/linear/account.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import {
  getIssue,
  listFilteredIssues,
  listIssueRelations,
  projectIssuePages,
  resolveIssueId,
  resolveUserId,
} from './transport.ts'

let origin = ''
let linear: LinearAccount

beforeAll(async () => {
  origin = await serve('linear')
})

beforeEach(async () => {
  linear = new LinearAccount(origin)
  await linear.reset()
})

afterEach(async () => {
  await linear.close()
})

// Store `count` more Engineering issues, as other clients made them. The run
// reloads, which restarts the recording.
async function addIssues(count: number): Promise<void> {
  const issues = Array.from({ length: count }, (_, n) => ({
    id: `MORE${String(n)}`,
    teamId: 'TEAM1',
    identifier: `ENG-${String(100 + n)}`,
    number: 100 + n,
    title: 'More',
    description: '',
    createdAt: '2026-04-02T00:00:00Z',
    updatedAt: '2026-04-02T00:00:00Z',
    seq: 100 + n,
  }))
  await linear.run.addRows({ issues })
  await linear.run.recordRequests()
}

it('pages an issue listing no further than the requested limit', async () => {
  await addIssues(60)
  const transport = linear.transport()
  expect(await listFilteredIssues(transport, 'TEAM1', {}, false, 0)).toEqual([])
  expect(await listFilteredIssues(transport, 'TEAM1', {}, false, 1)).toHaveLength(1)
  expect(await listFilteredIssues(transport, 'TEAM1', {}, false, 51)).toHaveLength(51)
  expect(await listFilteredIssues(transport, 'TEAM1', {}, false)).toHaveLength(62)
  const asked = (await linear.asked()).filter(([name]) => name === 'GetIssuesForState')
  expect(asked.map(([, v]) => v.first)).toEqual([1, 50, 1, 50, 50])
})

it.each([
  { endCursor: null, calls: 1 },
  { endCursor: '', calls: 1 },
  { endCursor: 'same', calls: 2 },
])('stops an issue listing on a stalled cursor ($endCursor)', async ({ endCursor, calls }) => {
  const issues = { nodes: [{ id: '1' }], pageInfo: { hasNextPage: true, endCursor } }
  const body = { data: { issues } }
  await linear.run.answerNext('POST', GRAPHQL, 200, body, calls)
  await expect(listFilteredIssues(linear.transport(), 'TEAM1', {}, false)).rejects.toThrow(
    'pagination did not advance',
  )
  expect(await linear.count('GetIssuesForState')).toBe(calls)
})

it.each([null, {}, { nodes: {} }, { nodes: [null] }])(
  'rejects a malformed issues connection %j',
  async (issues) => {
    await linear.run.answerNext('POST', GRAPHQL, 200, { data: { issues } })
    await expect(listFilteredIssues(linear.transport(), 'TEAM1', {}, false)).rejects.toThrow(
      'unexpected GraphQL shape at issues',
    )
  },
)

it('ignores an unused cursor when the first page meets the requested limit', async () => {
  const nodes = [{ id: '1' }, { id: '2' }]
  const issues = { nodes, pageInfo: { hasNextPage: true } }
  const body = { data: { issues } }
  await linear.run.answerNext('POST', GRAPHQL, 200, body)
  expect(await listFilteredIssues(linear.transport(), 'TEAM1', {}, false, 1)).toEqual(
    nodes.slice(0, 1),
  )
  expect(await linear.count('GetIssuesForState')).toBe(1)
})

// Twin of test_a_project_scoped_listing_asks_only_for_those_projects.
it('asks a project-scoped listing only for those projects', async () => {
  const transport = linear.transport()
  const scoped = []
  for await (const page of projectIssuePages(transport, 'TEAM1', ['PROJ1', 'P2'])) {
    scoped.push(...page)
  }
  expect(scoped.map((issue) => issue.id)).toEqual(['ISSUE1'])
  expect((await projectIssuePages(transport, 'TEAM1', []).next()).done).toBe(true)
  const asked = (await linear.asked()).filter(([name]) => name === 'TeamIssues')
  expect(asked.map(([, variables]) => variables.filter)).toEqual([
    { project: { id: { in: ['PROJ1', 'P2'] } } },
  ])
})

it('rejects malformed errors even when the response includes data', async () => {
  const body = { data: { issue: { id: 'ISSUE1' } }, errors: { message: 'bad' } }
  await linear.run.answerNext('POST', GRAPHQL, 200, body)
  await expect(getIssue(linear.transport(), 'ISSUE1')).rejects.toThrow(/^Linear API error$/)
})

it.each([{ issue: null }, { issue: [] }])('rejects an invalid issue readback %j', async (data) => {
  await linear.run.answerNext('POST', GRAPHQL, 200, { data })
  await expect(getIssue(linear.transport(), 'ISSUE1')).rejects.toThrow('issue not found: ISSUE1')
})

it.each([null, { nodes: [null] }, { nodes: [{ id: 7 }] }, { nodes: [{ id: '' }] }])(
  'requires a usable lookup id in %j',
  async (connection) => {
    const body = { data: { issues: connection, users: connection } }
    await linear.run.answerNext('POST', GRAPHQL, 200, body, 2)
    const transport = linear.transport()
    await expect(resolveIssueId(transport, 'ENG-1')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(resolveUserId(transport, 'alice@example.com')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  },
)

it.each(['-1', 'ENG-١'])('rejects invalid issue key %s before the request', async (key) => {
  await expect(resolveIssueId(linear.transport(), key)).rejects.toThrow('invalid issue key')
  expect(await linear.asked()).toEqual([])
})

it('needs no cursor on the final relation page', async () => {
  const relations = { nodes: [], pageInfo: { hasNextPage: false } }
  await linear.run.answerNext('POST', GRAPHQL, 200, { data: { issue: { relations } } })
  expect(await listIssueRelations(linear.transport(), 'ISSUE1')).toEqual([])
})
