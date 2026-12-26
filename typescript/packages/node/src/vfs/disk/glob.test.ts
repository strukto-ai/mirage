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

import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DiskState } from '../../core/disk/client.ts'
import { makeResolveGlob } from '@struktoai/mirage-core/utils/glob_walk'
import { PathSpec } from '@struktoai/mirage-core/types'
import { readdir } from '../../core/disk/fs/readdir.ts'
import { spec, tmpRoot } from '../../../tests/test-utils.ts'

async function listed(client: DiskState, path: PathSpec): Promise<string[]> {
  const listing = await readdir(client, path)
  const base = (path.pattern !== null ? path.dir : path).virtual.replace(/\/+$/, '')
  return listing.entries.map((row) => `${base}/${row.name}`)
}

const resolveGlob = (client: DiskState, paths: PathSpec[]): Promise<PathSpec[]> =>
  makeResolveGlob((path) => listed(client, path))(paths)

let root: string
let client: DiskState
let cleanup: () => void

beforeEach(async () => {
  ;({ root, client, cleanup } = tmpRoot('mirage-core-disk-glob-'))
  await writeFile(join(root, 'a.json'), '')
  await writeFile(join(root, 'b.json'), '')
  await writeFile(join(root, 'c.txt'), '')
})
afterEach(() => {
  cleanup()
})

describe('vfs/disk resolveGlob binding', () => {
  it('expands a glob pattern into matching paths', async () => {
    const pattern = new PathSpec({
      vfsPath: '*.json',
      virtual: '/*.json',
      directory: '/',
      pattern: '*.json',
      resolved: false,
    })
    const out = await resolveGlob(client, [pattern])
    const originals = out.map((p) => p.virtual).sort()
    expect(originals).toEqual(['/a.json', '/b.json'])
  })

  it('passes through already-resolved paths unchanged', async () => {
    const out = await resolveGlob(client, [spec('/c.txt')])
    expect(out.map((p) => p.virtual)).toEqual(['/c.txt'])
  })
})
