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

import { commandScope } from '../../../cache/index/scope.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { LinearVFS } from '../../../vfs/linear/linear.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { ISSUE_DIR, LinearAccount } from '../../../../tests/core/linear/account.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { read } from './read.ts'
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

describe('linear read', () => {
  it('reads comments with a current issue key even when the directory is older', async () => {
    const accessor = linear.accessor()
    const parent = new FileStat({
      name: 'ENG-1__ISSUE1',
      type: FileType.DIRECTORY,
      extra: { issue_key: 'OLD-1' },
    })
    await commandScope(async () => {
      await readdir(accessor, PathSpec.fromStrPath(`/${ISSUE_DIR}/`), parent)
      const body = await read(
        accessor,
        PathSpec.fromStrPath(`/${ISSUE_DIR}/comments.jsonl`),
        null,
        parent,
      )
      expect(JSON.parse(new TextDecoder().decode(body))).toMatchObject({ issue_key: 'ENG-1' })
    })
  })

  // The teams listing drops a team `teamIds` leaves out, and the issue read
  // used to fetch straight by the id in the path: `cat` served an issue of a
  // team `ls` and `stat` both reported absent.
  it('refuses a team outside teamIds on every surface', async () => {
    const accessor = linear.accessor({ teamIds: ['TEAM1'] })
    const vfs = Object.assign(new LinearVFS(linear.config()), { accessor })
    const ws = new Workspace({ '/linear/': vfs })
    const secret = '/linear/teams/FIN__Finance__TEAM2'
    const issueJson = `${secret}/issues/FIN-9__ISSUE9/issue.json`
    for (const op of ['read', 'stat']) {
      await expect(ws.dispatch(op, issueJson)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    await expect(ws.dispatch('readdir', secret)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(ws.dispatch('read', `${secret}/members/Eve__U9.json`)).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect((await linear.asked()).filter(([name]) => name !== 'Teams')).toEqual([])
  })
})
