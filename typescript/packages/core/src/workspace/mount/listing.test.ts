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

import { describe, expect, it, vi } from 'vitest'
import { TREE_WRITE_FOLDERS, TREE_WRITE_ROWS } from '../../cache/index/constants.ts'
import { ListingCheckStore, RAMIndexCacheStore } from '../../cache/index/ram.ts'
import { commandScope } from '../../cache/index/scope.ts'
import type { IndexCacheStore } from '../../cache/index/store.ts'
import { bindCaller, currentCaller } from '../../context/session_context.ts'
import { enoent } from '../../errors/fs.ts'
import {
  DEFAULT_READ_TTL,
  DirListing,
  FileStat,
  FileType,
  MountMode,
  PathSpec,
  ReadPolicy,
} from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { VFS } from '../../vfs/base.ts'
import type { Handed } from '../../vfs/types.ts'
import { type Clock, ManualClock } from '../../utils/clock.ts'
import { walkKey } from '../../core/object_store/fs/readdir.ts'
import { Workspace } from '../workspace/workspace.ts'
import {
  beyondWindow,
  entryAt,
  indexKey,
  keepListing,
  keepTree,
  keptWalk,
  storedPrefix,
  storedWalk,
} from './listing.ts'
import { compareCodePoints } from '../../stdlib/str.ts'

interface Node {
  name: string
  parent: string
  dir: boolean
  data: Uint8Array
}

/** A store that knows its entries only by id, as Drive does. */
class Folders extends VFS {
  override readonly name: string = 'folders'
  override readonly handed = {
    readdir: ['entry'],
    stat: ['entry'],
    read: ['entry'],
    write: ['entry', 'parent'],
    mkdir: ['parent'],
    readTree: ['entry'],
    walkTree: ['entry'],
    unlink: ['entry'],
    rename: ['entry', 'dstParent', 'dstEntry'],
  } as const
  readonly nodes = new Map<string, Node>([
    ['root', { name: '', parent: '', dir: true, data: new Uint8Array() }],
  ])
  readonly calls: [string, string][] = []
  private ids = 0

  add(name: string, parent = 'root', data?: Uint8Array): string {
    this.ids += 1
    const id = `n${String(this.ids)}`
    this.nodes.set(id, { name, parent, dir: data === undefined, data: data ?? new Uint8Array() })
    return id
  }

  get lastId(): string {
    return `n${String(this.ids)}`
  }

  statOf(id: string): FileStat {
    const node = this.nodes.get(id)
    if (node === undefined) throw new Error(`no node ${id}`)
    return new FileStat({
      name: node.name,
      type: node.dir ? FileType.DIRECTORY : FileType.FILE,
      size: node.dir ? null : node.data.byteLength,
      extra: { id },
    })
  }

  private folder(path: PathSpec, parent: FileStat | null | undefined): string {
    if (parent !== null && parent !== undefined) return parent.extra.id as string
    if (path.vfsPath.replace(/^\/+|\/+$/g, '').includes('/')) throw enoent(path)
    return 'root'
  }

  override readdir(path: PathSpec, handed?: IndexCacheStore | Handed): Promise<FileStat[]> {
    const entry = (handed as Handed | undefined)?.entry ?? null
    if (entry === null && path.vfsPath.replace(/^\/+|\/+$/g, '') !== '') {
      return Promise.reject(enoent(path))
    }
    const folder = entry === null ? 'root' : (entry.extra.id as string)
    this.calls.push(['list', folder])
    if (!this.nodes.has(folder)) return Promise.reject(enoent(path))
    return Promise.resolve(
      [...this.nodes].filter(([, node]) => node.parent === folder).map(([id]) => this.statOf(id)),
    )
  }

  override stat(path: PathSpec, handed?: IndexCacheStore | Handed): Promise<FileStat> {
    if (path.vfsPath.replace(/^\/+|\/+$/g, '') === '') {
      return Promise.resolve(new FileStat({ name: '/', type: FileType.DIRECTORY }))
    }
    const entry = (handed as Handed | undefined)?.entry ?? null
    if (entry === null || !this.nodes.has(entry.extra.id as string)) {
      return Promise.reject(enoent(path))
    }
    this.calls.push(['stat', entry.extra.id as string])
    return Promise.resolve(this.statOf(entry.extra.id as string))
  }

  override read(path: PathSpec, handed?: IndexCacheStore | Handed): Promise<Uint8Array> {
    const entry = (handed as Handed | undefined)?.entry ?? null
    const node = entry === null ? undefined : this.nodes.get(entry.extra.id as string)
    if (entry === null || node === undefined) return Promise.reject(enoent(path))
    this.calls.push(['read', entry.extra.id as string])
    return Promise.resolve(node.data)
  }

  override write(
    path: PathSpec,
    data: Uint8Array,
    _signal?: AbortSignal,
    handed: Handed = {},
  ): Promise<FileStat> {
    const entry = handed.entry ?? null
    if (entry !== null) {
      const id = entry.extra.id as string
      this.calls.push(['update', id])
      const node = this.nodes.get(id)
      if (node !== undefined) node.data = data
      return Promise.resolve(this.statOf(id))
    }
    const folder = this.folder(path, handed.parent)
    this.calls.push(['write', folder])
    const name = path.vfsPath.replace(/\/+$/, '').split('/').pop() ?? ''
    return Promise.resolve(this.statOf(this.add(name, folder, data)))
  }

  override mkdir(path: PathSpec, _parents = false, handed: Handed = {}): Promise<FileStat> {
    const folder = this.folder(path, handed.parent)
    this.calls.push(['mkdir', folder])
    const name = path.vfsPath.replace(/\/+$/, '').split('/').pop() ?? ''
    return Promise.resolve(this.statOf(this.add(name, folder)))
  }

  override readTree(
    _path: PathSpec,
    handed?: IndexCacheStore | Handed,
  ): Promise<Map<string, FileStat> | null> {
    const entry = (handed as Handed | undefined)?.entry ?? null
    const root = entry === null ? 'root' : (entry.extra.id as string)
    this.calls.push(['tree', root])
    const found = new Map<string, FileStat>([['', this.statOf(root)]])
    const pending: [string, string][] = [[root, '']]
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const [folder, base] = next
      for (const [id, node] of this.nodes) {
        if (node.parent !== folder) continue
        const relative = base === '' ? node.name : `${base}/${node.name}`
        found.set(relative, this.statOf(id))
        if (node.dir) pending.push([id, relative])
      }
    }
    return Promise.resolve(found)
  }

  override walkTree(
    _path: PathSpec,
    handed?: IndexCacheStore | Handed,
  ): AsyncIterable<[string, FileStat][]> {
    const entry = (handed as Handed | undefined)?.entry ?? null
    const root = entry === null ? 'root' : (entry.extra.id as string)
    this.calls.push(['walk', root])
    const rows: [string, FileStat][] = []
    const pending: [string, string][] = [[root, '']]
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const [folder, base] = next
      for (const [id, node] of this.nodes) {
        if (node.parent !== folder) continue
        const relative = base === '' ? node.name : `${base}/${node.name}`
        rows.push([relative, this.statOf(id)])
        if (node.dir) pending.push([id, relative])
      }
    }
    rows.sort(([a], [b]) => compareCodePoints(walkKey(a), walkKey(b)))
    rows.push(['', this.statOf(root)])
    return (async function* () {
      yield await Promise.resolve(rows)
    })()
  }

  override unlink(path: PathSpec, handed?: IndexCacheStore | Handed): Promise<void> {
    const entry = (handed as Handed | undefined)?.entry ?? null
    if (entry === null || !this.nodes.has(entry.extra.id as string)) {
      return Promise.reject(enoent(path))
    }
    this.calls.push(['unlink', entry.extra.id as string])
    this.nodes.delete(entry.extra.id as string)
    return Promise.resolve()
  }

  override rename(src: PathSpec, dst: PathSpec, handed: Handed = {}): Promise<FileStat> {
    const entry = handed.entry ?? null
    if (entry === null) return Promise.reject(enoent(src))
    const moved = entry.extra.id as string
    const folder = this.folder(dst, handed.dstParent)
    const replaced = handed.dstEntry ?? null
    this.calls.push([
      'rename',
      `${moved}>${folder}${replaced === null ? '' : `!${replaced.extra.id as string}`}`,
    ])
    if (replaced !== null) this.nodes.delete(replaced.extra.id as string)
    const node = this.nodes.get(moved)
    if (node !== undefined) {
      node.parent = folder
      node.name = dst.vfsPath.replace(/\/+$/, '').split('/').pop() ?? ''
    }
    return Promise.resolve(this.statOf(moved))
  }
}

const ENC = new TextEncoder()

function workspace(store: Folders, clock?: Clock): Workspace {
  return new Workspace(
    { '/f/': store },
    {
      mode: MountMode.WRITE,
      ...(clock === undefined ? {} : { clock }),
    },
  )
}

describe('a mount that keeps its VFS listings', () => {
  it('answers the stats after a listing from it', async () => {
    const store = new Folders()
    store.add('a.txt', 'root', ENC.encode('hi'))
    store.add('d')
    const ws = workspace(store)
    try {
      await commandScope(async () => {
        expect(((await ws.dispatch('readdir', '/f')) as string[]).sort()).toEqual([
          '/f/a.txt',
          '/f/d',
        ])
        const row = (await ws.dispatch('stat', '/f/a.txt')) as FileStat
        expect([row.name, row.size]).toEqual(['a.txt', 2])
        await expect(ws.dispatch('stat', '/f/gone.txt')).rejects.toMatchObject({ code: 'ENOENT' })
        expect(store.calls).toEqual([['list', 'root']])
      })
    } finally {
      await ws.close()
    }
  })

  it('lists a cold read’s parent and reads by id', async () => {
    const store = new Folders()
    const d = store.add('d')
    const f = store.add('f.txt', d, ENC.encode('deep'))
    const ws = workspace(store)
    try {
      const data = await ws.dispatch('read', '/f/d/f.txt')
      expect(new TextDecoder().decode(data as Uint8Array)).toBe('deep')
      expect(store.calls).toEqual([
        ['list', 'root'],
        ['list', d],
        ['read', f],
      ])
    } finally {
      await ws.close()
    }
  })

  it('hands each level of a nested create the one above', async () => {
    const store = new Folders()
    const ws = workspace(store)
    try {
      await commandScope(async () => {
        await ws.dispatch('mkdir', '/f/a/b/c', [], { parents: true })
        const byName = new Map([...store.nodes].map(([id, node]) => [node.name, { id, node }]))
        expect(byName.get('a')?.node.parent).toBe('root')
        expect(byName.get('b')?.node.parent).toBe(byName.get('a')?.id)
        expect(byName.get('c')?.node.parent).toBe(byName.get('b')?.id)
        expect(store.calls).toEqual([
          ['list', 'root'],
          ['mkdir', 'root'],
          ['mkdir', byName.get('a')?.id],
          ['mkdir', byName.get('b')?.id],
        ])
        await ws.dispatch('write', '/f/a/b/c/x.txt', [ENC.encode('x')])
        expect(store.nodes.get(store.lastId)?.parent).toBe(byName.get('c')?.id)
        expect(await ws.dispatch('readdir', '/f/a/b/c')).toEqual(['/f/a/b/c/x.txt'])
        expect(store.calls.at(-1)).toEqual(['write', byName.get('c')?.id])
      })
    } finally {
      await ws.close()
    }
  })

  it('needs no second request for a listing kept through a create', async () => {
    const store = new Folders()
    store.add('old.txt', 'root', ENC.encode('o'))
    const ws = workspace(store)
    try {
      await commandScope(async () => {
        await ws.dispatch('readdir', '/f')
        await ws.dispatch('write', '/f/new.txt', [ENC.encode('n')])
        expect(((await ws.dispatch('readdir', '/f')) as string[]).sort()).toEqual([
          '/f/new.txt',
          '/f/old.txt',
        ])
        expect(store.calls.filter(([op]) => op === 'list')).toEqual([['list', 'root']])
      })
    } finally {
      await ws.close()
    }
  })

  it('hands a rename where it lands and what it replaces', async () => {
    const store = new Folders()
    const a = store.add('a.txt', 'root', ENC.encode('a'))
    const d = store.add('d')
    const b = store.add('b.txt', d, ENC.encode('b'))
    const ws = workspace(store)
    try {
      await ws.dispatch('rename', '/f/a.txt', [PathSpec.fromStrPath('/f/d/b.txt')])
      expect(store.calls).toContainEqual(['rename', `${a}>${d}!${b}`])
      expect([store.nodes.get(a)?.parent, store.nodes.has(b)]).toEqual([d, false])
      await ws.dispatch('rename', '/f/d/b.txt', [PathSpec.fromStrPath('/f/c.txt')])
      expect(store.calls).toContainEqual(['rename', `${a}>root`])
    } finally {
      await ws.close()
    }
  })

  it('lists a stale entry again once', async () => {
    const store = new Folders()
    const old = store.add('a.txt', 'root', ENC.encode('old'))
    const ws = workspace(store)
    try {
      await ws.dispatch('readdir', '/f')
      store.nodes.delete(old)
      const fresh = store.add('a.txt', 'root', ENC.encode('new'))
      const data = await ws.dispatch('read', '/f/a.txt')
      expect(new TextDecoder().decode(data as Uint8Array)).toBe('new')
      expect(store.calls).toEqual([
        ['list', 'root'],
        ['list', 'root'],
        ['read', fresh],
      ])
    } finally {
      await ws.close()
    }
  })

  it('keeps a subtree read and answers the walk after it', async () => {
    const store = new Folders()
    const d = store.add('d')
    const sub = store.add('sub', d)
    store.add('f.txt', d, ENC.encode('f'))
    store.add('g.txt', sub, ENC.encode('gg'))
    const ws = workspace(store)
    try {
      const tree = (await ws.dispatch('read_tree', '/f/d')) as Map<string, FileStat>
      expect([...tree.keys()].sort()).toEqual(['f.txt', 'sub', 'sub/g.txt'])
      expect(store.calls).toEqual([
        ['list', 'root'],
        ['tree', d],
      ])
      store.calls.length = 0
      expect(((await ws.dispatch('stat', '/f/d')) as FileStat).name).toBe('d')
      expect(((await ws.dispatch('stat', '/f/d/sub/g.txt')) as FileStat).size).toBe(2)
      expect(await ws.dispatch('readdir', '/f/d/sub')).toEqual(['/f/d/sub/g.txt'])
      const again = (await ws.dispatch('read_tree', '/f/d')) as Map<string, FileStat>
      expect([...again.keys()].sort()).toEqual([...tree.keys()].sort())
      expect(store.calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it("answers one level as the listing with each child's stat", async () => {
    const store = new Folders()
    const d = store.add('d')
    store.add('sub', d)
    store.add('f.txt', d, ENC.encode('f'))
    const ws = workspace(store)
    try {
      const level = (await ws.dispatch('read_tree', '/f/d', [], { level: true })) as Map<
        string,
        FileStat
      >
      expect(Object.fromEntries([...level].map(([name, row]) => [name, row.type]))).toEqual({
        sub: FileType.DIRECTORY,
        'f.txt': FileType.FILE,
      })
      expect(level.get('f.txt')?.size).toBe(1)
      expect(store.calls).toEqual([
        ['list', 'root'],
        ['list', d],
      ])
      store.calls.length = 0
      expect(((await ws.dispatch('readdir', '/f/d')) as string[]).sort()).toEqual([
        '/f/d/f.txt',
        '/f/d/sub',
      ])
      expect(store.calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('asks the backend for a stat once its listing expires', async () => {
    const store = new Folders()
    const a = store.add('a.txt', 'root', ENC.encode('a'))
    const clock = new ManualClock(Date.parse('2026-01-01T00:00:00Z') / 1000)
    const ws = workspace(store, clock)
    try {
      await ws.dispatch('readdir', '/f')
      await ws.dispatch('stat', '/f/a.txt')
      expect(store.calls).toEqual([['list', 'root']])
      clock.advance(store.indexTtl + 1)
      await ws.dispatch('stat', '/f/a.txt')
      expect(store.calls).toEqual([
        ['list', 'root'],
        ['list', 'root'],
        ['stat', a],
      ])
    } finally {
      await ws.close()
    }
  })
})

describe('a kept listing', () => {
  it('names its seeds and leaves a view partial', async () => {
    const index = new RAMIndexCacheStore()
    const file = new FileStat({ name: 'v.txt', type: FileType.FILE })
    const seeded = new DirListing({
      entries: [new FileStat({ name: 'd', type: FileType.DIRECTORY }), file],
      seeds: new Map([['d', [new FileStat({ name: 'in.txt', type: FileType.FILE })]]]),
    })
    expect(await keepListing(index, '/m', seeded)).toEqual(['/m/d', '/m/v.txt'])
    expect(await index.storedListing('/m/d')).toEqual(['/m/d/in.txt'])
    expect((await index.storedStat('/m/d/in.txt'))?.name).toBe('in.txt')
    await expect(index.storedStat('/m/nope')).rejects.toMatchObject({ code: 'ENOENT' })
    await keepListing(index, '/p', new DirListing({ entries: [file], partial: true }))
    expect(await index.storedListing('/p')).toBeNull()
    expect((await entryAt(index, '/p/v.txt', null))?.name).toBe('v.txt')
    expect(await index.storedStat('/p/other')).toBeNull()
  })

  it('keys the virtual path, and a glob its directory', () => {
    expect(
      indexKey('/m/', new PathSpec({ virtual: '/m/a/b', directory: '/m/a/', vfsPath: 'a/b' })),
    ).toBe('/m/a/b')
    expect(indexKey('/m/', new PathSpec({ virtual: '/m', directory: '/', vfsPath: '' }))).toBe('/m')
    const glob = new PathSpec({
      virtual: '/m/a/*.txt',
      directory: '/m/a/',
      vfsPath: 'a/*.txt',
      pattern: '*.txt',
    })
    expect(indexKey('/m/', glob)).toBe('/m/a')
  })
})

// A channel whose listing is a window of recent days, as Slack's is: a day
// outside it is still there when its channel is. Mirrors Python's `Days`.
class Days extends VFS {
  override readonly name: string = 'days'
  override readonly handed = { readdir: ['entry'], stat: ['entry', 'parent'] } as const
  readonly calls: string[] = []

  override readdir(path: PathSpec): Promise<FileStat[] | DirListing> {
    const key = path.vfsPath.replace(/^\/+|\/+$/g, '')
    this.calls.push(`list ${key}`)
    if (key === '')
      return Promise.resolve([new FileStat({ name: 'chan', type: FileType.DIRECTORY })])
    if (key === 'chan' && path.pattern !== null) {
      return Promise.resolve(
        new DirListing({
          entries: [
            new FileStat({ name: 'd1', type: FileType.DIRECTORY }),
            new FileStat({ name: 'd3', type: FileType.DIRECTORY }),
          ],
          window: true,
        }),
      )
    }
    if (key === 'chan') {
      return Promise.resolve(
        new DirListing({
          entries: [new FileStat({ name: 'd3', type: FileType.DIRECTORY })],
          window: true,
        }),
      )
    }
    return Promise.reject(enoent(path.virtual))
  }

  override stat(path: PathSpec, handed: Handed = {}): Promise<FileStat> {
    const key = path.vfsPath.replace(/^\/+|\/+$/g, '')
    this.calls.push(`stat ${key}`)
    if (key === '') return Promise.resolve(new FileStat({ name: '/', type: FileType.DIRECTORY }))
    if (handed.entry != null) return Promise.resolve(handed.entry)
    const name = key.slice(key.lastIndexOf('/') + 1)
    if (handed.parent != null && name.startsWith('d')) {
      return Promise.resolve(new FileStat({ name, type: FileType.DIRECTORY }))
    }
    return Promise.reject(enoent(path.virtual))
  }
}

describe('a tree read', () => {
  it('leaves a live listing alone', async () => {
    // A listing that landed while the tree read ran may be newer than it: the
    // read fills only the folders no live listing holds.
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const fresh = new FileStat({ name: 'new.txt', type: FileType.FILE, size: 1 })
    await index.setDir('/m/d', [['new.txt', fresh]])
    const tree = new Map<string, FileStat>([
      ['d', new FileStat({ name: 'd', type: FileType.DIRECTORY })],
      ['d/old.txt', new FileStat({ name: 'old.txt', type: FileType.FILE, size: 1 })],
      ['e', new FileStat({ name: 'e', type: FileType.DIRECTORY })],
    ])
    await keepTree(index, '/m', tree)
    expect(await index.storedListing('/m/d')).toEqual(['/m/d/new.txt'])
    expect(await index.storedListing('/m')).toEqual(['/m/d', '/m/e'])
    expect(await index.storedListing('/m/e')).toEqual([])
  })

  // Twin of test_a_tree_is_kept_a_page_at_a_time.
  it('is kept a page at a time', async () => {
    // Each page is one hold of the mount's lock, so none takes the whole tree,
    // and a folder comes before those in it.
    const index = new RAMIndexCacheStore()
    const refill = vi.spyOn(index, 'refillDirs')
    const tree = new Map<string, FileStat>()
    for (let i = 0; i < TREE_WRITE_FOLDERS + 44; i++) {
      const name = `d${String(i).padStart(3, '0')}`
      tree.set(name, new FileStat({ name, type: FileType.DIRECTORY }))
    }
    for (const [folder, files] of [
      ['d298', TREE_WRITE_ROWS + 1],
      ['d299', 7],
    ] as const)
      for (let i = 0; i < files; i++) {
        const name = `f${String(i).padStart(4, '0')}`
        tree.set(`${folder}/${name}`, new FileStat({ name, type: FileType.FILE, size: i }))
      }
    await keepTree(index, '/m', tree, await index.refillToken())
    const pages = refill.mock.calls.map(([listings]) =>
      listings.map(([folder, rows]) => [folder, rows.length]),
    )
    expect(pages.map((page) => page.length)).toEqual([TREE_WRITE_FOLDERS, 43, 1, 1])
    expect(pages[0]?.[0]).toEqual(['/m', TREE_WRITE_FOLDERS + 44])
    expect(pages.slice(2)).toEqual([[['/m/d298', TREE_WRITE_ROWS + 1]], [['/m/d299', 7]]])
    expect(await index.storedTree('/m')).toEqual(tree)
  })
})

describe('a window', () => {
  it('proves nothing absent and answers no glob', async () => {
    const index = new RAMIndexCacheStore()
    const day = new FileStat({ name: 'd3', type: FileType.DIRECTORY })
    await keepListing(index, '/w', new DirListing({ entries: [day], window: true }))
    expect(await index.storedListing('/w')).toEqual(['/w/d3'])
    expect(await index.storedListing('/w', true)).toBeNull()
    expect(await index.storedStat('/w/d1')).toBeNull()
    expect(await beyondWindow(index, '/w/d1')).toBe(true)
    expect(await beyondWindow(index, '/w/d3')).toBe(false)
    expect(await index.storedTree('/w')).toBeNull()
  })

  it('leaves a name beyond it to the backend', async () => {
    const store = new Days()
    const ws = new Workspace({ '/w/': store }, { mode: MountMode.READ })
    try {
      await ws.dispatch('readdir', '/w/chan')
      store.calls.length = 0
      const day = (await ws.dispatch('stat', '/w/chan/d1')) as FileStat
      expect(day.type).toBe(FileType.DIRECTORY)
      // The window does not name d1, so the backend answers it, handed the
      // channel its listing names: no listing is asked again.
      expect(store.calls.length).toBeGreaterThan(0)
      expect(store.calls.every((call) => call === 'stat chan/d1')).toBe(true)
      await expect(ws.dispatch('stat', '/w/chan/x1')).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await ws.close()
    }
  })

  it('lets a glob past it ask the backend', async () => {
    const store = new Days()
    const ws = new Workspace({ '/w/': store }, { mode: MountMode.READ })
    try {
      await ws.dispatch('readdir', '/w/chan')
      const io = await ws.shell('echo /w/chan/d*')
      expect(new TextDecoder().decode(io.stdout)).toBe('/w/chan/d1 /w/chan/d3\n')
    } finally {
      await ws.close()
    }
  })

  it("lets a command's glob past it ask the backend", async () => {
    // A command's own glob lists through the dispatcher, the pattern riding
    // along.
    const store = new Days()
    const ws = new Workspace({ '/w/': store }, { mode: MountMode.READ })
    try {
      await ws.dispatch('readdir', '/w/chan')
      const listed = await ws.shell('ls -d /w/chan/d1*')
      expect(new TextDecoder().decode(listed.stdout)).toBe('/w/chan/d1\n')
      // A word that matched nothing stays as typed and names no directory.
      const tested = await ws.shell('test -e /w/chan/x*; echo $?')
      expect(new TextDecoder().decode(tested.stdout)).toBe('1\n')
    } finally {
      await ws.close()
    }
  })

  it('looks again after a check cleared the index midway', async () => {
    // A fresh check clears the index without the lookup's lock: the parent's
    // listing lands, then is gone before its row is read.
    const store = new Days()
    const ws = new Workspace({ '/w/': store }, { mode: MountMode.READ })
    try {
      const index = ws.mount('/w').indexStore
      const listed = index.refillDir.bind(index)
      const cleared: string[] = []
      vi.spyOn(index, 'refillDir').mockImplementation(async (key, ...rest) => {
        const gone = await listed(key, ...rest)
        if (key === '/w' && cleared.length === 0) {
          cleared.push(key)
          await index.clear()
        }
        return gone
      })
      const row = (await ws.dispatch('stat', '/w/chan')) as FileStat
      expect(row.type).toBe(FileType.DIRECTORY)
      expect(cleared).toEqual(['/w'])
    } finally {
      await ws.close()
    }
  })

  it('lets a root stat list nothing outside the mount', async () => {
    const store = new Days()
    const ws = new Workspace({ '/m/w/': store }, { mode: MountMode.READ })
    try {
      const root = (await ws.dispatch('stat', '/m/w')) as FileStat
      expect(root.type).toBe(FileType.DIRECTORY)
      // The root holds itself, so the parent a stat is handed asks no
      // listing.
      expect(store.calls).toEqual(['stat '])
    } finally {
      await ws.close()
    }
  })
})

/** A store addressed by path, as Dropbox is: its stat asks by path. */
class Keys extends VFS {
  override readonly name: string = 'keys'
  override readonly sizesAlwaysKnown = true
  override readonly soleWriter: boolean = true
  override listingStatVersion(): number {
    return 0
  }
  override readonly handed = { read: ['entry'] } as const
  readonly calls: [string, string][] = []

  constructor(readonly files: Map<string, Uint8Array>) {
    super()
  }

  override readdir(path: PathSpec): Promise<FileStat[] | DirListing> {
    this.calls.push(['list', path.vfsPath.replace(/^\/+|\/+$/g, '')])
    return Promise.resolve(
      [...this.files.entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, data]) => new FileStat({ name, type: FileType.FILE, size: data.byteLength })),
    )
  }

  override stat(path: PathSpec): Promise<FileStat> {
    const key = path.vfsPath.replace(/^\/+|\/+$/g, '')
    if (key === '') return Promise.resolve(new FileStat({ name: '/', type: FileType.DIRECTORY }))
    this.calls.push(['stat', key])
    const data = this.files.get(key)
    if (data === undefined) return Promise.reject(enoent(path))
    return Promise.resolve(new FileStat({ name: key, type: FileType.FILE, size: data.byteLength }))
  }

  override read(path: PathSpec, handed?: Handed): Promise<Uint8Array> {
    const key = path.vfsPath.replace(/^\/+|\/+$/g, '')
    const data = this.files.get(key)
    if (handed?.entry == null || data === undefined) return Promise.reject(enoent(path))
    this.calls.push(['read', key])
    return Promise.resolve(data)
  }
}

function keysWorkspace(keys: Keys): Workspace {
  return new Workspace({ '/k': keys })
}

it.each(['rg --sort path --files --max-filesize 2 /k', 'find /k -maxdepth 1 -type f -size 2c'])(
  'zero TTL reuses visible rows only for the current walk of %s',
  async (command) => {
    const keys = new Keys(
      new Map([
        ['a', ENC.encode('aa')],
        ['b', ENC.encode('bbb')],
        ['private', ENC.encode('xx')],
      ]),
    )
    const ws = new Workspace({ '/k': keys }, { index: { ttl: 0 } })
    try {
      ws.createSession('viewer', { profile: { paths: { hide: ['/k/private'] } } })
      const first = await ws.shell(command, { sessionId: 'viewer' })
      expect([first.exitCode, new TextDecoder().decode(first.stdout)]).toEqual([0, '/k/a\n'])
      expect(keys.calls).toEqual([['list', '']])

      keys.files.set('a', ENC.encode('aaa'))
      keys.files.set('b', ENC.encode('bb'))
      keys.calls.length = 0
      const second = await ws.shell(command, { sessionId: 'viewer' })
      expect([second.exitCode, new TextDecoder().decode(second.stdout)]).toEqual([0, '/k/b\n'])
      expect(keys.calls).toEqual([['list', '']])
    } finally {
      await ws.close()
    }
  },
)

it.each(['partial', 'window', 'unsized', 'retired'])(
  'zero TTL checks unreliable rows by path (%s)',
  async (kind) => {
    const keys = new Keys(new Map([['f', ENC.encode('aa')]]))
    const ws = new Workspace({ '/k': keys }, { index: { ttl: 0 } })
    let listings = 0
    keys.readdir = async () => {
      listings++
      if (kind === 'retired') await ws.mount('/k').indexStore.invalidateMissing(['/k/new'])
      const row = new FileStat({
        name: 'f',
        type: FileType.FILE,
        size: kind === 'unsized' ? null : 2,
      })
      return new DirListing({
        entries: [row],
        partial: kind === 'partial',
        window: kind === 'window',
      })
    }
    try {
      const result = await ws.shell('find /k -maxdepth 1 -type f -size 2c')
      expect([result.exitCode, new TextDecoder().decode(result.stdout)]).toEqual([0, '/k/f\n'])
      expect(keys.calls).toEqual([['stat', 'f']])
      expect(listings).toBe(kind === 'retired' ? 2 : 1)
    } finally {
      await ws.close()
    }
  },
)

it.each(['', '.', '..', 'd/f', 'f'])(
  'zero TTL requires distinct direct children next to f (%s)',
  async (name) => {
    const keys = new Keys(new Map([['f', ENC.encode('aa')]]))
    const original = keys.readdir.bind(keys)
    keys.readdir = async (path) => {
      const rows = await original(path)
      if (rows instanceof DirListing) throw new Error('expected a list')
      return [...rows, new FileStat({ name, type: FileType.FILE, size: 3 })]
    }
    const ws = new Workspace({ '/k': keys }, { index: { ttl: 0 } })
    try {
      expect(await ws.dispatch('read_tree', '/k', [], { level: true })).toBeNull()
      expect(keys.calls).toEqual([['list', '']])
    } finally {
      await ws.close()
    }
  },
)

it.each(['before', 'during'])(
  'zero TTL declines a level shadowed by a mount added %s the listing',
  async (when) => {
    const keys = new Keys(new Map([['f', ENC.encode('aa')]]))
    const ws = new Workspace({ '/k': keys }, { index: { ttl: 0 } })
    try {
      if (when === 'during') {
        const original = keys.readdir.bind(keys)
        keys.readdir = async (path) => {
          const rows = await original(path)
          ws.addMount('/k/f', new RAMVFS())
          return rows
        }
      } else {
        ws.addMount('/k/f', new RAMVFS())
      }

      expect(await ws.dispatch('read_tree', '/k', [], { level: true })).toBeNull()
      expect(keys.calls).toEqual(when === 'during' ? [['list', '']] : [])
    } finally {
      await ws.close()
    }
  },
)

it('zero TTL declines the level before listing a pinned revision', async () => {
  const keys = new Keys(new Map([['f', ENC.encode('aa')]]))
  const ws = new Workspace({ '/k': keys }, { index: { ttl: 0 } })
  try {
    ws.mount('/k').revisions.set('/k/f', 'r1')
    expect(await ws.dispatch('read_tree', '/k', [], { level: true })).toBeNull()
    expect(keys.calls).toEqual([])
  } finally {
    await ws.close()
  }
})

it('fresh reads decline the one level shortcut', async () => {
  const keys = new Keys(new Map([['f', ENC.encode('aa')]]))
  const ws = new Workspace(
    { '/k': keys },
    { read: { policy: ReadPolicy.FRESH, ttl: DEFAULT_READ_TTL } },
  )
  try {
    expect(await ws.dispatch('read_tree', '/k', [], { level: true })).toBeNull()
    expect(keys.calls).toEqual([])
  } finally {
    await ws.close()
  }
})

describe('a name a listing leaves out', () => {
  it('is asked by path past an earlier listing', async () => {
    const keys = new Keys(new Map([['f', ENC.encode('1\n')]]))
    const ws = keysWorkspace(keys)
    try {
      await ws.shell('ls /k')
      keys.files.set('new', ENC.encode('2\n'))
      keys.calls.length = 0
      const io = await ws.shell('cat /k/new')
      expect([io.exitCode, new TextDecoder().decode(io.stdout)]).toEqual([0, '2\n'])
      expect(keys.calls).toContainEqual(['stat', 'new'])
      expect(keys.calls).toContainEqual(['read', 'new'])
      expect(keys.calls).not.toContainEqual(['list', ''])
    } finally {
      await ws.close()
    }
  })

  it('is absent past a listing the command fetched', async () => {
    const keys = new Keys(new Map([['f', ENC.encode('1\n')]]))
    const ws = keysWorkspace(keys)
    try {
      const io = await ws.shell('cat /k/f* /k/missing')
      expect(io.exitCode).toBe(1)
      expect(keys.calls).not.toContainEqual(['stat', 'missing'])
    } finally {
      await ws.close()
    }
  })

  it('is asked by path outside a command', async () => {
    const keys = new Keys(new Map([['f', ENC.encode('1\n')]]))
    const ws = keysWorkspace(keys)
    try {
      await ws.shell('ls /k')
      keys.files.set('new', ENC.encode('2\n'))
      expect((await ws.vfs.stat('/k/new')).name).toBe('new')
    } finally {
      await ws.close()
    }
  })
})

describe('point observation invalidation', () => {
  it.each(['cat', 'stat', 'read'])(
    'expires a contradictory listing after %s',
    async (operation) => {
      const keys = new Keys(new Map([['f', ENC.encode('1\n')]]))
      const ws = keysWorkspace(keys)
      try {
        await ws.vfs.readdir('/k')
        keys.files.set('new', ENC.encode('2\n'))
        keys.calls.length = 0
        if (operation === 'cat') {
          const result = await ws.shell('cat /k/new; ls /k')
          expect(new TextDecoder().decode(result.stdout)).toBe('2\nf\nnew\n')
          expect(result.exitCode).toBe(0)
        } else {
          if (operation === 'stat') expect((await ws.vfs.stat('/k/new')).name).toBe('new')
          else expect(await ws.vfs.read('/k/new')).toEqual(ENC.encode('2\n'))
          expect(keys.calls).not.toContainEqual(['list', ''])
          expect(await ws.vfs.readdir('/k')).toEqual(['/k/f', '/k/new'])
        }
        expect(keys.calls.filter(([op]) => op === 'list')).toHaveLength(1)
        await ws.vfs.readdir('/k')
        expect(keys.calls.filter(([op]) => op === 'list')).toHaveLength(1)
      } finally {
        await ws.close()
      }
    },
  )
})

it.each([false, true])(
  'a late listing cannot restore absence after a point stat (partial=%s)',
  async (partial) => {
    const keys = new Keys(new Map([['f', ENC.encode('1\n')]]))
    const ws = keysWorkspace(keys)
    if (partial)
      await ws
        .mount('/k')
        .indexStore.setPartialDir('/k', [['f', new FileStat({ name: 'f', type: FileType.FILE })]])
    let enter!: () => void
    let resume!: () => void
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const release = new Promise<void>((resolve) => {
      resume = resolve
    })
    const original = keys.readdir.bind(keys)
    let first = true
    keys.readdir = async (path) => {
      const rows = await original(path)
      if (first) {
        first = false
        enter()
        await release
      }
      return rows
    }
    const listing = ws.vfs.readdir('/k')
    try {
      await entered
      keys.files.set('new', ENC.encode('2\n'))
      expect((await ws.vfs.stat('/k/new')).name).toBe('new')
      resume()
      await listing
      expect(await ws.vfs.readdir('/k')).toEqual(['/k/f', '/k/new'])
    } finally {
      resume()
      await listing
      await ws.close()
    }
  },
)

it.each(['/', '/data', '/nested/data'])('repairs deep ancestors at %s', async (prefix) => {
  const ram = new RAMVFS()
  ram.client.store.files.set('/keep', ENC.encode('keep'))
  const ws = new Workspace({ [prefix]: ram })
  const base = prefix.replace(/\/$/, '')
  try {
    await ws.vfs.readdir(prefix)
    ram.client.store.files.set('/a/b/new', ENC.encode('new'))
    expect(await ws.vfs.read(base + '/a/b/new')).toEqual(ENC.encode('new'))
    const names = await ws.vfs.readdir(prefix)
    expect(names).toContain(base + '/a')
    expect(names).toContain(base + '/keep')
  } finally {
    await ws.close()
  }
})

class Pulls extends VFS {
  override readonly name: string = 'pulls'
  readonly files = new Map([['f', ENC.encode('old')]])
  tail = false
  closed = false
  constructor(readonly kind: string) {
    super()
  }
  override readdir(): Promise<FileStat[]> {
    return Promise.resolve(
      [...this.files].map(
        ([name, data]) => new FileStat({ name, type: FileType.FILE, size: data.byteLength }),
      ),
    )
  }
  override async *read(): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    try {
      if (this.kind === 'failure') throw new Error('read failed')
      if (this.kind !== 'empty') {
        yield ENC.encode('n')
        this.tail = true
        throw new Error('consumer pulled the tail')
      }
    } finally {
      this.closed = true
    }
  }
}

it.each(['prefix', 'empty', 'failure'])(
  'observes a %s stream without draining it',
  async (kind) => {
    const store = new Pulls(kind)
    const ws = new Workspace({ '/k': store })
    try {
      await ws.vfs.readdir('/k')
      store.files.set('new', ENC.encode('new'))
      if (kind === 'failure') {
        await expect(ws.vfs.read('/k/new', { stream: true })).rejects.toThrow('read failed')
        expect((await ws.mount('/k').indexStore.listDir('/k')).entries).toEqual(['/k/f'])
      } else {
        const stream = await ws.vfs.read('/k/new', { stream: true })
        const iterator = stream[Symbol.asyncIterator]()
        const first = await iterator.next()
        if (kind === 'prefix') expect(first.value).toEqual(ENC.encode('n'))
        else expect(first.done).toBe(true)
        await iterator.return?.()
        expect(await ws.vfs.readdir('/k')).toEqual(['/k/f', '/k/new'])
      }
      expect(store.tail).toBe(false)
      expect(store.closed).toBe(true)
    } finally {
      await ws.close()
    }
  },
)

it('a rejected warm still resolves a backend id', async () => {
  const folders = new Folders()
  folders.add('found', 'root', ENC.encode('present'))
  const ws = workspace(folders)
  const index = ws.mount('/f').indexStore
  await index.setPartialDir('/f', [])
  const original = folders.readdir.bind(folders)
  folders.readdir = async (path, handed) => {
    const rows = await original(path, handed)
    await index.invalidateMissing(['/f/new'])
    return rows
  }
  try {
    expect((await ws.vfs.stat('/f/found')).name).toBe('found')
    expect((await index.listDir('/f')).partialEntries).toEqual([])
  } finally {
    await ws.close()
  }
})

it('a rejected complete listing answers a miss without listing again', async () => {
  const folders = new Folders()
  folders.add('found', 'root', ENC.encode('present'))
  const ws = workspace(folders)
  const index = ws.mount('/f').indexStore
  const original = folders.readdir.bind(folders)
  folders.readdir = async (path, handed) => {
    const rows = await original(path, handed)
    await index.invalidateMissing(['/f/new'])
    return rows
  }
  try {
    await expect(ws.vfs.stat('/f/missing')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(folders.calls.filter(([op, id]) => op === 'list' && id === 'root')).toHaveLength(1)
  } finally {
    await ws.close()
  }
})

it.each(['scratch', 'retired', 'live'])(
  'only a current direct stat notes a probe (%s)',
  async (kind) => {
    const keys = new Keys(new Map([['new', ENC.encode('present')]]))
    const ws = keysWorkspace(keys)
    const mount = ws.mount('/k')
    const manager = mount.cacheManager
    if (manager === null) throw new Error('missing cache manager')
    const original = keys.stat.bind(keys)
    keys.stat = async (path) => {
      const row = await original(path)
      if (kind !== 'live') manager.retire()
      return row
    }
    const index = kind === 'scratch' ? new ListingCheckStore() : mount.index
    try {
      await commandScope(async () => {
        await mount.call('stat', '/k/new', [], { index })
        expect(manager.probedStat(PathSpec.fromStrPath('/k/new')) !== null).toBe(kind === 'live')
      })
    } finally {
      await ws.close()
    }
  },
)

it('a retired beyond stat does not note a probe', async () => {
  const keys = new Keys(new Map([['new', ENC.encode('present')]]))
  const ws = keysWorkspace(keys)
  const mount = ws.mount('/k')
  await mount.indexStore.setDir('/k', [])
  const manager = mount.cacheManager
  if (manager === null) throw new Error('missing cache manager')
  const original = keys.stat.bind(keys)
  keys.stat = async (path) => {
    const row = await original(path)
    manager.retire()
    return row
  }
  try {
    await commandScope(async () => {
      expect(await ws.vfs.read('/k/new')).toEqual(ENC.encode('present'))
      expect(manager.probedStat(PathSpec.fromStrPath('/k/new'))).toBe(null)
    })
  } finally {
    await ws.close()
  }
})

class CachedKeys extends Keys {
  override readonly cachesReads: boolean = true
}

it('recovery removes bytes of a file the peer deleted', async () => {
  const keys = new CachedKeys(new Map([['old', ENC.encode('deleted bytes')]]))
  const ws = keysWorkspace(keys)
  try {
    await ws.vfs.readdir('/k')
    expect(await ws.vfs.read('/k/old')).toEqual(ENC.encode('deleted bytes'))
    keys.files.delete('old')
    keys.files.set('new', ENC.encode('new'))
    const failure = vi
      .spyOn(ws.mount('/k').indexStore, 'invalidateMissing')
      .mockRejectedValueOnce(new Error('unavailable'))
    expect((await ws.vfs.stat('/k/new')).name).toBe('new')
    failure.mockRestore()
    expect(await ws.vfs.readdir('/k')).toEqual(['/k/new'])
    await expect(ws.vfs.read('/k/old')).rejects.toThrow()
  } finally {
    await ws.close()
  }
})

describe('a streamed subtree read', () => {
  async function* batches(...items: [string, FileStat][][]): AsyncGenerator<[string, FileStat][]> {
    for (const batch of items) yield await Promise.resolve(batch)
  }
  const walked: [string, FileStat][] = [
    ['d', new FileStat({ name: 'd', type: FileType.DIRECTORY })],
    ['d/a.txt', new FileStat({ name: 'a.txt', type: FileType.FILE, size: 1 })],
    ['e.txt', new FileStat({ name: 'e.txt', type: FileType.FILE, size: 2 })],
  ]

  it('stops a cached prefix before unproven siblings', async () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const dir = new FileStat({ name: 'd', type: FileType.DIRECTORY })
    const a = new FileStat({ name: 'a.txt', type: FileType.FILE })
    const e = new FileStat({ name: 'e.txt', type: FileType.FILE })
    await index.setDir('/m', [
      ['d', dir],
      ['e.txt', e],
    ])
    await index.setDir('/m/d', [
      ['a.txt', a],
      ['e.txt', e],
    ])
    for (const [limit, count] of [
      [2, 1],
      [3, 2],
      [5, 4],
    ] as const) {
      const walk = storedPrefix(index, '/m', limit)
      const batch = await walk.next()
      if (batch.done) throw new Error('expected a cached prefix')
      expect(batch.value.map(([rel]) => rel)).toEqual(
        ['d', 'd/a.txt', 'd/e.txt', 'e.txt'].slice(0, count),
      )
      await expect(walk.next()).rejects.toMatchObject({ code: 'ENOTSUP' })
    }
  })

  it('hands a cached walk over in bounded batches', async () => {
    const tree = new Map([['d', new FileStat({ name: 'd', type: FileType.DIRECTORY })]])
    for (let i = 0; i < 4200; i++) {
      const name = String(i)
      tree.set('d/' + name, new FileStat({ name, type: FileType.FILE }))
    }
    let rows = 0
    let last: string[] = []
    for await (const batch of storedWalk(tree)) {
      expect(batch.length).toBeLessThanOrEqual(4096)
      rows += batch.length
      last = batch.map(([rel]) => rel)
    }
    expect(rows).toBe(4202)
    expect(last).toEqual([''])
  })

  it('is kept once its backend vouched for it and answers the next', async () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const own: [string, FileStat] = ['', new FileStat({ name: 'm', type: FileType.DIRECTORY })]
    const handed: [string, FileStat][] = []
    for await (const batch of keptWalk(
      index,
      '/m',
      batches(walked.slice(0, 1), walked.slice(1), [own]),
    )) {
      handed.push(...batch)
    }
    expect(handed).toEqual([...walked, own])
    expect(await index.storedListing('/m')).toEqual(['/m/d', '/m/e.txt'])
    expect(await index.storedListing('/m/d')).toEqual(['/m/d/a.txt'])
    const kept = await index.storedTree('/m')
    expect(kept).not.toBeNull()
    const again: string[] = []
    for await (const batch of storedWalk(kept ?? new Map())) {
      again.push(...batch.map(([rel]) => rel))
    }
    expect(again).toEqual(['d', 'd/a.txt', 'e.txt', ''])
    const empty = []
    for await (const batch of storedWalk(new Map())) empty.push(batch.map(([rel]) => rel))
    expect(empty).toEqual([['']])
  })

  it('only commits complete sibling lists across streamed batches', async () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const own: [string, FileStat] = ['', new FileStat({ name: 'm', type: FileType.DIRECTORY })]
    const newer = new FileStat({ name: 'a.txt', type: FileType.FILE, size: 3 })
    const empty: [string, FileStat] = [
      'empty',
      new FileStat({ name: 'empty', type: FileType.DIRECTORY }),
    ]
    const stream = keptWalk(
      index,
      '/m',
      batches(walked.slice(0, 2), [['d/a.txt', newer], empty], [own]),
    )
    expect((await stream.next()).value).toEqual(walked.slice(0, 2))
    expect(await index.storedListing('/m/d')).toBeNull()
    for await (const batch of stream) expect(batch.length).toBeGreaterThan(0)
    expect(await index.storedListing('/m/d')).toEqual(['/m/d/a.txt'])
    expect(await index.storedStat('/m/d/a.txt')).toEqual(newer)
    expect(await index.storedListing('/m/empty')).toEqual([])
  })

  it('keeps nothing when left early or not vouched for', async () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const walk = keptWalk(index, '/m', batches(walked.slice(0, 1), walked.slice(1)))
    expect((await walk.next()).value).toEqual(walked.slice(0, 1))
    await walk.return(undefined)
    expect(await index.storedListing('/m')).toBeNull()
    const unsized: [string, FileStat][] = [
      ['f.txt', new FileStat({ name: 'f.txt', type: FileType.FILE })],
    ]
    const handed: [string, FileStat][][] = []
    for await (const batch of keptWalk(index, '/m', batches(unsized))) handed.push(batch)
    expect(handed).toEqual([unsized])
    expect(await index.storedListing('/m')).toBeNull()
  })
})

describe('a streamed subtree read through a mount', () => {
  async function rels(walk: unknown): Promise<string[]> {
    const out: string[] = []
    for await (const batch of walk as AsyncIterable<[string, FileStat][]>) {
      out.push(...batch.map(([rel]) => rel))
    }
    return out
  }

  it.each([
    ['between two pages', ['a']],
    ['while a page is on its way', []],
  ])('asks the store for no more rows once its caller has stopped %s', async (when, handed) => {
    const stop = new AbortController()
    let asked = 0
    class Rows extends RAMVFS {
      override async *walkTree(): AsyncIterable<[string, FileStat][]> {
        for (const name of ['a', 'b', 'c']) {
          asked += 1
          if (when === 'while a page is on its way') stop.abort()
          yield await Promise.resolve([[name, new FileStat({ name, type: FileType.FILE })]])
        }
      }
    }
    const ws = new Workspace({ '/m': new Rows() })
    try {
      const seen: string[] = []
      const listing = bindCaller({ ...currentCaller(), fileSignal: stop.signal }, async () => {
        const batches = (await ws.dispatch('walk_tree', '/m')) as AsyncIterable<
          [string, FileStat][]
        >
        for await (const batch of batches) {
          seen.push(...batch.map(([rel]) => rel))
          stop.abort()
        }
      })
      await expect(listing).rejects.toThrow(expect.objectContaining({ name: 'AbortError' }))
      expect([seen, asked]).toEqual([handed, 1])
    } finally {
      await ws.close()
    }
  })

  it('is kept and answers the next', async () => {
    const store = new Folders()
    const d = store.add('d')
    const sub = store.add('sub', d)
    store.add('f.txt', d, ENC.encode('f'))
    store.add('g.txt', sub, ENC.encode('gg'))
    const ws = workspace(store)
    try {
      const rows = await rels(await ws.dispatch('walk_tree', '/f/d'))
      expect(rows).toEqual(['f.txt', 'sub', 'sub/g.txt', ''])
      expect(store.calls).toEqual([
        ['list', 'root'],
        ['walk', d],
      ])
      store.calls.length = 0
      expect(await ws.dispatch('readdir', '/f/d/sub')).toEqual(['/f/d/sub/g.txt'])
      for (const op of ['walk_tree', 'read_tree']) {
        expect(await ws.dispatch(op, '/f/d', [], { limit: 2 })).toBeNull()
      }
      const level = (await ws.dispatch('read_tree', '/f/d', [], { level: true, limit: 1 })) as Map<
        string,
        FileStat
      >
      expect([...level.keys()]).toEqual(['f.txt'])
      expect(await rels(await ws.dispatch('walk_tree', '/f/d'))).toEqual(rows)
      expect(store.calls).toEqual([])
    } finally {
      await ws.close()
    }
  })
})
