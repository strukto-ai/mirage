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
  commentList: leafVerb(LINEAR, 'issue comment list'),
  cycleView: leafVerb(LINEAR, 'cycle view'),
  cycleList: leafVerb(LINEAR, 'cycle list'),
  documentView: leafVerb(LINEAR, 'document view'),
  documentList: leafVerb(LINEAR, 'document list'),
  issueView: leafVerb(LINEAR, 'issue view'),
  issueList: leafVerb(LINEAR, 'issue list'),
  issueQuery: leafVerb(LINEAR, 'issue query'),
  labelList: leafVerb(LINEAR, 'label list'),
  projectView: leafVerb(LINEAR, 'project view'),
  projectList: leafVerb(LINEAR, 'project list'),
  teamStates: leafVerb(LINEAR, 'team states'),
  teamMembers: leafVerb(LINEAR, 'team members'),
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

async function rendered(result: CommandFnResult): Promise<string> {
  if (result === null) throw new Error('expected a result tuple')
  const [out] = result
  if (out === null) throw new Error('expected output')
  return new TextDecoder().decode(await materialize(out))
}

async function json<T = Row>(result: CommandFnResult): Promise<T> {
  return JSON.parse(await rendered(result)) as T
}

function team(key = 'ENG') {
  return context({ flags: { team: key, json: true } })
}

it('loads comments with the issue in one request', async () => {
  const data = await json(
    await reads.issueView(
      accessor,
      [],
      ['https://linear.app/test/issue/eng-1/title'],
      context({ flags: { json: true } }),
    ),
  )
  expect(data).toMatchObject({
    identifier: 'ENG-1',
    comments: [{ body: 'résumé attached' }],
    labels: [{ name: 'bug' }],
  })
  expect(await linear.asked()).toEqual([['GetIssueDetailsWithComments', { id: 'ENG-1' }]])
})

it('leaves comments out of a Markdown issue', async () => {
  const result = await reads.issueView(
    accessor,
    [],
    ['ENG-1'],
    context({ flags: { no_comments: true } }),
  )
  const text = await rendered(result)
  expect(text).toMatch(/^# ENG-1: /)
  expect(text).toContain('**State:** Todo')
  expect(text).not.toContain('## Comments')
  expect(await linear.asked()).toEqual([['GetIssueDetails', { id: 'ENG-1' }]])
})

it('shows an unassigned issue without a cycle or description in a scoped install', async () => {
  const scoped = linear.accessor({ teamIds: ['TEAM1'] })
  const ctx = context({ flags: { team: 'ENG', unassigned: true, json: true } })
  const rows = await json<Row[]>(await reads.issueList(scoped, [], [], ctx))
  expect(rows.map((row) => row.identifier)).toEqual(['ENG-2'])
  const text = await rendered(await reads.issueView(scoped, [], ['ENG-2'], context()))
  expect(text.endsWith('**Assignee:** Unassigned\n')).toBe(true)
  expect(text).not.toContain('**Cycle:**')
})

it('marks the active cycle on an issue', async () => {
  await linear.reset('v1')
  const text = await rendered(await reads.issueView(accessor, [], ['PLAT-1'], context()))
  expect(text).toContain('**Cycle:** #2 Cycle 2 (now)')
})

it('scopes issue links and hides resolved threads in Markdown', async () => {
  const scoped = new LinearAccessor(
    {
      async graphql(query, variables) {
        const data = await accessor.transport.graphql(query, variables)
        if (query.startsWith('query GetIssueDetailsWithComments')) {
          const issue = data.issue as Row
          issue.parent = { identifier: 'FIN-9', title: 'Hidden parent' }
          issue.delegate = { name: 'Robin' }
          const pageInfo = { hasNextPage: false }
          issue.children = {
            pageInfo,
            nodes: [
              { identifier: 'ENG-2', title: 'Child', state: { name: 'Todo' } },
              { identifier: 'FIN-8', title: 'Hidden child' },
            ],
          }
          issue.documents = {
            pageInfo,
            nodes: [{ title: 'Notes', url: 'https://example.org/notes' }],
          }
          issue.comments = {
            pageInfo,
            nodes: [
              {
                id: 'open',
                createdAt: '2026-04-03T00:00:00Z',
                body: 'line one\r\nline two\n',
                externalUser: { name: 'guest' },
              },
              {
                id: 'reply',
                createdAt: '2026-04-02T00:00:00Z',
                parent: { id: 'done' },
                body: 'Response',
              },
              {
                id: 'done',
                createdAt: '2026-04-01T00:00:00Z',
                resolvedAt: '2026-04-03T00:00:00Z',
                body: 'Question',
                user: { name: 'Alice' },
              },
            ],
          }
        }
        return data
      },
    },
    { teamIds: ['TEAM1'] },
  )
  const text = await rendered(await reads.issueView(scoped, [], ['ENG-1'], context()))
  expect(text).toContain('**Delegate:** @Robin')
  expect(text).toContain('**ENG-2**: Child _[Todo]_')
  expect(text).not.toMatch(/FIN-|Hidden/)
  expect(text).toContain('[Notes](https://example.org/notes)')
  expect(text).toContain('@guest')
  expect(text).toContain('  line one\n  line two')
  expect(text).toContain('Resolved thread hidden: 1.')
  expect(text).not.toMatch(/\[(done|reply)\]/)

  const ctx = context({ flags: { show_resolved_threads: true } })
  const shown = await rendered(await reads.issueView(scoped, [], ['ENG-1'], ctx))
  expect(shown).toMatch(/\[done\] \[resolved\].*\[reply\].*\[open\]/s)
  expect(shown).not.toContain('Resolved thread hidden')
})

it.each([
  [[], 2],
  [['invalid'], 2],
  [['ENG-999'], 3],
] as [string[], number][])('checks issue reference %s', async (texts, code) => {
  const result = await reads.issueView(accessor, [], texts, context({ flags: { json: true } }))
  expect(result?.[0]).toBeNull()
  expect(result?.[1].exitCode).toBe(code)
})

it.each([
  { limit: '1', first: 1, length: 1 },
  { limit: 'all', first: 50, length: 2 },
])('caps unfiltered requests with --limit $limit', async ({ limit, first, length }) => {
  const flags = { team: 'ENG', all_states: true, all_assignees: true, json: true, limit }
  const result = await reads.issueList(accessor, [], [], context({ flags }))
  expect(await json<Row[]>(result)).toHaveLength(length)
  const asked = (await linear.asked()).filter(([name]) => name === 'GetIssuesForState')
  expect(asked.map(([, args]) => args.first)).toEqual([first])
})

it.each([
  { options: { state: ['started', 'Todo'], assignee: '@me' }, ids: ['ENG-1'] },
  { options: { state: ['ST1'], unassigned: true }, ids: ['ENG-2'] },
  { options: { assignee: 'alice@example.com', project: 'Mount' }, ids: ['ENG-1'] },
  { options: { all_assignees: true, label: ['BUG', 'chore'], limit: '1' }, ids: ['ENG-2'] },
  { options: { all_assignees: true, cycle: '1', sort: 'manual' }, ids: ['ENG-1'] },
  { options: { all_assignees: true, cycle: 'Cycle 1' }, ids: ['ENG-1'] },
  { options: { all_assignees: true, updated_after: '2026-04-04' }, ids: ['ENG-2'] },
  { options: { all_assignees: true, created_after: '2026-04-02T03:00:01+03:00' }, ids: [] },
  { options: { all_assignees: true, state: ['completed'] }, ids: [] },
])('applies issue filters before limiting the result $options', async ({ options, ids }) => {
  const flags = { team: 'ENG', json: true, ...options }
  const result = await reads.issueList(accessor, [], [], context({ flags }))
  expect((await json<Row[]>(result)).map((row) => row.identifier)).toEqual(ids)
})

it('requires a team scope for issue lists and queries', async () => {
  await expect(
    reads.issueList(accessor, [], [], context({ flags: { json: true } })),
  ).rejects.toThrow('--team is required')
  await expect(
    reads.issueQuery(accessor, [], [], context({ flags: { search: 'crash' } })),
  ).rejects.toThrow('--team or --all-teams')
})

it.each([
  { options: { limit: '0' }, reason: 'positive number' },
  { options: { limit: '4294967296' }, reason: 'positive number' },
  { options: { sort: 'newest' }, reason: 'manual, priority' },
  { options: { updated_after: '2025-02-29' }, reason: 'YYYY-MM-DD' },
  { options: { created_after: '2026-06-01T24:01:00Z' }, reason: 'RFC 3339' },
  { options: { state: ['Todo'], all_states: true }, reason: 'cannot be used with' },
  { options: { unassigned: true, all_assignees: true }, reason: 'cannot be used with' },
])('refuses invalid filters before querying Linear: $options', async ({ options, reason }) => {
  const ctx = context({ flags: { team: 'ENG', ...options } })
  await expect(reads.issueList(accessor, [], [], ctx)).rejects.toThrow(reason)
  expect(await linear.asked()).toEqual([])
})

it.each([
  { options: { state: ['Todo', 'Unknown'] }, missing: 'Unknown' },
  { options: { label: ['bug', 'gone'] }, missing: 'gone' },
  { options: { cycle: 'active' }, missing: 'active' },
  { options: { cycle: 'Missing' }, missing: 'Missing' },
])('never lists unfiltered issues for missing $missing', async ({ options, missing }) => {
  const ctx = context({ flags: { team: 'ENG', all_assignees: true, ...options } })
  await expect(reads.issueList(accessor, [], [], ctx)).rejects.toThrow(missing)
  expect(await linear.count('GetIssuesForState')).toBe(0)
})

it.each([
  ['active', 'cyc_2'],
  ['previous', 'cyc_1'],
  ['-1', 'cyc_1'],
])('resolves %s relative to the active cycle', async (cycle, cycleId) => {
  await linear.reset('v1')
  const ctx = context({ flags: { team: 'PLAT', cycle, all_assignees: true } })
  await reads.issueList(accessor, [], [], ctx)
  expect((await linear.asked()).filter(([op]) => op === 'GetIssuesForState')).toMatchObject([
    ['GetIssuesForState', { filter: { cycle: { id: { eq: cycleId } } } }],
  ])
})

it('refuses a team outside the installation before requesting its issues', async () => {
  const scoped = linear.accessor({ teamIds: ['TEAM2'] })
  await expect(reads.issueList(scoped, [], [], team())).rejects.toThrow('ENG')
  expect((await linear.asked()).some(([name]) => name === 'GetIssuesForState')).toBe(false)
})

it('lists workflow states', async () => {
  const states = await json<Row[]>(
    await reads.teamStates(accessor, [], ['ENG'], context({ flags: { json: true } })),
  )
  expect(states.map((state) => state.name)).toEqual(['Todo', 'In Review'])
})

it('renders plain team lists and document Markdown', async () => {
  const ctx = context({ flags: { team: 'ENG' } })
  const cycles = await rendered(await reads.cycleList(accessor, [], [], ctx))
  expect(cycles).toContain('2026-04-01  2026-04-14')
  const issues = await rendered(await reads.issueList(accessor, [], [], ctx))
  expect(issues).toContain('Fix the naïve cache ✨')
  expect(issues).toContain('Todo')
  const labels = await rendered(await reads.labelList(accessor, [], [], ctx))
  expect(labels).toBe('ID  NAME   COLOR\nL1  bug    #808080\nL2  chore  #808080\n')
  const document = await rendered(await reads.documentView(accessor, [], ['DOC1'], ctx))
  expect(document).toBe('# Spec\n\nunicode body ✓\n')
})

it("lists the team's members", async () => {
  const users = await json<Row[]>(
    await reads.teamMembers(accessor, [], ['FIN'], context({ flags: { json: true } })),
  )
  expect(users.map((user) => user.email)).toEqual(['eve@example.com'])
})

it('lists every issue of the team', async () => {
  const issues = await json<Row[]>(
    await reads.issueList(
      accessor,
      [],
      [],
      context({ flags: { team: 'ENG', all_assignees: true, json: true, all_states: true } }),
    ),
  )
  expect(issues.map((issue) => issue.identifier).sort()).toEqual(['ENG-1', 'ENG-2'])
})

it('lists and gets projects with their issues', async () => {
  const projects = await json<Row[]>(await reads.projectList(accessor, [], [], team()))
  expect(projects.map((project) => project.name)).toEqual(['Mount'])
  expect((projects[0]?.issues as Row[]).map((issue) => issue.identifier)).toEqual(['ENG-1'])
  const project = await json(await reads.projectView(accessor, [], ['PROJ1'], team()))
  expect(await json(await reads.projectView(accessor, [], ['Mount'], team()))).toEqual(project)
  expect([project.id, project.issue_count]).toEqual(['PROJ1', 1])
  await expect(reads.projectView(accessor, [], ['PROJ9'], team())).rejects.toThrow('PROJ9')
})

it('lists and gets cycles and names the current one', async () => {
  const cycles = await json<Row[]>(await reads.cycleList(accessor, [], [], team()))
  expect(cycles.map((cycle) => cycle.id)).toEqual(['CYC1'])
  expect((await json(await reads.cycleView(accessor, [], ['1'], team()))).name).toBe('Cycle 1')
  await expect(reads.cycleView(accessor, [], ['CYC9'], team())).rejects.toThrow('CYC9')
})

it('has no current cycle for a team without cycles', async () => {
  await expect(reads.cycleView(accessor, [], ['active'], team('FIN'))).rejects.toThrow('active')
})

it("lists the team's labels", async () => {
  const labels = await json<Row[]>(await reads.labelList(accessor, [], [], team()))
  expect(labels.map((label) => label.id)).toEqual(['L1', 'L2'])
})

it('returns comment IDs', async () => {
  const comments = await json<Row[]>(
    await reads.commentList(accessor, [], ['ENG-1'], context({ flags: { json: true } })),
  )
  expect(comments.map((c) => [c.id, c.body])).toEqual([['CMT1', 'résumé attached']])
})

it('lists users across every team once', async () => {
  const users = await json<Row[]>(
    await reads.userList(accessor, [], [], context({ flags: { json: true } })),
  )
  expect(users.map((user) => user.id)).toEqual(['USER1', 'U9'])
})

it('identifies the active cycle', async () => {
  await linear.reset('v1')
  const current = await json(await reads.cycleView(linear.accessor(), [], ['active'], team('PLAT')))
  expect(current.id).toBe('cyc_2')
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
  const users = await json<Row[]>(
    await reads.userList(both, [], [], context({ flags: { json: true } })),
  )
  expect(users.map((user) => user.id)).toEqual(['U1'])
})

it('lists and gets documents', async () => {
  const documents = await json<Row[]>(await reads.documentList(accessor, [], [], team()))
  expect(documents.map((document) => document.title)).toEqual(['Spec'])
  expect((await json(await reads.documentView(accessor, [], ['DOC1'], team()))).content).toBe(
    'unicode body ✓',
  )
  await expect(reads.documentView(accessor, [], ['DOC9'], team())).rejects.toThrow('DOC9')
})

it('shows states and comments as text by default', async () => {
  const state = await rendered(await reads.teamStates(accessor, [], ['ENG'], context()))
  const comment = await rendered(await reads.commentList(accessor, [], ['ENG-1'], context()))
  expect(state).toBe('NAME       TYPE\nTodo       unstarted\nIn Review  started\n')
  expect(comment).toContain(' [CMT1]\nrésumé attached\n\n')
})

it('honors the account team filter for lookups and searches', async () => {
  const scoped = linear.accessor({ teamIds: ['TEAM2'] })
  for (const [handler, token] of [
    [reads.projectView, 'PROJ1'],
    [reads.documentView, 'DOC1'],
    [reads.teamStates, 'ENG'],
    [reads.commentList, 'ENG-1'],
  ] as const) {
    await expect(handler(scoped, [], [token], team())).rejects.toThrow(token)
  }
  const result = await reads.issueView(scoped, [], ['ENG-1'], team())
  expect(result?.[0]).toBeNull()
  expect(result?.[1].exitCode).toBe(3)
  expect(
    await json<Row[]>(
      await reads.issueQuery(
        scoped,
        [],
        [],
        context({ flags: { search: 'ENG-1', all_teams: true, json: true } }),
      ),
    ),
  ).toEqual([])
  const users = await json<Row[]>(await reads.userList(scoped, [], [], team()))
  expect(users.map((user) => user.email)).toEqual(['eve@example.com'])
})
