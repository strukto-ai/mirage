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
import { materialize } from '../../../io/types.ts'
import { RAMStore } from '../../../vfs/ram/store.ts'
import { DevFiles, DevStore } from '../../../vfs/dev/store.ts'
import { PathSpec } from '../../../types.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { DevicePipe } from '../../dev/pipe.ts'
import { copy } from './copy.ts'
import { capped, ramPath, tableBytes } from '../../../test-utils.ts'

const DEC = new TextDecoder()

function devStore(): DevStore {
  return new DevStore(new DevFiles('owner'))
}

function devAccessor(store: DevStore): RAMAccessor {
  return new RAMAccessor(store as unknown as RAMStore)
}

function devPath(key: string): PathSpec {
  return new PathSpec({
    virtual: `/dev${key}`,
    directory: `/dev${key.slice(0, key.lastIndexOf('/') + 1)}`,
    vfsPath: key.slice(1),
    resolved: true,
  })
}

function mkPath(virtual: string): PathSpec {
  return new PathSpec({
    virtual,
    directory: virtual,
    vfsPath: stripSlash(virtual),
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

describe('core/ram copy', () => {
  it('copies a file', async () => {
    const acc = mkAccessor()
    await copy(acc, mkPath('/a.txt'), mkPath('/d/b.txt'))
    expect(acc.store.files.has('/d/b.txt')).toBe(true)
    expect(acc.store.files.has('/a.txt')).toBe(true)
  })

  it('a missing source is ENOENT', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => copy(acc, mkPath('/nope'), mkPath('/d/x')))).toBe('ENOENT')
  })

  it('into a missing parent is ENOENT and leaves no orphan', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => copy(acc, mkPath('/a.txt'), mkPath('/missing/a.txt')))).toBe('ENOENT')
    expect(acc.store.files.has('/missing/a.txt')).toBe(false)
  })

  it('a missing grandparent is ENOENT', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => copy(acc, mkPath('/a.txt'), mkPath('/missing/sub/a.txt')))).toBe(
      'ENOENT',
    )
    expect(acc.store.files.has('/missing/sub/a.txt')).toBe(false)
  })

  it('a parent that is a plain file is ENOTDIR', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => copy(acc, mkPath('/a.txt'), mkPath('/plain/c.txt')))).toBe('ENOTDIR')
    expect(acc.store.files.has('/plain/c.txt')).toBe(false)
  })

  it('a plain file deeper in the parent chain is ENOTDIR', async () => {
    const acc = mkAccessor()
    expect(await codeOf(() => copy(acc, mkPath('/a.txt'), mkPath('/plain/sub/c.txt')))).toBe(
      'ENOTDIR',
    )
  })

  it('a root child is allowed', async () => {
    const acc = mkAccessor()
    await copy(acc, mkPath('/a.txt'), mkPath('/b.txt'))
    expect(acc.store.files.has('/b.txt')).toBe(true)
  })
})

it.each([
  [true, false],
  [false, true],
  [true, true],
])('copies through a pipe (from %s, to %s)', async (fromPipe, toPipe) => {
  const store = devStore()
  const source = new DevicePipe(true)
  const target = new DevicePipe(false)
  let src = '/src'
  let dst = '/copied'
  if (fromPipe) {
    src = store.files.allocateInput(source)[0].slice(4)
    await source.pipe.write(new TextEncoder().encode('hello'))
    source.pipe.end()
  } else store.files.set(src, new TextEncoder().encode('hello'))
  if (toPipe) dst = store.files.allocateInput(target)[0].slice(4)
  const consumed = toPipe ? materialize(target.pipe.stream()) : null
  await copy(devAccessor(store), devPath(src), devPath(dst))
  if (consumed === null) expect(DEC.decode(store.files.get(dst))).toBe('hello')
  else {
    target.pipe.end()
    expect(DEC.decode(await consumed)).toBe('hello')
  }
  if (fromPipe) expect(store.files.pipeOf(src)).toBe(source)
})

describe('copy against a capacity', () => {
  it('charges the destination its growth', async () => {
    const [acc, usage] = capped(10, { '/a': '12345', '/b': '123' })
    await copy(acc, ramPath('/a'), ramPath('/b'))
    expect([usage.used, tableBytes(acc)]).toEqual([10, 10])
    await expect(copy(acc, ramPath('/a'), ramPath('/c'))).rejects.toMatchObject({ code: 'EDQUOT' })
    expect(acc.store.files.has('/c')).toBe(false)
  })
})
