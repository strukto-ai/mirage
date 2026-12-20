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
import { LinearAccount } from '../../../tests/core/linear/account.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { projectSummaries } from './projects.ts'

let origin = ''
let linear: LinearAccount

beforeAll(async () => {
  origin = await serve('linear')
})

beforeEach(async () => {
  linear = new LinearAccount(origin)
  await linear.reset()
  const projects = Array.from({ length: 100 }, (_, i) => ({
    id: 'PROJ' + String(i + 2),
    teamId: 'TEAM1',
    name: 'Project ' + String(i + 2),
    updatedAt: '2026-04-05T00:00:00Z',
    seq: i + 2,
  }))
  await linear.run.addRows({ projects })
  await linear.run.recordRequests()
})

afterEach(async () => {
  await linear.close()
})

it('leaves later pages unread when closed after one summary', async () => {
  const rows = projectSummaries(linear.transport(), { id: 'TEAM1' })
  expect(await linear.asked()).toEqual([])
  try {
    expect(await rows.next()).toMatchObject({
      done: false,
      value: [{ id: 'PROJ1' }, { project_id: 'PROJ1', issues: [{ issue_id: 'ISSUE1' }] }],
    })
  } finally {
    await rows.return(undefined)
  }
  const ids = Array.from({ length: 50 }, (_, i) => 'PROJ' + String(i + 1))
  expect(await linear.asked()).toMatchObject([
    ['TeamProjects', {}],
    ['TeamIssues', { filter: { project: { id: { in: ids } } } }],
  ])
})

it('skips unrelated issues and the third page for a lookup on page two', async () => {
  const found = []
  const rows = projectSummaries(linear.transport(), { id: 'TEAM1' }, { projectId: 'PROJ51' })
  for await (const [project, summary] of rows) found.push([project.id, summary.issues])
  expect(found).toEqual([['PROJ51', []]])
  expect(await linear.asked()).toMatchObject([
    ['TeamProjects', {}],
    ['TeamProjects', { after: 'PROJ50' }],
    ['TeamIssues', { filter: { project: { id: { in: ['PROJ51'] } } } }],
  ])
})
