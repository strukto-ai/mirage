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

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { backendCommands } from '@struktoai/mirage-core/workspace/mount/backends'
import { ops } from '@struktoai/mirage-core/test-utils'
import { FileType, MountMode, VFSName } from '@struktoai/mirage-core/types'
import { copy as copyCore } from '../../core/opfs/fs/copy.ts'
import { exists as existsCore } from '../../core/opfs/fs/exists.ts'
import { rmR as rmRCore } from '../../core/opfs/fs/rm.ts'
import { readStream as streamCore } from '../../core/opfs/fs/stream.ts'
import { installFakeNavigator, makeMockRoot, spec } from '../../../tests/test-utils.ts'
import { Workspace } from '../../workspace.ts'
import { OPFSVFS } from './opfs.ts'

let res: OPFSVFS
let restoreNav: () => void

beforeEach(() => {
  const root = makeMockRoot()
  restoreNav = installFakeNavigator(() => root)
  res = new OPFSVFS()
})

afterEach(() => {
  restoreNav()
})

describe('OPFSVFS — identity', () => {
  it('has kind, vfsMd, defaults', () => {
    expect(res.name).toBe(VFSName.OPFS)
    expect(typeof res.vfsMd).toBe('string')
    expect(res.rootName).toBe('')
  })
  it('serves only the generic set', () => {
    expect(backendCommands(res)).toEqual([])
  })
})

describe('OPFSVFS — fs methods', () => {
  it('write + read round-trip', async () => {
    await ops(res).write(spec('/x'), new TextEncoder().encode('hi'))
    expect(new TextDecoder().decode(await ops(res).read(spec('/x')))).toBe('hi')
  })

  it('reads a byte range through workspace files and the dispatcher', async () => {
    const ws = new Workspace({ '/data': [res, MountMode.WRITE] })
    try {
      const path = '/data/n.txt'
      await ws.vfs.write(path, '0123456789')
      const range = { offset: 2, size: 3 }
      const expected = new TextEncoder().encode('234')
      expect(await ws.vfs.read(path, range)).toEqual(expected)
      expect(await ws.dispatch('read', path, [], range)).toEqual(expected)
    } finally {
      await ws.close()
    }
  })

  it('append concatenates', async () => {
    await ops(res).write(spec('/a'), new TextEncoder().encode('1'))
    await ops(res).append(spec('/a'), new TextEncoder().encode('2'))
    expect(new TextDecoder().decode(await ops(res).read(spec('/a')))).toBe('12')
  })

  it('readdir returns sorted virtual paths', async () => {
    await ops(res).write(spec('/b'), new Uint8Array())
    await ops(res).write(spec('/a'), new Uint8Array())
    expect(await ops(res).readdir(spec('/'))).toEqual(['/a', '/b'])
  })

  it('stat distinguishes files and directories', async () => {
    await ops(res).write(spec('/file'), new TextEncoder().encode('x'))
    await ops(res).mkdir(spec('/dir'))
    const f = await ops(res).stat(spec('/file'))
    expect(f.size).toBe(1)
    expect(f.type).not.toBe(FileType.DIRECTORY)
    const d = await ops(res).stat(spec('/dir'))
    expect(d.type).toBe(FileType.DIRECTORY)
  })

  it('exists / mkdir / rmdir / unlink', async () => {
    await ops(res).mkdir(spec('/d'))
    expect(await existsCore(res.accessor, spec('/d'))).toBe(true)
    await ops(res).rmdir(spec('/d'))
    expect(await existsCore(res.accessor, spec('/d'))).toBe(false)

    await ops(res).write(spec('/f'), new Uint8Array())
    await ops(res).unlink(spec('/f'))
    expect(await existsCore(res.accessor, spec('/f'))).toBe(false)
  })

  it('rename + copy', async () => {
    await ops(res).write(spec('/a'), new TextEncoder().encode('A'))
    await ops(res).rename(spec('/a'), spec('/b'))
    expect(new TextDecoder().decode(await ops(res).read(spec('/b')))).toBe('A')
    await copyCore(res.accessor, spec('/b'), spec('/c'))
    expect(new TextDecoder().decode(await ops(res).read(spec('/c')))).toBe('A')
  })

  it('truncate / stream', async () => {
    await ops(res).mkdir(spec('/d'))
    await ops(res).write(spec('/d/a'), new Uint8Array([1, 2, 3]))

    await ops(res).truncate(spec('/d/a'), 1)
    const chunks: Uint8Array[] = []
    for await (const c of streamCore(res.accessor, spec('/d/a'))) chunks.push(c)
    expect(chunks[0]?.byteLength).toBe(1)
  })

  it('rmR removes recursively', async () => {
    await ops(res).mkdir(spec('/d'))
    await ops(res).write(spec('/d/x'), new TextEncoder().encode('x'))
    await rmRCore(res.accessor, spec('/d'))
    expect(await existsCore(res.accessor, spec('/d'))).toBe(false)
  })
})

describe('OPFSVFS — getState / loadState round-trip', () => {
  it('snapshots files and dirs', async () => {
    await ops(res).write(spec('/a'), new TextEncoder().encode('A'))
    await ops(res).mkdir(spec('/d'))
    await ops(res).write(spec('/d/b'), new TextEncoder().encode('B'))

    const state = await res.getState()
    expect(Object.keys(state.files).sort()).toEqual(['a', 'd/b'])

    const root2 = makeMockRoot()
    restoreNav()
    restoreNav = installFakeNavigator(() => root2)
    const res2 = new OPFSVFS()
    await res2.loadState(state)
    expect(new TextDecoder().decode(await ops(res2).read(spec('/a')))).toBe('A')
    expect(new TextDecoder().decode(await ops(res2).read(spec('/d/b')))).toBe('B')
  })
})

describe('OPFSVFS capacity', () => {
  it('refuses a capacity that is not a size', () => {
    expect(() => new OPFSVFS({ capacity: '1.5MB' })).toThrow(
      'opfs: capacity must be a size like 100MB, got "1.5MB"',
    )
  })

  it('refuses growth past the cap and stops parallel writers at it', async () => {
    const data = new OPFSVFS({ capacity: 10 })
    const ws = new Workspace({ '/o': [data, MountMode.WRITE] })
    expect((await ws.shell('printf 1234567 > /o/a')).exitCode).toBe(0)
    const refused = await ws.shell('printf 1234 > /o/b')
    expect(refused.exitCode).toBe(1)
    expect(refused.stderrText).toBe('bash: line 1: /o/b: Disk quota exceeded\n')
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => ws.shell(`printf 1 > /o/p${String(i)}`)),
    )
    expect(results.filter((r) => r.exitCode === 0).length).toBe(3)
    expect([data.usage?.used, data.usage?.pending]).toEqual([10, 0])
    expect((await ws.shell('rm /o/a; printf 12345 > /o/b')).exitCode).toBe(0)
    expect((await data.capacity()).used).toBe(8)
    expect((await data.getState()).config).toEqual({ capacity: 10 })
    await ws.close()
  })
})
