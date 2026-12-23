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

import { LinearAccessor } from '../../../../accessor/linear.ts'
import { LinearConfig } from '../../../../core/linear/config.ts'
import { materialize, type ByteSource, type IOResult } from '../../../../io/types.ts'
import { LinearAccount } from '../../../../../tests/core/linear/account.ts'
import { serve } from '../../../../../tests/fixtures/simworld_server.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import type { CommandFnResult } from '../../../config.ts'
import { compileSpec } from '../../../spec/compile.ts'
import { cliSpecFor } from '../../specs.ts'
import { LINEAR } from './index.ts'
import '../../../../clis/linear.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'

const commentAdd = leafVerb(LINEAR, 'comment add')
const commentUpdate = leafVerb(LINEAR, 'comment update')
const addLabel = leafVerb(LINEAR, 'issue add-label')
const assign = leafVerb(LINEAR, 'issue assign')
const create = leafVerb(LINEAR, 'issue create')
const removeLabel = leafVerb(LINEAR, 'issue remove-label')
const setPriority = leafVerb(LINEAR, 'issue set-priority')
const setProject = leafVerb(LINEAR, 'issue set-project')
const transition = leafVerb(LINEAR, 'issue transition')
const update = leafVerb(LINEAR, 'issue update')
const reads = {
  projectGet: leafVerb(LINEAR, 'project get'),
  projectList: leafVerb(LINEAR, 'project list'),
  search: leafVerb(LINEAR, 'search'),
  teamList: leafVerb(LINEAR, 'team list'),
}

const DEC = new TextDecoder()

function unwrap(result: CommandFnResult): [ByteSource | null, IOResult] {
  if (result === null) throw new Error('expected a result tuple')
  return result
}

function leaf(...path: string[]) {
  let node = LINEAR.spec
  for (const name of path) {
    const child = node.subcommands.find((c) => c.name === name)
    if (child === undefined) throw new Error(`no subcommand ${name}`)
    node = child
  }
  return node
}

describe('linear tree', () => {
  it('keeps the mount grammar and registers itself', () => {
    expect(LINEAR.spec.subcommands.map((g) => g.name)).toEqual([
      'team',
      'issue',
      'project',
      'cycle',
      'label',
      'comment',
      'user',
      'document',
      'search',
    ])
    expect(leaf('issue').subcommands.map((v) => v.name)).toEqual([
      'list',
      'get',
      'create',
      'update',
      'assign',
      'transition',
      'set-priority',
      'set-project',
      'relation',
      'add-label',
      'remove-label',
    ])
    expect(cliSpecFor('linear')).toBe(LINEAR)
  })

  it('classifies writers and keeps issue operands positional', () => {
    for (const verb of [
      'create',
      'update',
      'assign',
      'transition',
      'set-priority',
      'set-project',
      'add-label',
      'remove-label',
    ]) {
      expect(LINEAR.handlers[['issue', verb].join(' ')]?.write).toBe(true)
    }
    expect(LINEAR.handlers[['issue', 'get'].join(' ')]?.write).toBe(false)
    expect(compileSpec(leaf('issue', 'get')).rest).not.toBeNull()
    expect(compileSpec(leaf('issue', 'list')).rest).toBeNull()
  })

  it("builds the install's accessor from its config", () => {
    const build = LINEAR.accessor
    const scoped = build(
      LinearConfig.parse({
        apiKey: 'k',
        baseUrl: 'http://127.0.0.1:9',
        timeout: 5,
        teamIds: ['T1'],
      }),
    ) as LinearAccessor
    expect(scoped.teamIds).toEqual(['T1'])
    const plain = build(LinearConfig.parse({ apiKey: 'k' })) as LinearAccessor
    expect(plain.teamIds).toBeNull()
  })
})

describe('linear verbs', () => {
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

  async function variablesOf(operation: string): Promise<Record<string, unknown>[]> {
    return (await linear.asked())
      .filter(([name]) => name === operation)
      .map(([, variables]) => variables)
  }

  it('team list filters by the accessor teamIds', async () => {
    const scoped = linear.accessor({ teamIds: ['TEAM2'] })
    const [out] = unwrap(await reads.teamList(scoped, [], [], context()))
    const rows = JSON.parse(DEC.decode(out as Uint8Array)) as { team_id: string }[]
    expect(rows.map((r) => r.team_id)).toEqual(['TEAM2'])
  })

  it('issue create resolves the team and reads stdin for the description', async () => {
    const [out] = unwrap(
      await create(
        linear.accessor(),
        [],
        [],
        context({
          flags: { team: 'ENG', title: 'Title' },
          stdin: new TextEncoder().encode('body from stdin'),
        }),
      ),
    )
    expect(await variablesOf('IssueCreate')).toEqual([
      { input: { title: 'Title', teamId: 'TEAM1', description: 'body from stdin' } },
    ])
    expect(JSON.parse(DEC.decode(out as Uint8Array))).toMatchObject({
      description: 'body from stdin',
      team_id: 'TEAM1',
    })
  })

  it('add-label resolves a label name on the issue team', async () => {
    await addLabel(linear.accessor(), [], ['ENG-1'], context({ flags: { label_name: 'chore' } }))
    expect(await variablesOf('IssueUpdate')).toEqual([
      { id: 'ISSUE1', input: { labelIds: ['L1', 'L2'] } },
    ])
    expect(await variablesOf('TeamLabels')).toMatchObject([{ teamId: 'TEAM1' }])
  })

  it.each([10, 51])('batches issues by project page for %i projects', async (count) => {
    const projects = Array.from({ length: count - 1 }, (_, i) => ({
      id: 'PROJ' + String(i + 2),
      teamId: 'TEAM1',
      name: 'Project ' + String(i + 2),
      updatedAt: '2026-04-05T00:00:00Z',
      seq: i + 2,
    }))
    const issues = projects.map((project) => ({
      id: 'MORE' + String(project.seq),
      teamId: 'TEAM1',
      projectId: project.id,
      identifier: 'ENG-' + String(100 + project.seq),
      title: 'More',
      createdAt: '2026-04-02T00:00:00Z',
      updatedAt: '2026-04-02T00:00:00Z',
      seq: project.seq,
    }))
    await linear.run.addRows({ projects, issues })
    await linear.run.recordRequests()
    const [out] = unwrap(
      await reads.projectList(linear.accessor(), [], [], context({ flags: { team: 'ENG' } })),
    )
    const ids = ['PROJ1', ...projects.map((p) => p.id)]
    const issueIds = ['ISSUE1', ...issues.map((i) => i.id)]
    const listed = JSON.parse(DEC.decode(out as Uint8Array)) as Record<string, unknown>[]
    expect(listed).toMatchObject(
      ids.map((project_id, i) => ({
        project_id,
        issue_count: 1,
        issues: [{ issue_id: issueIds[i] }],
      })),
    )
    const batches = count === 10 ? [ids] : [ids.slice(0, 50), ids.slice(50)]
    expect(await variablesOf('TeamIssues')).toMatchObject(
      batches.map((batch) => ({ filter: { project: { id: { in: batch } } } })),
    )
    await linear.run.recordRequests()
    const [single] = unwrap(
      await reads.projectGet(linear.accessor(), [], ['PROJ1'], context({ flags: { team: 'ENG' } })),
    )
    expect(JSON.parse(DEC.decode(single as Uint8Array))).toEqual(listed[0])
    expect(await linear.count('TeamProjects')).toBe(1)
    expect(await variablesOf('TeamIssues')).toMatchObject([
      { filter: { project: { id: { in: ['PROJ1'] } } } },
    ])
  })

  it('set-project resolves a project name on the issue team', async () => {
    await setProject(
      linear.accessor(),
      [],
      ['ENG-2'],
      context({ flags: { project_name: 'Mount' } }),
    )
    expect(await variablesOf('IssueUpdate')).toEqual([
      { id: 'ISSUE2', input: { projectId: 'PROJ1' } },
    ])
  })

  it('search takes the flag or the operand', async () => {
    const accessor = linear.accessor()
    await reads.search(accessor, [], ['login bug'], context())
    await reads.search(accessor, [], [], context({ flags: { query: 'crash' } }))
    expect(await variablesOf('IssueSearch')).toMatchObject([
      { term: 'login bug' },
      { term: 'crash' },
    ])
    await expect(reads.search(accessor, [], [], context())).rejects.toThrow(
      'a search query is required',
    )
  })

  function json(result: CommandFnResult): Promise<Record<string, unknown>> {
    const [out] = unwrap(result)
    return Promise.resolve(JSON.parse(DEC.decode(out as Uint8Array)) as Record<string, unknown>)
  }

  it('transition resolves a state name and takes a state id as is', async () => {
    const accessor = linear.accessor()
    expect(
      (
        await json(
          await transition(
            accessor,
            [],
            ['ENG-1'],
            context({ flags: { state_name: 'In Review' } }),
          ),
        )
      ).state_id,
    ).toBe('ST2')
    const teamsAsked = await linear.count('Teams')
    await transition(accessor, [], ['ENG-1'], context({ flags: { state_id: 'ST1' } }))
    expect(await linear.count('Teams')).toBe(teamsAsked)
  })

  it('set-priority forwards an integer', async () => {
    const issue = await json(
      await setPriority(linear.accessor(), [], ['ENG-1'], context({ flags: { priority: '3' } })),
    )
    expect(issue.priority).toBe(3)
  })

  it('comment add requires a body and drops the pipe newline', async () => {
    const accessor = linear.accessor()
    await expect(commentAdd(accessor, [], ['ENG-1'], context())).rejects.toThrow(
      'comment body is required',
    )
    await expect(
      commentAdd(accessor, [], ['ENG-1'], context({ stdin: new Uint8Array(0) })),
    ).rejects.toThrow('comment body is required')
    expect(await linear.count('CommentCreate')).toBe(0)
    const comment = await json(
      await commentAdd(
        accessor,
        [],
        ['ENG-2'],
        context({ stdin: new TextEncoder().encode('looks good\n') }),
      ),
    )
    expect([comment.issue_id, comment.issue_key, comment.body]).toEqual([
      'ISSUE2',
      'ENG-2',
      'looks good',
    ])
  })

  it('comment update names the issue', async () => {
    const comment = await json(
      await commentUpdate(
        linear.accessor(),
        [],
        [],
        context({ flags: { comment: 'CMT1', body: 'edited' } }),
      ),
    )
    expect([comment.comment_id, comment.issue_key, comment.body]).toEqual([
      'CMT1',
      'ENG-1',
      'edited',
    ])
  })

  it('comment update passes an answer without its issue through as is', async () => {
    const bare = new LinearAccessor({
      graphql: () => Promise.resolve({ commentUpdate: { success: true, comment: { id: 'C9' } } }),
    })
    expect(
      await json(
        await commentUpdate(bare, [], [], context({ flags: { comment: 'C9', body: 'x' } })),
      ),
    ).toEqual({ id: 'C9' })
  })

  it('update reads the description from stdin and leaves it alone otherwise', async () => {
    const accessor = linear.accessor()
    const issue = await json(
      await update(
        accessor,
        [],
        ['ENG-2'],
        context({ flags: { title: 'Renamed' }, stdin: new TextEncoder().encode('new body\n') }),
      ),
    )
    expect([issue.title, issue.description]).toEqual(['Renamed', 'new body'])
    const again = await json(
      await update(accessor, [], ['ISSUE2'], context({ flags: { title: 'Again' } })),
    )
    expect(again.description).toBe('new body')
    const piped = await json(
      await update(
        accessor,
        [],
        ['ISSUE2'],
        context({ flags: { title: 'Once more' }, stdin: new Uint8Array(0) }),
      ),
    )
    expect(piped.description).toBe('new body')
    const cleared = await json(
      await update(
        accessor,
        [],
        ['ISSUE2'],
        context({ flags: { description: '' }, stdin: new Uint8Array(0) }),
      ),
    )
    expect(cleared.description).toBe('')
    expect((await variablesOf('IssueUpdate')).slice(-3)).toEqual([
      { id: 'ISSUE2', input: { title: 'Again' } },
      { id: 'ISSUE2', input: { title: 'Once more' } },
      { id: 'ISSUE2', input: { description: '' } },
    ])
  })

  it('assign looks an email up', async () => {
    const accessor = linear.accessor()
    const issue = await json(
      await assign(
        accessor,
        [],
        ['ENG-2'],
        context({ flags: { assignee_email: 'alice@example.com' } }),
      ),
    )
    expect(issue.assignee_id).toBe('USER1')
    await expect(
      assign(accessor, [], ['ENG-2'], context({ flags: { assignee_email: 'nobody@example.com' } })),
    ).rejects.toThrow('nobody@example.com')
  })

  it('remove-label keeps every other label', async () => {
    await removeLabel(linear.accessor(), [], ['ENG-2'], context({ flags: { label_name: 'chore' } }))
    expect(await variablesOf('IssueUpdate')).toEqual([
      { id: 'ISSUE2', input: { labelIds: ['L1'] } },
    ])
  })

  it.each([
    ['no state', transition, {}],
    ['an unknown state', transition, { state_name: 'Shipped' }],
    ['no label', addLabel, {}],
    ['an unknown label', addLabel, { label_name: 'feature' }],
    ['no project', setProject, {}],
    ['an unknown project', setProject, { project_name: 'Gone' }],
  ] as const)('never updates for %s', async (_name, leafFn, flags) => {
    await expect(
      leafFn(linear.accessor(), [], ['ENG-1'], context({ flags: { ...flags } })),
    ).rejects.toThrow()
    expect(await linear.count('IssueUpdate')).toBe(0)
  })

  it('issue create takes --description, or sends none', async () => {
    const accessor = linear.accessor()
    await create(
      accessor,
      [],
      [],
      context({ flags: { team: 'ENG', title: 'A', description: 'given' } }),
    )
    await create(accessor, [], [], context({ flags: { team: 'ENG', title: 'B' } }))
    await create(
      accessor,
      [],
      [],
      context({ flags: { team: 'ENG', title: 'C' }, stdin: new Uint8Array(0) }),
    )
    expect(await variablesOf('IssueCreate')).toEqual([
      { input: { title: 'A', teamId: 'TEAM1', description: 'given' } },
      { input: { title: 'B', teamId: 'TEAM1' } },
      { input: { title: 'C', teamId: 'TEAM1' } },
    ])
  })

  it('issue create sets the fields named', async () => {
    const flags = {
      team: 'ENG',
      title: 'Notice',
      assignee: 'alice@example.com',
      priority: '2',
      state: 'In Review',
      label: ['chore'],
      due_date: '2026-07-08',
      parent: 'ENG-1',
    }
    const [out] = unwrap(await create(linear.accessor(), [], [], context({ flags })))
    expect(JSON.parse(DEC.decode(await materialize(out)))).toMatchObject({
      assignee_email: 'alice@example.com',
      priority: 2,
      state_id: 'ST2',
      label_names: ['chore'],
      due_date: '2026-07-08',
      parent_key: 'ENG-1',
    })
  })

  it.each([
    ['alice', 'USER1'],
    ['eve@example.com', 'U9'],
    ['U9', 'U9'],
    ['me', 'USER1'],
  ])('issue update --assignee takes %s', async (assignee, assigned) => {
    const named = context({ flags: { assignee } })
    const issue = await json(await update(linear.accessor(), [], ['ENG-2'], named))
    expect(issue.assignee_id).toBe(assigned)
  })

  it('never updates for an unknown assignee', async () => {
    const named = context({ flags: { assignee: 'nobody' } })
    await expect(update(linear.accessor(), [], ['ENG-2'], named)).rejects.toThrow('nobody')
    expect(await linear.count('IssueUpdate')).toBe(0)
  })

  it.each(['in review', 'ST2', 'started'])('issue update --state takes %s', async (state) => {
    const moved = context({ flags: { state } })
    const issue = await json(await update(linear.accessor(), [], ['ENG-1'], moved))
    expect(issue.state_id).toBe('ST2')
  })

  it('issue update sets and clears a due date', async () => {
    const accessor = linear.accessor()
    const dated = context({ flags: { due_date: '2026-07-08' } })
    await update(accessor, [], ['ENG-1'], dated)
    const cleared = context({ flags: { clear_due_date: true, clear_parent: true } })
    await update(accessor, [], ['ENG-1'], cleared)
    expect((await variablesOf('IssueUpdate')).map((v) => v.input)).toEqual([
      { dueDate: '2026-07-08' },
      { dueDate: null, parentId: null },
    ])
  })

  it('issue transition looks only at the team of the issue', async () => {
    const named = context({ flags: { state_name: 'Todo' } })
    await expect(transition(linear.accessor(), [], ['FIN-9'], named)).rejects.toThrow()
  })

  it('add-label starts the list on an issue without labels', async () => {
    await addLabel(linear.accessor(), [], ['FIN-9'], context({ flags: { label: 'L9' } }))
    expect(await variablesOf('IssueUpdate')).toEqual([
      { id: 'ISSUE9', input: { labelIds: ['L9'] } },
    ])
  })

  it('takes label and project ids as typed', async () => {
    const accessor = linear.accessor()
    await addLabel(accessor, [], ['ENG-2'], context({ flags: { label: 'L1' } }))
    await setProject(accessor, [], ['ENG-2'], context({ flags: { project: 'PROJ1' } }))
    expect(await linear.count('TeamLabels')).toBe(0)
    expect(await linear.count('TeamProjects')).toBe(0)
  })
})
