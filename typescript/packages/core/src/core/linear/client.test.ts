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

import type { SQLInputValue } from 'node:sqlite'

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { LinearAccount } from '../../../tests/core/linear/account.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { HttpLinearTransport, getIssue, listTeamIssues, type LinearTransport } from './client.ts'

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
  const values = Array.from(
    { length: count },
    () => "('default', ?, 'TEAM1', ?, ?, 'More', '', ?, ?, ?)",
  ).join(', ')
  const params: SQLInputValue[] = Array.from({ length: count }, (_, n) => [
    `MORE${String(n)}`,
    `ENG-${String(100 + n)}`,
    100 + n,
    '2026-04-02T00:00:00Z',
    '2026-04-02T00:00:00Z',
    100 + n,
  ]).flat()
  await linear.run.execute(
    'INSERT INTO Issue (tenant, id, teamId, identifier, number, title, description, ' +
      `createdAt, updatedAt, seq) VALUES ${values}`,
    ...params,
  )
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

// Twin of test_a_team_listing_pages_no_further_than_a_walks_limit: Linear
// answers 50 issues a page, so a team of 62 is one page under a limit of one
// and two without.
it('pages a team listing no further than a walk limit', async () => {
  await addIssues(60)
  const transport = linear.transport()
  expect(await listTeamIssues(transport, 'TEAM1', 1)).toHaveLength(50)
  expect(await linear.count('TeamIssues')).toBe(1)
  expect(await listTeamIssues(transport, 'TEAM1')).toHaveLength(62)
  expect(await linear.count('TeamIssues')).toBe(3)
})

// Twin of test_a_project_scoped_listing_asks_only_for_those_projects.
it('asks a project-scoped listing only for those projects', async () => {
  const transport = linear.transport()
  const scoped = await listTeamIssues(transport, 'TEAM1', undefined, ['PROJ1', 'P2'])
  expect(scoped.map((issue) => issue.id)).toEqual(['ISSUE1'])
  expect(await listTeamIssues(transport, 'TEAM1', undefined, [])).toEqual([])
  const asked = (await linear.asked()).filter(([name]) => name === 'TeamIssues')
  expect(asked.map(([, variables]) => variables.filter)).toEqual([
    { project: { id: { in: ['PROJ1', 'P2'] } } },
  ])
})

// A faithful Linear never answers without a data object, so these hand the
// transport each malformed body directly.
it.each([null, {}, { data: [] }, { data: null }])(
  'rejects an invalid GraphQL response body %j',
  async (body) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(body))
    try {
      const transport = new HttpLinearTransport({ apiKey: 'token' })
      await expect(transport.graphql('query { viewer { id } }')).rejects.toThrow('no data object')
    } finally {
      fetch.mockRestore()
    }
  },
)
