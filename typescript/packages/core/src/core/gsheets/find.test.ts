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

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ReaddirModule from './fs/readdir.ts'
import type * as StatModule from './fs/stat.ts'

vi.mock('./fs/readdir.ts', async () => {
  const actual = await vi.importActual<typeof ReaddirModule>('./fs/readdir.ts')
  return { ...actual, readdir: vi.fn() }
})

vi.mock('./fs/stat.ts', async () => {
  const actual = await vi.importActual<typeof StatModule>('./fs/stat.ts')
  return { ...actual, stat: vi.fn() }
})

import { GSheetsAccessor } from '../../accessor/gsheets.ts'
import { ContentType, FileStat, FileType, PathSpec } from '../../types.ts'
import type { TokenManager } from '../google/client.ts'
import { rowsOf } from '../hierarchy/probe.ts'
import type { FindArgs } from '../generic/types.ts'
import { walkFind } from '../generic/find.ts'
import * as readdirMod from './fs/readdir.ts'
import * as statMod from './fs/stat.ts'
import { collected } from '../../test-utils.ts'

async function find(
  accessor: GSheetsAccessor,
  path: PathSpec,
  options: Partial<FindArgs> = {},
): Promise<string[]> {
  const runs = await collected(
    walkFind(
      path,
      {
        readdir: async (spec) => {
          const base = spec.virtual.replace(/\/$/, '')
          return rowsOf(await readdirMod.readdir(accessor, spec)).map(
            (row) => `${base}/${row.name}`,
          )
        },
        stat: (spec) => statMod.stat(accessor, spec),
      },
      { tree: { op: 'true' }, ...options },
    ),
  )
  return runs.flat()
}

const STUB_TM = {} as TokenManager

function makeAccessor(): GSheetsAccessor {
  return new GSheetsAccessor({ tokenManager: STUB_TM })
}

function enoent(p: string): Error {
  const e = new Error(`ENOENT: ${p}`) as Error & { code: string }
  e.code = 'ENOENT'
  return e
}

function mockTree(tree: Record<string, string[]>): void {
  vi.mocked(readdirMod.readdir).mockImplementation((_accessor, spec) => {
    const children = tree[spec.virtual]
    if (children === undefined) return Promise.reject(enoent(spec.virtual))
    return Promise.resolve(
      children.map(
        (child) => new FileStat({ name: child.split('/').pop() ?? '', type: FileType.FILE }),
      ),
    )
  })
}

const TREE: Record<string, string[]> = {
  '/': ['/owned', '/shared'],
  '/owned': ['/owned/Sheet_A__s1.gsheet.json'],
  '/shared': [],
}

const ROOT = new PathSpec({ vfsPath: '', virtual: '/', directory: '/' })

describe('gsheets core find', () => {
  beforeEach(() => {
    vi.mocked(readdirMod.readdir).mockReset()
    vi.mocked(statMod.stat).mockReset()
    // walkFind stats the start path to decide whether to emit it; no
    // fixture entry for '/' keeps these walks root-less. Children classify
    // through stat: folders are directories, rendered files are TEXT.
    vi.mocked(statMod.stat).mockImplementation((_accessor, spec) => {
      const dirs = new Set(['/owned', '/shared'])
      if (dirs.has(spec.virtual)) {
        const name = spec.virtual.split('/').pop() ?? ''
        return Promise.resolve(new FileStat({ name, type: FileType.DIRECTORY }))
      }
      if (spec.virtual === '/owned/Sheet_A__s1.gsheet.json') {
        return Promise.resolve(
          new FileStat({
            name: 'Sheet_A__s1.gsheet.json',
            size: 1,
            type: FileType.FILE,
            content: ContentType.TEXT,
          }),
        )
      }
      return Promise.reject(enoent(spec.virtual))
    })
    mockTree(TREE)
  })

  it('classifies rendered files and folders via stat', async () => {
    const files = await find(makeAccessor(), ROOT, { tree: { op: 'type', kind: 'f' } })
    expect(files).toEqual(['/owned/Sheet_A__s1.gsheet.json'])
    const dirs = await find(makeAccessor(), ROOT, { tree: { op: 'type', kind: 'd' } })
    expect(dirs).toEqual(['/owned', '/shared'])
  })

  it('matches names with globs', async () => {
    const out = await find(makeAccessor(), ROOT, {
      tree: { op: 'name', pattern: '*.gsheet.json', icase: false },
    })
    expect(out).toEqual(['/owned/Sheet_A__s1.gsheet.json'])
  })
})
