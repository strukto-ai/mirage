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

import { access, mkdir, readFile, rename as fsRename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiskState } from '../client.ts'
import { spec, tmpRoot } from '../../../../tests/test-utils.ts'
import { rename } from './rename.ts'

vi.mock('node:fs/promises', { spy: true })

let root: string
let client: DiskState
let cleanup: () => void

beforeEach(() => {
  ;({ root, client, cleanup } = tmpRoot('mirage-core-disk-rename-'))
})
afterEach(() => {
  cleanup()
})

describe('core/disk/fs/rename', () => {
  it('moves a file', async () => {
    await writeFile(join(root, 'a'), 'A')
    await rename(client, spec('/a'), spec('/b'))
    await expect(access(join(root, 'a'))).rejects.toThrow()
    expect(await readFile(join(root, 'b'), 'utf-8')).toBe('A')
  })

  it.each([
    ['/missing', '/b', 'ENOENT', '/missing'],
    ['/a', '/full', 'EISDIR', '/full'],
    ['/d', '/a', 'ENOTDIR', '/a'],
    ['/a', '/full/x/y', 'ENOTDIR', '/full/x/y'],
    ['/a/y', '/b', 'ENOTDIR', '/a/y'],
    ['/d', '/full', 'ENOTEMPTY', '/full'],
  ])('%s to %s is refused with %s, naming %s', async (src, dst, code, virtualPath) => {
    await writeFile(join(root, 'a'), 'A')
    await mkdir(join(root, 'd'))
    await mkdir(join(root, 'full'))
    await writeFile(join(root, 'full', 'x'), 'x')
    const refused = rename(client, spec(src), spec(dst))
    await expect(refused).rejects.toMatchObject({ code, virtualPath, message: virtualPath })
  })

  it.each(['EBUSY', 'EXDEV', 'EROFS'])('names its source when refused with %s', async (code) => {
    await writeFile(join(root, 'a'), 'A')
    const kernel = Object.assign(new Error(`${code}: rename '${root}/a'`), { code })
    vi.mocked(fsRename).mockRejectedValueOnce(kernel)
    const refused = rename(client, spec('/a'), spec('/b'))
    await expect(refused).rejects.toMatchObject({ code, virtualPath: '/a', message: '/a' })
  })
})
