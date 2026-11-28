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

import type { ByteSource, IOResult } from '../../../../io/types.ts'
import { LinearAccount } from '../../../../../tests/core/linear/account.ts'
import { serve } from '../../../../../tests/fixtures/kit_fake.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import type { CommandFnResult } from '../../../config.ts'
import { compileSpec } from '../../../spec/compile.ts'
import { cliSpecFor } from '../../specs.ts'
import { LINEAR } from './index.ts'
import '../../../../clis/linear.ts'
import { addLabel } from './issue/add_label.ts'
import { create } from './issue/create.ts'
import { setProject } from './issue/set_project.ts'
import * as reads from './reads.ts'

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
})
