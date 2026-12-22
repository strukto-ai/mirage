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
import { currentCaller, bindCaller } from '../../context/session_context.ts'
import { RAMFileCacheStore } from '../../cache/file/ram.ts'
import { CacheManager } from '../../cache/manager.ts'
import { FileStat, FileType, PathSpec } from '../../types.ts'
import {
  folderTest,
  modifiedTs,
  RUN_ROWS,
  TreeCursor,
  walkFind,
  type WalkFindDeps,
} from './find.ts'
import type { FindArgs, PredNode } from './types.ts'
import { eacces, isEnoent } from '../../errors/fs.ts'
import { CommandTimeoutError } from '../../errors/types.ts'
import { parseFindExpression } from '../../rs/find.ts'
import { collected } from '../../test-utils.ts'
import { stripSlash } from '../../utils/slash.ts'

const walk = async (
  path: PathSpec,
  deps: WalkFindDeps,
  options: Partial<FindArgs> = {},
): Promise<string[]> =>
  (await collected(walkFind(path, deps, { tree: { op: 'true' }, ...options }))).flat()

function enoent(p: string): Error {
  const e = new Error(`ENOENT: ${p}`) as Error & { code: string }
  e.code = 'ENOENT'
  return e
}

function makeDeps(
  tree: Record<string, string[]>,
  stats: Record<string, { size?: number; modified?: string }> = {},
): WalkFindDeps {
  return {
    readdir: (spec) => {
      const children = tree[spec.virtual]
      if (children === undefined) return Promise.reject(enoent(spec.virtual))
      return Promise.resolve(children)
    },
    stat: (spec) => {
      const entry = stats[spec.virtual]
      if (entry === undefined) return Promise.reject(enoent(spec.virtual))
      const name = spec.virtual.split('/').pop() ?? ''
      return Promise.resolve(
        new FileStat({
          name,
          size: entry.size ?? null,
          modified: entry.modified ?? null,
          type: entry.size === undefined ? FileType.DIRECTORY : FileType.FILE,
        }),
      )
    },
  }
}

const ROOT = new PathSpec({ vfsPath: '', virtual: '/', directory: '/' })

describe('walkFind', () => {
  it('distinguishes paths, basenames and sizes across sibling directories', async () => {
    const owned = '/owned/report.json'
    const shared = '/shared/report.json'
    const readme = '/shared/README.txt'
    const deps = makeDeps(
      { '/': ['/owned', '/shared'], '/owned': [owned], '/shared': [shared, readme] },
      {
        '/owned': {},
        '/shared': {},
        [owned]: { size: 2048 },
        [shared]: { size: 1 },
        [readme]: { size: 256 },
      },
    )
    expect(
      await walk(ROOT, deps, { tree: { op: 'name', pattern: '*.json', icase: false } }),
    ).toEqual([owned, shared])
    expect(await walk(ROOT, deps, { tree: { op: 'path', pattern: '/owned/*' } })).toEqual([owned])
    expect(await walk(ROOT, deps, { minSize: 101, maxSize: 1023 })).toEqual([readme])
  })

  // A reader gets what the walk found before it lists a directory, which can
  // take a while, and before it hears of a failure.
  it('ends a run before a listing and at a failure', async () => {
    const denied = Object.assign(new Error('denied'), { code: 'EACCES' })
    const tree = makeDeps(
      { '/': ['/a', '/b/', '/c'] },
      { '/': {}, '/a': { size: 1 }, '/c': { size: 1 } },
    )
    const unreadable: string[] = []
    const deps: WalkFindDeps = {
      ...tree,
      readdir: (path) => (path.virtual === '/' ? tree.readdir(path) : Promise.reject(denied)),
      unreadable,
    }
    const seen: [string[], number][] = []
    for await (const run of walkFind(ROOT, deps)) seen.push([run, unreadable.length])
    expect(seen).toEqual([
      [['/'], 0],
      [['/a', '/b'], 0],
      [[], 1],
      [['/c'], 1],
    ])
  })

  it.each([
    [
      false,
      [
        [['/b/a'], ['/', '/b']],
        [['/b/c'], ['/', '/b', '/b/c']],
      ],
    ],
    [
      true,
      [
        [['/b/a'], ['/', '/b']],
        [
          ['/b/c', '/b/d'],
          ['/', '/b', '/b/c'],
        ],
      ],
    ],
  ])('ends a run before -empty lists a directory, with -depth %s', async (depthFirst, expected) => {
    const tree = makeDeps(
      { '/': ['/b/'], '/b': ['/b/a', '/b/c/', '/b/d'], '/b/c': [] },
      { '/': {}, '/b/a': { size: 0 }, '/b/d': { size: 0 } },
    )
    const listed: string[] = []
    const readdir: WalkFindDeps['readdir'] = (path) => {
      listed.push(path.virtual)
      return tree.readdir(path)
    }
    const seen: [string[], string[]][] = []
    for await (const run of walkFind(
      ROOT,
      { ...tree, readdir },
      { tree: { op: 'empty' }, depthFirst },
    ))
      seen.push([run, [...listed]])
    expect(seen.slice(0, expected.length)).toEqual(expected)
  })

  it('holds at most RUN_ROWS in a run', async () => {
    const names = Array.from(
      { length: RUN_ROWS * 2 + 1 },
      (_, i) => `/${String(i).padStart(4, '0')}`,
    )
    const stats = Object.fromEntries(names.map((name) => [name, { size: 1 }]))
    const runs = await collected(
      walkFind(ROOT, makeDeps({ '/': names }, { '/': {}, ...stats }), {
        tree: { op: 'type', kind: 'f' },
      }),
    )
    expect(runs.map((run) => run.length)).toEqual([RUN_ROWS, RUN_ROWS, 1])
    expect(runs.flat()).toEqual(names)
  })

  it('hands over the rows found before a failure first', async () => {
    const deps = makeDeps({ '/': ['/a', '/b'] }, { '/': {}, '/a': { size: 1 } })
    const stat = (spec: PathSpec) =>
      spec.virtual === '/b' ? Promise.reject(new Error('rate limited')) : deps.stat(spec)
    const rows: string[] = []
    await expect(async () => {
      for await (const run of walkFind(ROOT, { ...deps, stat })) rows.push(...run)
    }).rejects.toThrow('rate limited')
    expect(rows).toEqual(['/', '/a'])
  })

  it.each([FileType.DIRECTORY, FileType.SYMLINK])(
    'does not read cached bytes for a %s',
    async (type) => {
      const cache = new RAMFileCacheStore()
      const sizes = vi.spyOn(cache, 'sizes')
      const manager = new CacheManager(cache, null, '', true)
      const stats = new Map([
        ['/', new FileStat({ name: '', type: FileType.DIRECTORY, size: 0 })],
        ['/entry', new FileStat({ name: 'entry', type })],
      ])
      const deps: WalkFindDeps = {
        readdir: (path) => Promise.resolve(path.virtual === '/' ? ['/entry'] : []),
        stat: (path) => {
          const row = stats.get(path.virtual)
          return row === undefined ? Promise.reject(enoent(path.virtual)) : Promise.resolve(row)
        },
      }
      const result = await bindCaller({ ...currentCaller(), cache: { manager } }, () =>
        walk(ROOT, deps),
      )
      expect(result).toEqual(['/', '/entry'])
      expect(sizes.mock.calls).toEqual([])
    },
  )

  it('backfills an unknown file size from cached bytes', async () => {
    const cache = new RAMFileCacheStore()
    await cache.set('/entry', new TextEncoder().encode('cached'))
    const sizes = vi.spyOn(cache, 'sizes')
    const manager = new CacheManager(cache, null, '', true)
    const stats = new Map([
      ['/', new FileStat({ name: '', type: FileType.DIRECTORY, size: 0 })],
      ['/entry', new FileStat({ name: 'entry', type: FileType.FILE })],
    ])
    const deps: WalkFindDeps = {
      readdir: (path) => Promise.resolve(path.virtual === '/' ? ['/entry'] : []),
      stat: (path) => {
        const row = stats.get(path.virtual)
        return row === undefined ? Promise.reject(enoent(path.virtual)) : Promise.resolve(row)
      },
    }
    const result = await bindCaller({ ...currentCaller(), cache: { manager } }, () =>
      walk(ROOT, deps, { minSize: 6, maxSize: 6 }),
    )
    expect(result).toEqual(['/entry'])
    expect(sizes.mock.calls.length).toBeGreaterThan(0)
  })

  it('does not classify an unknown-size file as empty', async () => {
    const deps: WalkFindDeps = {
      readdir: () => Promise.resolve([]),
      stat: () =>
        Promise.resolve(new FileStat({ name: 'records.jsonl', type: FileType.FILE, size: null })),
    }
    expect(
      await walk(PathSpec.fromStrPath('/records.jsonl'), deps, { tree: { op: 'empty' } }),
    ).toEqual([])
  })

  it('walks recursively and sorts by codepoint', async () => {
    const deps = makeDeps(
      {
        '/': ['/docs/', '/Zeta.txt', '/alpha.txt'],
        '/docs': ['/docs/a.md'],
      },
      { '/Zeta.txt': { size: 1 }, '/alpha.txt': { size: 1 }, '/docs/a.md': { size: 1 } },
    )
    const out = await walk(ROOT, deps)
    expect(out).toEqual(['/Zeta.txt', '/alpha.txt', '/docs', '/docs/a.md'])
  })

  it('classifies slash-less entries via the stat fallback', async () => {
    const deps = makeDeps(
      { '/': ['/dir', '/file.txt'], '/dir': [] },
      { '/dir': {}, '/file.txt': { size: 1 } },
    )
    expect(await walk(ROOT, deps, { tree: { op: 'type', kind: 'd' } })).toEqual(['/dir'])
    expect(await walk(ROOT, deps, { tree: { op: 'type', kind: 'f' } })).toEqual(['/file.txt'])
  })

  it('treats entries whose stat fails as files', async () => {
    const deps = makeDeps({ '/': ['/phantom'] })
    expect(await walk(ROOT, deps, { tree: { op: 'type', kind: 'f' } })).toEqual(['/phantom'])
  })

  it('swallows ENOENT from readdir but propagates other errors', async () => {
    const missing = makeDeps({ '/': ['/gone/'] })
    expect(await walk(ROOT, missing, {})).toEqual(['/gone'])
    const limited: WalkFindDeps = {
      ...makeDeps({}),
      readdir: (spec) =>
        spec.virtual === '/'
          ? Promise.resolve(['/bad/'])
          : Promise.reject(new Error('rate limited')),
    }
    await expect(walk(ROOT, limited)).rejects.toThrow('rate limited')
  })

  it('emits only the start path for maxDepth 0 per the GNU depth convention', async () => {
    let readdirCalls = 0
    const base = makeDeps({ '/': ['/a.txt'] }, { '/': {}, '/a.txt': { size: 1 } })
    const deps: WalkFindDeps = {
      ...base,
      readdir: (spec) => {
        readdirCalls += 1
        return base.readdir(spec)
      },
    }
    expect(await walk(ROOT, deps, { maxDepth: 0 })).toEqual(['/'])
    expect(readdirCalls).toBe(0)
  })

  it('a time test before -prune gates it, one after does not', async () => {
    const now = { modified: '2026-01-01T00:00:00Z' }
    const deps = makeDeps(
      { '/': ['/old/', '/new/'], '/old': ['/old/f.txt'], '/new': ['/new/g.txt'] },
      {
        '/': now,
        '/old': { modified: '2000-01-01T00:00:00Z' },
        '/new': now,
        '/old/f.txt': { size: 1, ...now },
        '/new/g.txt': { size: 1, ...now },
      },
    )
    const gated = parseFindExpression(['-mindepth', '1', '-newermt', '2010-01-01', '-prune'])
    expect(
      await walk(ROOT, deps, { tree: gated.tree, minDepth: 1, mtimeMin: gated.mtimeMin }),
    ).toEqual(['/new', '/old/f.txt'])
    const firm = parseFindExpression(['-mindepth', '1', '-prune', '-newermt', '2010-01-01'])
    expect(
      await walk(ROOT, deps, { tree: firm.tree, minDepth: 1, mtimeMin: firm.mtimeMin }),
    ).toEqual(['/new'])
  })

  it('emits the start path at depth 0 when it exists', async () => {
    const deps = makeDeps({ '/': ['/a.txt'] }, { '/': {}, '/a.txt': { size: 1 } })
    expect(await walk(ROOT, deps)).toEqual(['/', '/a.txt'])
    expect(await walk(ROOT, deps, { tree: { op: 'type', kind: 'd' } })).toEqual(['/'])
    expect(await walk(ROOT, deps, { minDepth: 1 })).toEqual(['/a.txt'])
  })

  it('matches the start path basename against -name', async () => {
    const deps = makeDeps(
      { '/mnt/x': ['/mnt/x/a.txt'] },
      { '/mnt/x': {}, '/mnt/x/a.txt': { size: 1 } },
    )
    const root = new PathSpec({ virtual: '/mnt/x', directory: '/mnt/x', vfsPath: 'mnt/x' })
    expect(await walk(root, deps, { tree: { op: 'name', pattern: 'x', icase: false } })).toEqual([
      '/mnt/x',
    ])
  })

  it('matches empty files and dirs for -empty', async () => {
    const deps = makeDeps(
      {
        '/': ['/empty-dir', '/empty.txt', '/full-dir', '/full.txt'],
        '/empty-dir': [],
        '/full-dir': ['/full-dir/a.txt'],
      },
      {
        '/': {},
        '/empty.txt': { size: 0 },
        '/full.txt': { size: 1 },
        '/empty-dir': {},
        '/full-dir': {},
        '/full-dir/a.txt': { size: 1 },
      },
    )
    expect(await walk(ROOT, deps, { tree: { op: 'empty' } })).toEqual(['/empty-dir', '/empty.txt'])
  })

  it('returns virtual paths under a mounted start point', async () => {
    const deps = makeDeps({ '/mnt/x': ['/mnt/x/a.txt'] }, { '/mnt/x/a.txt': { size: 1 } })
    const root = new PathSpec({ virtual: '/mnt/x', directory: '/mnt/x', vfsPath: 'mnt/x' })
    expect(await walk(root, deps)).toEqual(['/mnt/x/a.txt'])
  })

  it('filters mtime using naive timestamps as UTC', async () => {
    const deps = makeDeps(
      { '/': ['/naive.txt'] },
      { '/naive.txt': { size: 1, modified: '2026-01-05T00:00:00' } },
    )
    const out = await walk(ROOT, deps, {
      mtimeMin: Date.parse('2026-01-04T23:30:00Z') / 1000,
      mtimeMax: Date.parse('2026-01-05T00:30:00Z') / 1000,
    })
    expect(out).toEqual(['/naive.txt'])
  })

  it('keeps a child whose readdir raises ENOENT but stops descending', async () => {
    const deps = makeDeps({ '/': ['/ghost/'] })
    expect(await walk(ROOT, deps)).toEqual(['/ghost'])
  })

  it('propagates non-ENOENT stat errors from the dir-classification fallback', async () => {
    const base = makeDeps({ '/': ['/mystery'] })
    const deps: WalkFindDeps = { ...base, stat: () => Promise.reject(new Error('rate limited')) }
    await expect(walk(ROOT, deps, { tree: { op: 'type', kind: 'f' } })).rejects.toThrow(
      'rate limited',
    )
  })

  it('propagates non-ENOENT stat errors during size filtering', async () => {
    const base = makeDeps({ '/': ['/a.json'] })
    const deps: WalkFindDeps = {
      ...base,
      stat: () => Promise.reject(new Error('rate limited')),
    }
    await expect(walk(ROOT, deps, { minSize: 1 })).rejects.toThrow('rate limited')
  })

  it('drops entries whose stat raises ENOENT during size filtering', async () => {
    const deps = makeDeps({ '/': ['/a.json'] })
    expect(await walk(ROOT, deps, { minSize: 1 })).toEqual([])
  })

  const FLAKY_TREE = { '/': ['/a.json', '/b.json', '/c.json'] }
  const FLAKY_STATS = {
    '/': {},
    '/a.json': { size: 1 },
    '/b.json': { size: 1 },
    '/c.json': { size: 1 },
  }

  // One entry's stat fails the way a dropped request does; every other
  // entry answers.
  function flaky(err: Error, calls: string[] = []): WalkFindDeps {
    const base = makeDeps(FLAKY_TREE, FLAKY_STATS)
    return {
      ...base,
      stat: (spec) => {
        calls.push(spec.virtual)
        return spec.virtual === '/b.json' ? Promise.reject(err) : base.stat(spec)
      },
    }
  }

  it('records an entry whose stat fails and keeps it as a leaf when the caller collects', async () => {
    const err = new Error('socket hang up')
    const unstatted = new Map<string, unknown>()
    const deps = { ...flaky(err), unstatted }
    expect(await walk(ROOT, deps, { tree: { op: 'type', kind: 'f' } })).toEqual([
      '/a.json',
      '/b.json',
      '/c.json',
    ])
    expect([...unstatted]).toEqual([['/b.json', err]])
  })

  it('fails a test only the stat answers without asking again', async () => {
    const calls: string[] = []
    const unstatted = new Map<string, unknown>()
    const deps = { ...flaky(new Error('socket hang up'), calls), unstatted }
    expect(await walk(ROOT, deps, { minSize: 1 })).toEqual(['/', '/a.json', '/c.json'])
    expect(calls.filter((p) => p === '/b.json')).toHaveLength(1)
  })

  it('keeps an unstatted entry another -o arm matches', async () => {
    const err = new Error('socket hang up')
    const unstatted = new Map<string, unknown>()
    const deps = { ...flaky(err), unstatted }
    const tree: PredNode = {
      op: 'or',
      kids: [
        { op: 'name', pattern: 'b.json', icase: false },
        { op: 'mtime', lo: null, hi: 0 },
      ],
    }
    expect(await walk(ROOT, deps, { tree })).toEqual(['/b.json'])
    expect([...unstatted]).toEqual([['/b.json', err]])
  })

  it('propagates an entry failure the caller does not collect', async () => {
    await expect(walk(ROOT, flaky(new Error('socket hang up')))).rejects.toThrow('socket hang up')
  })

  it('propagates a timeout even when the caller collects', async () => {
    const deps = { ...flaky(new CommandTimeoutError('stat', 5)), unstatted: new Map() }
    await expect(walk(ROOT, deps)).rejects.toThrow('timed out')
  })
})

describe('modifiedTs', () => {
  it('returns null for empty or unparseable values', () => {
    expect(modifiedTs(null)).toBeNull()
    expect(modifiedTs('')).toBeNull()
    expect(modifiedTs('not-a-date')).toBeNull()
  })

  it('treats naive datetimes and bare dates as UTC', () => {
    expect(modifiedTs('2026-01-05T06:00:00')).toBe(Date.parse('2026-01-05T06:00:00Z') / 1000)
    expect(modifiedTs('2026-01-05')).toBe(Date.parse('2026-01-05T00:00:00Z') / 1000)
  })

  it('preserves explicit timezone offsets', () => {
    expect(modifiedTs('2026-01-05T00:00:00Z')).toBe(Date.parse('2026-01-05T00:00:00Z') / 1000)
    expect(modifiedTs('2026-01-05T02:00:00+02:00')).toBe(Date.parse('2026-01-05T00:00:00Z') / 1000)
    expect(modifiedTs('2026-01-05T02:00:00+0200')).toBe(Date.parse('2026-01-05T00:00:00Z') / 1000)
  })
})

describe('isEnoent', () => {
  it('matches only ENOENT-coded errors', () => {
    expect(isEnoent(enoent('/x'))).toBe(true)
    expect(isEnoent(new Error('ENOENT: /x'))).toBe(false)
    expect(isEnoent('ENOENT')).toBe(false)
    expect(isEnoent(null)).toBe(false)
  })
})

function streamed(
  pulled: number[],
  ...batches: [string, FileStat][][]
): AsyncIterable<[string, FileStat][]> {
  return (async function* () {
    for (const [n, batch] of batches.entries()) {
      pulled.push(n)
      yield await Promise.resolve(batch)
    }
  })()
}

const dir = (name: string): FileStat => new FileStat({ name, type: FileType.DIRECTORY })
const file = (name: string, size = 1): FileStat => new FileStat({ name, type: FileType.FILE, size })
const unwalked: Pick<WalkFindDeps, 'readdir' | 'stat'> = {
  readdir: (spec) => Promise.reject(new Error(`listed ${spec.virtual}`)),
  stat: (spec) => Promise.reject(new Error(`statted ${spec.virtual}`)),
}

describe('walkFind over a streamed read', () => {
  it('resumes a bounded stream after a parent listing', async () => {
    const cursor = new TreeCursor(
      '/r/',
      streamed(
        [],
        [
          ['a', dir('a')],
          ['a/x', file('x')],
        ],
        [
          ['a/y', file('y')],
          ['a.txt', file('a.txt')],
        ],
        [
          ['b', dir('b')],
          ['b/z', file('z')],
        ],
        [['', dir('r')]],
      ),
    )
    const names = ['/r/a/', '/r/a.txt', '/r/b/']
    const fallback = vi.fn<WalkFindDeps['readdir']>().mockResolvedValue(names)
    const read = cursor.levels(fallback, 1)
    const root = PathSpec.fromStrPath('/r')
    expect(await read(root, false, 10)).toEqual(names)
    expect(await read(PathSpec.fromStrPath('/r/a'), false, 7)).toEqual(['/r/a/x', '/r/a/y'])
    expect(await read(PathSpec.fromStrPath('/r/b'), false, 5)).toEqual(['/r/b/z'])
    expect(fallback).toHaveBeenCalledExactlyOnceWith(root, false, 10)
    expect(await cursor.stat(unwalked.stat)(PathSpec.fromStrPath('/r/a/y'))).toEqual(file('y'))
    await cursor.close()
  })

  it('charges no lookahead for a consumed batch', async () => {
    const cursor = new TreeCursor(
      '/r',
      streamed(
        [],
        [
          ['a', dir('a')],
          ['a/x', file('x')],
          ['b', file('b')],
          ['c', file('c')],
        ],
        [['d', file('d')]],
      ),
    )
    const read = cursor.levels(unwalked.readdir, 4)
    expect(await read(PathSpec.fromStrPath('/r'), false)).toEqual(['/r/a/', '/r/b', '/r/c', '/r/d'])
    expect(await read(PathSpec.fromStrPath('/r/a'), false)).toEqual(['/r/a/x'])
    await cursor.close()
  })

  it('leaves the stream of a wide folder to the folders after it', async () => {
    // No batch ends where the lookahead does, and `a` alone overfills it.
    const names = Array.from({ length: 10 }, (_, i) => `a/${String(i)}`)
    const rows: [string, FileStat][] = [
      ['a', dir('a')],
      ...names.map((name): [string, FileStat] => [name, file(name.slice(2))]),
      ['b', dir('b')],
      ['b/x', file('x')],
      ['c', file('c')],
    ]
    const cursor = new TreeCursor(
      '/r',
      (async function* (): AsyncGenerator<[string, FileStat][]> {
        for (let i = 0; i < rows.length; i += 3) yield await Promise.resolve(rows.slice(i, i + 3))
      })(),
    )
    const listed = ['/r/a/', '/r/b/', '/r/c']
    const fallback = vi.fn<WalkFindDeps['readdir']>().mockResolvedValue(listed)
    const read = cursor.levels(fallback, 4)
    expect(await read(PathSpec.fromStrPath('/r'), false)).toEqual(listed)
    expect(await read(PathSpec.fromStrPath('/r/a'), false)).toEqual(
      names.map((name) => `/r/${name}`),
    )
    expect(await read(PathSpec.fromStrPath('/r/b'), false)).toEqual(['/r/b/x'])
    expect(fallback).toHaveBeenCalledTimes(1)
    await cursor.close()
  })

  it('discards partial levels after a failed stream', async () => {
    const cursor = new TreeCursor(
      '/r',
      (async function* () {
        yield await Promise.resolve<[string, FileStat][]>([
          ['a', dir('a')],
          ['a/stale', file('stale')],
        ])
        throw eacces(PathSpec.fromStrPath('/r'))
      })(),
    )
    const fallback = vi
      .fn<WalkFindDeps['readdir']>()
      .mockResolvedValueOnce(['/r/a/'])
      .mockResolvedValueOnce(['/r/a/current'])
    const read = cursor.levels(fallback, 8)
    expect(await read(PathSpec.fromStrPath('/r'))).toEqual(['/r/a/'])
    expect(await read(PathSpec.fromStrPath('/r/a'))).toEqual(['/r/a/current'])
    expect(fallback).toHaveBeenCalledTimes(2)
    await cursor.close()
  })

  it('takes each directory from the read', async () => {
    const cursor = new TreeCursor(
      '/r/',
      streamed(
        [],
        [
          ['a', dir('a')],
          ['a/x.txt', file('x.txt')],
        ],
        [
          ['a/y', dir('y')],
          ['b.txt', file('b.txt', 2)],
        ],
        [['', dir('r')]],
      ),
    )
    const rows = await walk(PathSpec.fromStrPath('/r'), {
      readdir: unwalked.readdir,
      stat: cursor.stat(unwalked.stat),
      root: dir('r'),
      walked: (directory) => cursor.children(directory),
    })
    expect(rows).toEqual(['/r', '/r/a', '/r/a/x.txt', '/r/a/y', '/r/b.txt'])
  })

  // Twin of test_a_streamed_walk_that_fails_lists_the_rest: a streamed read
  // that fails as a listing would hands the walk over to the listing, the
  // names it handed on kept and not listed again.
  it('lists the rest once the streamed read fails', async () => {
    const cursor = new TreeCursor(
      '/r/',
      (async function* () {
        yield await Promise.resolve<[string, FileStat][]>([
          ['a', dir('a')],
          ['a/x.txt', file('x.txt')],
        ])
        throw eacces(PathSpec.fromStrPath('/r'))
      })(),
    )
    const listing = new Map<string, string[]>([
      ['/r', ['/r/a/', '/r/b.txt']],
      ['/r/a', ['/r/a/x.txt', '/r/a/y/']],
      ['/r/a/y', []],
    ])
    const rows = await walk(PathSpec.fromStrPath('/r'), {
      readdir: (spec) => Promise.resolve(listing.get(spec.virtual.replace(/\/$/, '')) ?? []),
      stat: cursor.stat((spec) => {
        const name = spec.virtual.slice(spec.virtual.lastIndexOf('/') + 1)
        return Promise.resolve(name.endsWith('.txt') ? file(name) : dir(name))
      }),
      root: dir('r'),
      walked: (directory) => cursor.children(directory),
    })
    expect(rows).toEqual(['/r', '/r/a', '/r/a/x.txt', '/r/a/y', '/r/b.txt'])
  })

  it('passes over a directory it does not enter', async () => {
    const cursor = new TreeCursor(
      '/r',
      streamed(
        [],
        [
          ['a', dir('a')],
          ['a/x.txt', file('x.txt')],
        ],
        [
          ['a/y/z.txt', file('z.txt')],
          ['b.txt', file('b.txt')],
        ],
      ),
    )
    const rows = await walk(PathSpec.fromStrPath('/r'), {
      readdir: unwalked.readdir,
      stat: cursor.stat(unwalked.stat),
      root: dir('r'),
      enters: (virtual) => virtual !== '/r/a',
      walked: (directory) => cursor.children(directory),
    })
    expect(rows).toEqual(['/r', '/r/a', '/r/b.txt'])
  })

  it('reads no further than its reader', async () => {
    const pulled: number[] = []
    const cursor = new TreeCursor(
      '/r',
      streamed(pulled, [['a', dir('a')]], [['a/x.txt', file('x.txt')]], [['b', dir('b')]]),
    )
    const runs = walkFind(PathSpec.fromStrPath('/r'), {
      readdir: unwalked.readdir,
      stat: cursor.stat(unwalked.stat),
      root: dir('r'),
      walked: (directory) => cursor.children(directory),
    })
    try {
      expect((await runs.next()).value).toEqual(['/r'])
      expect((await runs.next()).value).toEqual(['/r/a'])
    } finally {
      await runs.return(undefined)
      await cursor.close()
    }
    expect(pulled).toEqual([0])
  })

  // Rows answered from storage come back at once and print nothing while the
  // walk passes them over, so the cursor itself checks the command's signal.
  // Twin of test_a_streamed_walk_lets_other_work_in_while_it_passes_rows_over.
  it('stops passing rows over once the command is aborted', async () => {
    const stop = new AbortController()
    const passed: [string, FileStat][] = Array.from({ length: 64 }, (_, n) => [
      `a/f${String(n)}`,
      file(`f${String(n)}`),
    ])
    const cursor = new TreeCursor(
      '/r',
      streamed([], [['a', dir('a')], ...passed, ['b.txt', file('b.txt')]]),
      stop.signal,
    )
    const rows = walk(PathSpec.fromStrPath('/r'), {
      readdir: unwalked.readdir,
      stat: cursor.stat(unwalked.stat),
      root: dir('r'),
      enters: (virtual) => virtual !== '/r/a',
      walked: (directory) => cursor.children(directory),
    })
    stop.abort()
    await expect(rows).rejects.toThrow()
  })
})

it.each<[string, string[] | null]>([
  ['-name node_modules -prune -o -print', ['/m/a', '/m/a/b']],
  ['-path /m/a/b -prune -o -print', ['/m/a', '/m/node_modules']],
  ['-maxdepth 3 -name b -prune', ['/m/a', '/m/node_modules']],
  ['-type f -name a', ['/m/a', '/m/a/b', '/m/node_modules']],
  ['-empty -prune -o -print', null],
  ['-regex .*/a -prune -o -print', null],
])('opens the folders no prune of %s holds for', (expression, opened) => {
  const { tree } = parseFindExpression(expression.split(' '))
  const opens = folderTest([PathSpec.fromStrPath('/m')], { tree })
  const found =
    opens === null
      ? null
      : ['/m/a', '/m/a/b', '/m/node_modules'].filter((folder) =>
          opens(
            folder,
            new FileStat({
              name: folder.slice(folder.lastIndexOf('/') + 1),
              type: FileType.DIRECTORY,
            }),
          ),
        )
  expect(found).toEqual(opened)
})

it.each<[string[], string, string[]]>([
  // Each start point prints a folder under the name it was typed with.
  [['/m/d', './d'], '-path /m/d/b -prune', ['/m/d', '/m/d/a']],
  [['./d', '/m/d'], '-path /m/d/b -prune', ['/m/d', '/m/d/a']],
  [['/m', './d'], '-path ./d/b -prune', ['/m/d', '/m/d/a']],
  // A start point is judged at depth 0, like any folder below it.
  [['/m/d', '/m/d/b/'], '-name b -prune', ['/m/d', '/m/d/a']],
  [['/m/d'], '-mindepth 1 -name d -prune', ['/m/d', '/m/d/a', '/m/d/b']],
  [['/m/d'], '-mindepth 2 -name b -prune', ['/m/d', '/m/d/a', '/m/d/b']],
  [['/'], '-path /m/d -prune', ['/m/d/a', '/m/d/b']],
])('opens a folder of %j under %s only where every walk does', (typed, expression, opened) => {
  const { tree, minDepth } = parseFindExpression(expression.split(' '))
  const searches = typed.map((name) => {
    const virtual = name.replace('./', '/m/')
    return new PathSpec({
      virtual,
      directory: virtual,
      vfsPath: stripSlash(virtual),
      rawPath: name,
    })
  })
  const opens = folderTest(searches, { tree, minDepth })
  const found = ['/m/d', '/m/d/a', '/m/d/b'].filter((folder) =>
    opens?.(
      folder,
      new FileStat({ name: folder.slice(folder.lastIndexOf('/') + 1), type: FileType.DIRECTORY }),
    ),
  )
  expect(found).toEqual(opened)
})
