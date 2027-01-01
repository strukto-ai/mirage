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

import { expect, it } from 'vitest'
import { walkKey } from '../../../../core/object_store/fs/readdir.ts'
import type { ReadDirOptions } from '../../../../index.ts'
import {
  DEFAULT_READ_TTL,
  DirListing,
  FileStat,
  FileType,
  MountMode,
  PathSpec,
  ReadPolicy,
} from '../../../../types.ts'
import { WALK_ROWS } from '../../../../workspace/planner/constants.ts'
import { VFS } from '../../../../vfs/base.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import type { Handed } from '../../../../vfs/types.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

// A RAM mount held to two files, with no tree read, noting the limit each
// listing is handed. Twin of Python's AskedRAM.
class AskedRAM extends RAMVFS {
  readonly asked: (number | undefined)[] = []
  override walkLimit = 2

  constructor() {
    super()
    this.store.dirs.add('/d')
    for (const name of ['a', 'b', 'c']) this.store.files.set(`/d/${name}`, new Uint8Array())
  }

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[]> {
    this.asked.push(handed?.limit)
    return super.readdir(path)
  }
}
Object.defineProperty(AskedRAM.prototype, 'readTree', {
  value: (VFS.prototype as unknown as Record<string, unknown>).readTree,
})

class DepthCatalog extends VFS {
  override readonly name = 'depth-catalog'
  override readonly local = true
  override readonly handed = { readdir: ['entry', 'index'] } as const
  override walkLimit = 1000
  readonly asked: [string, ReadDirOptions | undefined][] = []
  private readonly ram = new RAMVFS()

  constructor() {
    super()
    for (const path of ['/a', '/a/child', '/b', '/c', '/c/child']) this.ram.store.dirs.add(path)
    for (const path of ['/a/child/file', '/c/child/file']) {
      this.ram.store.files.set(path, ENC.encode('x'))
    }
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return this.ram.stat(path)
  }

  override async readdir(path: PathSpec, options?: ReadDirOptions): Promise<DirListing> {
    this.asked.push([path.virtual, options])
    const entries = await this.ram.readdir(path)
    const limit = options?.limit ?? entries.length
    if (entries.length > limit)
      return new DirListing({ entries: entries.slice(0, limit), partial: true })
    if ((options?.remainingDepth ?? 1) <= 1 || path.virtual !== '/db')
      return new DirListing({ entries })
    return new DirListing({
      entries,
      seeds: new Map([
        ['a', await this.ram.readdir(PathSpec.fromStrPath(path.child('a'), 'a'))],
        ['b', await this.ram.readdir(PathSpec.fromStrPath(path.child('b'), 'b'))],
      ]),
    })
  }

  depths(): [string, number | undefined][] {
    return this.asked.map(([path, options]) => [path, options?.remainingDepth])
  }
}

it.each([ReadPolicy.BOUNDED, ReadPolicy.FRESH])(
  'reuses only complete directory seeds for %s reads',
  async (policy) => {
    const vfs = new DepthCatalog()
    const ws = new Workspace(
      { '/db': vfs },
      { read: { policy, ttl: DEFAULT_READ_TTL }, index: { ttl: 600 } },
    )
    try {
      const result = await ws.shell('find /db -maxdepth 2 -type d')
      expect(result.exitCode).toBe(0)
      expect(DEC.decode(result.stdout)).toBe('/db\n/db/a\n/db/a/child\n/db/b\n/db/c\n/db/c/child\n')
      expect(vfs.depths()).toEqual([
        ['/db', 2],
        ['/db/c', 1],
      ])
      const root = vfs.asked[0]?.[1]
      expect(root?.limit).toBe(1001)
      expect(root?.index).toBe(ws.mount('/db').index)
      expect(Object.isFrozen(root)).toBe(true)
      expect(vfs.asked[1]?.[1]?.entry?.name).toBe('c')
    } finally {
      await ws.close()
    }
  },
)

it.each(['echo hi > /note.txt', 'echo hi > /dev/null', 'mkdir /d', 'touch /t; chmod 600 /t'])(
  'hands the depth on after %s',
  async (before) => {
    const vfs = new DepthCatalog()
    const ws = new Workspace({ '/': [new RAMVFS(), MountMode.WRITE], '/db': vfs })
    try {
      expect((await ws.shell(before)).exitCode).toBe(0)
      const result = await ws.shell('find /db -maxdepth 2 -type d')
      expect(DEC.decode(result.stdout)).toBe('/db\n/db/a\n/db/a/child\n/db/b\n/db/c\n/db/c/child\n')
      expect(vfs.depths()).toEqual([
        ['/db', 2],
        ['/db/c', 1],
      ])
    } finally {
      await ws.close()
    }
  },
)

it('keeps a warm root and passes frame depth to sibling misses', async () => {
  const vfs = new DepthCatalog()
  const ws = new Workspace({ '/db': vfs }, { index: { ttl: 600 } })
  try {
    expect(await ws.vfs.readdir('/db')).toEqual(['/db/a', '/db/b', '/db/c'])
    expect(vfs.depths()).toEqual([['/db', 1]])
    vfs.asked.length = 0
    const result = await ws.shell('find /db -maxdepth 3 -type f')
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe('/db/a/child/file\n/db/c/child/file\n')
    expect(vfs.depths().sort()).toEqual([
      ['/db/a', 2],
      ['/db/a/child', 1],
      ['/db/b', 2],
      ['/db/c', 2],
      ['/db/c/child', 1],
    ])
  } finally {
    await ws.close()
  }
})

it('leaves a partial direct listing subject to the traversal budget', async () => {
  const vfs = new DepthCatalog()
  vfs.walkLimit = 1
  const ws = new Workspace({ '/db': vfs })
  try {
    const result = await ws.shell('find /db -maxdepth 2')
    expect(result.exitCode).toBe(1)
    expect(DEC.decode(result.stdout)).toBe('/db\n/db/a\n')
    expect(DEC.decode(result.stderr)).toContain('walk_limit')
    expect(vfs.depths()).toEqual([['/db', 2]])
    expect(vfs.asked[0]?.[1]?.limit).toBe(2)
  } finally {
    await ws.close()
  }
})

it.each([
  'find /db -maxdepth 3 -empty',
  'find /db -maxdepth 3 -name a -prune -o -print',
  'find /db -maxdepth 3 -name a -print -quit',
  'find -H /db -maxdepth 3',
  'find -L /db -maxdepth 3',
  'find /db -maxdepth 3 -xdev',
])('uses ordinary listings for %s', async (line) => {
  const vfs = new DepthCatalog()
  const ws = new Workspace({ '/db': vfs })
  try {
    expect((await ws.shell(line)).exitCode).toBe(0)
    expect(vfs.asked.length).toBeGreaterThan(0)
    expect(vfs.asked.every(([, options]) => options?.remainingDepth === 1)).toBe(true)
  } finally {
    await ws.close()
  }
})

it('keeps guarded and raw requests ordinary', async () => {
  const vfs = new DepthCatalog()
  const ws = new Workspace({ '/db': vfs }, { policies: [{ postVfs: () => null }] })
  try {
    await expect(ws.dispatch('readdir', '/db', [], { remainingDepth: 4 })).rejects.toThrow(
      /unexpected keyword argument/,
    )
    await expect(
      ws.dispatch('readdir', '/db', [], { options: { remainingDepth: 4 } }),
    ).rejects.toThrow(/unexpected keyword argument 'options'/)
    expect(vfs.asked).toEqual([])
    const result = await ws.shell('find /db -maxdepth 2 -type d')
    expect(result.exitCode).toBe(0)
    expect(vfs.depths().sort()).toEqual([
      ['/db', 1],
      ['/db/a', 1],
      ['/db/b', 1],
      ['/db/c', 1],
    ])
  } finally {
    await ws.close()
  }
})

it('keeps ancestor-link operands ordinary', async () => {
  const vfs = new DepthCatalog()
  const ws = new Workspace({ '/db': vfs }, { mode: MountMode.WRITE })
  try {
    expect((await ws.shell('ln -s /db/a /db/alias')).exitCode).toBe(0)
    vfs.asked.length = 0
    const result = await ws.shell('find /db/alias/child -maxdepth 3')
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe('/db/alias/child\n/db/alias/child/file\n')
    expect(vfs.depths()).toContainEqual(['/db/a/child', 1])
    expect(vfs.asked.every(([, options]) => options?.remainingDepth === 1)).toBe(true)
  } finally {
    await ws.close()
  }
})

it('keeps reads above a hidden child mount ordinary', async () => {
  const vfs = new DepthCatalog()
  const ws = new Workspace({ '/db': vfs, '/db/c/hidden': new RAMVFS() })
  try {
    ws.mount('/db/c/hidden').visible = () => false
    const result = await ws.shell('find /db -maxdepth 3 -type d')
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe('/db\n/db/a\n/db/a/child\n/db/b\n/db/c\n/db/c/child\n')
    expect(vfs.depths()).toContainEqual(['/db', 1])
    expect(vfs.depths()).toContainEqual(['/db/c', 1])
  } finally {
    await ws.close()
  }
})

it('passes the current frame depth once a walk enters a nested mount', async () => {
  const outer = new DepthCatalog()
  const inner = new DepthCatalog()
  const ws = new Workspace({ '/db': outer, '/db/c': inner })
  try {
    const result = await ws.shell('find /db -maxdepth 3 -type d')
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toContain('/db/c\n/db/c/a\n/db/c/a/child\n')
    expect(outer.depths()).toContainEqual(['/db', 1])
    expect(inner.depths()).toContainEqual(['/db/c', 2])
  } finally {
    await ws.close()
  }
})

it('keeps zero-TTL walks ordinary', async () => {
  const vfs = new DepthCatalog()
  const ws = new Workspace({ '/db': vfs }, { index: { ttl: 0 } })
  try {
    const result = await ws.shell('find /db -maxdepth 2 -type d')
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stdout)).toBe('/db\n/db/a\n/db/a/child\n/db/b\n/db/c\n/db/c/child\n')
    expect(vfs.asked.length).toBeGreaterThan(0)
    expect(vfs.asked.every(([, options]) => options?.remainingDepth === 1)).toBe(true)
  } finally {
    await ws.close()
  }
})

// Twin of test_a_walk_hands_its_listing_the_limit.
it.each(['find /ram/d -maxdepth 1', 'tree /ram/d'])(
  '%s hands its listing the limit',
  async (line) => {
    const vfs = new AskedRAM()
    const ws = new Workspace({ '/ram': vfs })
    try {
      await ws.shell(line)
      expect(vfs.asked).toEqual([3])
    } finally {
      await ws.close()
    }
  },
)

// A RAM mount that streams its subtree a row at a time, noting each row a
// walk pulls, with no walk limit unless a test sets one. Twin of Python's
// WalkedRAM.
class WalkedRAM extends RAMVFS {
  override walkLimit = -1
  readonly pulled: string[] = []

  constructor(extra = 0) {
    super()
    for (const dir of ['/d', '/d/a']) this.store.dirs.add(dir)
    for (const name of ['/d/a/x', '/d/b', '/d/c']) this.store.files.set(name, ENC.encode('x'))
    for (let i = 0; i < extra; i++)
      this.store.files.set(`/d/a/z${String(i).padStart(5, '0')}`, ENC.encode('x'))
  }

  override walkTree(path: PathSpec): AsyncIterable<[string, FileStat][]> {
    return this.rows(`${path.mountPath.replace(/\/+$/, '')}/`)
  }

  private async *rows(below: string): AsyncGenerator<[string, FileStat][]> {
    const rows: [string, FileStat][] = [
      ...[...this.store.dirs]
        .filter((key) => key.startsWith(below))
        .map((key): [string, FileStat] => [
          key.slice(below.length),
          new FileStat({ name: key.slice(key.lastIndexOf('/') + 1), type: FileType.DIRECTORY }),
        ]),
      ...[...this.store.files]
        .filter(([key]) => key.startsWith(below))
        .map(([key, data]): [string, FileStat] => [
          key.slice(below.length),
          new FileStat({
            name: key.slice(key.lastIndexOf('/') + 1),
            type: FileType.FILE,
            size: data.byteLength,
          }),
        ]),
    ]
    rows.sort(([a], [b]) => compareCodePoints(walkKey(a), walkKey(b)))
    for (const [rel, row] of rows) {
      this.pulled.push(rel)
      yield await Promise.resolve([[rel, row]])
    }
  }
}

it('charges later siblings before descending into a long streamed folder', async () => {
  const vfs = new WalkedRAM(WALK_ROWS + 100)
  vfs.walkLimit = WALK_ROWS + 1
  const ws = new Workspace({ '/ram': vfs })
  try {
    const io = await ws.shell('find /ram/d -type f')
    const files = DEC.decode(io.stdout).trimEnd().split('\n')
    expect(files).toHaveLength(WALK_ROWS)
    expect(files[0]).toBe('/ram/d/a/x')
    expect(files.slice(-3)).toEqual([
      `/ram/d/a/z${String(WALK_ROWS - 4).padStart(5, '0')}`,
      '/ram/d/b',
      '/ram/d/c',
    ])
    expect(io.exitCode).toBe(1)
    expect(DEC.decode(io.stderr)).toContain(`stopped after ${String(WALK_ROWS + 1)} files`)
    expect(vfs.pulled).toHaveLength(WALK_ROWS + 1)
  } finally {
    await ws.close()
  }
})

// Twin of test_find_takes_a_streamed_walk_no_further_than_it_reads.
it('takes a streamed walk no further than it reads', async () => {
  const vfs = new WalkedRAM()
  const ws = new Workspace({ '/ram': vfs })
  try {
    const quit = await ws.shell('find /ram/d -name b -print -quit')
    expect(DEC.decode(quit.stdout)).toBe('/ram/d/b\n')
    expect(vfs.pulled).toEqual(['a', 'a/x', 'b'])
    const files = await ws.shell('find /ram/d -type f')
    expect(DEC.decode(files.stdout)).toBe('/ram/d/a/x\n/ram/d/b\n/ram/d/c\n')
  } finally {
    await ws.close()
  }
})

// A stream would hand every row under a pruned folder before the names past
// it; a walk that prunes lists folder by folder, never opening the folder it
// prunes. Twin of test_find_lists_a_pruning_walk_folder_by_folder.
it('lists a pruning walk folder by folder', async () => {
  const vfs = new WalkedRAM()
  const ws = new Workspace({ '/ram': vfs })
  try {
    const pruned = await ws.shell('find /ram/d -name a -prune -o -print')
    expect(DEC.decode(pruned.stdout)).toBe('/ram/d\n/ram/d/b\n/ram/d/c\n')
    expect(vfs.pulled).toEqual([])
    await ws.shell('find /ram/d -depth -name a -prune -o -print')
    expect(vfs.pulled).toEqual(['a', 'a/x', 'b', 'c'])
  } finally {
    await ws.close()
  }
})

// A stream read in the walk's order would read all of a skipped folder to
// reach the next name, so a walk the limit caps lists each folder instead, as
// far as the limit lets it. Twin of
// test_find_lists_a_capped_walk_folder_by_folder.
it('lists a capped walk folder by folder', async () => {
  const vfs = new WalkedRAM()
  vfs.walkLimit = 2
  const ws = new Workspace({ '/ram': vfs })
  try {
    const quit = await ws.shell('find /ram/d -name b -print -quit')
    expect(DEC.decode(quit.stdout)).toBe('/ram/d/b\n')
    expect(vfs.pulled).toEqual([])
  } finally {
    await ws.close()
  }
})
