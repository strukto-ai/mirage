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

import { describe, expect, it } from 'vitest'
import { RAMAccessor } from '../../../accessor/ram.ts'
import { RAMStore } from '../../../vfs/ram/store.ts'
import { DevFiles, DevStore } from '../../../vfs/dev/store.ts'
import { PathSpec } from '../../../types.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { DevicePipe } from '../../dev/pipe.ts'
import { rename } from './rename.ts'
import { capped, ramPath, tableBytes } from '../../../test-utils.ts'

function mkPath(virtual: string): PathSpec {
  return new PathSpec({
    virtual,
    directory: virtual,
    vfsPath: stripSlash(virtual),
    resolved: true,
  })
}

function devPath(key: string): PathSpec {
  return new PathSpec({
    virtual: `/dev${key}`,
    directory: `/dev${key.slice(0, key.lastIndexOf('/') + 1)}`,
    vfsPath: key.slice(1),
    resolved: true,
  })
}

function mkAccessor(): RAMAccessor {
  const store = new RAMStore()
  const enc = new TextEncoder()
  store.files.set('/a.txt', enc.encode('hi'))
  store.files.set('/plain', enc.encode('y'))
  store.dirs.add('/dir')
  store.files.set('/dir/f', enc.encode('x'))
  store.dirs.add('/d')
  return new RAMAccessor(store)
}

async function codeOf(fn: () => Promise<void>): Promise<string> {
  try {
    await fn()
  } catch (err) {
    return (err as { code?: string }).code ?? 'NO_CODE'
  }
  return 'NO_THROW'
}

describe('core/ram rename', () => {
  it('moves a file', async () => {
    const acc = mkAccessor()
    await rename(acc, mkPath('/a.txt'), mkPath('/d/b.txt'))
    expect(acc.store.files.has('/d/b.txt')).toBe(true)
    expect(acc.store.files.has('/a.txt')).toBe(false)
  })

  it('moves a directory with its children', async () => {
    const acc = mkAccessor()
    await rename(acc, mkPath('/dir'), mkPath('/d/moved'))
    expect(acc.store.dirs.has('/d/moved')).toBe(true)
    expect(acc.store.files.has('/d/moved/f')).toBe(true)
    expect(acc.store.files.has('/dir/f')).toBe(false)
  })

  it('leaves a file or a directory renamed onto its own name as it was', async () => {
    const acc = mkAccessor()
    await rename(acc, mkPath('/a.txt'), mkPath('/a.txt'))
    await rename(acc, mkPath('/dir'), mkPath('/dir'))
    expect(new TextDecoder().decode(acc.store.files.get('/a.txt'))).toBe('hi')
    expect(acc.store.dirs.has('/dir')).toBe(true)
    expect(acc.store.files.has('/dir/f')).toBe(true)
  })

  it('refuses what rename(2) refuses and leaves the store as it was', async () => {
    // The store has no kernel to refuse these: it kept a file and a
    // directory under one key, or merged two trees.
    for (const [src, dst, code] of [
      ['/a.txt', '/d', 'EISDIR'],
      ['/dir', '/plain', 'ENOTDIR'],
      ['/d', '/dir', 'ENOTEMPTY'],
      ['/dir', '/dir/sub', 'EINVAL'],
    ] as const) {
      const acc = mkAccessor()
      const before = [[...acc.store.files.keys()], [...acc.store.dirs]]
      expect(await codeOf(() => rename(acc, mkPath(src), mkPath(dst)))).toBe(code)
      expect([[...acc.store.files.keys()], [...acc.store.dirs]]).toEqual(before)
    }
  })

  it('replaces an empty directory with a directory', async () => {
    const acc = mkAccessor()
    await rename(acc, mkPath('/dir'), mkPath('/d'))
    expect([acc.store.files.has('/d/f'), acc.store.dirs.has('/dir')]).toEqual([true, false])
  })

  it('a missing source is ENOENT', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => rename(acc, mkPath('/nope'), mkPath('/d/x')))).toBe('ENOENT')
  })

  it('a file into a missing parent is ENOENT and leaves no orphan', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => rename(acc, mkPath('/a.txt'), mkPath('/missing/a.txt')))).toBe(
      'ENOENT',
    )
    expect(acc.store.files.has('/a.txt')).toBe(true)
    expect(acc.store.files.has('/missing/a.txt')).toBe(false)
  })

  it('a directory into a missing parent is ENOENT and leaves no orphan', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => rename(acc, mkPath('/dir'), mkPath('/missing/dir')))).toBe('ENOENT')
    expect(acc.store.dirs.has('/dir')).toBe(true)
    expect(acc.store.files.has('/dir/f')).toBe(true)
    expect(acc.store.dirs.has('/missing/dir')).toBe(false)
  })

  it('a missing grandparent is ENOENT', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => rename(acc, mkPath('/a.txt'), mkPath('/missing/sub/a.txt')))).toBe(
      'ENOENT',
    )
    expect(acc.store.files.has('/a.txt')).toBe(true)
  })

  it('a parent that is a plain file is ENOTDIR', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => rename(acc, mkPath('/a.txt'), mkPath('/plain/c.txt')))).toBe(
      'ENOTDIR',
    )
    expect(acc.store.files.has('/a.txt')).toBe(true)
    expect(acc.store.files.has('/plain/c.txt')).toBe(false)
  })

  it('a plain file deeper in the parent chain is ENOTDIR', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => rename(acc, mkPath('/a.txt'), mkPath('/plain/sub/c.txt')))).toBe(
      'ENOTDIR',
    )
    expect(acc.store.files.has('/a.txt')).toBe(true)
  })

  // rename(2) resolves the destination path first: a bad destination parent
  // outranks a missing source (ENOTDIR, not ENOENT).
  it('resolves the destination before the source', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => rename(acc, mkPath('/nope'), mkPath('/plain/x')))).toBe('ENOTDIR')
  })

  it('a root child is allowed', async () => {
    const acc = mkAccessor()
    await rename(acc, mkPath('/a.txt'), mkPath('/b.txt'))
    expect(acc.store.files.has('/b.txt')).toBe(true)
  })
})

describe('core/ram rename at a live descriptor', () => {
  it.each(['source', 'destination'])(
    'rename at a live descriptor is EPERM (%s)',
    async (pipeEnd) => {
      const store = new DevStore(new DevFiles('owner'))
      const endpoint = new DevicePipe(true)
      const [path] = store.files.allocateInput(endpoint)
      store.files.set('/plain', new Uint8Array([120]))
      const [src, dst] =
        pipeEnd === 'source' ? [path.slice(4), '/moved'] : ['/plain', path.slice(4)]
      await expect(
        rename(new RAMAccessor(store as unknown as RAMStore), devPath(src), devPath(dst)),
      ).rejects.toMatchObject({ code: 'EPERM' })
      expect(store.files.pipeOf(path.slice(4))).toBe(endpoint)
      expect(store.files.get('/plain')).toEqual(new Uint8Array([120]))
      expect(store.files.has('/moved')).toBe(false)
    },
  )
})

describe('rename against a capacity', () => {
  it('takes back the bytes of a file it replaces', async () => {
    const [acc, usage] = capped(10, { '/a': '123', '/b': '12345' })
    await rename(acc, ramPath('/a'), ramPath('/b'))
    expect([usage.used, tableBytes(acc)]).toEqual([3, 3])
  })

  it('keeps a file renamed onto itself, and its count', async () => {
    const [acc, usage] = capped(10, { '/a': '123' })
    usage.used = 3
    await rename(acc, ramPath('/a'), ramPath('/a'))
    expect([[...acc.store.files.keys()], usage.used, tableBytes(acc)]).toEqual([['/a'], 3, 3])
  })

  it('keeps a directory renamed onto itself, and its count', async () => {
    const [acc, usage] = capped(100, { '/d/x': '12345678' })
    acc.store.dirs.add('/d')
    usage.used = 8
    await rename(acc, ramPath('/d'), ramPath('/d'))
    expect([[...acc.store.files.keys()], usage.used, tableBytes(acc)]).toEqual([['/d/x'], 8, 8])
  })

  it('takes back what a directory move overwrites', async () => {
    const [acc, usage] = capped(100, { '/a/x': '123', '/b/x': '12345' })
    acc.store.dirs.add('/a')
    await rename(acc, ramPath('/a'), ramPath('/b'))
    expect([[...acc.store.files.keys()], usage.used, tableBytes(acc)]).toEqual([['/b/x'], 3, 3])
  })
})
