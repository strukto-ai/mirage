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

import type { LinearClient } from '../../../../core/linear/client.ts'
import { getIssue, resolveIssueId } from '../../../../core/linear/transport.ts'
import { LinearConfig } from '../../../../core/linear/config.ts'
import { materialize, type ByteSource, type IOResult } from '../../../../io/types.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { GRAPHQL, LinearAccount } from '../../../../../tests/core/linear/account.ts'
import { serve } from '../../../../../tests/fixtures/simworld_server.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import type { CommandFnResult } from '../../../types.ts'
import { compileSpec } from '../../../spec/compile.ts'
import { cliSpecFor } from '../../specs.ts'
import { LINEAR } from './index.ts'
import '../../../../clis/linear.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'
import { answering } from '../../../../../tests/core/linear/fake.ts'

const commentAdd = leafVerb(LINEAR, 'issue comment add')
const commentUpdate = leafVerb(LINEAR, 'issue comment update')
const create = leafVerb(LINEAR, 'issue create')
const update = leafVerb(LINEAR, 'issue update')
const reads = {
  projectView: leafVerb(LINEAR, 'project view'),
  projectList: leafVerb(LINEAR, 'project list'),
  issueQuery: leafVerb(LINEAR, 'issue query'),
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
  it('registers the supported Linear CLI commands', () => {
    expect(LINEAR.spec.subcommands.map((g) => g.name)).toEqual([
      'issue',
      'project',
      'cycle',
      'document',
      'label',
      'team',
      'user',
    ])
    expect(leaf('issue').subcommands.map((v) => v.name)).toEqual([
      'list',
      'query',
      'view',
      'create',
      'update',
      'comment',
      'relation',
    ])
    expect(leaf('issue', 'comment').subcommands.map((v) => v.name)).toEqual([
      'list',
      'add',
      'update',
    ])
    expect(cliSpecFor('linear')).toBe(LINEAR)
  })

  it('classifies writers and keeps issue operands positional', () => {
    for (const verb of [
      'create',
      'update',
      'comment add',
      'comment update',
      'relation add',
      'relation delete',
    ]) {
      expect(LINEAR.handlers['issue ' + verb]?.write).toBe(true)
    }
    expect(LINEAR.handlers['issue view']?.write).toBe(false)
    expect(leaf('issue', 'view').arguments[0]?.names).toEqual(['issue'])
    expect(compileSpec(leaf('issue', 'list')).rest).toBeNull()
  })

  it("builds the install's client from its config", () => {
    const build = LINEAR.client
    const scoped = build(
      LinearConfig.parse({
        apiKey: 'k',
        baseUrl: 'http://127.0.0.1:9',
        timeout: 5,
        teamIds: ['T1'],
      }),
    ) as LinearClient
    expect(scoped.config.teamIds).toEqual(['T1'])
    const plain = build(LinearConfig.parse({ apiKey: 'k' })) as LinearClient
    expect(plain.config.teamIds).toBeUndefined()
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

  it('team list filters by the client teamIds', async () => {
    const scoped = linear.client({ teamIds: ['TEAM2'] })
    const [out] = unwrap(await reads.teamList(scoped, [], [], context({ flags: { json: true } })))
    const rows = JSON.parse(DEC.decode(out as Uint8Array)) as { id: string }[]
    expect(rows.map((r) => r.id)).toEqual(['TEAM2'])
  })

  it('issue create resolves the team and reads stdin for the description', async () => {
    const [out] = unwrap(
      await create(
        linear.client(),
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
    expect(DEC.decode(out as Uint8Array)).toMatch(/^✓ Created issue ENG-\d+: Title\nhttps?:\/\//)
  })

  it('refuses a missing title before any Linear request', async () => {
    const workspace = new Workspace({})
    try {
      workspace.registerCli('linear', LINEAR, linear.config())
      const result = await workspace.shell('linear issue update ENG-1 --title --unassign')
      expect(result.exitCode).toBe(2)
      expect(result.stderrText).toContain("a value is required for '--title <TITLE>'")
      expect(await linear.asked()).toEqual([])
    } finally {
      await workspace.close()
    }
  })

  it('reads issue markdown from a file and comment markdown from stdin', async () => {
    const workspace = new Workspace({ '/work': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      workspace.registerCli('linear', LINEAR, linear.config())
      const issue = await workspace.shell(
        "printf 'file body\\n' > /work/description.md && " +
          'linear issue update https://linear.app/example/issue/ENG-1/title ' +
          '--description-file /work/description.md --unassign --clear-project',
      )
      expect(issue.exitCode, issue.stderrText).toBe(0)
      const comment = await workspace.shell(
        "printf 'edited\\n' | linear issue comment update CMT1 --yes --body-file -",
      )
      expect(comment.exitCode, comment.stderrText).toBe(0)
      expect(await variablesOf('IssueUpdate')).toEqual([
        { id: 'ISSUE1', input: { description: 'file body', assigneeId: null, projectId: null } },
      ])
      expect(await variablesOf('CommentUpdate')).toEqual([
        { id: 'CMT1', input: { body: 'edited' } },
      ])
    } finally {
      await workspace.close()
    }
  })

  it.each([
    ['update ENG-1', 'description'],
    ['comment update CMT1', 'body'],
  ])('rejects conflicting markdown sources for %s before writing', async (command, field) => {
    const workspace = new Workspace({})
    try {
      workspace.registerCli('linear', LINEAR, linear.config())
      const result = await workspace.shell(
        `linear issue ${command} --${field} direct --${field}-file -`,
      )
      expect(result.exitCode).not.toBe(0)
      expect(result.stderrText).toContain(`choose either --${field} or --${field}-file`)
      expect(await linear.count('IssueUpdate')).toBe(0)
      expect(await linear.count('CommentUpdate')).toBe(0)
    } finally {
      await workspace.close()
    }
  })

  it('issue update --add-label resolves a label name on the issue team', async () => {
    await update(linear.client(), [], ['ENG-1'], context({ flags: { add_label: 'chore' } }))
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
      await reads.projectList(
        linear.client(),
        [],
        [],
        context({ flags: { team: 'ENG', json: true } }),
      ),
    )
    const ids = ['PROJ1', ...projects.map((p) => p.id)]
    const issueIds = ['ISSUE1', ...issues.map((i) => i.id)]
    const listed = JSON.parse(DEC.decode(out as Uint8Array)) as Record<string, unknown>[]
    expect(listed).toMatchObject(
      ids.map((project_id, i) => ({
        id: project_id,
        issue_count: 1,
        issues: [{ id: issueIds[i] }],
      })),
    )
    const batches = count === 10 ? [ids] : [ids.slice(0, 50), ids.slice(50)]
    expect(await variablesOf('TeamIssues')).toMatchObject(
      batches.map((batch) => ({ filter: { project: { id: { in: batch } } } })),
    )
    await linear.run.recordRequests()
    const [single] = unwrap(
      await reads.projectView(
        linear.client(),
        [],
        ['PROJ1'],
        context({ flags: { team: 'ENG', json: true } }),
      ),
    )
    expect(JSON.parse(DEC.decode(single as Uint8Array))).toEqual(listed[0])
    expect(await linear.count('TeamProjects')).toBe(1)
    expect(await variablesOf('TeamIssues')).toMatchObject([
      { filter: { project: { id: { in: ['PROJ1'] } } } },
    ])
  })

  it('issue update --project resolves a name on the issue team', async () => {
    await update(linear.client(), [], ['ENG-2'], context({ flags: { project: 'Mount' } }))
    expect(await variablesOf('IssueUpdate')).toEqual([
      { id: 'ISSUE2', input: { projectId: 'PROJ1' } },
    ])
  })

  it('never widens a search when the team ID is missing', async () => {
    const teams = { nodes: [{ key: 'ENG' }], pageInfo: { hasNextPage: false } }
    await linear.run.answerNext('POST', GRAPHQL, 200, { data: { teams } })
    await expect(
      reads.issueQuery(
        linear.client(),
        [],
        [],
        context({ flags: { search: 'crash', team: 'ENG' } }),
      ),
    ).rejects.toThrow('team returned no id')
    expect(await linear.count('IssueSearch')).toBe(0)
  })

  it('issue query scopes a search', async () => {
    const client = linear.client()
    await reads.issueQuery(
      client,
      [],
      [],
      context({ flags: { search: 'login bug', all_teams: true, search_comments: true } }),
    )
    await reads.issueQuery(client, [], [], context({ flags: { search: 'crash', team: 'ENG' } }))
    expect(await variablesOf('IssueSearch')).toEqual([
      { term: 'login bug', first: 50, includeComments: true },
      { term: 'crash', first: 50, filter: { team: { id: { eq: 'TEAM1' } } } },
    ])
    await expect(reads.issueQuery(client, [], [], context())).rejects.toThrow(
      'a search query is required',
    )
  })

  async function writtenIssue(result: CommandFnResult) {
    const [out] = unwrap(result)
    const text = DEC.decode(await materialize(out))
    const ref = /^✓ (?:Created|Updated) issue ([A-Z]+-\d+): /.exec(text)?.[1]
    if (ref === undefined) throw new Error('expected an issue confirmation')
    const transport = linear.transport()
    const issue = await getIssue(transport, await resolveIssueId(transport, ref))
    expect(text).toContain(`issue ${ref}: ${String(issue.title)}\n${String(issue.url)}\n`)
    return issue
  }

  it('issue update --priority forwards an integer', async () => {
    const issue = await writtenIssue(
      await update(linear.client(), [], ['ENG-1'], context({ flags: { priority: '3' } })),
    )
    expect(issue.priority).toBe(3)
  })

  it('comment add requires a body and drops the pipe newline', async () => {
    const client = linear.client()
    await expect(commentAdd(client, [], ['ENG-1'], context())).rejects.toThrow(
      'comment body is required',
    )
    await expect(
      commentAdd(client, [], ['ENG-1'], context({ stdin: new Uint8Array(0) })),
    ).rejects.toThrow('comment body is required')
    expect(await linear.count('CommentCreate')).toBe(0)
    const [out] = unwrap(
      await commentAdd(
        client,
        [],
        ['ENG-2'],
        context({ stdin: new TextEncoder().encode('looks good\n') }),
      ),
    )
    expect(DEC.decode(out as Uint8Array)).toContain('✓ Added comment to issue ENG-2\n')
    expect(await variablesOf('CommentCreate')).toMatchObject([
      { input: { body: 'looks good', issueId: 'ISSUE2' } },
    ])
  })

  it('comment update names the comment', async () => {
    const [out] = unwrap(
      await commentUpdate(linear.client(), [], ['CMT1'], context({ flags: { body: 'edited' } })),
    )
    expect(DEC.decode(out as Uint8Array)).toContain('✓ Updated comment CMT1\n')
    expect(await variablesOf('CommentUpdate')).toMatchObject([
      { id: 'CMT1', input: { body: 'edited' } },
    ])
  })

  it('comment update without a link prints only the confirmation', async () => {
    const bare = answering(() =>
      Promise.resolve({ commentUpdate: { success: true, comment: { id: 'C9' } } }),
    )
    const [out] = unwrap(await commentUpdate(bare, [], ['C9'], context({ flags: { body: 'x' } })))
    expect(DEC.decode(out as Uint8Array)).toBe('✓ Updated comment C9\n')
  })

  it('update reads the description from stdin and leaves it alone otherwise', async () => {
    const client = linear.client()
    const issue = await writtenIssue(
      await update(
        client,
        [],
        ['ENG-2'],
        context({ flags: { title: 'Renamed' }, stdin: new TextEncoder().encode('new body\n') }),
      ),
    )
    expect([issue.title, issue.description]).toEqual(['Renamed', 'new body'])
    const again = await writtenIssue(
      await update(client, [], ['ISSUE2'], context({ flags: { title: 'Again' } })),
    )
    expect(again.description).toBe('new body')
    const piped = await writtenIssue(
      await update(
        client,
        [],
        ['ISSUE2'],
        context({ flags: { title: 'Once more' }, stdin: new Uint8Array(0) }),
      ),
    )
    expect(piped.description).toBe('new body')
    const cleared = await writtenIssue(
      await update(
        client,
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

  it('issue update --assignee looks an email up', async () => {
    const client = linear.client()
    const issue = await writtenIssue(
      await update(client, [], ['ENG-2'], context({ flags: { assignee: 'alice@example.com' } })),
    )
    expect(issue.assignee).toMatchObject({ id: 'USER1' })
    await expect(
      update(client, [], ['ENG-2'], context({ flags: { assignee: 'nobody@example.com' } })),
    ).rejects.toThrow('nobody@example.com')
  })

  it('issue update --remove-label keeps every other label', async () => {
    await update(linear.client(), [], ['ENG-2'], context({ flags: { remove_label: 'chore' } }))
    expect(await variablesOf('IssueUpdate')).toEqual([
      { id: 'ISSUE2', input: { labelIds: ['L1'] } },
    ])
  })

  it.each([
    ['no changes', {}],
    ['an unknown state', { state: 'Shipped' }],
    ['an invalid priority', { priority: '5' }],
    ['conflicting labels', { label: 'bug', add_label: 'chore' }],
    ['an unknown label', { add_label: 'feature' }],
    ['conflicting assignments', { assignee: '@me', unassign: true }],
    ['an unknown project', { project: 'Gone' }],
  ] as const)('never updates for %s', async (_name, flags) => {
    await expect(
      update(linear.client(), [], ['ENG-1'], context({ flags: { ...flags } })),
    ).rejects.toThrow()
    expect(await linear.count('IssueUpdate')).toBe(0)
  })

  it('requires the current labels before adding a label', async () => {
    const issue = { team: { id: 'TEAM1' } }
    await linear.run.answerNext('POST', GRAPHQL, 200, { data: { issue } })
    const ctx = context({ flags: { add_label: 'chore' } })
    await expect(update(linear.client(), [], ['ISSUE1'], ctx)).rejects.toThrow(
      'issue returned no labels',
    )
    expect(await linear.count('IssueUpdate')).toBe(0)
  })

  it('does not match absent user fields to the name None', async () => {
    const pageInfo = { hasNextPage: false }
    const teams = { nodes: [{ id: 'TEAM1' }], pageInfo }
    const members = { nodes: [{ id: 'USER1', name: 'Alice' }], pageInfo }
    await linear.run.answerNext('POST', GRAPHQL, 200, { data: { teams } })
    await linear.run.answerNext('POST', GRAPHQL, 200, { data: { team: { members } } })
    const ctx = context({ flags: { assignee: 'None' } })
    await expect(update(linear.client(), [], ['ISSUE1'], ctx)).rejects.toThrow('None')
    expect(await linear.count('IssueUpdate')).toBe(0)
  })

  it('issue create takes --description, or sends none', async () => {
    const client = linear.client()
    await create(
      client,
      [],
      [],
      context({ flags: { team: 'ENG', title: 'A', description: 'given' } }),
    )
    await create(client, [], [], context({ flags: { team: 'ENG', title: 'B' } }))
    await create(
      client,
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
      label: ['chore', 'L1', 'chore'],
      due_date: '2026-07-08',
      parent: 'ENG-1',
    }
    const issue = await writtenIssue(await create(linear.client(), [], [], context({ flags })))
    expect(await linear.count('TeamLabels')).toBe(1)
    expect(issue).toMatchObject({
      assignee: { email: 'alice@example.com' },
      priority: 2,
      state: { id: 'ST2' },
      labels: { nodes: [{ name: 'chore' }, { name: 'bug' }, { name: 'chore' }] },
      dueDate: '2026-07-08',
      parent: { identifier: 'ENG-1' },
    })
  })

  it.each([
    ['alice', 'USER1'],
    ['eve@example.com', 'U9'],
    ['U9', 'U9'],
    ['me', 'USER1'],
  ])('issue update --assignee takes %s', async (assignee, assigned) => {
    const named = context({ flags: { assignee } })
    const issue = await writtenIssue(await update(linear.client(), [], ['ENG-2'], named))
    expect(issue.assignee).toMatchObject({ id: assigned })
  })

  it('never updates for an unknown assignee', async () => {
    const named = context({ flags: { assignee: 'nobody' } })
    await expect(update(linear.client(), [], ['ENG-2'], named)).rejects.toThrow('nobody')
    expect(await linear.count('IssueUpdate')).toBe(0)
  })

  it.each(['in review', 'ST2', 'started'])('issue update --state takes %s', async (state) => {
    const moved = context({ flags: { state } })
    const issue = await writtenIssue(await update(linear.client(), [], ['ENG-1'], moved))
    expect(issue.state).toMatchObject({ id: 'ST2' })
    expect(await linear.count('Teams')).toBe(1)
  })

  it('issue update sets and clears a due date', async () => {
    const client = linear.client()
    const dated = context({ flags: { due_date: '2026-07-08' } })
    await update(client, [], ['ENG-1'], dated)
    const cleared = context({ flags: { clear_due_date: true, clear_parent: true } })
    await update(client, [], ['ENG-1'], cleared)
    expect((await variablesOf('IssueUpdate')).map((v) => v.input)).toEqual([
      { dueDate: '2026-07-08' },
      { dueDate: null, parentId: null },
    ])
  })

  it('issue update --state looks only at the team of the issue', async () => {
    const named = context({ flags: { state: 'Todo' } })
    await expect(update(linear.client(), [], ['FIN-9'], named)).rejects.toThrow()
  })

  it('updates labels and priority in one mutation', async () => {
    const result = await writtenIssue(
      await update(
        linear.client(),
        [],
        ['ENG-2'],
        context({
          flags: {
            priority: 'urgent',
            assignee: '@me',
            add_label: ['L1', 'chore', 'L2'],
            remove_label: ['bug'],
          },
        }),
      ),
    )
    expect(await linear.count('TeamLabels')).toBe(1)
    expect(result).toMatchObject({
      priority: 1,
      assignee: { id: 'USER1' },
      labels: { nodes: [{ id: 'L2' }] },
    })
  })
})
