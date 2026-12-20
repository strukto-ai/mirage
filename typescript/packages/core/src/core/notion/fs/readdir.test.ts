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

import type { NotionAccessor } from '../../../accessor/notion.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { byteLength, NAME_MAX_BYTES } from '../../../utils/sanitize.ts'
import { NotionVFS } from '../../../vfs/notion/notion.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import {
  CHILD,
  CHILDREN,
  DATA_SOURCE,
  DATABASE,
  DB,
  DB_DIR,
  DEMO,
  LONG,
  LONG_TITLE,
  NotionWorkspace,
  OTHER_DB,
  QUERY,
  ROW_DIR,
  SEARCH,
  SOURCE,
  SOURCE_DIR,
  TOP,
} from '../../../../tests/core/notion/workspace.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { rowsOf } from '../../hierarchy/probe.ts'
import { jsonBytes } from '../../render/json.ts'
import { normalizeDatabase } from '../normalize.ts'
import { formatSegment } from '../pathing.ts'
import { readdir as rawOperation } from './readdir.ts'

const ROADMAP = 'dddd0002-0000-4000-8000-000000000002'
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

async function requests(): Promise<string[]> {
  return notion.run.requests()
}

describe('notion readdir root', () => {
  it('lists the pages and databases virtual roots without any API call', async () => {
    const out = await readdir(notion.accessor(), spec('/'))
    expect(out).toEqual(['/pages', '/databases'])
    expect(await requests()).toEqual([])
  })

  it('honors prefix for the virtual root', async () => {
    const out = await readdir(
      notion.accessor(),
      new PathSpec({
        virtual: '/notion',
        directory: '/notion',
        vfsPath: mountKey('/notion', '/notion'),
      }),
    )
    expect(out).toEqual(['/notion/pages', '/notion/databases'])
  })

  it('throws ENOENT for an unknown top-level dir', async () => {
    // Returning [] made `ls` and `tree` report a bogus path as
    // real-but-empty, and left `rg` without a message.
    await expect(readdir(notion.accessor(), spec('/no-id-here/'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await requests()).toEqual([])
  })
})

const TOP_PAGES = [`/pages/Top1__${TOP}`, `/pages/Demo_page__${DEMO}`, `/pages/Roadmap__${ROADMAP}`]

describe('notion readdir pages', () => {
  it('lists top-level pages with workspace parents under /pages', async () => {
    // Top1's child page and the rows are pages too, under other parents.
    expect(await readdir(notion.accessor(), spec('/pages'))).toEqual(TOP_PAGES)
  })

  it('honors prefix when listing pages', async () => {
    const out = await readdir(
      notion.accessor(),
      new PathSpec({
        virtual: '/notion/pages',
        directory: '/notion/pages',
        vfsPath: mountKey('/notion/pages', '/notion'),
      }),
    )
    expect(out).toEqual(TOP_PAGES.map((page) => `/notion${page}`))
  })
})

describe('notion readdir databases', () => {
  // Search answers with data sources since 2025-09-03, so the set of databases
  // is their distinct parents and each one costs a retrieve for its title.
  it('lists databases as the distinct parents of the searched data sources', async () => {
    const out = await readdir(notion.accessor(), spec('/databases'))
    expect(out).toEqual([DB_DIR, `/databases/Other__${OTHER_DB}`])
    expect(await notion.run.bodies('POST', SEARCH)).toEqual([
      { filter: { value: 'data_source', property: 'object' }, page_size: 100 },
    ])
    expect(await notion.paths(DATABASE)).toEqual([
      `/v1/databases/${DB}`,
      `/v1/databases/${OTHER_DB}`,
    ])
  })

  it('lists a database directory as its data sources beside database.json', async () => {
    const out = await readdir(notion.accessor(), spec(DB_DIR))
    expect(out).toEqual([`${DB_DIR}/database.json`, SOURCE_DIR])
  })

  it('lists the schema and rows.jsonl under a data source, never the rows', async () => {
    const out = await readdir(notion.accessor(), spec(SOURCE_DIR))
    expect(out).toEqual([`${SOURCE_DIR}/data_source.json`, `${SOURCE_DIR}/rows.jsonl`])
    expect(await notion.paths(DATA_SOURCE)).toEqual([`/v1/data_sources/${SOURCE}`])
    expect(await notion.paths(QUERY, 'POST')).toEqual([])
  })

  it('lists a row by its path, as any page', async () => {
    const out = await readdir(notion.accessor(), spec(ROW_DIR))
    expect(out).toEqual([`${ROW_DIR}/page.json`, `${ROW_DIR}/Child__${CHILD}`])
    expect((await notion.run.params('GET', CHILDREN)).map((p) => p.page_size)).toEqual(['100'])
  })

  it('sizes database.json from the retrieved database', async () => {
    const vfs = new NotionVFS({ accessor: notion.accessor() })
    const ws = new Workspace({ '/': vfs })
    await ws.dispatch('readdir', DB_DIR)
    const row = (await ws.dispatch('stat', `${DB_DIR}/database.json`)) as FileStat
    const database = await notion.get('databases', DB)
    expect(row.size).toBe(jsonBytes(normalizeDatabase(database)).byteLength)
  })
})

describe('notion readdir subtree', () => {
  it('lists page.json first followed by child pages, ignoring non-page blocks', async () => {
    // Top1 holds a paragraph and one child page.
    const dirPath = `/pages/Top1__${TOP}`
    const out = await readdir(notion.accessor(), spec(dirPath))
    expect(out).toEqual([
      `${dirPath}/page.json`,
      `${dirPath}/${formatSegment({ id: LONG, title: LONG_TITLE })}`,
    ])
    expect(await notion.paths(CHILDREN)).toEqual([`/v1/blocks/${TOP}/children`])
    expect((await notion.run.params('GET', CHILDREN)).map((p) => p.page_size)).toEqual(['100'])
  })

  it('throws ENOENT when the last segment is not a valid notion segment', async () => {
    let captured: unknown = null
    try {
      await readdir(notion.accessor(), spec('/pages/no-id-here/'))
    } catch (err) {
      captured = err
    }
    expect(captured).not.toBeNull()
    expect(captured).toBeInstanceOf(Error)
    expect((captured as { code?: string }).code).toBe('ENOENT')
    expect(await requests()).toEqual([])
  })

  it('honors prefix when listing a subtree', async () => {
    const dirPath = `/notion/pages/Top1__${TOP}`
    const out = await readdir(
      notion.accessor(),
      new PathSpec({
        virtual: dirPath,
        directory: dirPath,
        vfsPath: mountKey(dirPath, '/notion'),
      }),
    )
    expect(out).toEqual([
      `${dirPath}/page.json`,
      `${dirPath}/${formatSegment({ id: LONG, title: LONG_TITLE })}`,
    ])
  })
})

describe('notion readdir long child titles', () => {
  it('budgets a CJK child page title instead of composing it inline', async () => {
    const dirPath = `/pages/Top1__${TOP}`
    const out = await readdir(notion.accessor(), spec(dirPath))
    const child = out.find((p) => !p.endsWith('page.json'))?.slice(dirPath.length + 1)

    expect(child).toBe(formatSegment({ id: LONG, title: LONG_TITLE }))
    expect(byteLength(child ?? '')).toBeLessThanOrEqual(NAME_MAX_BYTES)
  })
})

// A directory's children, as a command walks them, handed the rows the mount
// would hand: the directory's and its folder's, as the listings above them
// name them, for a directory an id names.
async function readdir(accessor: NotionAccessor, path: PathSpec): Promise<string[]> {
  const base = path.virtual.replace(/\/$/, '')
  const pieces = base.split('/')
  const row = (name: string) =>
    name.includes('__') ? new FileStat({ name, type: FileType.DIRECTORY }) : null
  const listed = await rawOperation(
    accessor,
    path,
    row(pieces.at(-1) ?? ''),
    row(pieces.at(-2) ?? ''),
  )
  return rowsOf(listed).map((child) => `${base}/${child.name}`)
}
