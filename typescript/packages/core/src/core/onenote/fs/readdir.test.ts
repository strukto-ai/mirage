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
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import {
  ARCHIVE,
  GROUP_ROUTE,
  NOTEBOOK_ROUTE,
  NOTEBOOKS,
  OneNoteNotebooks,
  PAGES,
  RESEARCH,
  STANDARDS,
} from '../../../../tests/fixtures/onenote_notebooks.ts'
import { DirListing, FileStat, FileType, PathSpec } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { NOTEBOOK, SECTION, SECTION_GROUP } from '../folders.ts'
import { readdir } from './readdir.ts'

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '/onenote') })
}

function folder(kind: string, folderId: string): FileStat {
  return new FileStat({
    name: 'x',
    type: FileType.DIRECTORY,
    extra: { folder_id: folderId, folder_kind: kind },
  })
}

async function rowsOf(listed: Promise<FileStat[] | DirListing>): Promise<FileStat[]> {
  const got = await listed
  return got instanceof DirListing ? [...got.entries] : got
}

describe('onenote readdir', () => {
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

  it('lists notebooks at the root and seeds each', async () => {
    await notebooks.run.recordRequests()
    const listed = await readdir(notebooks.accessor(), spec('/onenote'))
    expect(listed).toBeInstanceOf(DirListing)
    const listing = listed as DirListing
    expect(listing.entries.map((r) => r.name)).toEqual([
      'Research Desk',
      'Project Falcon',
      'Personal',
    ])
    expect(listing.seeds.get('Research Desk')?.map((r) => r.name)).toEqual([
      'Standards',
      'Meetings',
      'Archive',
      'Meetings__1-group-meetings-old',
    ])
    expect(listing.seeds.get('Project Falcon')?.map((r) => r.name)).toEqual([
      'Open Items',
      'Source Index',
      'Drafts__v2.html__1-section-drafts',
      'Scratch',
    ])
    expect(listing.seeds.get('Personal')).toEqual([])
    expect(await notebooks.routes()).toEqual([`GET ${NOTEBOOKS}`])
  })

  it('lists what a notebook or a group holds', async () => {
    const accessor = notebooks.accessor()
    await notebooks.run.recordRequests()
    const research = await rowsOf(
      readdir(accessor, spec('/onenote/Research Desk'), folder(NOTEBOOK, RESEARCH)),
    )
    const archive = await rowsOf(
      readdir(accessor, spec('/onenote/Research Desk/Archive'), folder(SECTION_GROUP, ARCHIVE)),
    )
    expect(research.map((r) => [r.name, r.extra.folder_kind])).toEqual([
      ['Standards', SECTION],
      ['Meetings', SECTION],
      ['Archive', SECTION_GROUP],
      ['Meetings__1-group-meetings-old', SECTION_GROUP],
    ])
    expect(archive.map((r) => r.name)).toEqual(['2025', 'Q4'])
    expect(await notebooks.routes()).toEqual([`GET ${NOTEBOOK_ROUTE}`, `GET ${GROUP_ROUTE}`])
  })

  it('lists a section as html files with no size', async () => {
    await notebooks.run.recordRequests()
    const listed = await rowsOf(
      readdir(
        notebooks.accessor(),
        spec('/onenote/Research Desk/Standards'),
        folder(SECTION, STANDARDS),
      ),
    )
    expect(listed.map((r) => r.name).sort()).toEqual([
      'Build_Conventions__0-std-conventions!1-01.html',
      'Naming_Files__0-std-naming-files!1-03.html',
      'Naming__0-std-naming!1-02.html',
    ])
    expect(new Set(listed.map((r) => r.size))).toEqual(new Set([null]))
    expect(await notebooks.routes()).toEqual([`GET ${PAGES}`])
  })

  it('reports a folder no listing names as absent', async () => {
    await expect(readdir(notebooks.accessor(), spec('/onenote/Nowhere'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
