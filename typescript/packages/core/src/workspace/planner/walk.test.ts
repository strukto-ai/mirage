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

import { currentCaller } from '../../context/session_context.ts'
import { describe, expect, it, vi } from 'vitest'
import { ROW_BYTES } from '../../cache/index/constants.ts'
import { eacces, enoent, enotdir, enotsup, walkDeclined } from '../../errors/fs.ts'
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import { IOResult } from '../../io/types.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { onLog } from '../../test-utils.ts'
import { FileStat, FileType, PathSpec } from '../../types.ts'
import { CycleError } from '../../utils/errors.ts'
import { WALK_REMAINING_DEPTH } from '../../view/constants.ts'
import type { LinkView, MountView } from '../../view/types.ts'
import { LISTINGS_HELD, WALK_ROWS } from './constants.ts'
import {
  SiblingReads,
  WalkBudget,
  deferSubtrees,
  dispatchedReadTree,
  dispatchedWalkTree,
  FirstRead,
  listsLocally,
  pagedSubtrees,
  treeWalk,
} from './walk.ts'
import type { ReadTree, WalkTree } from './types.ts'

const FILE = FileType.FILE
const DIR = FileType.DIRECTORY

function found(): Map<string, FileStat> {
  return new Map([
    ['b.txt', new FileStat({ name: 'b.txt', type: FILE, size: 2 })],
    ['a/c.txt', new FileStat({ name: 'c.txt', type: FILE, size: 3 })],
    ['e', new FileStat({ name: 'e', type: DIR })],
  ])
}

// Mirrors test_walk.py.
class Mount {
  readonly asked: string[] = []
  readonly levels: string[] = []
  readonly calls: string[] = []
  constructor(
    readonly answer: Map<string, FileStat> | null = null,
    readonly refuse?: (vfs: string, op: string, path: PathSpec) => Error,
    readonly level: Map<string, FileStat> | null = null,
  ) {}
  readTree = (
    path: PathSpec,
    _limit?: number,
    level = false,
  ): Promise<Map<string, FileStat> | null> => {
    ;(level ? this.levels : this.asked).push(path.virtual)
    if (this.refuse !== undefined) return Promise.reject(this.refuse('ram', 'read_tree', path))
    return Promise.resolve(level ? this.level : this.answer)
  }
  readdir = (path: PathSpec): Promise<string[]> => {
    this.calls.push(`readdir ${path.virtual}`)
    return Promise.resolve([])
  }
  stat = (path: PathSpec): Promise<FileStat> => {
    this.calls.push(`stat ${path.virtual}`)
    return Promise.resolve(new FileStat({ name: path.virtual, type: FILE }))
  }
  walk() {
    return treeWalk<string[], FileStat>(this.readTree, this.readdir, this.stat)
  }
}

const at = (p: string): PathSpec => PathSpec.fromStrPath(p)

function fileRows(names: string[], limit?: number): Map<string, FileStat> {
  return new Map(names.slice(0, limit).map((name) => [name, new FileStat({ name, type: FILE })]))
}

// A mount that hands on a subtree in pages of 1000. Mirrors _Pages.
class Pages {
  pages = 0
  closed = 0
  readonly limits: (number | undefined)[] = []
  readonly whole: string[] = []
  constructor(
    readonly rows: Map<string, FileStat>,
    readonly refuse?: Error,
    readonly vouches = true,
  ) {}
  walkTree: WalkTree = (_path, limit) => {
    this.limits.push(limit)
    return Promise.resolve(this.batches())
  }
  private async *batches(): AsyncGenerator<[string, FileStat][]> {
    const rows = [...this.rows]
    try {
      for (let at = 0; at < rows.length; at += 1000) {
        this.pages++
        yield await Promise.resolve(rows.slice(at, at + 1000))
        if (this.refuse !== undefined) throw this.refuse
      }
      if (this.vouches) yield [['', new FileStat({ name: '', type: DIR })]]
    } finally {
      this.closed++
    }
  }
  readTree: ReadTree = (path) => {
    this.whole.push(path.virtual)
    return Promise.resolve(this.rows)
  }
}

function filled(folder: string, count: number): [string, FileStat][] {
  return [
    [folder, new FileStat({ name: folder, type: DIR })],
    ...Array.from({ length: count }, (_, i): [string, FileStat] => {
      const name = String(i).padStart(5, '0')
      return [`${folder}/${name}`, new FileStat({ name, type: FILE })]
    }),
  ]
}

function below(folder: string, rows: [string, FileStat][]): [string, FileStat][] {
  return [
    [folder, new FileStat({ name: folder.slice(folder.lastIndexOf('/') + 1), type: DIR })],
    ...rows.map(([name, row]): [string, FileStat] => [`${folder}/${name}`, row]),
  ]
}

function emptyFolders(count: number): [string, FileStat][] {
  return Array.from({ length: count }, (_, n) => {
    const name = `d${String(n).padStart(4, '0')}`
    return [name, new FileStat({ name, type: DIR })]
  })
}

const ignore = new FileStat({ name: '.ignore', type: FILE })

const skipsCache = (folder: string): boolean => folder.endsWith('/.cache')

describe('pagedSubtrees', () => {
  it.each<[string, [string, FileStat][], string[], number | null]>([
    ['past WALK_ROWS of a hidden folder', [...filled('.cache', 9000), ...filled('z', 5)], [], 5],
    ['never in a folder the walk opens', [...filled('a', 9000), ...filled('z', 5)], [], null],
    ['not for fewer', [...filled('.cache', 4000), ...filled('z', 5000)], [], null],
    [
      'past WALK_ROWS of a folder beside an ignore file',
      [['.ignore', ignore], ...filled('a', 9000)],
      ['.ignore'],
      5,
    ],
    [
      "not for another folder's ignore file",
      [
        ...filled('a', 9000),
        ...below('b', [['.ignore', ignore], ...filled('x', 5)]),
        ...filled('c', 9000),
        ...below('d', [...below('a', [['.ignore', ignore]]), ...filled('b', 9000)]),
      ],
      ['.ignore'],
      null,
    ],
    [
      'past WALK_ROWS of a folder deep beside one',
      [
        ...below('d', [...filled('a', 900), ...below('b', [['.ignore', ignore]])]),
        ...below('d/b', [...filled('x', 4000), ...filled('y', 9000)]).slice(1),
      ],
      ['.ignore'],
      10,
    ],
    ['not at WALK_ROWS', [['.ignore', ignore], ...filled('a', 4096)], ['.ignore'], null],
    ['not for many small folders', [['.ignore', ignore], ...emptyFolders(9000)], ['.ignore'], null],
  ])('gives up in folders the walk passes over: %s', async (_name, entries, rules, pages) => {
    const mount = new Pages(new Map(entries))
    const read = pagedSubtrees(
      mount.readTree,
      mount.walkTree,
      skipsCache,
      undefined,
      new Set(rules),
    )
    expect(await read(at('/m'))).toEqual(pages === null ? mount.rows : null)
    expect(mount.pages).toBe(pages ?? Math.ceil(entries.length / 1000))
    expect(mount.closed).toBe(1)
    expect(mount.whole).toEqual([])
  })

  it.each([
    [6000, true],
    [5999, false],
  ])('holds no more files than the walk may: %s', async (limit, answers) => {
    const mount = new Pages(
      new Map([...filled('a', 3000), ...filled('b', 3000), ...filled('c', 0)]),
    )
    const read = pagedSubtrees(mount.readTree, mount.walkTree, skipsCache)
    expect(await read(at('/m'), limit)).toEqual(answers ? mount.rows : null)
    expect([mount.limits, mount.whole]).toEqual([[limit], []])
  })

  it.each([
    [0, true],
    [-1, false],
  ])('holds no more rows than memory does: %s to spare', async (spare, answers) => {
    const folders = new Map(emptyFolders(5000))
    const mount = new Pages(folders)
    const read = pagedSubtrees(mount.readTree, mount.walkTree, skipsCache)
    const memory = new MemoryBudget((folders.size + spare) * ROW_BYTES, () => 0)
    const found = await runWithMemory(memory, () => read(at('/m')))
    expect(found).toEqual(answers ? folders : null)
    // The mount is told, since it may hold rows it has yet to hand on.
    expect(mount.limits).toEqual([folders.size + spare])
  })

  it.each([false, true])('knows of an ignore file above it, listed: %s', async (level) => {
    const top = new Pages(new Map([['.ignore', ignore], ...filled('src', 9000)]))
    const below = new Pages(new Map(filled('node_modules', 9000)))
    const walkTree: WalkTree = (path) => (path.virtual === '/m' ? top : below).walkTree(path)
    const rules = new Set(['.ignore'])
    const read = pagedSubtrees(top.readTree, walkTree, skipsCache, undefined, rules)
    expect(await read(at('/m/src'))).toEqual(below.rows)
    expect(await read(at('/m'), undefined, level)).toEqual(level ? top.rows : null)
    expect(await read(at('/m/src'))).toBeNull()
    expect(await read(at('/n/src'))).toEqual(below.rows)
    expect(below.pages).toBe(10 + 5 + 10)
  })

  it('reads whole a subtree the mount does not vouch for', async () => {
    const mount = new Pages(new Map(filled('a', 1500)), undefined, false)
    const declined: string[] = []
    const decline: ReadTree = (path) => {
      declined.push(path.virtual)
      return Promise.resolve(null)
    }
    expect(await pagedSubtrees(mount.readTree, mount.walkTree, skipsCache)(at('/m'))).toBe(
      mount.rows,
    )
    expect(await pagedSubtrees(decline, mount.walkTree, skipsCache)(at('/m'))).toBeNull()
    expect([mount.pages, mount.whole, declined]).toEqual([4, ['/m'], ['/m']])
    const empty = new Pages(new Map(), undefined, false)
    expect(await pagedSubtrees(empty.readTree, empty.walkTree, skipsCache)(at('/m'))).toBeNull()
    expect(empty.whole).toEqual([])
  })

  it('tells an empty folder from no answer', async () => {
    const empty = new Pages(new Map())
    const read = pagedSubtrees(empty.readTree, empty.walkTree, skipsCache)
    expect(await read(at('/m'))).toEqual(new Map())
    for (const refuse of [eacces(at('/m')), enoent(at('/m')), enotsup('s3', 'walk', at('/m'))]) {
      const mount = new Pages(new Map(filled('a', 1500)), refuse)
      expect(await pagedSubtrees(mount.readTree, mount.walkTree, skipsCache)(at('/m'))).toBeNull()
      expect([mount.closed, mount.whole]).toEqual([1, []])
    }
  })

  it('gives up quietly when the stream fails to close', async () => {
    const rows = filled('.cache', 9000)
    const batches: AsyncIterable<[string, FileStat][]> = {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: false, value: rows }),
        return: () => Promise.reject(new Error('close failed')),
      }),
    }
    const mount = new Pages(new Map())
    const read = pagedSubtrees(mount.readTree, () => Promise.resolve(batches), skipsCache)
    expect(await read(at('/m'))).toBeNull()
  })

  it('reads a subtree with no pages, with links or bounded whole', async () => {
    const mount = new Pages(new Map(filled('a', 3)))
    const unpaged = pagedSubtrees(mount.readTree, () => Promise.resolve(null), skipsCache)
    expect(await unpaged(at('/m'))).toBe(mount.rows)
    const bounded = pagedSubtrees(mount.readTree, mount.walkTree, skipsCache)
    expect(await bounded(at('/m'), WALK_ROWS)).toBe(mount.rows)
    const links = { subtree: (root: string) => [[`${root}/link`, 'a']] } as unknown as LinkView
    const linked = pagedSubtrees(mount.readTree, mount.walkTree, skipsCache, links)
    expect(await linked(at('/m'))).toBe(mount.rows)
    expect([mount.pages, mount.whole]).toEqual([0, ['/m', '/m', '/m']])
  })
})

describe('treeWalk', () => {
  function levelNamesOracle(rows: Map<string, FileStat>): string[] {
    return [...new Set(Array.from(rows.keys(), (key) => key.split('/', 1)[0] ?? key))]
  }

  it.each([
    { keys: [] },
    { keys: ['10', '2', '__proto__', 'a', '', '.'] },
    { keys: ['10', '2', '__proto__', 'a', 'b/c', 'd', 'b'] },
    { keys: ['b/c', 'd', 'b', 'e', 'e/x', 'f/y'] },
    { keys: ['', '/a', 'a/', 'a//b', './a'] },
  ])('matches level name and stat snapshots for $keys', async ({ keys }) => {
    const rows = fileRows(keys)
    const direct = [...rows].filter(([name]) => name !== '' && name !== '.' && !name.includes('/'))
    const expected = levelNamesOracle(rows).map((name) => `/m/${name}`)
    const mount = new Mount(null, undefined, rows)
    const [listing, stat] = treeWalk(mount.readTree, mount.readdir, mount.stat, false)
    const first = await listing(at('/m'))
    expect(first).toEqual(expected)

    first.push('/m/output-only')
    rows.clear()
    rows.set('provider-only', new FileStat({ name: 'provider-only', type: FILE }))

    expect(await listing(at('/m'))).toEqual(expected)
    for (const [name, row] of direct) expect(await stat(at(`/m/${name}`))).toBe(row)
    expect(mount.levels).toEqual(['/m'])
    expect(mount.calls).toEqual([])
    if (keys.includes('f/y')) {
      expect((await stat(at('/m/f'))).name).toBe('/m/f')
      expect(mount.calls).toEqual(['stat /m/f'])
    }
  })

  it('forwards deferred depth and refreshes a cut listing', async () => {
    const calls: [boolean, number | undefined, number][] = []
    const mount = new Mount()
    const readTree = (_path: PathSpec, limit?: number, level = false, depth = 1) => {
      calls.push([level, limit, depth])
      return Promise.resolve(fileRows(['a/x', 'a/y', 'b'], limit))
    }
    const [listing, stat] = treeWalk(deferSubtrees(readTree), mount.readdir, mount.stat, false)
    const path = at('/m')
    const limited = levelNamesOracle(fileRows(['a/x', 'a/y'])).map((name) => `/m/${name}`)
    expect(await listing(path, undefined, 2, 3)).toEqual(limited)
    expect(await listing(path)).toEqual(['/m/a', '/m/b'])
    expect(await listing(path)).toEqual(['/m/a', '/m/b'])
    expect((await stat(at('/m/b'))).name).toBe('b')
    expect(calls).toEqual([
      [true, 2, 3],
      [true, undefined, 1],
    ])
    expect(mount.calls).toEqual([])
  })

  it('does not cut a deferred first level at the subtree bound', async () => {
    const limits: (number | undefined)[] = []
    const mount = new Mount()
    const readTree = (_path: PathSpec, limit?: number, level = false) => {
      expect(level).toBe(true)
      limits.push(limit)
      return Promise.resolve(fileRows(['a', 'b'], limit))
    }
    const [listing] = treeWalk(
      deferSubtrees(readTree),
      mount.readdir,
      mount.stat,
      true,
      undefined,
      1,
    )
    expect(await listing(at('/m'))).toEqual(['/m/a', '/m/b'])
    expect(limits).toEqual([1, undefined])
  })

  it('reports a prefetch failure only at its own sibling', async () => {
    const calls: string[] = []
    const mount = new Mount()
    const read = (path: PathSpec, _limit?: number, level = false) => {
      expect(level).toBe(true)
      calls.push(path.virtual)
      if (path.virtual === '/')
        return Promise.resolve(
          new Map(['a', 'b'].map((name) => [name, new FileStat({ name, type: DIR })])),
        )
      if (path.virtual === '/b') return Promise.reject(eacces(path))
      return Promise.resolve(fileRows(['leaf']))
    }
    const [listing] = treeWalk(
      read,
      mount.readdir,
      mount.stat,
      false,
      undefined,
      undefined,
      undefined,
      new SiblingReads(() => 4),
    )
    expect(await listing(at('/'))).toEqual(['/a', '/b'])
    expect(await listing(at('/a'))).toEqual(['/a/leaf'])
    await expect(listing(at('/b'))).rejects.toMatchObject({ code: 'EACCES' })
    expect(calls.sort()).toEqual(['/', '/a', '/b'])
    expect(mount.calls).toEqual([])
  })

  it('distinguishes empty directories from unavailable deferred root batches', async () => {
    const dirs = new Map(['a', 'b'].map((name) => [name, new FileStat({ name, type: DIR })]))
    const leaf = new FileStat({ name: 'file', type: FILE })
    const mount = new Mount(new Map([['b/file', leaf]]), undefined, dirs)
    const read = deferSubtrees(mount.readTree)
    expect(await read(at('/'))).toBeNull()
    expect(await read(at('/'), undefined, true)).toEqual(dirs)
    expect(await read(at('/a'))).toEqual(new Map())
    expect(await read(at('/b'))).toEqual(new Map([['file', leaf]]))
    expect(mount.levels).toEqual(['/'])
    expect(mount.asked).toEqual(['/'])

    const unavailable = deferSubtrees(new Mount(null, undefined, dirs).readTree)
    expect(await unavailable(at('/'))).toBeNull()
    expect(await unavailable(at('/a'))).toBeNull()
  })

  it('falls back from a deferred probe only for an unavailable level', async () => {
    const rows = found()
    const calls: [boolean, number | undefined][] = []
    const read = (path: PathSpec, limit?: number, level = false) => {
      calls.push([level, limit])
      if (level) return Promise.reject(enotsup('ram', 'read_tree', path))
      return Promise.resolve(rows)
    }
    expect(await deferSubtrees(read)(at('/m'), 4)).toBe(rows)
    expect(calls).toEqual([
      [true, 4],
      [false, 4],
    ])
    const mount = new Mount(null, (_vfs, _op, path) => eacces(path))
    await expect(deferSubtrees(mount.readTree)(at('/m'))).rejects.toMatchObject({ code: 'EACCES' })
    expect(mount.asked).toEqual([])
  })

  it('reads a prefetched sibling again under a wider limit', async () => {
    const names = ['w', 'x', 'y', 'z']
    const limits: (number | undefined)[] = []
    const mount = new Mount()
    const readTree = (path: PathSpec, limit?: number, level = false) => {
      expect(level).toBe(true)
      if (path.virtual === '/m') {
        return Promise.resolve(
          new Map(['a', 'b'].map((name) => [name, new FileStat({ name, type: DIR })])),
        )
      }
      if (path.virtual === '/m/b') limits.push(limit)
      return Promise.resolve(fileRows(names, limit))
    }
    const [listing] = treeWalk(
      readTree,
      mount.readdir,
      mount.stat,
      false,
      undefined,
      undefined,
      undefined,
      new SiblingReads(() => 2),
    )
    await listing(at('/m'))
    await listing(at('/m/a'), undefined, 3)
    expect(await listing(at('/m/b'), undefined, 4)).toEqual(names.map((name) => `/m/b/${name}`))
    expect(limits).toEqual([3, 4])
  })

  it.each([
    [6, 6],
    [12, 12],
  ])('batches deferred siblings within the original limit %i', async (limit, bound) => {
    const calls: [string, number | undefined, boolean][] = []
    const leaf = new FileStat({ name: 'file', type: FILE, size: 2 })
    const rows = new Map([
      ['a', new FileStat({ name: 'a', type: DIR })],
      ['b', new FileStat({ name: 'b', type: DIR })],
      ['file', leaf],
    ])
    const readTree = (p: PathSpec, cap?: number, level = false) => {
      calls.push([p.virtual, cap, level])
      if (level) return Promise.resolve(rows)
      return Promise.resolve(
        new Map([
          ['a/file', leaf],
          ['b/file', leaf],
          ['file', leaf.with({ size: 9 })],
        ]),
      )
    }
    const mount = new Mount()
    const [readdir, stat] = treeWalk(deferSubtrees(readTree), mount.readdir, mount.stat)
    expect(await readdir(at('/m'), undefined, limit)).toEqual(['/m/a', '/m/b', '/m/file'])
    expect((await stat(at('/m/file'))).size).toBe(2)
    expect(calls).toEqual([['/m', limit, true]])
    for (const child of ['a', 'b']) {
      expect(await readdir(at(`/m/${child}`), undefined, 2)).toEqual([`/m/${child}/file`])
    }
    expect((await stat(at('/m/file'))).size).toBe(2)
    expect(calls).toEqual([
      ['/m', limit, true],
      ['/m', bound, false],
    ])
    expect(mount.calls).toEqual([])
  })

  it('uses the remaining level budget for a single child on a paged walk', async () => {
    const calls: [string, string, number | undefined][] = []
    const streamed: WalkTree = (path, limit) => {
      calls.push(['stream', path.virtual, limit])
      return Promise.resolve(null)
    }
    const read: ReadTree = (path, limit, level) => {
      expect(level).toBe(true)
      calls.push(['level', path.virtual, limit])
      return Promise.resolve(
        path.virtual === '/m'
          ? new Map([['a', new FileStat({ name: 'a', type: DIR })]])
          : new Map([['x', new FileStat({ name: 'x', type: FILE, size: 2 })]]),
      )
    }
    const mount = new Mount()
    const [listing, stat] = treeWalk(deferSubtrees(read, streamed), mount.readdir, mount.stat)
    await listing(at('/m'), false, 9000)
    expect(await listing(at('/m/a'), false, 8999)).toEqual(['/m/a/x'])
    expect((await stat(at('/m/a/x'))).size).toBe(2)
    expect(calls).toEqual([
      ['level', '/m', WALK_ROWS],
      ['stream', '/m/a', 8999],
      ['level', '/m/a', 8999],
    ])
    expect(mount.calls).toEqual([])
  })

  it('uses one single-child stream for the level and its subtrees', async () => {
    const calls: ([string, number | undefined] | string)[] = []
    const top = new FileStat({ name: 'src', type: DIR })
    const leaf = new FileStat({ name: 'x', type: FILE, size: 2 })
    async function* pages(): AsyncGenerator<[string, FileStat][]> {
      try {
        yield [
          ['a', top.with({ name: 'a' })],
          ['a/x', leaf],
        ]
        await Promise.resolve()
        yield [
          ['b', top.with({ name: 'b' })],
          ['b/c', top.with({ name: 'c' })],
        ]
        yield [
          ['b/c/x', leaf],
          ['empty', top.with({ name: 'empty' })],
        ]
        yield [
          ['x', leaf],
          ['', top],
        ]
      } finally {
        calls.push('closed')
      }
    }
    const streamed: WalkTree = (path, limit) => {
      calls.push([path.virtual, limit])
      return Promise.resolve(pages())
    }
    const mount = new Mount(null, undefined, new Map([['src', top]]))
    const [listing, stat] = treeWalk(
      deferSubtrees(mount.readTree, streamed),
      mount.readdir,
      mount.stat,
      true,
      undefined,
      3,
    )
    expect(await listing(at('/m'), false, 9000)).toEqual(['/m/src'])
    expect(calls).toEqual([])
    expect(await listing(at('/m/src'), false, 8999)).toEqual([
      '/m/src/a',
      '/m/src/b',
      '/m/src/empty',
      '/m/src/x',
    ])
    expect(calls).toEqual([['/m/src', 8999], 'closed'])
    expect(await stat(at('/m/src/x'))).toEqual(leaf)
    expect(await listing(at('/m/src/a'))).toEqual(['/m/src/a/x'])
    expect(await listing(at('/m/src/b'))).toEqual(['/m/src/b/c'])
    expect(await listing(at('/m/src/b/c'))).toEqual(['/m/src/b/c/x'])
    expect(await stat(at('/m/src/b/c/x'))).toEqual(leaf)
    expect(await listing(at('/m/src/empty'))).toEqual([])
    expect(mount.levels).toEqual(['/m'])
    expect(mount.asked).toEqual([])
    expect(mount.calls).toEqual([])
  })

  it.each([true, false])(
    'retains deferred rows only for current siblings (paged %s)',
    async (paged) => {
      const top = new FileStat({ name: 'src', type: DIR })
      const names = ['.skip', '.use', 'b']
      const dirs = new Map(names.map((name) => [name, top.with({ name })]))
      const leaf = new FileStat({ name: 'old', type: FILE })
      const rows = new Map(names.map((name) => [`${name}/old`, leaf]))
      const calls: string[] = []
      async function* pages(): AsyncGenerator<[string, FileStat][]> {
        yield [...dirs]
        await Promise.resolve()
        yield [...rows]
      }
      const streamed: WalkTree = (path) => {
        calls.push(path.virtual)
        return Promise.resolve(pages())
      }
      const read: ReadTree = (path, _limit, level) => {
        calls.push(path.virtual)
        if (path.virtual.endsWith('/.skip')) return Promise.resolve(fileRows(['new']))
        if (level !== true) return Promise.resolve(rows)
        return Promise.resolve(paged ? new Map([['src', top]]) : dirs)
      }
      const mount = new Mount()
      const [listing] = treeWalk(
        deferSubtrees(read, paged ? streamed : undefined),
        mount.readdir,
        mount.stat,
      )
      for (const root of ['/one', '/two']) {
        const base = paged ? root + '/src' : root
        if (paged) expect(await listing(at(root))).toEqual([base])
        expect(await listing(at(base))).toEqual(names.map((name) => `${base}/${name}`))
        for (const name of ['.use', 'b']) {
          const path = `${base}/${name}`
          expect(await listing(at(path))).toEqual([path + '/old'])
        }
      }
      expect(calls).toHaveLength(4)
      const skipped = paged ? '/one/src/.skip' : '/one/.skip'
      expect(await listing(at(skipped))).toEqual([skipped + '/new'])
      expect(calls.at(-1)).toBe(skipped)
    },
  )

  it('closes the page iterator if next rejects before falling back to a listing', async () => {
    const mount = new Mount(
      null,
      undefined,
      new Map([['src', new FileStat({ name: 'src', type: DIR })]]),
    )
    let closes = 0
    const streamed: WalkTree = (path) =>
      Promise.resolve({
        [Symbol.asyncIterator]() {
          return {
            next: () => Promise.reject(enotsup('ram', 'walk_tree', path)),
            return: () => {
              closes++
              return Promise.resolve({ done: true as const, value: undefined })
            },
          }
        },
      })
    const [listing] = treeWalk(deferSubtrees(mount.readTree, streamed), mount.readdir, mount.stat)
    await listing(at('/m'))
    expect(await listing(at('/m/src'))).toEqual(['/m/src/src'])
    expect(closes).toBe(1)
  })

  it.each(['unavailable', 'refused', 'oversized'])(
    'batches siblings below a single directory when the stream is %s',
    async (fallback) => {
      const calls: [string, number | undefined, boolean][] = []
      const streams: ([string, number | undefined] | string)[] = []
      const bound = 32
      const folders = new Map<string, FileStat>()
      for (let i = 0; i < 20; i++) {
        const name = `d${String(i).padStart(2, '0')}`
        folders.set(name, new FileStat({ name, type: DIR }))
      }
      const leaf = new FileStat({ name: 'x', type: FILE, size: 2 })
      async function* pages(path: PathSpec): AsyncGenerator<[string, FileStat][]> {
        try {
          yield [
            ['d00', new FileStat({ name: 'd00', type: DIR })],
            ['d00/stale', leaf.with({ name: 'stale' })],
          ]
          await Promise.resolve()
          if (fallback === 'refused') throw enotsup('ram', 'walk_tree', path)
          yield Array.from({ length: bound }, (_, i) => {
            const name = `f${String(i)}`
            return [`d00/${name}`, leaf.with({ name })]
          })
          throw new Error('the walk read past the subtree bound')
        } finally {
          streams.push('closed')
        }
      }
      const streamed: WalkTree = (path, limit) => {
        streams.push([path.virtual, limit])
        return Promise.resolve(fallback === 'unavailable' ? null : pages(path))
      }
      const read: ReadTree = (path, limit, level = false) => {
        calls.push([path.virtual, limit, level])
        if (path.virtual === '/m')
          return Promise.resolve(new Map([['src', new FileStat({ name: 'src', type: DIR })]]))
        expect(path.virtual).toBe('/m/src')
        if (level) return Promise.resolve(folders)
        return Promise.resolve(new Map([...folders.keys()].map((name) => [`${name}/x`, leaf])))
      }
      const mount = new Mount()
      const [listing, stat] = treeWalk(
        deferSubtrees(read, streamed),
        mount.readdir,
        mount.stat,
        true,
        undefined,
        bound,
      )
      await listing(at('/m'), false, 9000)
      expect(await listing(at('/m/src'), false, 8999)).toEqual(
        [...folders.keys()].map((name) => `/m/src/${name}`),
      )
      expect(streams).toEqual([['/m/src', 8999], ...(fallback === 'unavailable' ? [] : ['closed'])])
      expect(calls).toEqual([
        ['/m', bound, true],
        ['/m/src', 8999, true],
      ])
      for (const name of folders.keys()) {
        const folder = `/m/src/${name}`
        expect(await listing(at(folder), false, 2)).toEqual([`${folder}/x`])
        expect(await stat(at(`${folder}/x`))).toEqual(leaf)
      }
      expect(calls.slice(2)).toEqual([['/m/src', bound, false]])
      expect(streams).toHaveLength(fallback === 'unavailable' ? 1 : 2)
      expect(mount.calls).toEqual([])
    },
  )

  it('does not retry a declined deferred batch for each child', async () => {
    const calls: [string, number | undefined, boolean][] = []
    const row = new FileStat({ name: 'file', type: FILE, size: 2 })
    const readTree = (p: PathSpec, limit?: number, level = false) => {
      calls.push([p.virtual, limit, level])
      if (!level) return Promise.reject(walkDeclined('ram', 'read_tree', p))
      if (p.virtual === '/m')
        return Promise.resolve(
          new Map(['a', 'b'].map((name) => [name, new FileStat({ name, type: DIR })])),
        )
      return Promise.resolve(new Map([['file', row]]))
    }
    const mount = new Mount()
    const [readdir, stat] = treeWalk(deferSubtrees(readTree), mount.readdir, mount.stat)
    expect(await readdir(at('/m'), undefined, 10)).toEqual(['/m/a', '/m/b'])
    for (const child of ['a', 'b']) {
      expect(await readdir(at(`/m/${child}`), undefined, 3)).toEqual([`/m/${child}/file`])
      expect((await stat(at(`/m/${child}/file`))).size).toBe(2)
    }
    expect(calls).toEqual([
      ['/m', 10, true],
      ['/m', 10, false],
      ['/m/a', 3, true],
      ['/m/b', 3, false],
      ['/m/b', 3, true],
    ])
    expect(mount.calls).toEqual([])
  })

  it('declines an oversized tree and uses a complete child batch', async () => {
    const calls: [string, number | undefined, boolean][] = []
    const leaf = new FileStat({ name: 'leaf', type: FILE, size: 2 })
    const sub = new FileStat({ name: 'sub', type: DIR })
    const mount = new Mount()
    const readTree = (path: PathSpec, limit?: number, level = false) => {
      calls.push([path.virtual, limit, level])
      if (level) return Promise.resolve(new Map([['sub', sub]]))
      const rows = new Map(
        path.virtual === '/m'
          ? [
              ['sub', sub],
              ['sub/leaf', leaf],
            ]
          : [['leaf', leaf]],
      )
      return Promise.resolve(limit !== undefined && rows.size > limit ? null : rows)
    }
    const [readdir, stat] = treeWalk(readTree, mount.readdir, mount.stat, true, undefined, 1)
    expect(await readdir(at('/m'))).toEqual(['/m/sub'])
    expect(await readdir(at('/m/sub'))).toEqual(['/m/sub/leaf'])
    expect((await stat(at('/m/sub/leaf'))).size).toBe(2)
    expect(calls).toEqual([
      ['/m', 1, false],
      ['/m', undefined, true],
      ['/m/sub', 1, false],
    ])
    expect(mount.calls).toEqual([])
  })

  it('keeps an answer past the bound rather than asking for it again', async () => {
    const calls: [string, number | undefined, boolean][] = []
    const rows = new Map(
      [0, 1, 2].map((i) => [`d${String(i)}/f`, new FileStat({ name: 'f', type: FILE, size: i })]),
    )
    const mount = new Mount()
    const readTree = (path: PathSpec, limit?: number, level = false) => {
      calls.push([path.virtual, limit, level])
      return Promise.resolve(rows)
    }
    const [readdir, stat] = treeWalk(readTree, mount.readdir, mount.stat, true, undefined, 1)
    expect(await readdir(at('/m'))).toEqual(['/m/d0', '/m/d1', '/m/d2'])
    for (const i of [0, 1, 2]) {
      const folder = `/m/d${String(i)}`
      expect(await readdir(at(folder))).toEqual([`${folder}/f`])
      expect((await stat(at(`${folder}/f`))).size).toBe(i)
    }
    expect(calls).toEqual([['/m', 1, false]])
    expect(mount.calls).toEqual([])
  })

  it('lists a folder wider than WALK_ROWS whole from its level', async () => {
    // A listing is one list, so the level of a folder wider than the bound
    // is read whole: every name is listed and each stat answered from it.
    const calls: [string, number | undefined, boolean][] = []
    const rows = new Map(
      Array.from({ length: WALK_ROWS + 1 }, (_, i) => [
        `f${String(i)}`,
        new FileStat({ name: `f${String(i)}`, type: FILE, size: i }),
      ]),
    )
    const mount = new Mount()
    const readTree = (path: PathSpec, limit?: number, level = false) => {
      calls.push([path.virtual, limit, level])
      return Promise.resolve(level ? rows : null)
    }
    const [readdir, stat] = treeWalk(readTree, mount.readdir, mount.stat)
    expect(await readdir(at('/m'))).toEqual(
      Array.from({ length: WALK_ROWS + 1 }, (_, i) => `/m/f${String(i)}`),
    )
    expect((await stat(at(`/m/f${String(WALK_ROWS)}`))).size).toBe(WALK_ROWS)
    expect(calls).toEqual([
      ['/m', undefined, false],
      ['/m', undefined, true],
    ])
    expect(mount.calls).toEqual([])
  })

  it('keeps every subtree whole for a walk that reads after it walks', async () => {
    // tar and zip read once the walk has planned the archive, and their
    // read-ahead follows the subtree each file lies in.
    const calls: [string, number | undefined, boolean][] = []
    const rows = new Map(
      Array.from({ length: WALK_ROWS + 1 }, (_, i) => [
        `f${String(i)}`,
        new FileStat({ name: `f${String(i)}`, type: FILE, size: 1 }),
      ]),
    )
    const mount = new Mount()
    const readTree = (path: PathSpec, limit?: number, level = false) => {
      calls.push([path.virtual, limit, level])
      return Promise.resolve(rows)
    }
    const [readdir] = treeWalk(readTree, mount.readdir, mount.stat, true, undefined, -1)
    expect(await readdir(at('/m'))).toHaveLength(WALK_ROWS + 1)
    expect(calls).toEqual([['/m', -1, false]])
  })

  // Released with no subtreeLimit too: what a walk holds grows with the
  // folders on its path, not with the tree.
  it.each([undefined, 2])(
    'retains ancestor stats and releases completed directories in a depth-first walk (limit %s)',
    async (subtreeLimit) => {
      const rows = new Map([['file', new FileStat({ name: 'file', type: FILE, size: 2 })]])
      const mount = new Mount(null, undefined, rows)
      const [readdir, stat] = treeWalk(
        mount.readTree,
        mount.readdir,
        mount.stat,
        false,
        undefined,
        subtreeLimit,
      )
      for (const dir of ['/m', '/m/a', '/m/ab']) await readdir(at(dir))
      expect((await stat(at('/m/file'))).size).toBe(2)
      expect((await stat(at('/m/ab/file'))).size).toBe(2)
      await stat(at('/m/a/file'))
      expect(mount.calls).toEqual(['stat /m/a/file'])
      expect(mount.asked).toEqual([])
    },
  )

  it('releases the previous subtree when the next listing is supplied', async () => {
    const rows = new Map([['file', new FileStat({ name: 'file', type: FILE })]])
    const mount = new Mount(null, undefined, rows)
    const [readdir, stat] = treeWalk(
      mount.readTree,
      mount.readdir,
      mount.stat,
      false,
      undefined,
      2,
      (path) => (path.virtual === '/m/indexed' ? [] : null),
    )
    expect(await readdir(at('/m/scan'))).toEqual(['/m/scan/file'])
    expect(await readdir(at('/m/indexed'))).toEqual([])
    await stat(at('/m/scan/file'))
    expect(mount.levels).toEqual(['/m/scan'])
    expect(mount.calls).toEqual(['stat /m/scan/file'])
  })

  it('lists and stats the whole walk from one answer', async () => {
    const mount = new Mount(found())
    const [readdir, stat] = mount.walk()
    expect(await readdir(at('/m'))).toEqual(['/m/a', '/m/b.txt', '/m/e'])
    expect(await readdir(at('/m/a'))).toEqual(['/m/a/c.txt'])
    expect(await readdir(at('/m/e'))).toEqual([])
    const implied = await stat(at('/m/a'))
    expect([implied.name, implied.type]).toEqual(['a', DIR])
    expect((await stat(at('/m/a/c.txt'))).size).toBe(3)
    expect(mount.asked).toEqual(['/m'])
    expect(mount.calls).toEqual([])
  })

  // Mirrors test_a_dotted_or_refused_operand_is_never_answered_from_an_earlier_answer.
  it('never answers a dotted or refused operand from an earlier answer', async () => {
    const mount = new Mount(found())
    const [readdir, stat] = mount.walk()
    await readdir(at('/m'))
    const dotted = PathSpec.fromStrPath('/m/x/../a', undefined, '/')
    await stat(dotted)
    await readdir(dotted)
    expect((await stat(at('/m/a/b.txt'))).size).toBe(2)
    expect((await stat(at('/m/b.txt'))).size).toBe(2)
    await stat(at('/outside'))
    const refused = new PathSpec({
      virtual: '/m/e',
      directory: '/m/',
      vfsPath: 'm/e',
      walkError: 'ENOENT',
    })
    await stat(refused)
    await readdir(refused)
    expect(mount.asked).toEqual(['/m', '/m/a', '/m/e'])
    expect(mount.calls).toEqual(['stat /m/a', 'stat /outside', 'stat /m/e'])
  })

  it('lists in code point order', async () => {
    const names = ['\u{1f600}.txt', '\ue000.txt']
    const mount = new Mount(
      new Map(names.map((n) => [n, new FileStat({ name: n, type: FILE, size: 1 })])),
    )
    const [readdir] = mount.walk()
    expect(await readdir(at('/m'))).toEqual(['/m/\ue000.txt', '/m/\u{1f600}.txt'])
  })

  it('sends the root and paths the answer lacks to the mount', async () => {
    const mount = new Mount(found())
    const [readdir, stat] = mount.walk()
    await readdir(at('/m'))
    await stat(at('/m'))
    await stat(at('/m/zz'))
    expect(mount.calls).toEqual(['stat /m', 'stat /m/zz'])
  })

  it('asks for a folder below a link on its own', async () => {
    // The answer holds the link as a leaf, so nothing in it covers what a
    // walk that follows the link meets below.
    const above = new Mount(new Map([['l', new FileStat({ name: 'l', type: FileType.SYMLINK })]]))
    const below = new Mount(
      new Map([
        ['e', new FileStat({ name: 'e', type: DIR })],
        ['e/f', new FileStat({ name: 'f', type: FileType.FILE, size: 3 })],
      ]),
    )
    const [readdir, stat] = treeWalk(
      (path, limit, level) => (path.virtual === '/m' ? above : below).readTree(path, limit, level),
      above.readdir,
      above.stat,
    )
    await readdir(at('/m'))
    expect(await readdir(at('/m/l/d'))).toEqual(['/m/l/d/e'])
    expect(await readdir(at('/m/l/d/e'))).toEqual(['/m/l/d/e/f'])
    expect((await stat(at('/m/l/d/e/f'))).size).toBe(3)
    expect([above.asked, below.asked, above.calls]).toEqual([['/m'], ['/m/l/d'], []])
  })

  it.each([
    ['none', new Mount(null)],
    ['declined', new Mount(null, walkDeclined)],
    // A subtree read stops at a link at the final name; readdir opens what it
    // leads to.
    ['a link', new Mount(null, (_vfs, _op, path) => enotdir(path))],
  ])('walks the usual way with %s and asks once', async (_label, mount) => {
    const [readdir] = mount.walk()
    for (let i = 0; i < 2; i++) await readdir(at('/m'))
    expect(mount.calls).toEqual(['readdir /m', 'readdir /m'])
    expect(mount.asked).toEqual(['/m'])
  })

  it("lists a level's directory and answers its children's stats", async () => {
    const mount = new Mount(
      null,
      undefined,
      new Map([
        ['e', new FileStat({ name: 'e', type: DIR })],
        ['b.txt', new FileStat({ name: 'b.txt', type: FILE, size: 2 })],
        ['l/x', new FileStat({ name: 'x', type: FileType.SYMLINK })],
      ]),
    )
    const [readdir, stat] = treeWalk<string[], FileStat>(
      mount.readTree,
      mount.readdir,
      mount.stat,
      false,
    )
    expect(await readdir(at('/m'))).toEqual(['/m/e', '/m/b.txt', '/m/l'])
    expect((await stat(at('/m/b.txt'))).size).toBe(2)
    await stat(at('/m/l'))
    await readdir(at('/m/e'))
    await stat(at('/m/l/x'))
    expect(mount.asked).toEqual([])
    expect(mount.levels).toEqual(['/m', '/m/e'])
    expect(mount.calls).toEqual(['stat /m/l', 'stat /m/l/x'])
  })

  it.each([undefined, enotsup])('asks a level that gives way once (%#)', async (refuse) => {
    const mount = new Mount(null, refuse)
    const [readdir] = treeWalk<string[], FileStat>(mount.readTree, mount.readdir, mount.stat, false)
    for (let i = 0; i < 2; i++) await readdir(at('/m'))
    expect(mount.levels).toEqual(['/m'])
    expect(mount.calls).toEqual(['readdir /m', 'readdir /m'])
  })

  it("propagates a backend's own refusal", async () => {
    const [readdir] = new Mount(null, enotsup).walk()
    await expect(readdir(at('/m'))).rejects.toMatchObject({ code: 'ENOTSUP' })
  })

  it('hands back the walk without a readTree', () => {
    const mount = new Mount()
    expect(treeWalk(undefined, mount.readdir, mount.stat)).toEqual([mount.readdir, mount.stat])
  })
})

// The mounts a scan budget charges, each root to its walk_limit.
function limits(table: Record<string, number>): MountView {
  const rootOf = (path: string): string =>
    Object.keys(table)
      .filter((root) => `${path.replace(/\/+$/, '')}/`.startsWith(root))
      .reduce((a, b) => (b.length > a.length ? b : a), '')
  return {
    descendants: () => [],
    visibleDescendants: () => [],
    isRoot: () => false,
    rootOf,
    answers: () => false,
    searchable: () => null,
    walkLimit: (path) => table[rootOf(path)] ?? -1,
  }
}

it('checks the landing for shortcuts and dispatches the original path', async () => {
  const calls: unknown[] = []
  const rows = found()
  const mounts: MountView = {
    ...limits({ '/m/': -1 }),
    answers: (path) => path.startsWith('/m/'),
    descendants: (path) => (path === '/m/d' ? ['/m/d/sub'] : []),
  }
  const dispatch: DispatchFn = (name, path, _args, options) => {
    calls.push([name, path, options])
    if (name === 'walk_tree') return Promise.reject(walkDeclined('ram', name, path))
    return Promise.resolve([rows, new IOResult()])
  }
  const landing = (path: string) => {
    if (!path.startsWith('/link/')) throw new CycleError(path)
    return path.replace('/link/', '/m/')
  }
  const read = dispatchedReadTree(dispatch, mounts, landing, true)
  const walk = dispatchedWalkTree(dispatch, mounts, landing)
  for (const path of [at('/link/d'), at('/loop/d')]) {
    expect(await read(path)).toBeNull()
    expect(await read(path, undefined, true)).toBeNull()
    expect(await walk(path)).toBeNull()
  }
  expect(calls).toEqual([])

  const path = at('/link/e')
  expect(await read(path, 2, false, 3)).toBe(rows)
  expect(await read(path, 2, true, 3)).toBe(rows)
  expect(await walk(path)).toBeNull()
  const options = { nofollow: true, limit: 2 }
  expect(calls).toEqual([
    ['read_tree', path, options],
    ['read_tree', path, { ...options, level: true, [WALK_REMAINING_DEPTH]: { path, depth: 3 } }],
    ['walk_tree', path, { nofollow: true }],
  ])
})

it('declines streaming shortcuts but preserves access errors', async () => {
  const rows = found()
  const mounts = { ...limits({ '/': -1 }), answers: () => true }
  async function* stream() {
    yield Promise.resolve([...rows])
  }
  const dispatch: DispatchFn = (name, path, _args, options) => {
    expect(options).toEqual({ nofollow: true })
    if (path.virtual === '/unsupported') return Promise.reject(enotsup('ram', name, path))
    if (path.virtual === '/link') return Promise.reject(enotdir(path))
    if (path.virtual === '/denied') return Promise.reject(eacces(path))
    return Promise.resolve([name === 'walk_tree' ? stream() : rows, new IOResult()])
  }
  const read = dispatchedReadTree(dispatch, mounts, null, false)
  expect(await read(at('/'))).toBe(rows)
  const walk = dispatchedWalkTree(dispatch, mounts, null)
  const pages = await walk(at('/'))
  const batches = []
  for await (const page of pages ?? []) batches.push(page)
  expect(batches).toEqual([[...rows]])
  for (const path of ['/unsupported', '/link']) expect(await walk(at(path))).toBeNull()
  await expect(walk(at('/denied'))).rejects.toMatchObject({ code: 'EACCES' })
})

const stop = (n: number): string => `stopped after ${String(n)} files (walk_limit); narrow the path`

const fortyNames = (path: PathSpec): Promise<string[]> =>
  Promise.resolve(Array.from({ length: 40 }, (_, i) => `${path.virtual}/${String(i)}`))

// Twins of the scan budget tests in test_walk.py.
describe('WalkBudget', () => {
  it('preserves depth for an uncapped listing without spending', async () => {
    const root = at('/m')
    const budget = new WalkBudget(root, null)
    const readdir = (path: PathSpec, nofollow?: boolean, limit?: number, depth?: number) => {
      expect(path).toBe(root)
      expect([nofollow, limit, depth]).toEqual([undefined, undefined, 3])
      return Promise.resolve(['/m/a', '/m/b'])
    }
    expect(await budget.listing(readdir, root, 3)).toEqual(['/m/a', '/m/b'])
    expect(budget.spent.size).toBe(0)
  })

  it('reuses one file position across fallbacks without stopping the owner', () => {
    const budget = new WalkBudget(at('/m'), limits({ '/m/': 2 }))
    const first = budget.fileCharge('/m/a')
    expect(first.checkOwner(2)).toBe(true)
    expect(first.chargeHandler(1)).toBe(true)
    expect(first.chargeHandler(2)).toBe(true)
    expect(budget.spent).toEqual(new Map([['/m', 1]]))
    const second = budget.fileCharge('/m/b')
    expect(() => second.chargeHandler(1)).toThrow(stop(1))
    expect(second.chargeHandler(1)).toBe(false)
    expect(budget.stoppedAt('/m')).toBe(false)
    expect(second.chargeHandler(2)).toBe(true)
    const third = budget.fileCharge('/m/c')
    expect(() => third.checkOwner(2)).toThrow(stop(2))
    expect(third.checkOwner(2)).toBe(false)
    expect(budget.stoppedAt('/m')).toBe(true)
    expect(budget.spent).toEqual(new Map([['/m', 2]]))
    expect(budget.stopped).toEqual([`/m: ${stop(1)}`, `/m: ${stop(2)}`])
  })

  it('charges the mount a link leads to', () => {
    const mounts = {
      ...limits({ '/m/': -1, '/far/': 2 }),
      landing: (path: string) => path.replace('/m/link', '/far'),
    }
    const budget = new WalkBudget(at('/m'), mounts)
    expect(budget.listingLimit('/m')).toBeNull()
    expect(budget.listingLimit('/m/link/d')).toBe(3)
    expect([0, 1, 2].map(() => budget.spend('/m/link/d'))).toEqual([true, true, false])
    expect(budget.opens('/m/link')).toBe(false)
    expect(budget.spent).toEqual(new Map([['/far', 2]]))
    expect(budget.stopped).toEqual([`/m: ${stop(2)}`])
  })

  it('stops once spent and opens nothing more', () => {
    const budget = new WalkBudget(at('/m/d'), limits({ '/m/': 2 }))
    expect([0, 1, 2].map(() => budget.spend('/m/d'))).toEqual([true, true, false])
    expect(budget.opens('/m/d/sub')).toBe(false)
    expect(budget.stopped).toEqual([`/m/d: ${stop(2)}`])
  })

  it('charges each mount under its own root', () => {
    const budget = new WalkBudget(at('/'), limits({ '/': -1, '/m/': 2, '/n/': 3 }))
    expect(Array.from({ length: 50 }, () => budget.spend('/')).every(Boolean)).toBe(true)
    expect([0, 1, 2].map(() => budget.spend('/m/d'))).toEqual([true, true, false])
    expect([0, 1, 2].map(() => budget.spend('/n')).every(Boolean)).toBe(true)
    expect(budget.stopped).toEqual([`/m: ${stop(2)}`])
  })

  it.each([null, limits({ '/': -1, '/other/': -1 })])(
    'keeps a native owner stop across uncapped directories (%#)',
    (mounts) => {
      const scope = at('/m/a')
      const budget = new WalkBudget(at('/m'), mounts)
      budget.chargeRead(scope.virtual, scope, 1, 0, true)
      expect(() => {
        budget.chargeRead(scope.virtual, scope, 1, 1, true)
      }).toThrow(stop(1))
      expect(budget.spent).toEqual(new Map([['/', 1]]))
      expect(budget.stoppedAt('/m/b')).toBe(true)
      if (mounts !== null) expect(budget.stoppedAt('/other')).toBe(false)
      expect(budget.stoppedAt(scope.virtual)).toBe(true)
    },
  )

  it('reports a zero search limit once for the owner even at the first read', () => {
    const directory = at('/db')
    const budget = new WalkBudget(directory, limits({ '/db/': -1 }))
    for (const [name, alreadyReported] of [
      ['one', false],
      ['two', true],
    ] as const) {
      const scope = at(`/db/${name}`)
      expect(() => {
        budget.chargeRead(scope.virtual, scope, 0, 0, false, true)
      }).toThrow(expect.objectContaining({ directory, alreadyReported }))
    }
    expect(budget.stoppedAt(directory.virtual)).toBe(false)
  })

  it('shares indexed charges only within the same mount', () => {
    const root = at('/db')
    const one = at('/db/one')
    const two = at('/db/two')
    const nested = at('/db/nested')
    const budget = new WalkBudget(root, limits({ '/db/': 1, '/db/nested/': 1 }))
    budget.chargeRead(one.virtual, one, 2, 0, false, true)
    budget.chargeRead(two.virtual, two, 2, 0, false, true)
    const message = '/db: stopped after 2 files (search_limit); narrow the path'
    for (const alreadyReported of [false, true]) {
      expect(() => {
        budget.chargeRead(two.virtual, two, 2, 1, false, true)
      }).toThrow(expect.objectContaining({ message, alreadyReported }))
    }
    expect(budget.stopped).toEqual([message])
    expect(budget.stoppedAt(root.virtual)).toBe(false)
    expect(budget.fileCharge('/db/file').chargeHandler(1)).toBe(true)
    budget.chargeRead(nested.virtual, nested, 1, 0, false, true)
    expect(() => {
      budget.chargeRead(nested.virtual, nested, 1, 1, false, true)
    }).toThrow('/db/nested: stopped after 1 files (search_limit); narrow the path')
  })

  it('preserves a stricter native scope limit', () => {
    const budget = new WalkBudget(at('/m/d'), limits({ '/m/': 2 }))
    const scope = at('/m/d/native')
    budget.chargeRead(scope.virtual, scope, 1, 0)
    expect(() => {
      budget.chargeRead(scope.virtual, scope, 1, 1)
    }).toThrow(`/m/d/native: ${stop(1)}`)
    expect(budget.spend('/m/d/split')).toBe(true)
    expect(() => {
      budget.chargeRead(scope.virtual, scope, 2, 0, true)
    }).toThrow(`/m/d: ${stop(2)}`)
  })

  it.each([
    ['d', 'd'],
    ['', '.'],
  ])('names the operand as typed (%j)', (raw, shown) => {
    const operand = new PathSpec({
      virtual: '/m/d',
      directory: '/m/d',
      vfsPath: 'm/d',
      rawPath: raw,
    })
    const budget = new WalkBudget(operand, limits({ '/m/': 0 }))
    expect(budget.spend('/m/d')).toBe(false)
    expect(budget.stopped).toEqual([`${shown}: ${stop(0)}`])
  })

  it('cuts one listing and skips the next', async () => {
    const asked: [string, number | undefined][] = []
    const readdir = (path: PathSpec, _nofollow?: boolean, limit?: number): Promise<string[]> => {
      asked.push([path.virtual, limit])
      return Promise.resolve([0, 1, 2].map((i) => `${path.virtual}/${String(i)}`))
    }
    const budget = new WalkBudget(at('/m'), limits({ '/m/': 2 }))
    expect(await budget.listing(readdir, at('/m'))).toEqual(['/m/0', '/m/1'])
    expect(await budget.listing(readdir, at('/m/0'))).toEqual([])
    expect(asked).toEqual([['/m', 3]])
    expect(budget.stopped).toEqual([`/m: ${stop(2)}`])
  })

  it('asks the mount table once a listing', async () => {
    const asked: string[] = []
    const mounts = limits({ '/m/': 100 })
    const walkLimit = (path: string): number => {
      asked.push(path)
      return mounts.walkLimit?.(path) ?? -1
    }
    const budget = new WalkBudget(at('/m'), { ...mounts, walkLimit })
    for (const directory of ['/m', '/m/a']) {
      expect(await budget.listing(fortyNames, at(directory))).toHaveLength(40)
    }
    expect(asked).toEqual(['/m', '/m/a'])
    expect(budget.spent).toEqual(new Map([['/m', 80]]))
  })
})

it('returns the first directory before a stalled sibling and aborts the wait for it', async () => {
  const mount = new Mount()
  const controller = new AbortController()
  let stopped = false
  let stalled = false
  const read = async (path: PathSpec): Promise<Map<string, FileStat>> => {
    if (path.virtual === '/m')
      return new Map(['a', 'b'].map((name) => [name, new FileStat({ name, type: DIR })]))
    if (path.virtual === '/m/b') {
      const signal = currentCaller().fileSignal
      if (!signal) throw new Error('missing walk signal')
      stalled = true
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          'abort',
          () => {
            stopped = true
            resolve()
          },
          { once: true },
        )
      })
    }
    return new Map([['leaf', new FileStat({ name: 'leaf', type: FILE })]])
  }
  const [list] = treeWalk(
    read,
    mount.readdir,
    mount.stat,
    false,
    controller.signal,
    undefined,
    undefined,
    new SiblingReads(() => 2, { signal: controller.signal }),
  )
  await list(at('/m'))
  expect(await list(at('/m/a'))).toEqual(['/m/a/leaf'])
  expect(stalled).toBe(true)
  const next = list(at('/m/b'))
  await new Promise((resolve) => setTimeout(resolve, 0))
  controller.abort()
  await expect(next).rejects.toThrow()
  expect(stopped).toBe(true)
}, 1500)

it.each<[boolean, number | null, number | undefined, number | undefined]>([
  [true, null, undefined, WALK_ROWS],
  [true, null, 10, 10],
  [true, 10 ** 12, WALK_ROWS * 2, WALK_ROWS],
  [false, null, undefined, undefined],
  [false, null, WALK_ROWS * 2, WALK_ROWS * 2],
  [false, 0, undefined, WALK_ROWS],
  [false, ROW_BYTES * WALK_ROWS * 3, undefined, WALK_ROWS * 3],
  [false, ROW_BYTES * WALK_ROWS * 3, 10, 10],
  [true, 0, -1, undefined],
  [false, 0, -1, undefined],
])(
  'bounds a subtree by its store or by memory (local %s, room %s, limit %s)',
  async (local, room, limit, asked) => {
    // A folder of a mount's own store costs no request, so a big one is read
    // level by level; elsewhere each folder is one, so the subtree is read
    // whole up to what memory holds.
    const asks: (number | undefined)[] = []
    const dispatch: DispatchFn = (_name, _path, _args, options) => {
      asks.push(options?.limit as number | undefined)
      return Promise.resolve([new Map(), new IOResult()])
    }
    const mounts = { ...limits({ '/': -1 }), answers: () => true, local: () => local }
    const read = dispatchedReadTree(dispatch, mounts, null, false)
    const memory = room === null ? null : new MemoryBudget(room, () => 0)
    expect(await runWithMemory(memory, () => read(at('/m'), limit))).toEqual(new Map())
    expect(asks).toEqual([asked])
  },
)

/** Folders that list slowly, counting the listings open at once. */
class Levels {
  readonly asked: string[] = []
  open = 0
  peak = 0
  constructor(readonly tree: Record<string, string[]>) {}
  readTree: ReadTree = async (path, _limit, level = false) => {
    expect(level).toBe(true)
    this.asked.push(path.virtual)
    this.open += 1
    this.peak = Math.max(this.peak, this.open)
    await new Promise((resolve) => setImmediate(resolve))
    this.open -= 1
    return new Map(
      (this.tree[path.virtual] ?? []).map((entry) => {
        const name = entry.replace(/\/$/, '')
        return [name, new FileStat({ name, type: entry.endsWith('/') ? DIR : FILE })]
      }),
    )
  }
  /** The folders a walk opens, in the order it does, which is its listings', passing over those named in `skips`. */
  async walked(
    reads: SiblingReads,
    root: string,
    maxDepth = Infinity,
    skips: readonly string[] = [],
  ): Promise<string[]> {
    const mount = new Mount()
    const [listing, stat] = treeWalk(
      this.readTree,
      mount.readdir,
      mount.stat,
      false,
      undefined,
      undefined,
      undefined,
      reads,
    )
    const opened: string[] = []
    const waiting: [string, number][] = [[root, 1]]
    for (let next = waiting.pop(); next !== undefined; next = waiting.pop()) {
      const [folder, depth] = next
      opened.push(folder)
      const below: [string, number][] = []
      for (const child of await listing(at(folder))) {
        const row = await stat(at(child))
        const name = child.slice(child.lastIndexOf('/') + 1)
        if (row.type === DIR && !skips.includes(name) && depth < maxDepth)
          below.push([child, depth + 1])
      }
      waiting.push(...below.reverse())
    }
    expect(mount.calls).toEqual([])
    return opened
  }
}

function folders(root: string, width: number, depth: number): Record<string, string[]> {
  if (depth === 0) return { [root]: ['leaf'] }
  const names = Array.from({ length: width }, (_, i) => String.fromCharCode(97 + i))
  return Object.assign(
    { [root]: names.map((name) => `${name}/`) },
    ...names.map((name) => folders(`${root}/${name}`, width, depth - 1)),
  ) as Record<string, string[]>
}

// Twins of the listing window tests in test_walk.py.
describe('SiblingReads', () => {
  it.each([1, 3, 8])('lists each folder once and no wider than its mount (%i)', async (width) => {
    const levels = new Levels(folders('/m', 5, 2))
    const reads = new SiblingReads(() => width)
    const opened = await levels.walked(reads, '/m')
    await reads.close()
    expect(opened).toEqual(Object.keys(levels.tree).sort())
    expect([...levels.asked].sort()).toEqual(opened)
    expect(levels.peak).toBe(width)
  })

  it.each([true, false])(
    'reads ahead in the order the walk opens folders (by name: %s)',
    async (byName) => {
      // A search opens them as their folder lists them, by name or not.
      const tree = folders('/m', 5, 2)
      if (!byName) for (const names of Object.values(tree)) names.reverse()
      const levels = new Levels(tree)
      const reads = new SiblingReads(() => 3, { byName })
      const opened = await levels.walked(reads, '/m')
      await reads.close()
      expect([...levels.asked].sort()).toEqual(Object.keys(tree).sort())
      expect([...opened].sort()).toEqual(Object.keys(tree).sort())
      expect(levels.peak).toBe(3)
      for (const folder of Object.keys(tree)) {
        const below = (order: readonly string[]): string[] =>
          order.filter((at) => at.slice(0, at.lastIndexOf('/')) === folder)
        expect(below(levels.asked)).toEqual(below(opened))
      }
    },
  )

  it('reads ahead only the folders the walk opens', async () => {
    const tree = folders('/m', 3, 2)
    tree['/m']?.push('.git/')
    const levels = new Levels(tree)
    const reads = new SiblingReads(() => 8, {
      maxDepth: 2,
      enters: (virtual) => virtual !== '/m/.git' && virtual !== '/m/b',
    })
    const opened = await levels.walked(reads, '/m', 2, ['.git', 'b'])
    await reads.close()
    expect(opened).toEqual(['/m', '/m/a', '/m/c'])
    expect([...levels.asked].sort()).toEqual(opened)
  })

  it('keeps its window open past folders the walk passes over', async () => {
    // An ignore file closes a folder only once its parent is listed, so the
    // window has listings the walk never takes.
    const tree = folders('/m', 20, 1)
    const skips = Array.from('abdefhijlm')
    for (const name of skips) Object.assign(tree, folders(`/m/${name}`, 20, 1))
    const levels = new Levels(tree)
    const reads = new SiblingReads(() => 2)
    const opened = await levels.walked(reads, '/m', Infinity, skips)
    expect(reads.pending.size).toBeLessThanOrEqual(2 * LISTINGS_HELD + 1)
    await reads.close()
    expect(opened).toEqual(['/m', ...Array.from('cgknopqrst', (name) => `/m/${name}`)])
    expect(new Set(levels.asked).size).toBe(levels.asked.length)
    // Two read ahead, and the one the walk waits for beside them.
    expect(levels.peak).toBeLessThanOrEqual(3)
    expect(levels.open).toBe(0)
  })

  it('lets go of the listings the walk went past', async () => {
    const mount = new Mount()
    const names = Array.from({ length: 40 }, (_, i) => `f${String(i).padStart(2, '0')}`)
    const read: ReadTree = async (path) => {
      await new Promise((resolve) => setImmediate(resolve))
      if (path.virtual === '/m')
        return new Map(names.map((name) => [name, new FileStat({ name, type: DIR })]))
      if (path.virtual === '/m/f01') throw eacces('/m/f01')
      return new Map([['leaf', new FileStat({ name: 'leaf', type: FILE })]])
    }
    const logged: string[] = []
    const stop = onLog('mirage.workspace.planner.walk', 'debug', (message) => logged.push(message))
    const reads = new SiblingReads(() => 4)
    try {
      const [listing] = treeWalk(
        read,
        mount.readdir,
        mount.stat,
        false,
        undefined,
        undefined,
        undefined,
        reads,
      )
      await listing(at('/m'))
      for (const name of ['f00', 'f20', 'f38']) {
        expect(await listing(at(`/m/${name}`))).toEqual([`/m/${name}/leaf`])
        for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
      }
      expect(reads.pending.has('0:/m/f01')).toBe(false)
    } finally {
      await reads.close()
      stop()
    }
    expect(logged.filter((message) => message.includes('went past'))).toHaveLength(1)
  })

  it('counts the listings the walk went past toward what it holds', async () => {
    const levels = new Levels(folders('/m', 20, 1))
    const mount = new Mount()
    const reads = new SiblingReads(() => 2)
    const [listing] = treeWalk(
      levels.readTree,
      mount.readdir,
      mount.stat,
      false,
      undefined,
      undefined,
      undefined,
      reads,
    )
    await listing(at('/m'))
    for (const name of 'afk') {
      await listing(at(`/m/${name}`))
      for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
      expect(reads.pending.size).toBe(2 * LISTINGS_HELD)
    }
    await reads.close()
    expect(levels.open).toBe(0)
  })

  it('holds a few listings of an abandoned walk and ends them', async () => {
    const levels = new Levels(folders('/m', 26, 2))
    const mount = new Mount()
    const reads = new SiblingReads(() => 2)
    const [listing] = treeWalk(
      levels.readTree,
      mount.readdir,
      mount.stat,
      false,
      undefined,
      undefined,
      undefined,
      reads,
    )
    await listing(at('/m'))
    await listing(at('/m/a'))
    for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
    // Those two, and what the walk may hold of the folders after them.
    expect(levels.asked).toHaveLength(2 + 2 * LISTINGS_HELD)
    expect(reads.pending.size).toBe(2 * LISTINGS_HELD)
    await reads.close()
    expect(reads.pending.size).toBe(0)
    expect(levels.open).toBe(0)
  })

  it('reads on into the next operands', async () => {
    const names = Array.from('abcdef', (name) => `/m/${name}`)
    const levels = new Levels(
      Object.assign({}, ...names.map((name) => folders(name, 2, 2))) as Record<string, string[]>,
    )
    const reads = new SiblingReads(() => 4, { operands: names.map(at), maxDepth: 2 })
    for (const root of names) {
      expect(await levels.walked(reads, root, 2)).toEqual([root, `${root}/a`, `${root}/b`])
    }
    await reads.close()
    expect(levels.asked).toHaveLength(18)
    expect(new Set(levels.asked).size).toBe(18)
    expect(levels.peak).toBe(4)
  })

  it.each([
    [['/m', '/m/a']],
    [['/m/a', '/m']],
    [['/m/b', '/m/a', '/m/b']],
    [['/m/c', '/m/a', '/m/b']],
  ])('walks each of the operands %j in full where they overlap', async (roots) => {
    const tree = folders('/m', 3, 2)
    const levels = new Levels(tree)
    const reads = new SiblingReads(() => 4, { operands: roots.map(at) })
    const below = (root: string): string[] =>
      Object.keys(tree)
        .filter((folder) => `${folder}/`.startsWith(`${root}/`))
        .sort()
    for (const root of roots) expect(await levels.walked(reads, root)).toEqual(below(root))
    // A folder two operands hold is listed for each of them, never more.
    expect(reads.pending.size).toBe(0)
    await reads.close()
    expect([...levels.asked].sort()).toEqual(roots.flatMap(below).sort())
  })

  it('walks again after it was closed', async () => {
    const levels = new Levels(folders('/m', 3, 1))
    const reads = new SiblingReads(() => 4)
    for (let i = 0; i < 2; i++) {
      expect(await levels.walked(reads, '/m')).toEqual(['/m', '/m/a', '/m/b', '/m/c'])
      await reads.close()
    }
    expect(levels.asked).toHaveLength(8)
  })

  it('asks for the stats of the operands a window at a time', async () => {
    const asked: string[] = []
    const stat = (path: PathSpec): Promise<FileStat> => {
      asked.push(path.virtual)
      if (path.virtual === '/m/b') return Promise.reject(eacces(path.virtual))
      const type = path.virtual === '/m/c' ? FILE : DIR
      return Promise.resolve(new FileStat({ name: path.virtual.slice(3), type }))
    }
    const paths = Array.from('abcde', (name) => at(`/m/${name}`))
    const [a, b, c, , e] = paths as [PathSpec, PathSpec, PathSpec, PathSpec, PathSpec]
    const reads = new SiblingReads(() => 3)
    const stated = reads.stats(stat, paths)
    expect((await stated(a)).type).toBe(DIR)
    expect(asked).toEqual(['/m/a', '/m/b', '/m/c'])
    await expect(stated(b)).rejects.toMatchObject({ code: 'EACCES' })
    expect((await stated(c)).type).toBe(FILE)
    expect(asked).toHaveLength(3)
    expect((await stated(e)).type).toBe(DIR)
    // One the command passed over is asked for only if it comes back to it.
    expect(asked).toEqual(['/m/a', '/m/b', '/m/c', '/m/e'])
    expect((await stated(a)).type).toBe(DIR)
    expect(asked).toHaveLength(5)
    expect(reads.operands.map((spec) => spec.virtual)).toEqual(['/m/a', '/m/e'])
  })

  it('reads no operand ahead that the walk leaves closed', async () => {
    const stat = (path: PathSpec): Promise<FileStat> =>
      Promise.resolve(new FileStat({ name: path.virtual.slice(3), type: DIR }))
    const paths = Array.from('abc', (name) => at(`/m/${name}`))
    const reads = new SiblingReads(() => 3)
    const stated = reads.stats(stat, paths, (_, row) => row.name !== 'b')
    for (const path of paths) expect((await stated(path)).type).toBe(DIR)
    expect(reads.operands.map((spec) => spec.virtual)).toEqual(['/m/a', '/m/c'])
  })

  const answering =
    (row: FileStat | null) =>
    async (path: PathSpec): Promise<FileStat> => {
      await Promise.resolve()
      if (row === null) throw enoent(path)
      return row
    }
  const FOLDER = new FileStat({ name: 'm', type: DIR })

  it("asks for a lone operand's stat with the walk's first read", async () => {
    const levels = new Levels({ '/m': ['a/', 'f'], '/m/a': ['leaf'] })
    let proceed: () => void = () => undefined
    const asked = new Promise<void>((resolve) => (proceed = resolve))
    const readTree: ReadTree = (...read) => {
      proceed()
      return levels.readTree(...read)
    }
    const stat = async (): Promise<FileStat> => {
      // Only the read below the operand lets its stat go on.
      await asked
      return FOLDER
    }
    const operand = at('/m')
    const first = new FirstRead(readTree, undefined, { whole: false })
    const reads = new SiblingReads(() => 4, { first })
    expect(await reads.stats(stat, [operand])(operand)).toBe(FOLDER)
    expect(levels.asked).toEqual(['/m'])
    expect(await levels.walked(reads, '/m')).toEqual(['/m', '/m/a'])
    expect(levels.asked).toEqual(['/m', '/m/a'])
    await reads.close()
  })

  it('asks for no stat of a line that ended before it', async () => {
    const levels = new Levels({ '/m': ['f'] })
    const ended = new AbortController()
    const keepsStat = (): Promise<boolean> => {
      ended.abort()
      return Promise.resolve(false)
    }
    const stat = vi.fn(() => Promise.reject(new Error('unheard')))
    const operand = at('/m')
    const mounts = { ...limits({ '/': -1 }), keepsStat }
    const first = new FirstRead(levels.readTree, mounts, { whole: false, signal: ended.signal })
    await expect(first.beside(stat, operand)(operand)).rejects.toThrow('aborted')
    expect(stat).not.toHaveBeenCalled()
    expect(levels.asked).toEqual([])
    await first.close()
  })

  it.each([
    [DIR, true, 1],
    [DIR, false, 2],
    [FILE, true, 2],
    [null, true, 2],
  ])(
    'keeps a first read only for a folder the walk opens (%s, opens %s)',
    async (type, opens, asked) => {
      const levels = new Levels({ '/m': ['f'] })
      const row = type === null ? null : new FileStat({ name: 'm', type })
      const operand = at('/m')
      const first = new FirstRead(levels.readTree, undefined, { whole: false })
      const stated = first.beside(answering(row), operand, () => opens)(operand)
      if (row === null) await expect(stated).rejects.toMatchObject({ code: 'ENOENT' })
      else expect(await stated).toBe(row)
      expect(levels.asked).toEqual(['/m'])
      // The walk's read of it, had it opened one that was dropped.
      expect(await first.readTree(operand, undefined, true)).not.toBeNull()
      expect(levels.asked).toHaveLength(asked)
      await first.close()
    },
  )

  it.each([
    // A stat that costs no call tells first.
    [{ ...limits({ '/': -1 }), keepsStat: () => Promise.resolve(true) }, false],
    // So does a mount that may refuse the walk.
    [undefined, true],
    [{ ...limits({ '/': -1 }), answers: () => true }, true],
  ])('reads nothing beside a stat that tells first (%#)', async (mounts, asksMount) => {
    const levels = new Levels({ '/m': ['f'] })
    const operand = at('/m')
    const first = new FirstRead(levels.readTree, mounts, { whole: false, asksMount })
    expect(await first.beside(answering(FOLDER), operand)(operand)).toBe(FOLDER)
    expect(levels.asked).toEqual([])
  })

  // A file has nothing to read below it, and a name with an extension is most
  // likely a file's.
  it.each([
    ['a.txt', []],
    ['../b.tar.gz', []],
    ['a', ['/m']],
    ['a.d/', ['/m']],
    ['a.d/b', ['/m']],
    ['.git', ['/m']],
    ['.', ['/m']],
    ['..', ['/m']],
    ['', ['/m']],
  ])('lets a word with an extension wait for its stat (%j)', async (rawPath, asked) => {
    const levels = new Levels({ '/m': ['f'] })
    const operand = new PathSpec({ virtual: '/m', directory: '/m', vfsPath: 'm', rawPath })
    const first = new FirstRead(levels.readTree, undefined, { whole: false })
    expect(await first.beside(answering(FOLDER), operand)(operand)).toBe(FOLDER)
    expect(levels.asked).toEqual(asked)
    // A folder after all is read as the walk opens it, and once.
    expect(await first.readTree(operand, undefined, true)).not.toBeNull()
    expect(levels.asked).toEqual(['/m'])
    await first.close()
  })

  it.each<
    [
      MountView,
      ConstructorParameters<typeof FirstRead>[2],
      [limit?: number | undefined, level?: boolean, remainingDepth?: number],
    ]
  >([
    [limits({ '/': -1 }), { whole: true }, []],
    [limits({ '/': -1 }), { whole: true, limit: -1 }, [-1]],
    // A walk that counts nothing is not held to the mount's limit.
    [limits({ '/': 9 }), { whole: true }, []],
    [limits({ '/': 9 }), { whole: false, depth: 3, budgeted: true }, [10, true, 3]],
    [
      { ...limits({ '/': -1 }), answers: () => false },
      { whole: false, depth: 1, asksMount: true },
      [undefined, true],
    ],
  ])('answers the call the walk makes with its first read (%#)', async (mounts, options, call) => {
    const calls: unknown[][] = []
    const readTree: ReadTree = (_path, ...rest) => {
      calls.push(rest)
      return Promise.resolve(new Map())
    }
    const operand = at('/m')
    const first = new FirstRead(readTree, mounts, options)
    await first.beside(answering(FOLDER), operand)(operand)
    expect(calls).toHaveLength(1)
    // Another call is the mount's to answer, and so is a second one.
    await first.readTree(operand, 1)
    await first.readTree(operand, ...call)
    expect(calls).toHaveLength(2)
    await first.readTree(operand, ...call)
    expect(calls).toHaveLength(3)
  })

  it.each([true, false])(
    "fails the walk's read as its first read fails (opens %s)",
    async (opens) => {
      const operand = at('/m')
      const refused = eacces(operand)
      const first = new FirstRead(() => Promise.reject(refused), undefined, { whole: true })
      await first.beside(answering(FOLDER), operand, () => opens)(operand)
      if (opens) await expect(first.readTree(operand)).rejects.toBe(refused)
      await first.close()
    },
  )

  /** Operands read whole, each answering `size` entries. */
  class Subtrees {
    readonly asked: [string, number | undefined][] = []
    rounds = 0
    private landing: Promise<void> | undefined
    constructor(private readonly size: number) {}
    readTree: ReadTree = async (path, limit, level = false) => {
      expect(level).toBe(false)
      this.asked.push([path.virtual, limit])
      if (this.landing === undefined) {
        this.rounds += 1
        this.landing = this.land()
      }
      await this.landing
      if (limit !== undefined && this.size > limit) return null
      return new Map(
        Array.from({ length: this.size }, (_, i) => {
          const name = `f${String(i).padStart(5, '0')}`
          return [name, new FileStat({ name, type: FILE })]
        }),
      )
    }
    // A round takes every read asked for before the loop has no more.
    private async land(): Promise<void> {
      for (let turn = 0; turn < 5; turn++)
        await new Promise<void>((resolve) => setImmediate(resolve))
      this.landing = undefined
    }
    /** How many entries each operand lists, walked in turn. */
    async listed(names: readonly string[], limit?: number): Promise<number[]> {
      const mount = new Mount()
      const reads = new SiblingReads(() => 8, { operands: names.map(at), whole: true })
      const [listing] = treeWalk(
        this.readTree,
        mount.readdir,
        mount.stat,
        true,
        undefined,
        undefined,
        undefined,
        reads,
      )
      const sizes: number[] = []
      for (const name of names) {
        const spec = at(name)
        sizes.push((await listing(spec, undefined, limit)).length)
      }
      await reads.close()
      return sizes
    }
  }

  it('reads whole operands ahead once one answers', async () => {
    const names = Array.from('abcdefghij', (name) => `/m/${name}`)
    const subtrees = new Subtrees(3)
    expect(await subtrees.listed(names)).toEqual(names.map(() => 3))
    expect(subtrees.asked.map(([name]) => name).sort()).toEqual(names)
    expect(subtrees.rounds).toBe(3)
  })

  it('ends the reading ahead at a large operand', async () => {
    const names = Array.from('abcdef', (name) => `/m/${name}`)
    const subtrees = new Subtrees(WALK_ROWS + 1)
    expect(await subtrees.listed(names)).toEqual(names.map(() => WALK_ROWS + 1))
    // Only the second was read ahead, and then again without the bound.
    expect(subtrees.asked).toEqual([
      ['/m/b', WALK_ROWS],
      ['/m/a', undefined],
      ...names.slice(1).map((name) => [name, undefined]),
    ])
  })

  it.each([
    [5, 5],
    [WALK_ROWS + 9, WALK_ROWS],
    [undefined, WALK_ROWS],
  ])('reads an operand ahead no further than a walk of %s reads', async (limit, asked) => {
    const names = ['/m/a', '/m/b', '/m/c']
    const subtrees = new Subtrees(3)
    expect(await subtrees.listed(names, limit)).toEqual([3, 3, 3])
    expect(new Map(subtrees.asked)).toEqual(
      new Map([
        ['/m/a', limit],
        ['/m/b', asked],
        ['/m/c', asked],
      ]),
    )
  })
})

it('says a mount lists locally only where its own store answers', () => {
  const view = limits({ '/': -1 })
  const local = { ...view, local: (path: string) => path.startsWith('/disk') }
  for (const [mounts, disk] of [
    [undefined, false],
    [view, false],
    [local, true],
  ] as const) {
    expect(listsLocally(mounts, at('/disk/a'))).toBe(disk)
    expect(listsLocally(mounts, at('/s3/a'))).toBe(false)
  }
})
