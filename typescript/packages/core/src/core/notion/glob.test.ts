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

import type { NotionAccessor } from '../../accessor/notion.ts'
import { FileStat, FileType, PathSpec } from '../../types.ts'
import { makeResolveGlob } from '../../utils/glob_walk.ts'
import { mountKey, mountPrefixOf } from '../../utils/key_prefix.ts'
import {
  DEMO,
  LONG,
  LONG_TITLE,
  NotionWorkspace,
  TOP,
} from '../../../tests/core/notion/workspace.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { rowsOf } from '../hierarchy/probe.ts'
import { formatSegment } from './pathing.ts'
import { readdir as notionReaddir } from './fs/readdir.ts'
import { stat as notionStat } from './fs/stat.ts'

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

// The rows a mount would hand for `path`: its own and its folder's, as the
// listings above them name them, for a segment an id names.
function handed(path: PathSpec): [FileStat | null, FileStat | null] {
  const pieces = path.virtual.replace(/\/$/, '').split('/')
  const row = (name: string) =>
    name.includes('__') ? new FileStat({ name, type: FileType.DIRECTORY }) : null
  return [row(pieces.at(-1) ?? ''), row(pieces.at(-2) ?? '')]
}

async function listedPaths(accessor: NotionAccessor, path: PathSpec): Promise<string[]> {
  const base = (path.pattern !== null ? path.dir : path).virtual.replace(/\/$/, '')
  const listed = await notionReaddir(
    accessor,
    path,
    ...handed(path.pattern !== null ? path.dir : path),
  )
  return rowsOf(listed).map((row) => `${base}/${row.name}`)
}

const resolveNotionGlob = (accessor: NotionAccessor, paths: PathSpec[]): Promise<PathSpec[]> =>
  makeResolveGlob(
    (path) => listedPaths(accessor, path),
    undefined,
    (path) => notionStat(accessor, path, ...handed(path)),
  )(paths)

describe('resolveNotionGlob', () => {
  it('passes a resolved PathSpec through unchanged', async () => {
    const resolved = new PathSpec({
      virtual: `/pages/Top1__${TOP}/`,
      directory: `/pages/Top1__${TOP}/`,
      resolved: true,
      vfsPath: mountKey(`/pages/Top1__${TOP}/`, ''),
    })
    const out = await resolveNotionGlob(notion.accessor(), [resolved])
    expect(out).toHaveLength(1)
    expect(out[0]).toBe(resolved)
    expect(await notion.run.requests()).toEqual([])
  })

  it('passes an unresolved PathSpec without a pattern through unchanged', async () => {
    const spec = new PathSpec({
      virtual: `/pages/Top1__${TOP}/`,
      directory: `/pages/Top1__${TOP}/`,
      pattern: null,
      resolved: false,
      vfsPath: mountKey(`/pages/Top1__${TOP}/`, ''),
    })
    const out = await resolveNotionGlob(notion.accessor(), [spec])
    expect(out).toHaveLength(1)
    expect(out[0]).toBe(spec)
    expect(await notion.run.requests()).toEqual([])
  })

  it('matches root segments by glob pattern', async () => {
    // Demo page and Roadmap carry an m; Top1 and its id do not.
    const spec = new PathSpec({
      virtual: '/pages/*m*',
      directory: '/pages',
      pattern: '*m*',
      resolved: false,
      vfsPath: 'pages/*m*',
    })
    const out = await resolveNotionGlob(notion.accessor(), [spec])
    const originals = out.map((p) => p.virtual).sort()
    expect(originals).toEqual([`/pages/Demo_page__${DEMO}`, `/pages/Roadmap__${ROADMAP}`])
    for (const p of out) expect(mountPrefixOf(p.virtual, p.vfsPath)).toBe('')
  })

  it('matches subtree segments by glob pattern', async () => {
    // Top1 lists page.json and its child page.
    const dir = `/pages/Top1__${TOP}/`
    const spec = new PathSpec({
      virtual: `${dir}会議*`,
      directory: dir,
      pattern: '会議*',
      resolved: false,
      vfsPath: mountKey(`${dir}会議*`, ''),
    })
    const out = await resolveNotionGlob(notion.accessor(), [spec])
    expect(out.map((p) => p.virtual)).toEqual([
      `/pages/Top1__${TOP}/${formatSegment({ id: LONG, title: LONG_TITLE })}`,
    ])
  })

  it('keeps the literal word when the pattern matches nothing', async () => {
    const spec = new PathSpec({
      virtual: '/NoSuchPrefix*',
      directory: '/pages',
      pattern: 'NoSuchPrefix*',
      resolved: false,
      vfsPath: 'NoSuchPrefix*',
    })
    const out = await resolveNotionGlob(notion.accessor(), [spec])
    // bash nullglob off: an unmatched glob word stays the literal so the
    // command errors on it like GNU.
    expect(out).toHaveLength(1)
    expect(out[0]?.virtual).toBe('/NoSuchPrefix*')
    expect(out[0]?.pattern).toBeNull()
    expect(out[0]?.resolved).toBe(true)
  })
})
