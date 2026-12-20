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

import { ContentType, FileStat, FileType, PathSpec } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { NotionVFS } from '../../../vfs/notion/notion.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import {
  CHILD,
  DATA_SOURCE,
  DB,
  DB_DIR,
  NotionWorkspace,
  OTHER_ROW,
  PAGE,
  ROW,
  ROW_DIR,
  SOURCE,
  SOURCE_DIR,
  TOP,
} from '../../../../tests/core/notion/workspace.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { rowsOf } from '../../hierarchy/probe.ts'
import { readdir } from './readdir.ts'
import { stat } from './stat.ts'

const EDITED = '2026-01-02T00:00:00.000Z'
let origin = ''
let notion: NotionWorkspace

beforeAll(async () => {
  origin = await serve('notion')
})

beforeEach(async () => {
  notion = new NotionWorkspace(origin)
  await notion.reset()
})

afterEach(async () => {
  await notion.close()
})

function spec(virtual: string, prefix = ''): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, prefix) })
}

// `path`'s stat through a mount at the root, which lists each folder above it
// to hand the backend the rows there.
function mountedStat(path: string): Promise<FileStat> {
  const vfs = new NotionVFS({ accessor: notion.accessor() })
  return new Workspace({ '/': vfs }).dispatch('stat', path) as Promise<FileStat>
}

describe('notion stat', () => {
  it('returns a directory stat for the root', async () => {
    const result = await stat(notion.accessor(), spec('/'))
    expect(result.name).toBe('/')
    expect(result.type).toBe(FileType.DIRECTORY)
    expect(await notion.run.requests()).toEqual([])
  })

  it('returns a directory stat for virtual roots', async () => {
    for (const root of ['/', '/pages', '/databases']) {
      const result = await stat(notion.accessor(), spec(root))
      expect(result.type).toBe(FileType.DIRECTORY)
    }
    expect(await notion.run.requests()).toEqual([])
  })

  it('answers a database dir with the row its listing names', async () => {
    const segment = `Tasks__${DB}`
    const row = new FileStat({
      name: segment,
      type: FileType.DIRECTORY,
      modified: '2024-02-03T00:00:00Z',
      extra: { database_id: DB },
    })
    const result = await stat(notion.accessor(), spec(`${DB_DIR}/`), row)
    expect(result).toBe(row)
    expect(await notion.run.requests()).toEqual([])
  })

  it('resolves a database dir through the databases listing', async () => {
    const result = await mountedStat(DB_DIR)
    expect(result.type).toBe(FileType.DIRECTORY)
    expect(result.modified).toBe(EDITED)
    expect(result.extra.database_id).toBe(DB)
  })

  it('returns a directory stat for the pages root', async () => {
    const result = await stat(notion.accessor(), spec('/pages/'))
    expect(result.name).toBe('pages')
    expect(result.type).toBe(FileType.DIRECTORY)
    expect(await notion.run.requests()).toEqual([])
  })

  it('throws ENOENT for a page dir the pages listing does not carry', async () => {
    // A well-shaped page dir is no proof: the mount resolves it through the
    // parent listing, so a page under a row is absent from /pages.
    await expect(mountedStat(`/pages/Child__${CHILD}`)).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('throws ENOENT for a page no listing names', async () => {
    await expect(stat(notion.accessor(), spec(`/pages/Top1__${TOP}/`))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await notion.run.requests()).toEqual([])
  })

  it('throws ENOENT for a top-level dir that is not pages', async () => {
    await expect(stat(notion.accessor(), spec('/no-id-here/'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await notion.run.requests()).toEqual([])
  })

  it('throws ENOENT for an unknown leaf inside a page dir', async () => {
    await expect(
      stat(notion.accessor(), spec(`/pages/Top1__${TOP}/foo.txt`)),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await notion.run.requests()).toEqual([])
  })

  it('honors a path prefix', async () => {
    const listed = rowsOf(await readdir(notion.accessor(), spec('/notion/pages', '/notion')))
    const page = listed.find((row) => row.name === `Top1__${TOP}`)
    const virtual = `/notion/pages/Top1__${TOP}/`
    const result = await stat(notion.accessor(), spec(virtual, '/notion'), page ?? null)
    expect(result.name).toBe(`Top1__${TOP}`)
    expect(result.type).toBe(FileType.DIRECTORY)
    expect(result.extra.page_id).toBe(TOP)
  })
})

// The data source a row sits in, as the mount hands it.
const DS_ROW = new FileStat({
  name: `Tasks__${SOURCE}`,
  type: FileType.DIRECTORY,
  extra: { data_source_id: SOURCE },
})

describe('notion stat rows', () => {
  // A data source lists rows.jsonl rather than its rows, so a row directory
  // proves itself with one retrieve instead of through a listing.
  it('returns a directory stat for a row of this data source', async () => {
    const result = await stat(notion.accessor(), spec(ROW_DIR), null, DS_ROW)
    expect(result.name).toBe(`Row-A__${ROW}`)
    expect(result.type).toBe(FileType.DIRECTORY)
    expect(result.modified).toBe(EDITED)
    expect(result.extra.page_id).toBe(ROW)
    expect(await notion.run.requests()).toEqual([`GET /v1/pages/${ROW}`])
  })

  it('throws ENOENT for a row of a data source no listing names', async () => {
    await expect(stat(notion.accessor(), spec(ROW_DIR))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await notion.run.requests()).toEqual([])
  })

  it('throws ENOENT for a row of another data source', async () => {
    await expect(
      stat(notion.accessor(), spec(`${SOURCE_DIR}/Row-A__${OTHER_ROW}`), null, DS_ROW),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await notion.paths(PAGE)).toEqual([`/v1/pages/${OTHER_ROW}`])
  })

  it('throws ENOENT for a row spelled with another title', async () => {
    await expect(
      stat(notion.accessor(), spec(`${SOURCE_DIR}/Row-B__${ROW}`), null, DS_ROW),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await notion.paths(PAGE)).toEqual([`/v1/pages/${ROW}`])
  })

  it('throws ENOENT for a row in the trash', async () => {
    await notion.trash(ROW)
    await expect(stat(notion.accessor(), spec(ROW_DIR), null, DS_ROW)).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await notion.paths(PAGE)).toEqual([`/v1/pages/${ROW}`])
  })

  it('throws ENOENT for a row Notion does not know', async () => {
    const unknown = 'a0000000-0000-4000-8000-00000000dead'
    await expect(
      stat(notion.accessor(), spec(`${SOURCE_DIR}/Row-A__${unknown}`), null, DS_ROW),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await notion.paths(PAGE)).toEqual([`/v1/pages/${unknown}`])
  })

  it('lists rows.jsonl as text in the data source listing', async () => {
    const listed = rowsOf(await readdir(notion.accessor(), spec(SOURCE_DIR), DS_ROW))
    const rows = listed.find((row) => row.name === 'rows.jsonl')
    expect(rows?.type).toBe(FileType.FILE)
    expect(rows?.content).toBe(ContentType.TEXT)
    expect(rows?.size).toBeNull()
    expect(rows?.extra.data_source_id).toBe(SOURCE)
  })

  it('answers a row page.json from its row without a call', async () => {
    // The mount proves the row before it hands it as the parent.
    const row = new FileStat({ name: `Row-A__${ROW}`, type: FileType.DIRECTORY })
    const result = await stat(notion.accessor(), spec(`${ROW_DIR}/page.json`), null, row)
    expect(result.type).toBe(FileType.FILE)
    expect(result.content).toBe(ContentType.JSON)
    expect(await notion.run.requests()).toEqual([])
  })
})

it.each([`Wrong__${DB}`, `Tasks__${DB}/Wrong__${SOURCE}`, `Tasks__${DB}/Other__foreign`])(
  'rejects an unlisted ancestor %s before reading its leaf',
  async (directory) => {
    const leaf = directory.includes('/') ? 'rows.jsonl' : 'database.json'
    await expect(mountedStat(`/databases/${directory}/${leaf}`)).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await notion.paths(DATA_SOURCE)).toEqual([])
  },
)
