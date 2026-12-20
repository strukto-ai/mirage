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

import { FileStat, FileType, PathSpec, type DirListing } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { LinearAccount } from '../../../../tests/core/linear/account.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { rowsOf } from '../../hierarchy/probe.ts'
import { readdir } from './readdir.ts'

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

function names(listed: readonly FileStat[] | DirListing): string[] {
  return rowsOf(listed).map((row) => row.name)
}

function spec(virtual: string, prefix = ''): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, prefix) })
}

describe('linear readdir unrecognized paths', () => {
  it('throws ENOENT rather than reporting an empty directory', async () => {
    // Returning [] made `ls` and `tree` report a bogus path as real-but-empty,
    // and left `rg` without a message.
    await expect(readdir(linear.accessor(), spec('/__nf_missing__'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('throws ENOENT for an unrecognized nested path', async () => {
    await expect(readdir(linear.accessor(), spec('/teams/x/nope/deeper'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('lists the virtual root without calling the api', async () => {
    const out = await readdir(linear.accessor(), spec('/'))
    expect(names(out)).toEqual(['teams'])
    expect(await linear.asked()).toEqual([])
  })
})

// Twin of test_readdir_projects_asks_only_for_their_issues.
describe('linear readdir projects', () => {
  it('asks only for the issues of the projects it lists, in one request', async () => {
    await linear.run.addRows({
      projects: [
        { id: 'PROJ2', teamId: 'TEAM1', name: 'Docs', updatedAt: '2026-04-05T00:00:00Z', seq: 1 },
      ],
    })
    await linear.run.recordRequests()
    const limited = await readdir(
      linear.accessor(),
      spec('/teams/ENG__Engineering__TEAM1/projects'),
      new FileStat({ name: 'projects', type: FileType.DIRECTORY }),
      null,
      1,
    )
    expect(limited).toMatchObject({ partial: true })
    expect(names(limited)).toEqual(['Mount__PROJ1.json'])
    const out = await readdir(
      linear.accessor(),
      spec('/teams/ENG__Engineering__TEAM1/projects'),
      new FileStat({ name: 'projects', type: FileType.DIRECTORY }),
    )
    expect(names(out)).toHaveLength(2)
    const projects = (await linear.asked()).filter(([name]) => name === 'TeamProjects')
    expect(projects.map(([, v]) => v.first)).toEqual([1, 50])
    const issues = (await linear.asked()).filter(([name]) => name === 'TeamIssues')
    expect(issues.map(([, variables]) => variables.filter)).toEqual([
      { project: { id: { in: ['PROJ1'] } } },
      { project: { id: { in: ['PROJ1', 'PROJ2'] } } },
    ])
  })
})
