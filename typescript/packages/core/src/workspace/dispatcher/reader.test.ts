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

import { readers } from '../../test-utils.ts'
import { DEFAULT_VISIBILITY, MountMode } from '../../types.ts'
import { classifyPaths } from '../../utils/hidden.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { NamespaceLinks } from '../../view/types.ts'
import { readerOf } from '../files.ts'
import { Workspace } from '../workspace/workspace.ts'

/** A link table holding one link. */
function links(link: string, target: string): NamespaceLinks {
  const table = new Map([[link, target]])
  return { symlinkTargets: () => table } as unknown as NamespaceLinks
}

describe('NamespaceReader.hidesUnder', () => {
  it('names a subtree holding a hidden entry', () => {
    const vis = { ...DEFAULT_VISIBILITY, paths: classifyPaths(['/repo/secret.txt']) }
    const reader = readers([], null, vis)('agent')
    expect(reader.hidesUnder('/repo')).toBe(true)
    expect(reader.hidesUnder('/repo/secret.txt')).toBe(true)
    expect(reader.hidesUnder('/other')).toBe(false)
    expect(reader.visible('/repo/secret.txt')).toBe(false)
    expect(reader.visible('/repo/ok.txt')).toBe(true)
  })

  it('is false without hides', () => {
    expect(readers()('agent').hidesUnder('/repo')).toBe(false)
  })

  it('counts a link that can lead into a hide', () => {
    const vis = { ...DEFAULT_VISIBILITY, paths: classifyPaths(['/outside/private']) }
    const reader = readers([], links('/repo/link', '/outside/private'), vis)('agent')
    expect(reader.hidesUnder('/repo')).toBe(true)
    expect(reader.hidesUnder('/repo/link/secret.txt')).toBe(true)
    expect(reader.hidesUnder('/elsewhere')).toBe(false)
  })
})

it('a path lands where every link on it leads', async () => {
  const ws = new Workspace({ '/a/': new RAMVFS(), '/b/': new RAMVFS() }, { mode: MountMode.WRITE })
  await ws.shell('mkdir -p /b/d/e; ln -s /b/d /a/l; ln -s loop /a/loop')
  const mounts = readerOf(ws.vfs).mounts(false)
  const paths = ['/a/l/e/f', '/a/l', '/a/x', '/a/loop/y']
  expect(paths.map((path) => mounts.landing?.(path))).toEqual([
    '/b/d/e/f',
    '/b/d',
    '/a/x',
    '/a/loop/y',
  ])
  await ws.close()
})

/** Files that say where their bytes live, as a disk's and a bucket's do. */
class LocatedRAM extends RAMVFS {
  constructor(private readonly location: string) {
    super()
  }

  override storageLocation(): string {
    return this.location
  }
}

it.each([
  { above: 'disk:/srv', folder: '/srv/repo/.git' },
  { above: 'disk:/', folder: '/repo/.git' },
])('names a folder alike in a mount of $above and in its own', async ({ above, folder }) => {
  const alone = new LocatedRAM('disk:' + folder)
  const ws = new Workspace({ '/above/': new LocatedRAM(above), '/alias/': alone })
  const reader = readerOf(ws.vfs)
  const keys = ['/above/repo/.git', '/alias', '/alias/'].map((path) => reader.storageKey(path))
  expect(new Set(keys)).toEqual(new Set(['disk:' + folder]))
  expect(reader.storageKey('/alias/refs')).toBe(reader.storageKey('/above/repo/.git/refs'))
  await ws.close()
})

it('a link is found below the links that lead to it', async () => {
  // As lstat reaches it: the table keys a link by its resolved folder.
  const ws = new Workspace({ '/a/': new RAMVFS() }, { mode: MountMode.WRITE })
  await ws.shell('mkdir -p /a/d/e; ln -s /a/d /a/l; ln -s gone /a/d/e/lost')
  await ws.shell('echo hi > /a/d/f; ln -s loop /a/loop')
  const reader = readerOf(ws.vfs)
  const names = (paths: string[]) => paths.map((path) => reader.linkStatAt(path)?.name ?? null)
  expect(names(['/a/d/e/lost', '/a/l/e/lost', '/a/l', '/a/loop'])).toEqual([
    'lost',
    'lost',
    'l',
    'loop',
  ])
  expect(names(['/a/l/f', '/a/l/e', '/a/loop/x'])).toEqual([null, null, null])
  expect((await ws.shell('cd /a; find -L l -xtype l')).stdoutText).toBe('l/e/lost\n')
  await ws.close()
})
