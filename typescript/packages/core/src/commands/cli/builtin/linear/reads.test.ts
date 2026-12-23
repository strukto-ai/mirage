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
import { LinearAccessor } from '../../../../accessor/linear.ts'
import { materialize } from '../../../../io/types.ts'
import { LinearAccount } from '../../../../../tests/core/linear/account.ts'
import { serve } from '../../../../../tests/fixtures/simworld_server.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import type { CommandFnResult } from '../../../config.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'
import { LINEAR } from './index.ts'

const reads = {
  commentList: leafVerb(LINEAR, 'comment list'),
  cycleCurrent: leafVerb(LINEAR, 'cycle current'),
  cycleGet: leafVerb(LINEAR, 'cycle get'),
  cycleList: leafVerb(LINEAR, 'cycle list'),
  documentGet: leafVerb(LINEAR, 'document get'),
  documentList: leafVerb(LINEAR, 'document list'),
  issueGet: leafVerb(LINEAR, 'issue get'),
  issueList: leafVerb(LINEAR, 'issue list'),
  labelList: leafVerb(LINEAR, 'label list'),
  projectGet: leafVerb(LINEAR, 'project get'),
  projectList: leafVerb(LINEAR, 'project list'),
  teamGet: leafVerb(LINEAR, 'team get'),
  teamMembers: leafVerb(LINEAR, 'team members'),
  userGet: leafVerb(LINEAR, 'user get'),
  userList: leafVerb(LINEAR, 'user list'),
}

type Row = Record<string, unknown>

let origin = ''
let linear: LinearAccount
let accessor: LinearAccessor

beforeAll(async () => {
  origin = await serve('linear')
})

beforeEach(async () => {
  linear = new LinearAccount(origin)
  await linear.reset()
  accessor = linear.accessor()
})

afterEach(async () => {
  await linear.close()
})

async function json<T = Row>(result: CommandFnResult): Promise<T> {
  if (result === null) throw new Error('expected a result tuple')
  const [out] = result
  if (out === null) throw new Error('expected output')
  return JSON.parse(new TextDecoder().decode(await materialize(out))) as T
}

function team(key = 'ENG') {
  return context({ flags: { team: key } })
}

it('resolves an issue key through a lookup', async () => {
  expect((await json(await reads.issueGet(accessor, [], ['ENG-1'], context()))).issue_id).toBe(
    'ISSUE1',
  )
  const lookups = (await linear.asked()).filter(([name]) => name === 'IssueLookup')
  expect(lookups.map(([, variables]) => variables)).toEqual([{ teamKey: 'ENG', number: 1 }])
})

it('requires --team to list issues', async () => {
  await expect(reads.issueList(accessor, [], [], context())).rejects.toThrow('--team is required')
})

it('names the team and its states', async () => {
  const document = await json(await reads.teamGet(accessor, [], ['ENG'], context()))
  expect([document.team_id, document.team_name]).toEqual(['TEAM1', 'Engineering'])
  expect((document.states as Row[]).map((state) => state.state_name)).toEqual(['Todo', 'In Review'])
})

it("lists the team's members", async () => {
  const users = await json<Row[]>(await reads.teamMembers(accessor, [], ['FIN'], context()))
  expect(users.map((user) => user.email)).toEqual(['eve@example.com'])
})

it('lists every issue of the team', async () => {
  const issues = await json<Row[]>(await reads.issueList(accessor, [], [], team()))
  expect(issues.map((issue) => issue.issue_key).sort()).toEqual(['ENG-1', 'ENG-2'])
})

it('lists and gets projects with their issues', async () => {
  const projects = await json<Row[]>(await reads.projectList(accessor, [], [], team()))
  expect(projects.map((project) => project.name)).toEqual(['Mount'])
  expect((projects[0]?.issues as Row[]).map((issue) => issue.issue_key)).toEqual(['ENG-1'])
  const project = await json(await reads.projectGet(accessor, [], ['PROJ1'], team()))
  expect([project.project_id, project.issue_count]).toEqual(['PROJ1', 1])
  await expect(reads.projectGet(accessor, [], ['PROJ9'], team())).rejects.toThrow('PROJ9')
})

it('lists and gets cycles and names the current one', async () => {
  const cycles = await json<Row[]>(await reads.cycleList(accessor, [], [], team()))
  expect(cycles.map((cycle) => cycle.cycle_id)).toEqual(['CYC1'])
  expect((await json(await reads.cycleCurrent(accessor, [], [], team()))).cycle_id).toBe('CYC1')
  expect((await json(await reads.cycleGet(accessor, [], ['CYC1'], team()))).name).toBe('Cycle 1')
  await expect(reads.cycleGet(accessor, [], ['CYC9'], team())).rejects.toThrow('CYC9')
})

it('has no current cycle for a team without cycles', async () => {
  await expect(reads.cycleCurrent(accessor, [], [], team('FIN'))).rejects.toThrow('cycles')
})

it("lists the team's labels", async () => {
  const labels = await json<Row[]>(await reads.labelList(accessor, [], [], team()))
  expect(labels.map((label) => label.label_id)).toEqual(['L1', 'L2'])
})

it('names the issue on each comment', async () => {
  const comments = await json<Row[]>(await reads.commentList(accessor, [], ['ENG-1'], context()))
  expect(comments.map((c) => [c.comment_id, c.issue_key, c.body])).toEqual([
    ['CMT1', 'ENG-1', 'résumé attached'],
  ])
})

it('lists users across every team once and gets one by email', async () => {
  const users = await json<Row[]>(await reads.userList(accessor, [], [], context()))
  expect(users.map((user) => user.user_id)).toEqual(['USER1', 'U9'])
  expect((await json(await reads.userGet(accessor, [], ['eve@example.com'], context()))).name).toBe(
    'Eve',
  )
  expect((await json(await reads.userGet(accessor, [], ['me'], context()))).name).toBe('Alice')
  await expect(reads.userGet(accessor, [], ['nobody@example.com'], context())).rejects.toThrow(
    'nobody@example.com',
  )
})

it('names the highest-numbered cycle current', async () => {
  await linear.reset('v1')
  const current = await json(await reads.cycleCurrent(linear.accessor(), [], [], team('PLAT')))
  expect(current.cycle_id).toBe('cyc_2')
})

it('lists a user who sits on two teams once', async () => {
  // Linear lists a member under every team they join; the fake keeps one
  // team per user, so a transport that answers both teams stands in.
  const both = new LinearAccessor({
    graphql: (query: string) => {
      const page = { hasNextPage: false, endCursor: null }
      if (query.startsWith('query TeamMembers')) {
        return Promise.resolve({
          team: { members: { nodes: [{ id: 'U1', name: 'Ada' }], pageInfo: page } },
        })
      }
      return Promise.resolve({ teams: { nodes: [{ id: 'T1' }, { id: 'T2' }], pageInfo: page } })
    },
  })
  const users = await json<Row[]>(await reads.userList(both, [], [], context()))
  expect(users.map((user) => user.user_id)).toEqual(['U1'])
})

it('lists and gets documents', async () => {
  const documents = await json<Row[]>(await reads.documentList(accessor, [], [], team()))
  expect(documents.map((document) => document.title)).toEqual(['Spec'])
  expect((await json(await reads.documentGet(accessor, [], ['DOC1'], team()))).content).toBe(
    'unicode body ✓',
  )
  await expect(reads.documentGet(accessor, [], ['DOC9'], team())).rejects.toThrow('DOC9')
})
