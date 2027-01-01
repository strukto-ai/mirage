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

import { ListingBodies } from '../core/api/responses.ts'
import { activeRecords, recordingScope } from '../observe/context.ts'
import { OpRecord } from '../observe/record.ts'
import type * as RecordModule from '../observe/record.ts'
import { publishRead, readVersioned } from './context.ts'
import { bindCaller, callerSignal, currentCaller } from '../context/session_context.ts'
import { CommandTimeoutError } from '../errors/types.ts'
import { mountKey } from '../utils/key_prefix.ts'
import { describe, expect, it, vi } from 'vitest'

import { DEFAULT_READ_TTL, FileChangeKind, FileStat, FileType, PathSpec } from '../types.ts'
import { mutationLock } from './file/io.ts'
import { RAMFileCacheStore } from './file/ram.ts'
import { LookupStatus } from './index/config.ts'
import { CHECKED_LIMIT, LISTING_TRUST_WINDOW, PROBED_LIMIT } from './index/constants.ts'
import { RAMIndexCacheStore } from './index/ram.ts'
import { RedisIndexCacheStore } from './index/redis.ts'
import type { IndexCacheStore } from './index/store.ts'
import { commandScope } from './index/scope.ts'
import { IndexView } from './index/view.ts'
import { CacheManager } from './manager.ts'
import { RefusingStore } from '../../tests/cache/_test_util.ts'
import { ManualClock } from '../utils/clock.ts'

const built = vi.hoisted((): number[] => [])
vi.mock('../observe/record.ts', async (importOriginal) => {
  const real = await importOriginal<typeof RecordModule>()
  class CountedIndex extends real.RecordIndex {
    constructor(records: readonly OpRecord[]) {
      built.push(records.length)
      super(records)
    }
  }
  return { ...real, RecordIndex: CountedIndex }
})

async function seeded(): Promise<[RAMFileCacheStore, RAMIndexCacheStore]> {
  const cache = new RAMFileCacheStore()
  const index = new RAMIndexCacheStore({ ttl: 600 })
  await cache.set('/data/arch/h.txt', new TextEncoder().encode('two\n'))
  await index.setDir('/data/arch', [
    ['h.txt', new FileStat({ name: 'h.txt', type: FileType.FILE, fingerprint: 'h' })],
  ])
  return [cache, index]
}

function scoped(manager: CacheManager): IndexCacheStore {
  const view = manager.scopeIndex()
  if (view === null) throw new Error('the manager holds no index')
  return view
}

// The lock-held view a caller inside `mutation` gets.
function locked(manager: CacheManager): IndexCacheStore {
  const view = (manager as unknown as { lockedIndex(): IndexCacheStore | null }).lockedIndex()
  if (view === null) throw new Error('the manager holds no index')
  return view
}

function file(name: string): FileStat {
  return new FileStat({ name, type: FileType.FILE, fingerprint: name })
}

const REDIS_URL = process.env.REDIS_URL

describe('CacheManager', () => {
  it('write evicts file entry and parent listing', async () => {
    const [cache, index] = await seeded()
    const manager = new CacheManager(cache, index, '/data/', true)
    await manager.invalidate('/arch/h.txt', FileChangeKind.UPDATE)
    expect(await cache.exists('/data/arch/h.txt')).toBe(false)
    const listing = await index.listDir('/data/arch')
    expect(listing.entries ?? null).toBeNull()
  })

  it('write preserves sibling rows without listing trust', async () => {
    const index = new RAMIndexCacheStore()
    await index.setDir(
      '/data/dir',
      [
        ['a', file('a')],
        ['b', file('b')],
      ],
      undefined,
      { version: 'v1' },
    )
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    await manager.invalidate('/dir/a', FileChangeKind.UPDATE)
    expect((await index.get('/data/dir/a')).entry ?? null).toBeNull()
    expect((await index.get('/data/dir/b')).entry).toEqual(file('b'))
    expect((await index.listDir('/data/dir')).partialEntries).toEqual(['/data/dir/b'])
    expect(manager.listingTrusted('/data/dir')).toBe(false)
  })

  it('ancestor mutation preserves unrelated branches', async () => {
    const index = new RAMIndexCacheStore()
    const branch = new FileStat({ name: 'dir', type: FileType.DIRECTORY })
    const sibling = new FileStat({ name: 'keep', type: FileType.DIRECTORY })
    await index.setDir('/data', [
      ['dir', branch],
      ['keep', sibling],
    ])
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    await manager.invalidate('/dir/new/a', FileChangeKind.UPDATE)
    expect((await index.get('/data/dir')).entry ?? null).toBeNull()
    expect((await index.get('/data/keep')).entry).toEqual(sibling)
    expect((await index.listDir('/data')).partialEntries).toEqual(['/data/keep'])
  })

  it('keeps a created row no longer than the read limit', async () => {
    // A store whose own lifetime is a day must not keep the listing a create
    // starts past the mount's read limit.
    const clock = new ManualClock(1000)
    const index = new RAMIndexCacheStore({ ttl: 86400, clock })
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    const row = new FileStat({ name: 'new.txt', type: FileType.FILE, size: 1 })
    await manager.invalidate('/new.txt', FileChangeKind.CREATE, row)
    const listing = await index.listDir('/data')
    expect(listing.partialEntries).toEqual(['/data/new.txt'])
    clock.advance(DEFAULT_READ_TTL)
    expect((await index.listDir('/data')).status).toBe(LookupStatus.EXPIRED)
  })

  it('lists the parent again for a created row naming another file', async () => {
    // A store that matches names without case wrote `N` for a write to `n`:
    // the row proves nothing about `n`, so the parent is listed again.
    const index = new RAMIndexCacheStore({ ttl: 600 })
    await index.setDir('/data', [['N', new FileStat({ name: 'N', type: FileType.FILE, size: 1 })]])
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    await manager.invalidate(
      '/n',
      FileChangeKind.CREATE,
      new FileStat({ name: 'N', type: FileType.FILE, size: 2 }),
    )
    expect((await index.listDir('/data')).entries ?? null).toBeNull()
    expect((await index.get('/data/n')).entry ?? null).toBeNull()
  })

  it('unlink evicts file entry, listing, and index entry', async () => {
    const [cache, index] = await seeded()
    const manager = new CacheManager(cache, index, '/data/', true)
    await manager.invalidate('/arch/h.txt', FileChangeKind.DELETE, null, { leaf: true })
    expect(await cache.exists('/data/arch/h.txt')).toBe(false)
    const listing = await index.listDir('/data/arch')
    expect(listing.entries ?? null).toBeNull()
    const entry = await index.get('/data/arch/h.txt')
    expect(entry.entry ?? null).toBeNull()
  })

  it('local mount keeps file cache but invalidates index', async () => {
    const [cache, index] = await seeded()
    const manager = new CacheManager(cache, index, '/data/', false)
    await manager.invalidate('/arch/h.txt', FileChangeKind.UPDATE)
    expect(await cache.exists('/data/arch/h.txt')).toBe(true)
    const listing = await index.listDir('/data/arch')
    expect(listing.entries ?? null).toBeNull()
  })

  it('accepts PathSpec input and maps to the virtual key', async () => {
    const [cache, index] = await seeded()
    const manager = new CacheManager(cache, index, '/data/', true)
    const spec = new PathSpec({
      virtual: '/data/arch/h.txt',
      directory: '/data/arch',
      vfsPath: mountKey('/data/arch/h.txt', '/data'),
    })
    await manager.invalidate(spec, FileChangeKind.UPDATE)
    expect(await cache.exists('/data/arch/h.txt')).toBe(false)
  })

  it('tolerates a missing index', async () => {
    const cache = new RAMFileCacheStore()
    await cache.set('/data/a.txt', new TextEncoder().encode('x'))
    const manager = new CacheManager(cache, null, '/data/', true)
    await manager.invalidate('/a.txt', FileChangeKind.UPDATE)
    expect(await cache.exists('/data/a.txt')).toBe(false)
  })

  it('drops every listing up to the mount root', async () => {
    // One put materializes every missing level of the key, so every listing
    // above the written file gained an entry.
    const index = new RAMIndexCacheStore({ ttl: 600 })
    for (const dir of ['/data', '/data/a', '/data/a/b']) await index.setDir(dir, [])
    const manager = new CacheManager(null, index, '/data/', true)
    await manager.invalidate(PathSpec.fromStrPath('/a/b/c.txt'), FileChangeKind.UPDATE)
    expect((await index.listDir('/data')).entries ?? null).toBeNull()
    expect((await index.listDir('/data/a')).entries ?? null).toBeNull()
    expect((await index.listDir('/data/a/b')).entries ?? null).toBeNull()
  })

  it('reaches the root listing', async () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    for (const dir of ['/', '/a']) await index.setDir(dir, [])
    const manager = new CacheManager(null, index, '/', true)
    await manager.invalidate(PathSpec.fromStrPath('/a/b/c.txt'), FileChangeKind.UPDATE)
    expect((await index.listDir('/')).entries ?? null).toBeNull()
    expect((await index.listDir('/a')).entries ?? null).toBeNull()
  })

  it("drops this mount's bodies without touching a neighbour, and expires its listings", async () => {
    const [cache, index] = await seeded()
    await cache.set('/other/keep.txt', new TextEncoder().encode('safe'))
    const manager = new CacheManager(cache, index, '/data/', true)
    await manager.drop()
    expect(await cache.exists('/data/arch/h.txt')).toBe(false)
    expect(await cache.exists('/other/keep.txt')).toBe(true)
    // Expired, not cleared: a backend whose index is its listing can tell the
    // drop from an empty folder.
    expect((await index.listDir('/data/arch')).status).toBe(LookupStatus.EXPIRED)
  })

  it('leaves a non-caching mount alone', async () => {
    const [cache, index] = await seeded()
    const manager = new CacheManager(cache, index, '/data/', false)
    await manager.drop()
    expect(await cache.exists('/data/arch/h.txt')).toBe(true)
  })

  it('drops nested bodies and listings for an UNKNOWN change', async () => {
    const cache = new RAMFileCacheStore()
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const entry = new FileStat({ name: 'f', type: FileType.FILE, fingerprint: '1' })
    await cache.set('/data/chan/day/chat.jsonl', new TextEncoder().encode('one\n'))
    await cache.set('/data/chan/day/files/a.png', new TextEncoder().encode('png'))
    await index.setDir('/data/chan/day', [['chat.jsonl', entry]])
    await index.setDir('/data/chan/day/files', [['a.png', entry]])
    await index.setDir('/data/chan', [['day', entry]])
    const manager = new CacheManager(cache, index, '/data/', true)
    await manager.invalidate(PathSpec.fromStrPath('/chan/day'), FileChangeKind.UNKNOWN)
    expect(await cache.exists('/data/chan/day/files/a.png')).toBe(false)
    expect((await index.listDir('/data/chan/day')).entries).toBeUndefined()
    expect((await index.listDir('/data/chan/day/files')).entries).toBeUndefined()
    expect((await index.listDir('/data/chan')).entries).toBeUndefined()
  })

  it('a write does not reach into the subtree', async () => {
    const cache = new RAMFileCacheStore()
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const entry = new FileStat({ name: 'f', type: FileType.FILE, fingerprint: '1' })
    await index.setDir('/data/chan/day/files', [['a.png', entry]])
    const manager = new CacheManager(cache, index, '/data/', true)
    await manager.invalidate(PathSpec.fromStrPath('/chan/day'), FileChangeKind.UPDATE)
    expect((await index.listDir('/data/chan/day/files')).entries).toEqual([
      '/data/chan/day/files/a.png',
    ])
  })

  for (const kind of ['ram', 'ram-no-bodies', 'redis']) {
    it.skipIf(kind === 'redis' && REDIS_URL === undefined)(
      `${kind}: removing a folder drops what is cached beneath it`,
      async () => {
        const index =
          kind === 'redis'
            ? new RedisIndexCacheStore({
                ...(REDIS_URL === undefined ? {} : { url: REDIS_URL }),
                keyPrefix: `remove:${crypto.randomUUID()}:`,
              })
            : new RAMIndexCacheStore({ ttl: 600 })
        const cache = kind === 'ram-no-bodies' ? null : new RAMFileCacheStore()
        try {
          if (cache !== null) {
            await cache.set('/data/dir/sub/f', new TextEncoder().encode('old\n'))
            await cache.set('/data/dir2/x', new TextEncoder().encode('keep\n'))
          }
          await index.setDir('/data/dir/sub', [['f', file('f')]])
          await index.setDir('/data/dirx', [['y', file('y')]])
          await index.setDir('/data', [['other', file('other')]])
          const manager = new CacheManager(cache, index, '/data/', cache !== null)
          await manager.invalidate(PathSpec.fromStrPath('/data/dir'), FileChangeKind.DELETE)
          expect((await index.listDir('/data/dir/sub')).status).toBe(LookupStatus.NOT_FOUND)
          expect((await index.listDir('/data')).entries).toBeUndefined()
          expect((await index.listDir('/data/dirx')).entries).toEqual(['/data/dirx/y'])
          if (cache !== null) {
            expect(await cache.exists('/data/dir/sub/f')).toBe(false)
            expect(await cache.exists('/data/dir2/x')).toBe(true)
          }
        } finally {
          try {
            await index.clear()
          } finally {
            await index.close()
          }
        }
      },
    )
  }

  it('removing a file does unlink work and nothing more', async () => {
    const cache = new RAMFileCacheStore()
    const index = new RAMIndexCacheStore({ ttl: 600 })
    await cache.set('/data/d/f', new TextEncoder().encode('f'))
    await cache.set('/data/d/g', new TextEncoder().encode('g'))
    await cache.set('/data/e/h', new TextEncoder().encode('h'))
    await index.setDir(
      '/data',
      ['d', 'e'].map((name) => [
        name,
        new FileStat({ name, type: FileType.DIRECTORY, fingerprint: name }),
      ]),
    )
    await index.setDir('/data/d', [
      ['f', file('f')],
      ['g', file('g')],
    ])
    await index.setDir('/data/e', [['h', file('h')]])
    const manager = new CacheManager(cache, index, '/data/', true)
    const evict = vi.spyOn(cache, 'remove')
    const drop = vi.spyOn(index, 'invalidatePrefix')
    const probe = vi.spyOn(index, 'holdsSubtree')
    await manager.invalidate(PathSpec.fromStrPath('/data/d/f'), FileChangeKind.DELETE)
    expect(await cache.exists('/data/d/f')).toBe(false)
    expect(await cache.exists('/data/d/g')).toBe(true)
    expect(await cache.exists('/data/e/h')).toBe(true)
    expect((await index.listDir('/data')).partialEntries).toEqual(['/data/e'])
    expect(
      Object.fromEntries([...(await index.entries())].map(([key, row]) => [key, row.type])),
    ).toEqual({
      '/data/e': FileType.DIRECTORY,
      '/data/d/g': FileType.FILE,
      '/data/e/h': FileType.FILE,
    })
    expect((await index.listDir('/data/d')).entries).toBeUndefined()
    expect((await index.listDir('/data/e')).entries).toEqual(['/data/e/h'])
    expect(evict.mock.calls.filter(([, options]) => options?.subtree === true)).toEqual([])
    expect(drop).toHaveBeenCalledTimes(0)
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it.each(['probe', 'drop'] as const)(
    'still drops the body and listings when removal fails at %s',
    async (stage) => {
      const cache = new RAMFileCacheStore()
      const index = new RAMIndexCacheStore({ ttl: 600 })
      await cache.set('/data/d/f', new TextEncoder().encode('f'))
      for (const directory of ['/data/d', '/data/d/f']) await index.setDir(directory, [])
      const method = stage === 'probe' ? 'holdsSubtree' : 'invalidatePrefix'
      const error = new Error('registry recovery failed')
      vi.spyOn(index, method).mockRejectedValue(error)
      const manager = new CacheManager(cache, index, '/data/', true)
      await expect(
        manager.invalidate(PathSpec.fromStrPath('/data/d/f'), FileChangeKind.DELETE),
      ).rejects.toBe(error)
      expect(await cache.exists('/data/d/f')).toBe(false)
      for (const directory of ['/data/d', '/data/d/f']) {
        expect((await index.listDir(directory)).entries).toBeUndefined()
      }
    },
  )

  it.each([false, true])('preserves cleanup failures when probe fails: %s', async (probeFails) => {
    const cache = new RAMFileCacheStore()
    const index = new RAMIndexCacheStore({ ttl: 600 })
    await cache.set('/data/d/f', new TextEncoder().encode('f'))
    const manager = new CacheManager(cache, index, '/data/', true)
    const probe = vi.spyOn(index, 'holdsSubtree')
    if (probeFails) probe.mockRejectedValue(0)
    else probe.mockResolvedValue(false)
    const cleanupError = new Error('listing cleanup failed')
    const cleanup = vi.spyOn(index, 'invalidateDir').mockRejectedValue(cleanupError)
    const result = manager.invalidate(PathSpec.fromStrPath('/data/d/f'), FileChangeKind.DELETE)
    if (probeFails) {
      await expect(result).rejects.toBeInstanceOf(AggregateError)
      await expect(result).rejects.toHaveProperty('errors', [0, cleanupError])
    } else {
      await expect(result).rejects.toBe(cleanupError)
    }
    expect(cleanup).toHaveBeenCalledExactlyOnceWith('/data/d/f')
    expect(await cache.exists('/data/d/f')).toBe(false)
  })

  it('without an index, treats a removed path as holding nothing below', async () => {
    // Mirrors the Python null index: no listing is cached anywhere, so only
    // the path itself goes and bodies beneath it stay until their ttl.
    const cache = new RAMFileCacheStore()
    await cache.set('/data/dir', new TextEncoder().encode('d'))
    await cache.set('/data/dir/f', new TextEncoder().encode('f'))
    const manager = new CacheManager(cache, null, '/data/', true)
    await manager.invalidate(PathSpec.fromStrPath('/data/dir'), FileChangeKind.DELETE)
    expect(await cache.exists('/data/dir')).toBe(false)
    expect(await cache.exists('/data/dir/f')).toBe(true)
  })

  it('a relative path that looks prefixed is still prefixed', async () => {
    // '/day' starts with the '/d' prefix as characters while naming something
    // else; reading it as absolute evicted '/day' and left '/d/day' cached,
    // which is an eviction that hits no key.
    const cache = new RAMFileCacheStore()
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const entry = new FileStat({ name: 'f', type: FileType.FILE, fingerprint: '1' })
    await index.setDir('/d/day', [['chat.jsonl', entry]])
    const manager = new CacheManager(cache, index, '/d/', true)
    await manager.invalidate(PathSpec.fromStrPath('/day'), FileChangeKind.DELETE, null, {
      leaf: true,
    })
    expect((await index.listDir('/d/day')).entries).toBeUndefined()
  })

  it('reaches every key on a root mount', async () => {
    // A root mount strips to the empty prefix, so the eviction argument is '/'
    // and matches every key rather than nothing.
    const cache = new RAMFileCacheStore()
    await cache.set('/a.txt', new TextEncoder().encode('x'))
    await cache.set('/sub/b.txt', new TextEncoder().encode('y'))
    const manager = new CacheManager(cache, null, '/', true)
    await manager.drop()
    expect(await cache.exists('/a.txt')).toBe(false)
    expect(await cache.exists('/sub/b.txt')).toBe(false)
  })
})

describe('CacheManager cachedSizes', () => {
  const spec = (path = '/data/x.txt') =>
    new PathSpec({
      vfsPath: mountKey(path, '/data/'),
      virtual: path,
      directory: '/data/',
    })

  async function withEntry(data = new TextEncoder().encode('cached')) {
    const cache = new RAMFileCacheStore()
    const index = new RAMIndexCacheStore({ ttl: 600 })
    await cache.set('/data/x.txt', data)
    return [cache, index] as const
  }

  it('cachedSizes reports the length', async () => {
    const [cache, index] = await withEntry()
    const manager = new CacheManager(cache, index, '/data/', true)
    expect(await manager.cachedSizes([spec()])).toEqual([6])
  })

  it('cachedSizes of an empty render is 0, not null', async () => {
    const [cache, index] = await withEntry(new Uint8Array(0))
    const manager = new CacheManager(cache, index, '/data/', true)
    expect(await manager.cachedSizes([spec()])).toEqual([0])
  })

  it('cachedSizes of an absent path is null', async () => {
    const cache = new RAMFileCacheStore()
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const manager = new CacheManager(cache, index, '/data/', true)
    expect(await manager.cachedSizes([spec()])).toEqual([null])
  })

  it('cachedSizes answers each path in order', async () => {
    const [cache, index] = await withEntry()
    await cache.set('/data/e.txt', new Uint8Array(0))
    const manager = new CacheManager(cache, index, '/data/', true)
    const paths = ['/data/x.txt', '/data/miss.txt', '/data/e.txt', '/other/x.txt']
    expect(await manager.cachedSizes(paths.map((p) => spec(p)))).toEqual([6, null, 0, null])
  })
})

function settleWithin(work: Promise<unknown>, ms: number): Promise<'done' | 'pending'> {
  return Promise.race([
    work.then(() => 'done' as const),
    new Promise<'pending'>((resolve) => {
      setTimeout(() => {
        resolve('pending')
      }, ms)
    }),
  ])
}

describe('CacheManager index views', () => {
  it('shares one view', () => {
    const manager = new CacheManager(
      new RAMFileCacheStore(),
      new RAMIndexCacheStore(),
      '/data',
      true,
    )
    expect(manager.scopeIndex()).toBe(manager.scopeIndex())
  })

  it('hands back the raw store without a file cache', () => {
    const a = new RAMIndexCacheStore()
    const manager = new CacheManager(null, a, '/data', true)
    expect(manager.scopeIndex()).toBe(a)
  })

  it('hands back the raw store for a lock-held scope without a file cache', () => {
    const a = new RAMIndexCacheStore()
    const manager = new CacheManager(null, a, '/data', true)
    expect(locked(manager)).toBe(a)
  })

  it('never memoizes a lock-held view or shares the memo slot', async () => {
    const cache = new RAMFileCacheStore()
    const manager = new CacheManager(cache, new RAMIndexCacheStore(), '/data', true)
    const view = locked(manager)
    expect(view).toBeInstanceOf(IndexView)
    expect(locked(manager)).not.toBe(view)
    const shared = scoped(manager)
    expect(shared).not.toBe(view)
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const held = mutationLock(cache, () => gate)
    try {
      const pending = shared.get('/data/x')
      expect(await settleWithin(pending, 20)).toBe('pending')
      release()
      expect(await settleWithin(pending, 1000)).toBe('done')
    } finally {
      release()
      await held
    }
  })
})

describe('what a mount has listed since a command started', () => {
  // A glob writes through its own locked view; the command's later ls
  // through the shared view must trust that same write.
  it('counts a write through the locked view for the shared one', async () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    await commandScope(async () => {
      await locked(manager).setDir('/data', [])
      expect(manager.listingTrusted('/data')).toBe(true)
      expect(manager.listingTrusted('/data/other')).toBe(false)
    })
  })

  // Fetched while this command runs, but by no command or by another
  // session's, started before or after this one: its miss is no proof.
  it.each(['none', 'earlier', 'later'] as const)(
    'does not count a listing another command fetched (%s)',
    async (producer) => {
      const index = new RAMIndexCacheStore({ ttl: 600 })
      const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
      let ready = (): void => undefined
      let release = (): void => undefined
      const readyPromise = new Promise<void>((resolve) => {
        ready = resolve
      })
      const releasePromise = new Promise<void>((resolve) => {
        release = resolve
      })
      const note = async (): Promise<void> => {
        ready()
        await releasePromise
        await scoped(manager).setDir('/data', [])
      }
      const produce = (): Promise<void> => (producer === 'none' ? note() : commandScope(note))
      const early = producer === 'later' ? null : produce()
      await commandScope(async () => {
        const task = early ?? produce()
        await readyPromise
        release()
        await task
        expect(manager.listedThisCommand('/data')).toBe(false)
      })
    },
  )

  it('does not count a write before the command', async () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    await scoped(manager).setDir('/data', [])
    await commandScope(() => {
      expect(manager.listingTrusted('/data')).toBe(false)
      return Promise.resolve()
    })
  })
})

describe('which listings a mount trusts', () => {
  it('trusts a listing for the window outside any command', async () => {
    const clock = new ManualClock()
    const index = new RAMIndexCacheStore({ ttl: 600, clock })
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    await scoped(manager).setDir('/data', [])
    expect(manager.listingTrusted('/data')).toBe(true)
    expect(manager.listingTrusted('/data/other')).toBe(false)
    clock.advance(LISTING_TRUST_WINDOW)
    expect(manager.listingTrusted('/data')).toBe(false)
  })

  // A listing the previous command fetched a moment ago is still re-listed by
  // the next one: the window is only for reads that belong to no command.
  it('does not apply the window inside a command', async () => {
    const clock = new ManualClock()
    const index = new RAMIndexCacheStore({ ttl: 600, clock })
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    await scoped(manager).setDir('/data', [])
    await commandScope(async () => {
      expect(manager.listingTrusted('/data')).toBe(false)
      await scoped(manager).setDir('/data', [])
      clock.advance(LISTING_TRUST_WINDOW * 10)
      expect(manager.listingTrusted('/data')).toBe(true)
    })
  })
})

describe('which version check a mount remembers', () => {
  // Check A is sent and stalls; once it is out of the window a caller sends
  // check B, which answers V2 first. A then lands with V1, the head it saw
  // before the move. Recording A would put the memo back to V1: a listing
  // stored at V2 would be re-checked, and one stored at V1 served as current.
  it('never lets a late, older check replace a newer memo', async () => {
    const clock = new ManualClock()
    const manager = new CacheManager(
      new RAMFileCacheStore(),
      new RAMIndexCacheStore({ ttl: 600, clock }),
      '/data/',
      true,
    )
    let release: (version: string) => void = () => undefined
    const stalled = new Promise<string>((resolve) => {
      release = resolve
    })
    const asked: string[] = []
    const answer = (version: string) => (): Promise<string> => {
      asked.push(version)
      return Promise.resolve(version)
    }
    const first = manager.checkedVersion('/data', 'V0', () => stalled)
    clock.advance(LISTING_TRUST_WINDOW + 0.01)
    expect(await manager.checkedVersion('/data', 'V0', answer('V2'))).toBe('V2')
    release('V1')
    expect(await first).toBe('V1')
    asked.length = 0
    expect(await manager.checkedVersion('/data', 'V2', answer('V3'))).toBe('V2')
    expect(asked).toEqual([])
    expect(await manager.checkedVersion('/data', 'V1', answer('V4'))).toBe('V4')
    expect(asked).toEqual(['V4'])
  })

  // A listing stored at V1 that the backend answered V2 for stays refused
  // inside the window: nothing about that listing changed, so asking again
  // would only repeat the answer. Another stored version, or the same one
  // past the window, is asked.
  it('refuses a listing a recent answer refused without asking', async () => {
    const clock = new ManualClock()
    const manager = new CacheManager(
      new RAMFileCacheStore(),
      new RAMIndexCacheStore({ ttl: 600, clock }),
      '/data/',
      true,
    )
    const asked: string[] = []
    const answer = (version: string) => (): Promise<string> => {
      asked.push(version)
      return Promise.resolve(version)
    }
    expect(await manager.checkedVersion('/data', 'V1', answer('V2'))).toBe('V2')
    expect(await manager.checkedVersion('/data', 'V1', answer('V3'))).toBe('V2')
    expect(asked).toEqual(['V2'])
    expect(await manager.checkedVersion('/data', 'V0', answer('V4'))).toBe('V4')
    expect(asked).toEqual(['V2', 'V4'])
    clock.advance(LISTING_TRUST_WINDOW + 0.01)
    expect(await manager.checkedVersion('/data', 'V0', answer('V5'))).toBe('V5')
    expect(asked).toEqual(['V2', 'V4', 'V5'])
  })

  // A check serves only a caller inside its window, so once the map is full
  // the stale entries are dead weight; dropping one costs at most another
  // check, never a stale listing.
  it('drops checks out of their window once the map is full', async () => {
    const clock = new ManualClock()
    const manager = new CacheManager(
      new RAMFileCacheStore(),
      new RAMIndexCacheStore({ ttl: 600, clock }),
      '/data/',
      true,
    )
    const limit: number = CHECKED_LIMIT
    expect(limit).toBeGreaterThan(0)
    const check = (): Promise<string> => Promise.resolve('V')
    for (let n = 0; n < limit; n++) {
      expect(await manager.checkedVersion(`/data/old${String(n)}`, 'V', check)).toBe('V')
    }
    clock.advance(LISTING_TRUST_WINDOW + 0.01)
    expect(await manager.checkedVersion('/data/new', 'V', check)).toBe('V')
    const checked = (manager as unknown as { checked: Map<string, unknown> }).checked
    expect([...checked.keys()]).toEqual(['/data/new'])
  })
})

describe('what a probe saw this command', () => {
  const path = PathSpec.fromStrPath('/data/arch/h.txt')
  const probed = (): FileStat => new FileStat({ name: 'h.txt', size: 4, type: FileType.FILE })

  it('is served for the rest of its command only', async () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    const stat = probed()
    await commandScope(() => {
      manager.noteProbed(path, stat)
      expect(manager.probedStat(path)).toBe(stat)
      expect(manager.probedStat(PathSpec.fromStrPath('/data/arch/other'))).toBeNull()
      return Promise.resolve()
    })
    expect(manager.probedStat(path)).toBeNull()
    await commandScope(() => {
      expect(manager.probedStat(path)).toBeNull()
      return Promise.resolve()
    })
  })

  it('is never served for a probe outside a command', () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    manager.noteProbed(path, probed())
    expect(manager.probedStat(path)).toBeNull()
  })

  it.each([false, true])('does not reuse an overlapping probe (scoped: %s)', async (scoped) => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    let ready = (): void => undefined
    let release = (): void => undefined
    const readyPromise = new Promise<void>((resolve) => {
      ready = resolve
    })
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve
    })
    const note = async (): Promise<void> => {
      ready()
      await releasePromise
      manager.noteProbed(path, probed())
    }
    const producer = scoped ? commandScope(note) : note()
    await readyPromise
    await commandScope(async () => {
      release()
      await producer
      expect(manager.probedStat(path)).toBeNull()
    })
  })

  /** A manager whose mount's client is told of every change. */
  function telling(
    index: RAMIndexCacheStore,
    forget: (path: string | null, kind: FileChangeKind) => void,
  ): CacheManager {
    const files = new RAMFileCacheStore()
    const [owns, none] = [() => true, () => []]
    return new CacheManager(
      ...([files, index, '/data/', true, owns, DEFAULT_READ_TTL, undefined, undefined] as const),
      ...([none, false, false, false, forget] as const),
    )
  }

  // Every entry point that drops cached state: a write the command makes, a drop
  // after a write past the dispatcher (native code, a remote runtime line, a
  // path-less CLI mutation), and a re-list that found the file gone. Each one
  // means the backend may no longer match what the probe saw.
  const DROPS: [string, (manager: CacheManager) => Promise<void>][] = [
    [
      'a write',
      (m) => m.invalidate(PathSpec.fromStrPath('/data/elsewhere'), FileChangeKind.UPDATE),
    ],
    [
      'an unlink',
      (m) =>
        m.invalidate(PathSpec.fromStrPath('/data/elsewhere'), FileChangeKind.DELETE, null, {
          leaf: true,
        }),
    ],
    [
      'a subtree drop',
      (m) => m.invalidate(PathSpec.fromStrPath('/data/elsewhere'), FileChangeKind.UNKNOWN),
    ],
    [
      'a removal',
      (m) => m.invalidate(PathSpec.fromStrPath('/data/elsewhere'), FileChangeKind.DELETE),
    ],
    ['a drop past the dispatcher', (m) => m.drop()],
    [
      'a re-list that found it gone',
      async (m) => {
        const view = scoped(m)
        await view.setDir('/data/arch', [
          ['h.txt', new FileStat({ name: 'h.txt', type: FileType.FILE, fingerprint: 'h' })],
        ])
        await view.setDir('/data/arch', [])
      },
    ],
  ]
  for (const [name, drop] of DROPS) {
    it(`is retired by ${name} in the same command`, async () => {
      const index = new RAMIndexCacheStore({ ttl: 600 })
      const told: (string | null)[] = []
      const manager = telling(index, (changed) => told.push(changed))
      await commandScope(async () => {
        manager.noteProbed(path, probed())
        expect(manager.probedStat(path)).not.toBeNull()
        await drop(manager)
        expect(manager.probedStat(path)).toBeNull()
      })
      // What the mount's client keeps goes with them.
      expect(told).not.toEqual([])
    })
  }

  it("names a change's path to what the client keeps", async () => {
    const told: [string | null, FileChangeKind][] = []
    const manager = telling(new RAMIndexCacheStore({ ttl: 600 }), (changed, kind) =>
      told.push([changed, kind]),
    )
    const elsewhere = PathSpec.fromStrPath('/data/elsewhere')
    await manager.invalidate(elsewhere, FileChangeKind.UPDATE)
    await manager.invalidate(elsewhere, FileChangeKind.DELETE)
    await manager.drop()
    expect(told).toEqual([
      ['elsewhere', FileChangeKind.UPDATE],
      ['elsewhere', FileChangeKind.DELETE],
      [null, FileChangeKind.UNKNOWN],
    ])
  })

  // A walk probes each file just before it reads it, so the newest answers are
  // the ones it asks for; the map stays at the bound however large the walk,
  // during it and after it.
  it('keeps only the newest probes of one large command', async () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    const held = (manager as unknown as { probed: Map<string, unknown> }).probed
    const last = PROBED_LIMIT * 4 - 1
    await commandScope(() => {
      for (let n = 0; n <= last; n++) {
        manager.noteProbed(PathSpec.fromStrPath(`/data/f${String(n)}`), probed())
      }
      expect(held.size).toBe(PROBED_LIMIT)
      expect(manager.probedStat(PathSpec.fromStrPath(`/data/f${String(last)}`))).not.toBeNull()
      expect(manager.probedStat(PathSpec.fromStrPath('/data/f0'))).toBeNull()
      const again = `/data/f${String(last - 1)}`
      manager.noteProbed(PathSpec.fromStrPath(again), probed())
      expect([...held.keys()].at(-1)).toBe(again)
      return Promise.resolve()
    })
    expect(held.size).toBe(PROBED_LIMIT)
  })

  // Only the probing command is ever served an answer, so the oldest entries
  // go first; dropping one costs at most a backend stat, never a wrong answer.
  it('ages out finished commands past the bound', async () => {
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    for (let n = 0; n < PROBED_LIMIT + 2; n++) {
      await commandScope(() => {
        manager.noteProbed(PathSpec.fromStrPath(`/data/old${String(n)}`), probed())
        return Promise.resolve()
      })
    }
    await commandScope(() => {
      const mine = PathSpec.fromStrPath('/data/mine')
      manager.noteProbed(mine, probed())
      expect(manager.probedStat(mine)).not.toBeNull()
      const held = (manager as unknown as { probed: Map<string, unknown> }).probed
      expect(held.size).toBe(PROBED_LIMIT)
      expect(held.has('/data/old2')).toBe(false)
      expect(held.has('/data/old3')).toBe(true)
      return Promise.resolve()
    })
  })
})

it.each(['none', 'write', 'replace', 'unmount'])(
  'retained fallback row is fenced: %s',
  async (interference) => {
    const cache = new RAMFileCacheStore()
    const index = new RAMIndexCacheStore()
    let owns = true
    const manager = new CacheManager(cache, index, '/data/', true, () => owns)
    let old = new FileStat({ name: 'a', type: FileType.FILE, fingerprint: 'old' })
    const confirmed = old.with({ fingerprint: 'confirmed' })
    await index.setDir('/data', [['a', old]])
    const listing = await index.listDir('/data')
    old = (await index.get('/data/a')).entry ?? old
    const generation = manager.generation
    let pending: Promise<void> | undefined
    await manager.mutation(async () => {
      pending = manager.retainResolvedEntry(
        PathSpec.fromStrPath('/data/a'),
        generation,
        JSON.stringify(old),
        confirmed,
      )
      await Promise.resolve()
      if (interference === 'write') await manager.invalidate('/data/a', FileChangeKind.UPDATE)
      else if (interference === 'replace')
        await index.put('/data/a', old.with({ fingerprint: 'newer' }))
      else if (interference === 'unmount') owns = false
    })
    await pending
    const row = (await index.get('/data/a')).entry
    if (interference === 'none') {
      expect(row?.fingerprint).toBe(confirmed.fingerprint)
      expect(await index.listDir('/data')).toEqual(listing)
    } else if (interference === 'replace') expect(row?.fingerprint).toBe('newer')
    else expect(row == null || row.fingerprint === 'old').toBe(true)
  },
)

it.each(['replace', 'delete'])(
  'retention cannot overwrite a peer workspace: %s',
  async (interference) => {
    const index = new RAMIndexCacheStore()
    const manager = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    const peer = new CacheManager(new RAMFileCacheStore(), index, '/data/', true)
    const path = PathSpec.fromStrPath('/data/a')
    const old = new FileStat({ name: 'a', type: FileType.FILE, fingerprint: 'old' })
    const latest = old.with({ size: 9 })
    await index.put(path.virtual, old)
    const originalGet = index.get.bind(index)
    let interferences = 0
    const originalReplace = index.replaceIfUnchanged.bind(index)
    const interfere = () =>
      peer.mutation(async () => {
        interferences++
        const view = locked(peer)
        if (interference === 'replace') await view.put(path.virtual, latest)
        else await view.invalidateEntry(path.virtual)
      })
    const lookup = vi.spyOn(index, 'get').mockImplementation(async (key) => {
      const result = await originalGet(key)
      await interfere()
      return result
    })
    const replace = vi
      .spyOn(index, 'replaceIfUnchanged')
      .mockImplementation(async (key, predecessor, replacement) => {
        await interfere()
        return originalReplace(key, predecessor, replacement)
      })
    try {
      await manager.retainResolvedEntry(
        path,
        manager.generation,
        JSON.stringify(old),
        old.with({ fingerprint: 'confirmed' }),
      )
      expect(interferences).toBe(1)
      expect((await originalGet(path.virtual)).entry ?? null).toEqual(
        interference === 'replace' ? latest : null,
      )
    } finally {
      lookup.mockRestore()
      replace.mockRestore()
    }
  },
)

it.each(['verified', null])(
  'fill keeps exact read fact without observing: %s',
  async (fingerprint) => {
    const cache = new RAMFileCacheStore()
    const manager = new CacheManager(cache, null, '/s3/', true)
    const data = new TextEncoder().encode('payload')
    expect(
      await manager.fill(PathSpec.fromStrPath('/s3/a.txt', 'a.txt'), () => {
        expect(activeRecords()).toBeUndefined()
        publishRead('/s3/a.txt', data, fingerprint)
        publishRead('/s3/a.txt', new TextEncoder().encode('foreign'), 'wrong')
        return Promise.resolve(data)
      }),
    ).toBe(data)
    expect(await cache.isFresh('/s3/a.txt', 'verified')).toBe(fingerprint !== null)
    expect(await cache.isFresh('/s3/a.txt', 'wrong')).toBe(false)
    expect(activeRecords()).toBeUndefined()
  },
)

it('failed fact capture does not leak into the next fill', async () => {
  const cache = new RAMFileCacheStore()
  const manager = new CacheManager(cache, null, '/s3/', true)
  const data = new TextEncoder().encode('payload')
  await expect(
    manager.fill(PathSpec.fromStrPath('/s3/a.txt', 'a.txt'), () => {
      publishRead('/s3/a.txt', data, 'orphan')
      return Promise.reject(new Error('failed fetch'))
    }),
  ).rejects.toThrow('failed fetch')
  expect(await cache.exists('/s3/a.txt')).toBe(false)
  await manager.fill(PathSpec.fromStrPath('/s3/a.txt', 'a.txt'), () => Promise.resolve(data))
  expect(await cache.isFresh('/s3/a.txt', 'orphan')).toBe(false)
})

describe('a cold read bigger than the cache', () => {
  it('is not kept', async () => {
    const cache = new RAMFileCacheStore({ limit: 10 })
    const index = new RAMIndexCacheStore({ ttl: 600 })
    await cache.set('/data/warm', new TextEncoder().encode('abc'))
    const manager = new CacheManager(cache, index, '/data/', true)
    const big = new TextEncoder().encode('x'.repeat(11))
    const spec = new PathSpec({
      vfsPath: mountKey('/data/big', '/data/'),
      virtual: '/data/big',
      directory: '/data/',
    })
    expect(await manager.fill(spec, () => Promise.resolve(big))).toEqual(big)
    expect(await cache.exists('/data/big')).toBe(false)
    expect(new TextDecoder().decode((await cache.get('/data/warm')) ?? new Uint8Array())).toBe(
      'abc',
    )
  })

  it('still returns its bytes when the store refuses the fill', async () => {
    const manager = new CacheManager(
      new RefusingStore(),
      new RAMIndexCacheStore({ ttl: 600 }),
      '/data/',
      true,
    )
    const hello = new TextEncoder().encode('hello')
    const spec = new PathSpec({
      vfsPath: mountKey('/data/a', '/data/'),
      virtual: '/data/a',
      directory: '/data/',
    })
    expect(await manager.fill(spec, () => Promise.resolve(hello))).toEqual(hello)
  })
})

describe('a write kept for the next read', () => {
  const ENC = new TextEncoder()
  const DEC = new TextDecoder()
  const at = (path: string): PathSpec =>
    new PathSpec({ vfsPath: mountKey(path, '/s3/'), virtual: path, directory: '/s3/' })

  it('keeps its bytes with their token and the bound', async () => {
    const cache = new RAMFileCacheStore()
    const index = new RAMIndexCacheStore({ ttl: 600 })
    const manager = new CacheManager(cache, index, '/s3/', true, undefined, 45)
    await manager.keepWritten(at('/s3/f.txt'), ENC.encode('hello'), 'etag')
    expect(DEC.decode((await cache.get('/s3/f.txt')) ?? new Uint8Array())).toBe('hello')
    expect(await cache.isFresh('/s3/f.txt', 'etag')).toBe(true)
  })

  it('keeps nothing on a mount that does not cache', async () => {
    const cache = new RAMFileCacheStore()
    const manager = new CacheManager(cache, new RAMIndexCacheStore({ ttl: 600 }), '/s3/', false)
    await manager.keepWritten(at('/s3/f.txt'), ENC.encode('hello'), null)
    expect(await cache.exists('/s3/f.txt')).toBe(false)
  })

  it('drops the stale copy for bytes bigger than the cache', async () => {
    const cache = new RAMFileCacheStore({ limit: 10 })
    await cache.set('/s3/warm', ENC.encode('abc'))
    await cache.set('/s3/big', ENC.encode('old'))
    const manager = new CacheManager(cache, new RAMIndexCacheStore({ ttl: 600 }), '/s3/', true)
    await manager.keepWritten(at('/s3/big'), ENC.encode('x'.repeat(11)), null)
    expect(await cache.exists('/s3/big')).toBe(false)
    expect(DEC.decode((await cache.get('/s3/warm')) ?? new Uint8Array())).toBe('abc')
  })

  // The write landed: a refused fill, or a refused drop too, is no failure,
  // and the stale copy goes when it can.
  it.each([false, true])('never fails on a store that refuses (down=%s)', async (down) => {
    const cache = new RefusingStore(down)
    await RAMFileCacheStore.prototype.set.call(cache, '/s3/f', ENC.encode('old'))
    const manager = new CacheManager(cache, new RAMIndexCacheStore({ ttl: 600 }), '/s3/', true)
    await manager.keepWritten(at('/s3/f'), ENC.encode('new'), null)
    expect(await cache.exists('/s3/f')).toBe(down)
  })
})

describe('version lookups in one line', () => {
  it('index the line a bounded number of times, not once per write', async () => {
    // One index per line, absorbing only new records; one per write was quadratic.
    const manager = new CacheManager(new RAMFileCacheStore(), null, '/data/', true)
    const path = PathSpec.fromStrPath('/data/f')
    built.length = 0
    await recordingScope(async () => {
      const records = activeRecords() as OpRecord[]
      for (let i = 0; i < 50; i++) {
        records.push(
          new OpRecord({
            op: 'write',
            path: '/data/f',
            source: 's3',
            bytes: 1,
            timestamp: 0,
            durationMs: 0,
            fingerprint: `v${String(i)}`,
          }),
        )
        expect(await manager.readVersions([path])).toEqual([`v${String(i)}`])
      }
    })
    expect(built.length).toBeLessThan(3)
  })
})

it.each(['/data', '/nested/data'])('evicts ancestors under repeated mount %s', async (prefix) => {
  const index = new RAMIndexCacheStore({ ttl: 600 })
  const manager = new CacheManager(null, index, prefix, true)
  const directory = `${prefix}${prefix}/a`
  const ancestors = [prefix, `${prefix}${prefix}`, directory]
  for (const ancestor of ancestors) await index.setDir(ancestor, [])
  await index.setDir(`${prefix}/unrelated`, [])
  const path = new PathSpec({
    virtual: `${directory}/b.txt`,
    directory,
    vfsPath: `${directory.slice(prefix.length + 1)}/b.txt`,
  })
  await manager.invalidate(path, FileChangeKind.UPDATE)
  for (const ancestor of ancestors) expect((await index.listDir(ancestor)).entries).toBeUndefined()
  expect((await index.listDir(`${prefix}/unrelated`)).entries).toBeDefined()
})

function listingManager(): [CacheManager, RAMFileCacheStore, ListingBodies] {
  const cache = new RAMFileCacheStore()
  const manager = new CacheManager(
    cache,
    new RAMIndexCacheStore({ ttl: 600 }),
    '/data/',
    true,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    false,
    true,
  )
  return [manager, cache, new ListingBodies()]
}

describe('concurrent cold reads of one file', () => {
  const ENC = new TextEncoder()
  const DEC = new TextDecoder()
  const spec = (path = '/data/a'): PathSpec =>
    new PathSpec({ vfsPath: mountKey(path, '/data/'), virtual: path, directory: '/data/' })
  const managed = (budget: number | null = null): [CacheManager, RAMFileCacheStore] => {
    const cache = new RAMFileCacheStore({ maxDrainBytes: budget })
    return [new CacheManager(cache, new RAMIndexCacheStore({ ttl: 600 }), '/data/', true), cache]
  }
  const gate = (): { wait: Promise<void>; open: () => void } => {
    let open = (): void => undefined
    const wait = new Promise<void>((resolve) => {
      open = resolve
    })
    return { wait, open }
  }
  const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

  class Fetches {
    calls = 0
    readonly release = gate()
    constructor(
      private readonly answers: string[],
      private readonly token: string | null = null,
    ) {}
    readonly fetch = async (): Promise<Uint8Array> => {
      const answer = ENC.encode(this.answers[Math.min(this.calls, this.answers.length - 1)])
      this.calls += 1
      await this.release.wait
      publishRead('/data/a', answer, this.token)
      return answer
    }
  }

  it('share one fetch', async () => {
    const [manager, cache] = managed()
    const fetch = new Fetches(['payload'])
    const fills = [0, 1, 2].map(() => manager.fill(spec(), fetch.fetch))
    fetch.release.open()
    expect((await Promise.all(fills)).map((data) => DEC.decode(data))).toEqual([
      'payload',
      'payload',
      'payload',
    ])
    expect(fetch.calls).toBe(1)
    expect(DEC.decode((await cache.get('/data/a')) ?? new Uint8Array())).toBe('payload')
  })

  it('only cache live bytes when a caller waits for a listing fill', async () => {
    const [manager, cache, bodies] = listingManager()
    const release = gate()
    const owner = commandScope(() =>
      manager.fill(spec(), async () => {
        bodies.collector()('a', ENC.encode('listed'))
        const body = bodies.find('a')
        await release.wait
        return body
      }),
    )
    const waiter = manager.fill(spec(), async () => {
      expect(await cache.get('/data/a')).toBeNull()
      return ENC.encode('live')
    })
    release.open()
    expect(await owner).toEqual(ENC.encode('listed'))
    expect(await waiter).toEqual(ENC.encode('live'))
    expect(await cache.get('/data/a')).toEqual(ENC.encode('live'))
  })

  // Twin of test_a_hosts_drop_leaves_a_command_what_it_asked_for.
  it("are left by a host's drop to the command that asked for them", async () => {
    const [manager, cache] = managed()
    const fetch = new Fetches(['old', 'new'], 'token')
    const read = (ahead = false): Promise<Uint8Array> =>
      manager.fill(spec(), fetch.fetch, undefined, { ahead })
    await commandScope(async () => {
      const row = file('a')
      manager.noteProbed(spec(), row)
      const reading = read(true)
      await manager.drop(true, true)
      const joining = read()
      const later = commandScope(() => read())
      fetch.release.open()
      expect(DEC.decode(await reading)).toBe('old')
      expect(DEC.decode(await joining)).toBe('old')
      expect(DEC.decode(await later)).toBe('new')
      expect(DEC.decode((await cache.get('/data/a')) ?? new Uint8Array())).toBe('new')
      expect(manager.probedStat(spec())).toBe(row)
      expect(manager.heldAhead(spec())).toBe(true)
      await commandScope(() => {
        expect(manager.heldAhead(spec())).toBe(false)
        expect(manager.takeAhead(spec())).toBeNull()
        return Promise.resolve()
      })
      expect(manager.takeAhead(spec())).toEqual([ENC.encode('old'), 'token'])
      expect(manager.takeAhead(spec())).toBeNull()
    })
    expect(fetch.calls).toBe(2)
  })

  // Twin of test_a_command_holds_what_it_read_ahead_by_another_fetch.
  it.each([false, true])("are held from another reader's fetch, changed: %s", async (changed) => {
    const [manager] = managed()
    const fetch = new Fetches(['body'])
    const reading = manager.fill(spec(), fetch.fetch)
    await commandScope(async () => {
      const joining = manager.fill(spec(), fetch.fetch, undefined, { ahead: true })
      if (changed) await manager.drop()
      fetch.release.open()
      expect(DEC.decode(await reading)).toBe('body')
      expect(DEC.decode(await joining)).toBe('body')
      await manager.drop(true, true)
      expect(manager.takeAhead(spec())).toEqual(changed ? null : [ENC.encode('body'), null])
    })
    expect(fetch.calls).toBe(1)
  })

  // Twin of test_a_change_takes_from_a_command_what_it_read_ahead.
  it.each([false, true])('are given up at a change, one in flight: %s', async (inFlight) => {
    const [manager] = managed()
    const fetch = new Fetches(['old'])
    await commandScope(async () => {
      const reading = manager.fill(spec(), fetch.fetch, undefined, { ahead: true })
      if (inFlight) await manager.drop()
      fetch.release.open()
      await reading
      if (!inFlight) await manager.drop()
      expect(manager.heldAhead(spec())).toBe(false)
      expect(manager.takeAhead(spec())).toBeNull()
    })
  })

  it('hand a joiner the token its fetch kept', async () => {
    const [manager] = managed()
    const fetch = new Fetches(['payload'], 'etag')
    const told: [string, string, string | null][] = []
    const leader = manager.fill(spec(), fetch.fetch, undefined, {
      joined: (data, token) => told.push(['leader', DEC.decode(data), token]),
    })
    const joiner = readVersioned(spec(), () =>
      manager.fill(spec(), fetch.fetch, undefined, {
        joined: (data, token) => told.push(['joiner', DEC.decode(data), token]),
      }),
    )
    fetch.release.open()
    expect(DEC.decode(await leader)).toBe('payload')
    const [data, token] = await joiner
    expect([DEC.decode(data), token]).toEqual(['payload', 'etag'])
    expect(told).toEqual([['joiner', 'payload', 'etag']])
  })

  it('after a write do not join the fetch before it', async () => {
    const [manager, cache] = managed()
    const old = new Fetches(['old'])
    const leader = manager.fill(spec(), old.fetch)
    await manager.invalidate(spec(), FileChangeKind.UPDATE)
    const fresh = new Fetches(['new'])
    const follower = manager.fill(spec(), fresh.fetch)
    fresh.release.open()
    old.release.open()
    expect(DEC.decode(await follower)).toBe('new')
    expect(DEC.decode(await leader)).toBe('old')
    expect([old.calls, fresh.calls]).toEqual([1, 1])
    expect(DEC.decode((await cache.get('/data/a')) ?? new Uint8Array())).toBe('new')
  })

  it('all fail with a failed shared fetch, keeping nothing', async () => {
    const [manager, cache] = managed()
    const release = gate()
    let calls = 0
    const failing = async (): Promise<Uint8Array> => {
      calls += 1
      await release.wait
      throw new Error('backend down')
    }
    const fills = [manager.fill(spec(), failing), manager.fill(spec(), failing)]
    release.open()
    for (const outcome of await Promise.allSettled(fills)) {
      expect(outcome.status).toBe('rejected')
    }
    expect(calls).toBe(1)
    expect(await cache.exists('/data/a')).toBe(false)
  })

  it.each([
    ['aborted', (): Error => new DOMException('aborted', 'AbortError')],
    ['timed out', (): Error => new CommandTimeoutError('cat', 1)],
  ])('leave a joiner to fetch its own when the leader is %s', async (outcome, failure) => {
    const [manager] = managed()
    const stuck = new AbortController()
    let calls = 0
    const fetch = async (): Promise<Uint8Array> => {
      calls += 1
      if (calls === 1) {
        await new Promise((_, reject) => {
          stuck.signal.addEventListener('abort', () => {
            reject(failure())
          })
        })
      }
      return ENC.encode('payload')
    }
    const leader = manager.fill(spec(), fetch)
    const joiner = manager.fill(spec(), fetch)
    stuck.abort()
    await expect(leader).rejects.toThrow(outcome)
    expect(DEC.decode(await joiner)).toBe('payload')
    expect(calls).toBe(2)
  })

  it('let a joiner whose line is aborted stop waiting on the shared fetch', async () => {
    const [manager] = managed()
    const fetch = new Fetches(['payload'])
    const leader = manager.fill(spec(), fetch.fetch)
    const stop = new AbortController()
    const joiner = bindCaller({ ...currentCaller(), readSignal: stop.signal }, () =>
      manager.fill(spec(), fetch.fetch),
    )
    stop.abort()
    await expect(joiner).rejects.toThrow()
    fetch.release.open()
    expect(DEC.decode(await leader)).toBe('payload')
    expect(fetch.calls).toBe(1)
  })

  it('do not share an answer that is not bytes', async () => {
    const [manager] = managed()
    const release = gate()
    let calls = 0
    const fetch = async (): Promise<string> => {
      calls += 1
      const mine = calls
      await release.wait
      return `answer ${String(mine)}`
    }
    const fills = [manager.fill(spec(), fetch), manager.fill(spec(), fetch)]
    release.open()
    expect((await Promise.all(fills)).sort()).toEqual(['answer 1', 'answer 2'])
  })

  it('under fresh do not join a fetch sent before the command', async () => {
    const [manager] = managed()
    const fetch = new Fetches(['payload'])
    const leader = manager.fill(spec(), fetch.fetch, undefined, { fresh: true })
    await commandScope(async () => {
      fetch.release.open()
      expect(DEC.decode(await manager.fill(spec(), fetch.fetch, undefined, { fresh: true }))).toBe(
        'payload',
      )
    })
    await leader
    expect(fetch.calls).toBe(2)
  })

  it('under fresh join a fetch sent after the command started', async () => {
    const [manager] = managed()
    const fetch = new Fetches(['payload'])
    await commandScope(async () => {
      const fills = [0, 1].map(() => manager.fill(spec(), fetch.fetch, undefined, { fresh: true }))
      fetch.release.open()
      expect((await Promise.all(fills)).map((data) => DEC.decode(data))).toEqual([
        'payload',
        'payload',
      ])
    })
    expect(fetch.calls).toBe(1)
  })

  class Chunks {
    opened = 0
    closed = 0
    signals: (AbortSignal | undefined)[] = []
    pulled: (AbortSignal | undefined)[] = []
    readonly gates: { wait: Promise<void>; open: () => void }[]
    constructor(
      private readonly chunks: string[],
      private readonly fail = false,
      private readonly token: string | null = null,
    ) {
      this.gates = chunks.map(() => {
        const g = gate()
        g.open()
        return g
      })
    }
    held(i: number): void {
      this.gates[i] = gate()
    }
    readonly open = (): Promise<readonly [AsyncIterable<Uint8Array>, OpRecord[]]> => {
      this.opened += 1
      this.signals.push(callerSignal())
      const records =
        this.token === null
          ? []
          : [
              new OpRecord({
                op: 'read',
                path: '/data/a',
                source: 's3',
                bytes: 0,
                timestamp: 0,
                durationMs: 0,
                fingerprint: this.token,
              }),
            ]
      return Promise.resolve([this.pull(), records] as const)
    }
    private async *pull(): AsyncGenerator<Uint8Array> {
      this.pulled.push(callerSignal())
      try {
        for (const [i, chunk] of this.chunks.entries()) {
          await this.gates[i]?.wait
          yield ENC.encode(chunk)
        }
        if (this.fail) throw new Error('backend down')
      } finally {
        this.closed += 1
      }
    }
  }
  const drain = async (stream: AsyncIterable<Uint8Array>): Promise<string> => {
    let out = ''
    for await (const chunk of stream) out += DEC.decode(chunk)
    return out
  }
  const first = async (stream: AsyncIterable<Uint8Array>): Promise<string> => {
    const next = await stream[Symbol.asyncIterator]().next()
    return next.done === true ? '' : DEC.decode(next.value)
  }

  it('release fill order when the stream iterator fails to open', async () => {
    const [manager] = listingManager()
    const source: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator](): never {
        throw new Error('setup failed')
      },
    }
    await expect(
      manager.fillStream(spec(), () => Promise.resolve([source, []] as const)),
    ).rejects.toThrow('setup failed')
    const state = manager as unknown as {
      orders: Map<string, unknown>
      streams: Map<string, unknown>
    }
    expect(state.orders.size).toBe(0)
    expect(state.streams.size).toBe(0)
  })

  it('keep a listing stream private even when pulled after the command', async () => {
    const [manager, cache, bodies] = listingManager()
    async function* listed(): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      const body = bodies.find('a')
      if (body !== undefined) yield body
    }
    const [owner] = await commandScope(() => {
      bodies.collector()('a', ENC.encode('listed'))
      return manager.fillStream(spec(), () => Promise.resolve([listed(), []] as const))
    })
    const [reader, , joined] = await manager.fillStream(spec(), new Chunks(['live']).open)
    expect(joined).toBe(false)
    expect(await drain(reader)).toBe('live')
    expect(await drain(owner)).toBe('listed')
    expect(await cache.get('/data/a')).toEqual(ENC.encode('live'))
  })

  it.each(['live', 'listed'])(
    'keep the newest live read when the second private stream is %s',
    async (source) => {
      const [manager, cache, bodies] = listingManager()
      async function* newer(): AsyncGenerator<Uint8Array> {
        await Promise.resolve()
        yield bodies.find('a') ?? ENC.encode('new')
      }
      await commandScope(async () => {
        const [older] = await manager.fillStream(spec(), new Chunks(['old']).open)
        if (source === 'listed') bodies.collector()('a', ENC.encode('listed'))
        const [second, , joined] = await manager.fillStream(spec(), () =>
          Promise.resolve([newer(), []] as const),
        )
        expect(joined).toBe(false)
        expect(await drain(second)).toBe(source === 'listed' ? 'listed' : 'new')
        expect(await cache.get('/data/a')).toEqual(source === 'listed' ? null : ENC.encode('new'))
        expect(await drain(older)).toBe('old')
        expect(await cache.get('/data/a')).toEqual(ENC.encode(source === 'listed' ? 'old' : 'new'))
      })
    },
  )

  it("keep a stream joiner reading when the leader's file signal aborts", async () => {
    const [manager] = managed()
    async function* checked(): AsyncGenerator<Uint8Array> {
      for (const chunk of ['ab', 'cd', 'ef']) {
        await Promise.resolve()
        currentCaller().fileSignal?.throwIfAborted()
        yield ENC.encode(chunk)
      }
    }
    const open = (): Promise<readonly [AsyncIterable<Uint8Array>, OpRecord[]]> =>
      Promise.resolve([checked(), []] as const)
    const file = new AbortController()
    const [leader] = await bindCaller({ ...currentCaller(), fileSignal: file.signal }, () =>
      manager.fillStream(spec(), open, undefined, { signal: file.signal }),
    )
    const leading = leader[Symbol.asyncIterator]()
    expect(DEC.decode((await leading.next()).value as Uint8Array)).toBe('ab')
    const [joiner, , joined] = await manager.fillStream(spec(), open)
    expect(joined).toBe(true)
    file.abort()
    await expect(leading.next()).rejects.toMatchObject({ name: 'AbortError' })
    expect(await drain(joiner)).toBe('abcdef')
  })

  it('close a source never pulled when its only reader was aborted', async () => {
    const [manager] = managed()
    let returned = 0
    const held: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.resolve({ done: true, value: undefined }),
        return: () => {
          returned += 1
          return Promise.resolve({ done: true, value: undefined })
        },
      }),
    }
    const stop = new AbortController()
    stop.abort()
    const [stream] = await manager.fillStream(
      spec(),
      () => Promise.resolve([held, []] as const),
      undefined,
      { signal: stop.signal },
    )
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(returned).toBe(1)
  })

  it('let a stream joiner read on after its leader closes', async () => {
    const [manager, cache] = managed()
    const source = new Chunks(['ab', 'cd', 'ef'])
    const [leader, , led] = await manager.fillStream(spec(), source.open)
    const leading = leader[Symbol.asyncIterator]()
    expect(DEC.decode((await leading.next()).value as Uint8Array)).toBe('ab')
    const [joiner, , joined] = await manager.fillStream(spec(), source.open)
    expect([led, joined]).toEqual([false, true])
    await leading.return?.()
    expect(await drain(joiner)).toBe('abcdef')
    expect(DEC.decode((await cache.get('/data/a')) ?? new Uint8Array())).toBe('abcdef')
    expect([source.opened, source.closed]).toEqual([1, 1])
  })

  it('give a stream joiner its first chunk without waiting for the end', async () => {
    const [manager] = managed()
    const source = new Chunks(['ab', 'cd'])
    source.held(1)
    const [leader] = await manager.fillStream(spec(), source.open)
    const reading = drain(leader)
    await tick()
    const [joiner, , joined] = await manager.fillStream(spec(), source.open)
    expect(joined).toBe(true)
    expect(await first(joiner)).toBe('ab')
    source.gates[1]?.open()
    expect(await reading).toBe('abcd')
    expect(source.opened).toBe(1)
  })

  it('take no new stream joiner past the budget and keep nothing', async () => {
    const [manager, cache] = managed(2)
    const source = new Chunks(['ab', 'cd', 'ef'])
    const [leader] = await manager.fillStream(spec(), source.open)
    const leading = leader[Symbol.asyncIterator]()
    expect(DEC.decode((await leading.next()).value as Uint8Array)).toBe('ab')
    const [joiner, , joined] = await manager.fillStream(spec(), source.open)
    expect(joined).toBe(true)
    expect(DEC.decode((await leading.next()).value as Uint8Array)).toBe('cd')
    const [later, , lateJoined] = await manager.fillStream(spec(), source.open)
    expect(lateJoined).toBe(false)
    expect(DEC.decode((await leading.next()).value as Uint8Array)).toBe('ef')
    expect((await leading.next()).done).toBe(true)
    expect(await drain(joiner)).toBe('abcdef')
    expect(await drain(later)).toBe('abcdef')
    expect(await cache.exists('/data/a')).toBe(false)
    expect(source.opened).toBe(2)
  })

  it('fail every stream reader with a failed shared stream', async () => {
    const [manager, cache] = managed()
    const source = new Chunks(['ab'], true)
    const [leader] = await manager.fillStream(spec(), source.open)
    const [joiner] = await manager.fillStream(spec(), source.open)
    await expect(drain(leader)).rejects.toThrow('backend down')
    await expect(drain(joiner)).rejects.toThrow('backend down')
    expect(await cache.exists('/data/a')).toBe(false)
    const [again, , joined] = await manager.fillStream(spec(), source.open)
    expect(joined).toBe(false)
    await again[Symbol.asyncIterator]().return?.()
    expect(source.opened).toBe(2)
  })

  it('leave a stream joiner reading when its leader is aborted', async () => {
    const [manager, cache] = managed()
    const source = new Chunks(['ab', 'cd'])
    source.held(1)
    const stop = new AbortController()
    const [leader] = await manager.fillStream(spec(), source.open, undefined, {
      signal: stop.signal,
    })
    const reading = drain(leader)
    await tick()
    const [joiner] = await manager.fillStream(spec(), source.open)
    const rest = drain(joiner)
    await tick()
    stop.abort()
    await expect(reading).rejects.toThrow()
    expect(source.signals[0]?.aborted).toBe(false)
    source.gates[1]?.open()
    expect(await rest).toBe('abcd')
    expect([source.opened, source.closed]).toEqual([1, 1])
    expect(DEC.decode((await cache.get('/data/a')) ?? new Uint8Array())).toBe('abcd')
  })

  it('share one source between streams opened in the same tick', async () => {
    const [manager] = managed()
    const source = new Chunks(['ab', 'cd'])
    const opened = await Promise.all([
      manager.fillStream(spec(), source.open),
      manager.fillStream(spec(), source.open),
    ])
    expect(await Promise.all(opened.map(([stream]) => drain(stream)))).toEqual(['abcd', 'abcd'])
    expect(opened.map(([, , joined]) => joined)).toEqual([false, true])
    expect(source.opened).toBe(1)
  })

  it('keep a shared stream with the token its backend recorded', async () => {
    const [manager, cache] = managed()
    const source = new Chunks(['ab', 'cd'], false, 'v1')
    const opened = await Promise.all([
      manager.fillStream(spec(), source.open),
      manager.fillStream(spec(), source.open),
    ])
    expect(await Promise.all(opened.map(([stream]) => drain(stream)))).toEqual(['abcd', 'abcd'])
    const kept = await cache.getVersioned('/data/a')
    expect([DEC.decode(kept?.[0] ?? new Uint8Array()), kept?.[1]]).toEqual(['abcd', 'v1'])
  })

  it('under fresh do not join a stream opened before the command', async () => {
    const [manager] = managed()
    const source = new Chunks(['ab', 'cd'])
    source.held(1)
    const [leader] = await manager.fillStream(spec(), source.open, undefined, { fresh: true })
    const leading = leader[Symbol.asyncIterator]()
    await leading.next()
    await commandScope(async () => {
      const [again, , joined] = await manager.fillStream(spec(), source.open, undefined, {
        fresh: true,
      })
      expect(joined).toBe(false)
      source.gates[1]?.open()
      expect(await drain(again)).toBe('abcd')
    })
    await leading.return?.()
  })

  it('open its own stream with no readable cache', async () => {
    const cache = new RAMFileCacheStore()
    const manager = new CacheManager(cache, new RAMIndexCacheStore({ ttl: 600 }), '/data/', false)
    const source = new Chunks(['ab'])
    const opened = await Promise.all([
      manager.fillStream(spec(), source.open),
      manager.fillStream(spec(), source.open),
    ])
    expect(opened.map(([, , joined]) => joined)).toEqual([false, false])
    expect(await Promise.all(opened.map(([stream]) => drain(stream)))).toEqual(['ab', 'ab'])
    expect(source.opened).toBe(2)
  })

  it('after a write do not join the stream before it', async () => {
    const [manager] = managed()
    const source = new Chunks(['ab', 'cd'])
    source.held(1)
    const [leader] = await manager.fillStream(spec(), source.open)
    const leading = leader[Symbol.asyncIterator]()
    await leading.next()
    await manager.invalidate(spec(), FileChangeKind.UPDATE)
    const [again, , joined] = await manager.fillStream(spec(), source.open)
    expect(joined).toBe(false)
    source.gates[1]?.open()
    expect(await drain(again)).toBe('abcd')
    await leading.return?.()
    expect(source.opened).toBe(2)
  })

  it('do not join a stream whose last reader leaves while it waits', async () => {
    const [manager, cache] = managed()
    const source = new Chunks(['ab', 'cd'])
    const [leader] = await manager.fillStream(spec(), source.open)
    const leading = leader[Symbol.asyncIterator]()
    await leading.next()
    const joining = manager.fillStream(spec(), source.open)
    const leaving = leading.return?.()
    const [again, , joined] = await joining
    expect(joined).toBe(false)
    expect(await drain(again)).toBe('abcd')
    await leaving
    expect(source.opened).toBe(2)
    expect(DEC.decode((await cache.get('/data/a')) ?? new Uint8Array())).toBe('abcd')
  })

  it('keep nothing when the source ends at the abort of its last reader leaving', async () => {
    const [manager, cache] = managed()
    const reached = gate()
    async function* source(): AsyncGenerator<Uint8Array> {
      yield ENC.encode('ab')
      const signal = callerSignal()
      reached.open()
      await new Promise<void>((resolve) => {
        signal?.addEventListener('abort', () => {
          resolve()
        })
      })
    }
    const [leader] = await manager.fillStream(spec(), () =>
      Promise.resolve([source(), []] as const),
    )
    const leading = leader[Symbol.asyncIterator]()
    await leading.next()
    const pending = leading.next()
    await reached.wait
    await leading.return?.()
    await pending
    expect(await cache.exists('/data/a')).toBe(false)
  })

  it('close the source and abort its signal when the last reader leaves early', async () => {
    const [manager, cache] = managed()
    const source = new Chunks(['ab', 'cd'])
    const [leader] = await manager.fillStream(spec(), source.open)
    const leading = leader[Symbol.asyncIterator]()
    expect(DEC.decode((await leading.next()).value as Uint8Array)).toBe('ab')
    expect(source.signals[0]?.aborted).toBe(false)
    expect(source.pulled[0]).toBe(source.signals[0])
    await leading.return?.()
    expect(source.closed).toBe(1)
    expect(source.signals[0]?.aborted).toBe(true)
    expect(await cache.exists('/data/a')).toBe(false)
    const [again, , joined] = await manager.fillStream(spec(), source.open)
    expect(joined).toBe(false)
    await again[Symbol.asyncIterator]().return?.()
  })
})
