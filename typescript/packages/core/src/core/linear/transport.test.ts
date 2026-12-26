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

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { GRAPHQL, LinearAccount } from '../../../tests/core/linear/account.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { getIssue, listTeamIssues, projectIssuePages } from './transport.ts'
import type { LinearTransport } from './graphql.ts'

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

class RecordingTransport implements LinearTransport {
  readonly queries = new Map<string, string>()

  graphql(query: string): Promise<Record<string, unknown>> {
    const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? ''
    this.queries.set(op, query)
    if (op === 'TeamIssues') {
      return Promise.resolve({
        team: { issues: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } },
      })
    }
    return Promise.resolve({ issue: { id: 'I1' } })
  }
}

function selection(query: string, opener: string): string[] {
  const start = query.indexOf(opener) + opener.length
  let depth = 1
  for (let i = start; i < query.length; i += 1) {
    if (query[i] === '{') depth += 1
    else if (query[i] === '}') {
      depth -= 1
      if (depth === 0)
        return query
          .slice(start, i)
          .split(/\s+/)
          .filter((t) => t !== '')
    }
  }
  throw new Error(`${opener} is never closed`)
}

// Mirrors python's test_the_listing_and_the_read_select_the_same_issue_fields:
// issue.json is sized from the team listing (sizesAlwaysKnown) and read from
// the issue query, so a field one selects and the other does not makes the
// listed size disagree with the bytes a read delivers.
describe('linear issue queries', () => {
  it('the listing and the read select the same issue fields', async () => {
    const transport = new RecordingTransport()
    await listTeamIssues(transport, 'T1')
    await getIssue(transport, 'I1')
    const listed = selection(transport.queries.get('TeamIssues') ?? '', 'nodes {')
    const read = selection(transport.queries.get('Issue') ?? '', 'issue(id: $issueId) {')
    expect(listed).toContain('identifier')
    expect(listed).toEqual(read)
  })
})

it('pages a team listing no further than a walk limit', async () => {
  await addIssues(60)
  const transport = linear.transport()
  expect(await listTeamIssues(transport, 'TEAM1', 0)).toEqual([])
  expect(await listTeamIssues(transport, 'TEAM1', 1)).toHaveLength(1)
  expect(await listTeamIssues(transport, 'TEAM1', 51)).toHaveLength(51)
  expect(await listTeamIssues(transport, 'TEAM1')).toHaveLength(62)
  const asked = (await linear.asked()).filter(([name]) => name === 'TeamIssues')
  expect(asked.map(([, v]) => v.first)).toEqual([1, 50, 1, 50, 50])
})

it.each([
  { endCursor: null, calls: 1 },
  { endCursor: '', calls: 1 },
  { endCursor: 'same', calls: 2 },
])('stops a team listing on a stalled cursor ($endCursor)', async ({ endCursor, calls }) => {
  const issues = { nodes: [{ id: '1' }], pageInfo: { hasNextPage: true, endCursor } }
  const body = { data: { team: { issues } } }
  await linear.run.answerNext('POST', GRAPHQL, 200, body, calls)
  await expect(listTeamIssues(linear.transport(), 'TEAM1')).rejects.toThrow(
    'pagination did not advance',
  )
  expect(await linear.count('TeamIssues')).toBe(calls)
})

it.each([null, {}, { issues: { nodes: {} } }])(
  'rejects a malformed connection for team %j',
  async (team) => {
    await linear.run.answerNext('POST', GRAPHQL, 200, { data: { team } })
    await expect(listTeamIssues(linear.transport(), 'TEAM1')).rejects.toThrow(
      'unexpected GraphQL shape at team.issues',
    )
  },
)

it('ignores an unused cursor when the first page meets the walk limit', async () => {
  const nodes = [{ id: '1' }, { id: '2' }]
  const issues = { nodes, pageInfo: { hasNextPage: true } }
  const body = { data: { team: { issues } } }
  await linear.run.answerNext('POST', GRAPHQL, 200, body)
  expect(await listTeamIssues(linear.transport(), 'TEAM1', 1)).toEqual(nodes.slice(0, 1))
  expect(await linear.count('TeamIssues')).toBe(1)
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

// A faithful Linear never answers without a data object, so these hand the
// transport each malformed body directly.
