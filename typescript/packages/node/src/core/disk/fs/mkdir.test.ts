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

import type * as FsPromises from 'node:fs/promises'
import { chmod, mkdir as fsMkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiskState } from '../client.ts'
import { spec, tmpRoot } from '../../../../tests/test-utils.ts'
import type { FsError } from '@struktoai/mirage-core/errors/types'
import { mkdir } from './mkdir.ts'

vi.mock('node:fs/promises', { spy: true })

let root: string
let client: DiskState
let cleanup: () => void

beforeEach(() => {
  ;({ root, client, cleanup } = tmpRoot('mirage-core-disk-mkdir-'))
})
afterEach(() => {
  cleanup()
})

describe('core/disk/fs/mkdir', () => {
  it('creates a single-level directory', async () => {
    await mkdir(client, spec('/d'))
    expect((await stat(join(root, 'd'))).isDirectory()).toBe(true)
  })

  it('is ENOENT when the parent is missing and parents=false', async () => {
    // The kernel's errno is kept and restamped against the mount, so the
    // command layer can render the GNU strerror and no host path leaks.
    await expect(mkdir(client, spec('/a/b'))).rejects.toMatchObject({
      code: 'ENOENT',
      virtualPath: '/a/b',
    })
  })

  it('creates nested directories with parents=true', async () => {
    await mkdir(client, spec('/a/b/c'), true)
    expect((await stat(join(root, 'a/b/c'))).isDirectory()).toBe(true)
  })

  it('refuses an existing directory without -p, and is a no-op with it (GNU)', async () => {
    await mkdir(client, spec('/d'))
    await expect(mkdir(client, spec('/d'))).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(mkdir(client, spec('/d'), true)).resolves.toBeUndefined()
  })

  it('refuses an existing file with EEXIST', async () => {
    await writeFile(join(root, 'a.txt'), 'hi')
    await expect(mkdir(client, spec('/a.txt'))).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await readFile(join(root, 'a.txt'), 'utf-8')).toBe('hi')
  })

  it('-p across a plain file names the component and keeps the file', async () => {
    await writeFile(join(root, 'a.txt'), 'hi')
    // The kernel names the whole path; GNU names the component it tripped on,
    // and the host root never appears.
    await expect(mkdir(client, spec('/a.txt/sub'), true)).rejects.toMatchObject({
      code: 'ENOTDIR',
      virtualPath: '/a.txt',
    })
    expect(await readFile(join(root, 'a.txt'), 'utf-8')).toBe('hi')
  })

  it('-p names the parent the kernel refused and its reason, having made nothing', async () => {
    // On a read-only mount Node 24's own recursive mkdir answers ENOENT.
    const real = await vi.importActual<typeof FsPromises>('node:fs/promises')
    const top = join(root, 'a')
    vi.mocked(fsMkdir).mockImplementation((path, options) =>
      path === top
        ? Promise.reject(Object.assign(new Error('EROFS'), { code: 'EROFS', path }))
        : real.mkdir(path, options),
    )
    try {
      await expect(mkdir(client, spec('/a/b/c'), true)).rejects.toMatchObject({
        code: 'EROFS',
        virtualPath: '/a',
      })
    } finally {
      vi.mocked(fsMkdir).mockReset()
    }
    expect(readdirSync(root)).toEqual([])
  })

  it('-p makes chains that share their parents at once', async () => {
    const chains = Array.from({ length: 24 }, (_, i) => `/a/b/c${String(i % 3)}/d`)
    await Promise.all(chains.map((chain) => mkdir(client, spec(chain), true)))
    expect(readdirSync(join(root, 'a/b')).sort()).toEqual(['c0', 'c1', 'c2'])
  })

  it('-p onto a plain file target is EEXIST', async () => {
    await writeFile(join(root, 'a.txt'), 'hi')
    await expect(mkdir(client, spec('/a.txt'), true)).rejects.toMatchObject({ code: 'EEXIST' })
  })
})

// GNU mkdir -p quotes the component it could not create, not the operand:
// `cannot create directory 'd/e'`. Mirrors
// test_mkdir_p_names_the_parent_it_could_not_make.
it.skipIf(process.getuid?.() === 0)('mkdir -p names the parent it could not make', async () => {
  await fsMkdir(join(root, 'd'))
  await chmod(join(root, 'd'), 0o555)
  try {
    const err = await mkdir(client, spec('/d/e/f'), true).then(
      () => null,
      (thrown: unknown) => thrown as FsError,
    )
    expect([err?.code, err?.virtualPath]).toEqual(['EACCES', '/d/e'])
  } finally {
    await chmod(join(root, 'd'), 0o755)
  }
})
