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

import { lstatSync, statSync } from 'node:fs'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DiskAccessor } from '../../../accessor/disk.ts'
import {
  FileStat,
  FileType,
  LINK_TARGET_KEY,
  MountMode,
  ReadPolicy,
} from '@struktoai/mirage-core/types'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import { Reconciler } from '@struktoai/mirage-core/workspace/reconcile'
import { spec, tmpRoot } from '../../../../tests/test-utils.ts'
import { DiskVFS } from '../../../vfs/disk/disk.ts'
import { Workspace } from '../../../workspace.ts'
import { linkOf, stat, statOf } from './stat.ts'

let root: string
let accessor: DiskAccessor
let cleanup: () => void

beforeEach(() => {
  ;({ root, accessor, cleanup } = tmpRoot('mirage-core-disk-stat-'))
})
afterEach(() => {
  cleanup()
})

describe('core/disk/fs/stat', () => {
  it('answers a host link without following it', async () => {
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'a.txt'), 'alpha')
    await symlink('../a.txt', join(root, 'sub', 'up'))
    expect(await stat(accessor, spec('/sub/up'))).toMatchObject({
      name: 'up',
      type: FileType.SYMLINK,
      extra: { [LINK_TARGET_KEY]: '../a.txt' },
      size: 8,
      mode: null,
    })
  })

  it.each(['../outside.txt', '/etc/hosts'])('hides a host link to %s', async (target) => {
    await symlink(target, join(root, 'out'))
    await expect(stat(accessor, spec('/out'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('returns FileStat with size and modified for a file', async () => {
    await writeFile(join(root, 'a.txt'), 'abc')
    const s = await stat(accessor, spec('/a.txt'))
    expect(s.size).toBe(3)
    expect(s.modified).not.toBeNull()
  })

  it('returns DIRECTORY type for a directory', async () => {
    await mkdir(join(root, 'd'))
    const s = await stat(accessor, spec('/d'))
    expect(s.type).toBe(FileType.DIRECTORY)
    expect(s.size).toBeNull()
  })

  it('renders captured dates the same as native bigint stat getters', async () => {
    const name = join(root, 'file')
    await writeFile(name, '')
    await symlink('file', join(root, 'link'))
    const times = [
      -8_640_000_000_000_000_000_000n,
      -1_000_001n,
      -1_000_000n,
      -999_999n,
      -1n,
      0n,
      1n,
      1_000_000n,
      8_640_000_000_000_000_000_000n,
    ]
    for (const ns of times) {
      const ms = ns / 1_000_000n
      const st = lstatSync(name, { bigint: true })
      const link = lstatSync(join(root, 'link'), { bigint: true })
      for (const captured of [st, link]) {
        captured.atimeNs = captured.mtimeNs = captured.ctimeNs = captured.birthtimeNs = ns
        captured.atimeMs = captured.mtimeMs = captured.ctimeMs = captured.birthtimeMs = ms
      }
      expect(await statOf('file', st, 0n, false, name)).toMatchObject({
        modified: st.mtime.toISOString(),
        atime: st.atime.toISOString(),
        ctime: st.ctime.toISOString(),
        birthtime: ms > 0n ? st.birthtime.toISOString() : null,
      })
      expect(linkOf('link', link, 'file')).toMatchObject({
        modified: link.mtime.toISOString(),
        atime: link.atime.toISOString(),
        ctime: link.ctime.toISOString(),
      })
    }

    const invalid = lstatSync(name, { bigint: true })
    invalid.mtimeMs = 8_640_000_000_000_001n
    expect(() => invalid.mtime.toISOString()).toThrow(RangeError)
    await expect(statOf('file', invalid, 0n, false, name)).rejects.toThrow(RangeError)
  })

  it('throws "file not found" on missing', async () => {
    await expect(stat(accessor, spec('/nope'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('core/disk/fs/stat folder probe', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([false, true])(
    'a folder with an overlay still drops the index under fresh (quiet: %s)',
    async (quiet) => {
      const folder = join(root, 'd')
      await mkdir(folder)
      if (quiet) {
        // Past the racy window the folder's stat carries a version, so the
        // probe compares it instead of finding no fingerprint at all.
        const st = statSync(folder, { bigint: true })
        const changed = st.ctimeNs > st.mtimeNs ? st.ctimeNs : st.mtimeNs
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(Number(changed / 1000000n) + 3000)
      }
      const ws = new Workspace({
        '/m': new Mount(new DiskVFS({ root }), {
          mode: MountMode.WRITE,
          read: { policy: ReadPolicy.FRESH, ttl: 600 },
        }),
      })
      try {
        await ws.namespace.ensureLoaded()
        await ws.namespace.setAttrs('/m/d', { uid: 1000 })
        const mount = ws.namespace.mountFor('/m/d')
        await mount.indexStore.setDir('/m/d', [
          ['x.txt', new FileStat({ name: 'x.txt', type: FileType.FILE })],
        ])
        expect((await mount.indexStore.listDir('/m/d')).entries ?? null).not.toBeNull()
        await new Reconciler(ws.cache, ws.namespace).reconcileRead(mount, '/m/d')
        expect((await mount.indexStore.listDir('/m/d')).entries ?? null).toBeNull()
      } finally {
        await ws.close()
      }
    },
  )
})
