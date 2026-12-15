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
  ARCHIVE,
  GROUP_ROUTE,
  NOTEBOOK_ROUTE,
  NOTEBOOKS,
  OneNoteNotebooks,
  RESEARCH,
  USER_NOTEBOOKS,
} from '../../../tests/fixtures/onenote_notebooks.ts'
import { OneNoteAccessor } from '../../accessor/onenote.ts'
import { FileType } from '../../types.ts'
import {
  NOTEBOOK,
  SECTION,
  SECTION_GROUP,
  childrenRows,
  folderName,
  folderRows,
  getFolder,
  listNotebooks,
  onenoteRoot,
} from './folders.ts'

describe('onenote folder names', () => {
  it('reads the signed-in account or the named user', () => {
    expect(onenoteRoot(new OneNoteAccessor({ accessToken: 't' }))).toBe(
      'https://graph.microsoft.com/v1.0/me/onenote',
    )
    const guest = new OneNoteAccessor({ accessToken: 't', userId: 'ann#EXT#@contoso.com' })
    expect(onenoteRoot(guest)).toBe(
      'https://graph.microsoft.com/v1.0/users/ann%23EXT%23%40contoso.com/onenote',
    )
  })

  it('names a folder by its display name made safe', () => {
    expect(folderName({ id: '1-a', displayName: 'Q1 / Q2' })).toBe('Q1 ∕ Q2')
  })

  it('names a folder with no display name unknown', () => {
    expect(folderName({ id: '1-x' })).toBe('unknown')
  })

  it('gives a folder named like a page its id', () => {
    expect(folderName({ id: '1-d', displayName: 'Drafts__v2.html' })).toBe('Drafts__v2.html__1-d')
    expect(folderName({ id: '1-e', displayName: 'notes.html' })).toBe('notes.html')
  })

  it('cuts a long name to NAME_MAX and leaves its id room', () => {
    // A notebook name may hold 128 characters, 384 bytes of CJK.
    expect(folderName({ id: '1-l', displayName: '界'.repeat(128) })).toBe('界'.repeat(85))
    const folderId = `1-${'x'.repeat(36)}`
    const shaped = { id: folderId, displayName: `${'界'.repeat(74)}__x.html` }
    expect(folderName(shaped)).toBe(`${'界'.repeat(71)}__${folderId}`)
  })

  it('gives a sibling whose name is taken its id', () => {
    const rows = folderRows([
      [SECTION, { id: '1-s', displayName: 'Meetings' }],
      [SECTION_GROUP, { id: '1-g', displayName: 'Meetings' }],
      [SECTION, { id: '1-t', displayName: 'a/b' }],
      [SECTION, { id: '1-u', displayName: 'a∕b' }],
    ])
    expect(rows.map((r) => [r.name, r.extra.folder_kind])).toEqual([
      ['Meetings', SECTION],
      ['Meetings__1-g', SECTION_GROUP],
      ['a∕b', SECTION],
      ['a∕b__1-u', SECTION],
    ])
  })

  it('keeps a taken long name within NAME_MAX', () => {
    const longest = 'b'.repeat(255)
    const rows = folderRows([
      [SECTION, { id: '1-a', displayName: longest }],
      [SECTION, { id: '1-b', displayName: longest }],
    ])
    expect(rows.map((r) => r.name)).toEqual([longest, 'b'.repeat(250) + '__1-b'])
  })

  it('carries the kind, id and modified time on the row', () => {
    const [row] = folderRows([
      [NOTEBOOK, { id: '1-n', displayName: 'Desk', lastModifiedDateTime: '2026-01-02T03:04:05Z' }],
    ])
    expect(row?.type).toBe(FileType.DIRECTORY)
    expect(row?.modified).toBe('2026-01-02T03:04:05Z')
    expect(row?.extra).toEqual({ folder_id: '1-n', folder_kind: NOTEBOOK })
  })

  it('lists sections before groups', () => {
    const rows = childrenRows({
      sectionGroups: [{ id: '1-g', displayName: 'Archive' }],
      sections: [{ id: '1-s', displayName: 'Standards' }],
    })
    expect(rows.map((r) => [r.name, r.extra.folder_kind])).toEqual([
      ['Standards', SECTION],
      ['Archive', SECTION_GROUP],
    ])
    expect(childrenRows({ id: '1-n' })).toEqual([])
  })
})

describe('onenote folder listing', () => {
  let origin: string
  let notebooks: OneNoteNotebooks

  beforeAll(async () => {
    origin = await serve('onenote')
  })

  beforeEach(async () => {
    notebooks = new OneNoteNotebooks(origin)
    await notebooks.reset()
  })

  afterEach(async () => {
    await notebooks.run.close()
  })

  it('answers notebooks with what they hold', async () => {
    const accessor = notebooks.accessor()
    await notebooks.run.recordRequests()
    const listed = await listNotebooks(accessor)
    expect(listed.map((n) => n.displayName)).toEqual([
      'Research Desk',
      'Project Falcon',
      'Personal',
    ])
    const research = listed[0] as {
      sections: { displayName: string }[]
      sectionGroups: { displayName: string }[]
    }
    expect(research.sections.map((s) => s.displayName)).toEqual(['Standards', 'Meetings'])
    expect(research.sectionGroups.map((g) => g.displayName)).toEqual(['Archive', 'Meetings'])
    expect(listed[2]?.sections).toEqual([])
    expect(await notebooks.routes()).toEqual([`GET ${NOTEBOOKS}`])
  })

  it('answers a notebook and a group expanded', async () => {
    const accessor = notebooks.accessor()
    await notebooks.run.recordRequests()
    const research = await getFolder(accessor, NOTEBOOK, RESEARCH)
    const archive = await getFolder(accessor, SECTION_GROUP, ARCHIVE)
    const names = (items: unknown): string[] =>
      (items as { displayName: string }[]).map((i) => i.displayName)
    expect(names(research.sections)).toEqual(['Standards', 'Meetings'])
    expect(names(archive.sections)).toEqual(['2025'])
    expect(names(archive.sectionGroups)).toEqual(['Q4'])
    expect(await notebooks.routes()).toEqual([`GET ${NOTEBOOK_ROUTE}`, `GET ${GROUP_ROUTE}`])
  })

  it('reads a named user under users', async () => {
    const accessor = notebooks.accessor({ userId: 'onenote@contoso.com' })
    await notebooks.run.recordRequests()
    const listed = await listNotebooks(accessor)
    expect(listed).toHaveLength(3)
    expect(String(listed[0]?.self)).toMatch(
      new RegExp(`/users/onenote%40contoso\\.com/onenote/notebooks/${RESEARCH}$`),
    )
    expect(await notebooks.routes()).toEqual([`GET ${USER_NOTEBOOKS}`])
  })
})
