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
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import {
  CHILD_FOLDERS,
  FOLDERS,
  INBOX,
  OutlookMailbox,
} from '../../../tests/fixtures/outlook_mailbox.ts'
import { FileType } from '../../types.ts'
import { folderName, folderRow, folderRows, listFolders } from './folders.ts'

describe('outlook folder names', () => {
  it('names a folder by its display name', () => {
    expect(folderName({ id: 'f1', displayName: 'Sent Items' }, false)).toBe('Sent Items')
  })

  it('makes a slash in a name safe', () => {
    expect(folderName({ id: 'f1', displayName: 'a/b' }, true)).toBe('a∕b')
  })

  it('gives a sibling whose safe name is taken its id', () => {
    const rows = folderRows(
      [
        { id: 'f1', displayName: 'a/b' },
        { id: 'f2', displayName: 'a∕b' },
        { id: 'f3', displayName: 'c' },
      ],
      false,
    )
    expect(rows.map((r) => [r.name, r.extra.folder_id])).toEqual([
      ['a∕b', 'f1'],
      ['a∕b__f2', 'f2'],
      ['c', 'f3'],
    ])
  })

  it('keeps a taken long folder name within NAME_MAX', () => {
    const longest = 'b'.repeat(255)
    const rows = folderRows(
      [
        { id: 'f1', displayName: longest },
        { id: 'f2', displayName: longest },
      ],
      false,
    )
    expect(rows.map((r) => r.name)).toEqual([longest, 'b'.repeat(251) + '__f2'])
  })

  it('gives only a child folder named like a date its id', () => {
    const dated = { id: 'f1', displayName: '2026-01-05' }
    expect(folderName(dated, false)).toBe('2026-01-05')
    expect(folderName(dated, true)).toBe('2026-01-05__f1')
  })

  it('carries the id and child count on the row', () => {
    const row = folderRow({ id: 'f1', displayName: 'X', childFolderCount: 3 }, false)
    expect(row.type).toBe(FileType.DIRECTORY)
    expect(row.extra).toEqual({ folder_id: 'f1', child_folders: 3 })
  })
})

describe('outlook folder listing', () => {
  let origin: string
  let mailbox: OutlookMailbox

  beforeAll(async () => {
    origin = await serve('outlook')
  })

  beforeEach(async () => {
    mailbox = new OutlookMailbox(origin)
    await mailbox.reset()
  })

  afterEach(async () => {
    await mailbox.run.close()
  })

  it('lists the top level and a folder children', async () => {
    const accessor = mailbox.accessor()
    await mailbox.run.recordRequests()
    const top = await listFolders(accessor)
    const children = await listFolders(accessor, INBOX)
    expect(top.map((f) => f.displayName)).toEqual(['Inbox', 'Sent Items', 'Drafts', 'Archive'])
    expect(children.map((f) => f.displayName)).toEqual(['Projects', '2026-01-05'])
    expect(await mailbox.routes()).toEqual([`GET ${FOLDERS}`, `GET ${CHILD_FOLDERS}`])
  })
})
