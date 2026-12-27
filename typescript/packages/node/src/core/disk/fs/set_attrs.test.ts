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

import { readFileSync, statSync } from 'node:fs'
import { chmod, mkdir, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiskState } from '../client.ts'
import { spec, tmpRoot } from '../../../../tests/test-utils.ts'
import { rename } from './rename.ts'
import { setAttrs } from './set_attrs.ts'
import { stat } from './stat.ts'
import { unlink } from './unlink.ts'

vi.mock('node:fs/promises', { spy: true })

let root: string
let client: DiskState
let cleanup: () => void

beforeEach(async () => {
  ;({ root, client, cleanup } = tmpRoot('mirage-core-disk-setattr-'))
  await writeFile(join(root, 'f.txt'), 'hello')
})
afterEach(() => {
  cleanup()
})

describe('core/disk setAttrs', () => {
  it('mode hits the real inode with no residual', async () => {
    const residual = await setAttrs(client, spec('/f.txt'), { mode: 0o601 })
    expect(residual).toEqual({})
    expect(statSync(join(root, 'f.txt')).mode & 0o777).toBe(0o601)
    const s = await stat(client, spec('/f.txt'))
    expect(s.mode).toBe(0o601)
  })

  it('mode 000 clamps the inode and returns residual', async () => {
    const residual = await setAttrs(client, spec('/f.txt'), { mode: 0 })
    expect(residual).toEqual({ mode: 0 })
    expect(statSync(join(root, 'f.txt')).mode & 0o777).toBe(0o600)
    const s = await stat(client, spec('/f.txt'))
    expect(s.mode).toBe(0o600)
    expect(readFileSync(join(root, 'f.txt'), 'utf8')).toBe('hello')
  })

  it('dir mode keeps owner traversal and returns residual', async () => {
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'sub', 'x.txt'), 'x')
    const residual = await setAttrs(client, spec('/sub'), { mode: 0o050 })
    expect(residual).toEqual({ mode: 0o050 })
    expect(statSync(join(root, 'sub')).mode & 0o777).toBe(0o750)
    expect(readFileSync(join(root, 'sub', 'x.txt'), 'utf8')).toBe('x')
    const s = await stat(client, spec('/sub'))
    expect(s.mode).toBe(0o750)
  })

  it('ownership is residual-only', async () => {
    const before = statSync(join(root, 'f.txt'))
    const residual = await setAttrs(client, spec('/f.txt'), { uid: 500, gid: 'dev' })
    expect(residual).toEqual({ uid: 500, gid: 'dev' })
    const after = statSync(join(root, 'f.txt'))
    expect(after.uid).toBe(before.uid)
    expect(after.gid).toBe(before.gid)
    const s = await stat(client, spec('/f.txt'))
    expect(s.uid).toBeNull()
    expect(s.gid).toBeNull()
  })

  it('stat reports an external chmod', async () => {
    const { chmodSync } = await import('node:fs')
    chmodSync(join(root, 'f.txt'), 0o640)
    const s = await stat(client, spec('/f.txt'))
    expect(s.mode).toBe(0o640)
  })

  it('mtime hits the real inode', async () => {
    const residual = await setAttrs(client, spec('/f.txt'), {
      mtime: '2026-03-04T12:00:00+00:00',
    })
    expect(residual).toEqual({})
    const s = await stat(client, spec('/f.txt'))
    expect(s.modified).toContain('2026-03-04T12:00:00')
  })

  it('atime hits the real inode', async () => {
    await setAttrs(client, spec('/f.txt'), { atime: '2026-03-04T12:00:00+00:00' })
    const s = await stat(client, spec('/f.txt'))
    expect(s.atime).toContain('2026-03-04T12:00:00')
  })

  it('throws for a missing path', async () => {
    await expect(setAttrs(client, spec('/nope.txt'), { mode: 0o644 })).rejects.toThrow()
  })

  it('unlink then recreate resets the mode', async () => {
    await setAttrs(client, spec('/f.txt'), { mode: 0o601 })
    await unlink(client, spec('/f.txt'))
    await writeFile(join(root, 'f.txt'), 'recreated')
    const s = await stat(client, spec('/f.txt'))
    expect(s.mode).not.toBe(0o601)
  })

  it('rename carries the inode mode', async () => {
    await setAttrs(client, spec('/f.txt'), { mode: 0o601 })
    await rename(client, spec('/f.txt'), spec('/g.txt'))
    const s = await stat(client, spec('/g.txt'))
    expect(s.mode).toBe(0o601)
  })
})

// A path under a plain file is ENOTDIR on the real filesystem, stamped with
// the virtual path: Node's own message names the host path, which must never
// reach a diagnostic. Mirrors the disk tests in python/tests/core/disk.
describe('core/disk/fs/set_attrs under a plain file', () => {
  it('is ENOTDIR against the virtual path', async () => {
    await writeFile(join(root, 'a.txt'), 'a')
    const err: unknown = await setAttrs(client, spec('/a.txt/x'), { mode: 0o644 }).then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toMatchObject({ code: 'ENOTDIR', virtualPath: '/a.txt/x' })
    expect((err as Error).message).not.toContain(root)
  })
})

it('names the path on the mount when a change is refused', async () => {
  const sealed = Object.assign(new Error(`EROFS: '${root}/f.txt'`), { code: 'EROFS' })
  vi.mocked(chmod).mockRejectedValueOnce(sealed)
  const mode = setAttrs(client, spec('/f.txt'), { mode: 0o600 })
  await expect(mode).rejects.toMatchObject({ code: 'EROFS', message: '/f.txt' })
  vi.mocked(utimes).mockRejectedValueOnce(sealed)
  const time = setAttrs(client, spec('/f.txt'), { mtime: '2026-01-01T00:00:00+00:00' })
  await expect(time).rejects.toMatchObject({ code: 'EROFS', message: '/f.txt' })
})
