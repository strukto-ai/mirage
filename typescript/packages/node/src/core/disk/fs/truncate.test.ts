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

import type * as fsPromises from 'node:fs/promises'
import { mkdir, open, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiskState } from '../client.ts'
import { spec, tmpRoot } from '../../../../tests/test-utils.ts'
import { truncate } from './truncate.ts'

vi.mock('node:fs/promises', { spy: true })

let root: string
let client: DiskState
let cleanup: () => void

beforeEach(() => {
  ;({ root, client, cleanup } = tmpRoot('mirage-core-disk-truncate-'))
})
afterEach(() => {
  cleanup()
})

describe('core/disk/fs/truncate', () => {
  it('truncates a file', async () => {
    await writeFile(join(root, 'x'), 'hello world')
    await truncate(client, spec('/x'), 5)
    expect(await readFile(join(root, 'x'), 'utf-8')).toBe('hello')
  })

  it('zero-fills when growing', async () => {
    await writeFile(join(root, 'x'), 'ab')
    await truncate(client, spec('/x'), 4)
    const data = await readFile(join(root, 'x'))
    expect(data.byteLength).toBe(4)
    expect(data[2]).toBe(0)
    expect(data[3]).toBe(0)
  })

  it('creates an empty file when source missing', async () => {
    await truncate(client, spec('/missing'), 3)
    const data = await readFile(join(root, 'missing'))
    expect(data.byteLength).toBe(3)
    expect(data[0]).toBe(0)
  })
})

it('no-create leaves a missing file absent', async () => {
  await truncate(client, spec('/missing'), 3, true)
  await expect(readFile(join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('names the path on the mount when a cut is refused', async () => {
  await mkdir(join(root, 'd'))
  const folder = truncate(client, spec('/d'), 0)
  await expect(folder).rejects.toMatchObject({ code: 'EISDIR', message: '/d' })

  await writeFile(join(root, 'x'), 'hello')
  const real = await vi.importActual<typeof fsPromises>('node:fs/promises')
  const file = vi.fn()
  // The mount opens the parent folder first, to prove the path stays inside.
  vi.mocked(open).mockImplementation((path, ...rest) =>
    path === join(root, 'x') ? (file() as ReturnType<typeof open>) : real.open(path, ...rest),
  )
  file.mockRejectedValue(Object.assign(new Error(`EROFS: '${root}/x'`), { code: 'EROFS' }))
  const opened = truncate(client, spec('/x'), 0)
  await expect(opened).rejects.toMatchObject({ code: 'EROFS', message: '/x' })

  const full = Object.assign(new Error('ENOSPC: ftruncate'), { code: 'ENOSPC' })
  const handle = { truncate: vi.fn().mockRejectedValue(full), close: vi.fn() }
  file.mockResolvedValue(handle)
  const cut = truncate(client, spec('/x'), 9)
  await expect(cut).rejects.toMatchObject({ code: 'ENOSPC', message: '/x' })
  expect(handle.close).toHaveBeenCalledOnce()
  vi.mocked(open).mockReset()
})
