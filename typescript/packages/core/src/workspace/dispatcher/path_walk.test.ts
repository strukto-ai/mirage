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

import { type CallerDispatchFn } from '../../context/session_context.ts'
import { describe, expect, it } from 'vitest'
import { commandScope } from '../../cache/index/scope.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { ident } from '../../utils/stat_view.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'

const ENC = new TextEncoder()

describe('a link at the final name', () => {
  function linked(mounts: Record<string, RAMVFS>): Workspace {
    return new Workspace(mounts, {
      mode: MountMode.WRITE,
    })
  }

  it('a listing that does not follow stops at a link', async () => {
    // As open(2) answers a link with O_DIRECTORY | O_NOFOLLOW. A listing
    // that follows names the children under the link it was handed.
    const ws = linked({ '/data/': new RAMVFS() })
    try {
      await ws.shell('mkdir /data/d && echo hi > /data/d/f.txt')
      await ws.shell('ln -s /data/d /data/dlink')
      await expect(
        ws.dispatch('readdir', '/data/dlink', [], { nofollow: true }),
      ).rejects.toMatchObject({ code: 'ENOTDIR' })
      expect(await ws.dispatch('readdir', '/data/dlink')).toEqual(['/data/dlink/f.txt'])
      // A caller that already followed the link hands the directory it
      // reached, its typed spelling riding along, and lists that one.
      const reached = new PathSpec({
        virtual: '/data/d',
        directory: '/data/',
        vfsPath: 'd',
        rawPath: '/data/dlink/',
        dotted: '/data/dlink/',
      })
      const dispatcher = (ws as unknown as { dispatcher: { dispatch: CallerDispatchFn } })
        .dispatcher
      const [listed] = await dispatcher.dispatch('readdir', reached)
      expect(listed).toEqual(['/data/d/f.txt'])
      const names = (await ws.dispatch('readdir', '/data/d')) as string[]
      names.push('/data/d/output-only')
      expect(await ws.dispatch('readdir', '/data/d')).toEqual(['/data/d/f.txt'])
    } finally {
      await ws.close()
    }
  })

  it.each([
    // Below a link, and at a second one the first leads to.
    ['/data/one/d', null, ['/data/one/d/f']],
    ['/data/one/two', null, ['/data/one/two/g']],
    ['/data/one/two', '/data/one/./two/', ['/data/one/two/g']],
    // `..` after a link leaves the folder the link leads to.
    ['/data/one', '/data/one/two/..', ['/far/two', '/far/up']],
  ])('a listing of %s (%s) keeps every link on its path', async (path, dotted, names) => {
    const ws = linked({ '/data/': new RAMVFS(), '/far/': new RAMVFS() })
    try {
      await ws.shell('mkdir -p /data/real/d /far/up /far/two; echo hi > /far/two/g')
      await ws.shell('echo hi > /data/real/d/f; ln -s /data/real /data/one')
      await ws.shell('ln -s /far/two /data/real/two')
      const spec = new PathSpec({ virtual: path, directory: path, vfsPath: path.slice(1), dotted })
      const dispatcher = (ws as unknown as { dispatcher: { dispatch: CallerDispatchFn } })
        .dispatcher
      const [listed] = await dispatcher.dispatch('readdir', spec)
      expect((listed as string[]).map((entry) => entry.replace(/\/$/, '')).sort()).toEqual(names)
    } finally {
      await ws.close()
    }
  })

  it('a stat after the command’s probe is the probe’s answer', async () => {
    // Under read: fresh the probe already asked the backend about the
    // command's operand. The stat after it is that answer, stamped as any
    // stat is; a write in the command sends the next one to the backend.
    const ws = linked({ '/data/': new RAMVFS() })
    try {
      await ws.shell('echo hello > /data/a.txt')
      const spec = PathSpec.fromStrPath('/data/a.txt')
      const manager = ws.namespace.mountFor('/data/a.txt').cacheManager
      if (manager === null) throw new Error('no cache manager')
      await commandScope(async () => {
        manager.noteProbed(spec, new FileStat({ name: 'a.txt', size: 9, type: FileType.FILE }))
        const probed = (await ws.dispatch('stat', '/data/a.txt')) as FileStat
        expect([probed.size, probed.dev]).toEqual([9, ident('/data/')])
        await ws.dispatch('write', '/data/a.txt', [ENC.encode('hi')])
        expect(((await ws.dispatch('stat', '/data/a.txt')) as FileStat).size).toBe(2)
      })
    } finally {
      await ws.close()
    }
  })

  it('a stat names the device of the mount serving it', async () => {
    // The id a runtime reports as st_dev: one per mount, the namespace's
    // own for a directory no mount serves, and a link's is its mount's.
    const ws = linked({
      '/base/': new RAMVFS(),
      '/base/inner/': new RAMVFS(),
      '/far/deep/': new RAMVFS(),
    })
    try {
      await ws.shell('echo hi > /base/f.txt')
      await ws.shell('ln -s /base/inner /base/lnk')
      const dev = async (path: string, nofollow = false): Promise<number | null> =>
        ((await ws.dispatch('stat', path, [], nofollow ? { nofollow } : {})) as FileStat).dev
      expect(await dev('/base/f.txt')).toBe(ident('/base/'))
      expect(await dev('/base')).toBe(ident('/base/'))
      expect(await dev('/base/inner')).toBe(ident('/base/inner/'))
      expect(await dev('/far')).toBe(ident('/'))
      expect(await dev('/base/lnk', true)).toBe(ident('/base/'))
      expect(await dev('/base/lnk')).toBe(ident('/base/inner/'))
      const tree = (await ws.dispatch('read_tree', '/base', [], { nofollow: true })) as Map<
        string,
        FileStat
      >
      expect(new Set([...tree.values()].map((row) => row.dev))).toEqual(new Set([ident('/base/')]))
    } finally {
      await ws.close()
    }
  })
})
