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

import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type Evicted,
  IndexType,
  LookupStatus,
  type IndexConfig,
  type RedisIndexConfig,
} from './config.ts'
import { mutationLock } from '../file/io.ts'
import { RAMFileCacheStore } from '../file/ram.ts'
import { ListingCheckStore, RAMIndexCacheStore } from './ram.ts'
import { RedisIndexCacheStore, type RedisClientLike } from './redis.ts'
import { commandScope } from './scope.ts'
import { ManualClock } from '../../utils/clock.ts'
import { IndexCacheStore, type SetDirOptions } from './store.ts'
import { IndexView } from './view.ts'
import type { VFS } from '../../vfs/base.ts'
import type { Handed } from '../../vfs/types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { setCurrentSession } from '../../context/session_context.ts'
import { DirListing, FileStat, FileType, MountMode, PathSpec } from '../../types.ts'
import { SessionState } from '../../workspace/session/session.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'

/** A RAM mount whose stat is handed the index, to write into it late. */
class Indexed extends RAMVFS {
  override readonly handed: Readonly<Partial<Record<string, readonly (keyof Handed)[]>>> = {
    stat: ['index'],
  }
}

/** Wait for an unmount to free `prefix`; it closes the VFS only once its calls finish. */
async function vacated(ws: Workspace, prefix: string): Promise<void> {
  while (ws.registry.tryMountForPrefix(prefix, true) !== null) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function closeLifecycleWorkspace(
  ws: Workspace,
  index: IndexCacheStore,
  observer: IndexCacheStore,
): Promise<void> {
  try {
    await observer.clear()
  } finally {
    await Promise.all([ws.close(), observer === index ? undefined : observer.close()])
  }
}

const cases = ['backend', 'store'].flatMap((phase) =>
  ['setDir', 'setPartialDir'].flatMap((method) =>
    [false, true].map((shadow) => ({ phase, method, shadow })),
  ),
)

for (const type of [IndexType.RAM, IndexType.REDIS]) {
  describe(`index lifecycle (${type})`, () => {
    it
      .skipIf(type === IndexType.REDIS && process.env.REDIS_URL === undefined)
      .each(['readlink', 'rename'])(
      'fences metadata writes from internal %s probes',
      async (op) => {
        const url = process.env.REDIS_URL
        const config: IndexConfig | RedisIndexConfig =
          type === IndexType.REDIS
            ? {
                type,
                ...(url === undefined ? {} : { url }),
                keyPrefix: `lifecycle:${crypto.randomUUID()}:`,
              }
            : { type }
        const vfs = new Indexed()
        const backend: VFS = vfs
        const ws = new Workspace({ '/data': vfs }, { index: config, mode: MountMode.WRITE })
        const index = ws.mount('/data').indexStore
        const observer = type === IndexType.REDIS ? new RedisIndexCacheStore(config) : index
        let enter = (): void => undefined
        let resume = (): void => undefined
        const entered = new Promise<void>((resolve) => {
          enter = resolve
        })
        const release = new Promise<void>((resolve) => {
          resume = resolve
        })
        backend.stat = async (_path, handed) => {
          const index = handed?.index
          if (!(index instanceof IndexCacheStore)) throw new Error('missing index')
          enter()
          await release
          await index.put(
            '/data/stale',
            new FileStat({ name: 'stale', type: FileType.FILE, fingerprint: 'old' }),
          )
          return new FileStat({
            name: 'source',
            type: op === 'rename' ? FileType.DIRECTORY : FileType.FILE,
          })
        }
        const session = new SessionState({
          sessionId: 'agent',
          visibility: { paths: { paths: ['/data/source/private'] } },
        })
        const reading = setCurrentSession(session, () =>
          ws.dispatch(
            op,
            '/data/source',
            op === 'rename' ? [PathSpec.fromStrPath('/data/destination')] : [],
          ),
        ).then(
          () => undefined,
          (err: unknown) => (err instanceof Error && 'code' in err ? err.code : undefined),
        )
        let removing: Promise<void> | undefined
        try {
          await entered
          removing = ws.unmount('/data')
          await vacated(ws, '/data')
          const fresh = ws.addMount('/data', new RAMVFS()).indexStore
          await ws.vfs.readdir('/data')
          await fresh.put(
            '/data/fresh',
            new FileStat({ name: 'fresh', type: FileType.FILE, fingerprint: 'new' }),
          )
          resume()
          expect(await reading).toBe(op === 'rename' ? 'EACCES' : 'EINVAL')
          await removing
          for (const candidate of [observer, fresh]) {
            expect((await candidate.get('/data/stale')).status).toBe(LookupStatus.NOT_FOUND)
          }
          expect((await fresh.get('/data/fresh')).entry?.fingerprint).toBe('new')
        } finally {
          resume()
          await Promise.allSettled([reading, removing])
          await closeLifecycleWorkspace(ws, index, observer)
        }
      },
    )

    it.skipIf(type === IndexType.REDIS && process.env.REDIS_URL === undefined).each(cases)(
      'fences $phase $method writes across mount changes (shadow=$shadow)',
      async ({ phase, method, shadow }) => {
        const url = process.env.REDIS_URL
        const config: IndexConfig | RedisIndexConfig =
          type === IndexType.REDIS
            ? {
                type,
                ...(url === undefined ? {} : { url }),
                keyPrefix: `lifecycle:${crypto.randomUUID()}:`,
              }
            : { type }
        const vfs = new Indexed()
        const backend: VFS = vfs
        const prefix = shadow ? '/' : '/data'
        const ws = new Workspace({ [prefix]: vfs }, { index: config })
        const index = ws.mount(prefix).indexStore
        const observer =
          !shadow && type === IndexType.REDIS ? new RedisIndexCacheStore(config) : index
        const entry = new FileStat({ name: 'stale', type: FileType.FILE, fingerprint: 'old' })
        let enter = (): void => undefined
        let resume = (): void => undefined
        const entered = new Promise<void>((resolve) => {
          enter = resolve
        })
        const release = new Promise<void>((resolve) => {
          resume = resolve
        })
        const pause = async (): Promise<void> => {
          enter()
          await release
        }
        if (phase === 'store') {
          const original = index.refillDir.bind(index)
          vi.spyOn(index, 'refillDir').mockImplementation(async (...args) => {
            await pause()
            return original(...args)
          })
        }
        backend.readdir = async () => {
          if (phase === 'backend') await pause()
          return new DirListing({ entries: [entry], partial: method === 'setPartialDir' })
        }
        const reading = ws.vfs.readdir('/data')
        let changing: Promise<unknown> | undefined
        const replacement = new RAMVFS()
        replacement.store.files.set('/own', new TextEncoder().encode('own\n'))
        try {
          await entered
          let changed = false
          if (shadow) {
            ws.addMount('/data', replacement)
            changing = ws.vfs.readdir('/data').then(() => {
              changed = true
            })
          } else {
            changing = ws.unmount('/data').then(() => {
              changed = true
            })
          }
          await Promise.resolve()
          if (phase === 'store') {
            expect(changed).toBe(false)
            resume()
          }
          if (shadow) {
            await changing
          } else {
            await vacated(ws, '/data')
            ws.addMount('/data', replacement)
            await ws.vfs.readdir('/data')
          }
          const fresh = ws.mount('/data').indexStore
          await fresh.put(
            '/data/fresh',
            new FileStat({ name: 'fresh', type: FileType.FILE, fingerprint: 'new' }),
          )
          resume()
          await reading
          await changing
          for (const candidate of [observer, fresh]) {
            expect((await candidate.get('/data/stale')).status).toBe(LookupStatus.NOT_FOUND)
            expect((await candidate.listDir('/data')).entries ?? []).not.toContain('/data/stale')
            const listing = await candidate.listDir('/data')
            // One redis keyspace backs every mount, so each handle reads the
            // replacement's own listing; ram gives each mount its own store.
            const shares = candidate === fresh || type === IndexType.REDIS
            const own = shares ? ['/data/own'] : null
            expect([listing.entries ?? null, listing.partialEntries ?? null]).toEqual([own, null])
          }
          expect((await fresh.get('/data/fresh')).entry?.fingerprint).toBe('new')
        } finally {
          resume()
          await Promise.allSettled([reading, changing])
          await closeLifecycleWorkspace(ws, index, observer)
        }
      },
    )
  })
}

it('filters seeded snapshots and entries through mount ownership', async () => {
  const store = new RAMIndexCacheStore()
  const cache = new RAMFileCacheStore()
  let active = true
  const view = new IndexView(
    store,
    cache,
    '/data',
    (path) => active && (path === '/data' || path === '/data/a'),
  )
  const entry = new FileStat({ name: 'a', type: FileType.FILE, fingerprint: 'a' })
  try {
    view.seed(
      new Map([
        ['/data/a', entry],
        ['/data/hidden', entry],
      ]),
      new Map([['/data', ['/data/a', '/data/hidden']]]),
      new Date(Date.now() + 3600000),
    )
    expect((await view.listDir('/data')).entries).toEqual(['/data/a'])
    expect([...(await view.entries())].map(([path]) => path)).toEqual(['/data/a'])
    active = false
    expect(await view.entries()).toEqual(new Map())
    view.seed(new Map([['/data/late', entry]]), new Map(), new Date())
    expect((await store.get('/data/late')).status).toBe(LookupStatus.NOT_FOUND)
  } finally {
    await cache.close()
  }
})

const ROW = new FileStat({ name: 'a', type: FileType.FILE, fingerprint: 'a' })

function settleWithin<T>(work: Promise<T>, ms: number): Promise<'done' | 'pending'> {
  return Promise.race([
    work.then(() => 'done' as const),
    new Promise<'pending'>((resolve) => {
      setTimeout(() => {
        resolve('pending')
      }, ms)
    }),
  ])
}

/** Take the workspace mutation lock the way a shell glob does, until released. */
function holdMutation(cache: RAMFileCacheStore): {
  entered: Promise<void>
  release: () => void
  done: Promise<void>
} {
  let enter = (): void => undefined
  let release = (): void => undefined
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const done = mutationLock(cache, async () => {
    enter()
    await gate
  })
  return { entered, release, done }
}

const FENCED: [string, (view: IndexView) => Promise<unknown>][] = [
  ['replaceIfUnchanged', (view) => view.replaceIfUnchanged('/data/a', JSON.stringify(ROW), ROW)],
  ['get', (view) => view.get('/data/a')],
  ['getMany', (view) => view.getMany(['/data/a'])],
  ['listDir', (view) => view.listDir('/data')],
  ['readDirs', (view) => view.readDirs(['/data'])],
  ['heldDirs', (view) => view.heldDirs(['/data'])],
  ['refillDirs', (view) => view.refillDirs([['/data', [['a', ROW]]]], '')],
  ['put', (view) => view.put('/data/a', ROW)],
  ['setDir', (view) => view.setDir('/data', [['a', ROW]])],
  ['setPartialDir', (view) => view.setPartialDir('/data', [['a', ROW]])],
  ['entries', (view) => view.entries()],
  ['invalidateDir', (view) => view.invalidateDir('/data')],
  ['invalidatePrefix', (view) => view.invalidatePrefix('/data')],
  ['invalidate', (view) => view.invalidate()],
  ['holdsSubtree', (view) => view.holdsSubtree('/data')],
]

describe('a lock-held view', () => {
  it.each(FENCED)('%s completes while its caller holds the mutation lock', async (_, call) => {
    const cache = new RAMFileCacheStore()
    const view = new IndexView(new RAMIndexCacheStore(), cache, '/data', () => true, {
      locked: true,
    })
    const held = holdMutation(cache)
    try {
      await held.entered
      expect(await settleWithin(call(view), 1000)).toBe('done')
    } finally {
      held.release()
      await held.done
      await cache.close()
    }
  })

  it.each(FENCED)('%s on an unlocked view waits for the mutation lock', async (_, call) => {
    const cache = new RAMFileCacheStore()
    const view = new IndexView(new RAMIndexCacheStore(), cache, '/data', () => true)
    const held = holdMutation(cache)
    try {
      await held.entered
      const pending = call(view)
      expect(await settleWithin(pending, 20)).toBe('pending')
      held.release()
      expect(await settleWithin(pending, 1000)).toBe('done')
    } finally {
      held.release()
      await held.done
      await cache.close()
    }
  })

  it.each([false, true])('keeps the ownership fence (owns=%s)', async (owned) => {
    const cache = new RAMFileCacheStore()
    const store = new RAMIndexCacheStore()
    const view = new IndexView(store, cache, '/data', () => owned, { locked: true })
    const held = holdMutation(cache)
    try {
      await held.entered
      expect(await settleWithin(view.put('/data/p', ROW), 1000)).toBe('done')
      expect(await settleWithin(view.setDir('/data/full', [['a', ROW]]), 1000)).toBe('done')
      expect(await settleWithin(view.setPartialDir('/data/part', [['a', ROW]]), 1000)).toBe('done')
    } finally {
      held.release()
      await held.done
    }
    try {
      if (owned) {
        expect((await store.get('/data/p')).entry?.fingerprint).toBe('a')
        expect((await store.listDir('/data/full')).entries).toEqual(['/data/full/a'])
        expect((await store.listDir('/data/part')).partialEntries).toEqual(['/data/part/a'])
      } else {
        expect(await store.entries()).toEqual(new Map())
        expect((await store.listDir('/data/full')).status).toBe(LookupStatus.NOT_FOUND)
        expect((await store.listDir('/data/part')).status).toBe(LookupStatus.NOT_FOUND)
      }
    } finally {
      await cache.close()
    }
  })
})

it('declines a cached tree over the limit without losing its listing', async () => {
  const store = new RAMIndexCacheStore()
  await store.setDir('/data', [['d', new FileStat({ name: 'd', type: FileType.DIRECTORY })]])
  await store.setDir('/data/d', [
    ['a', ROW],
    ['b', ROW.with({ name: 'b' })],
  ])
  for (const index of [
    store,
    new IndexView(store, new RAMFileCacheStore(), '/data', () => true),
    new IndexView(store, new RAMFileCacheStore(), '/data', () => true, { ownsByPrefix: true }),
  ]) {
    expect(await index.storedTree('/absent', 1)).toBeNull()
    await expect(index.storedTree('/data', 2)).rejects.toMatchObject({ code: 'ENOTSUP' })
    const tree = await index.storedTree('/data', 3)
    expect([...(tree?.keys() ?? [])].sort()).toEqual(['d', 'd/a', 'd/b'])
    expect(tree).toEqual(await index.storedTree('/data'))
  }
  expect(await store.storedTree('/data/d', 1, true)).toEqual(new Map([['a', ROW]]))
  expect(await store.storedTree('/data/d', 0, true)).toEqual(new Map())
  await store.setDir('/data/d', [
    ['b', ROW.with({ name: 'b' })],
    ['a', ROW],
  ])
  expect(await store.storedTree('/data/d', 1, true)).toBeNull()
})

// Ownership a callback decides key by key is asked of it for each key; only
// a view told its prefix and nested mounts say it all reads in one call.
it('never reads a key the callback refuses', async () => {
  const store = new RAMIndexCacheStore()
  await store.setDir('/data', [
    ['open', ROW.with({ name: 'open' })],
    ['private', ROW.with({ name: 'private' })],
  ])
  const view = new IndexView(
    store,
    new RAMFileCacheStore(),
    '/data',
    (key) => key !== '/data/private',
  )
  expect(await view.storedStat('/data/private')).toBeNull()
  expect(await view.storedTree('/data')).toBeNull()
  expect([...(await view.getMany(['/data/open', '/data/private'])).keys()]).toEqual(['/data/open'])
})

// An awaiting store read is a window a mount can retire in; the RAM store
// reads in one call, so a store that awaits stands for every other kind.
it('filters batch paths before and after the read', async () => {
  const store = new RedisIndexCacheStore({
    ttl: 600,
    keyPrefix: `view-batch:${crypto.randomUUID()}:`,
  })
  const owned = new Set(['/data/a', '/data/retired', '/data/unrequested'])
  let enter = (): void => undefined
  let release = (): void => undefined
  const entered = new Promise<void>((resolve) => {
    enter = resolve
  })
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const getMany = vi.spyOn(store, 'getMany').mockImplementation(async () => {
    enter()
    await gate
    return new Map([
      ['/data/a', ROW],
      ['/data/retired', ROW.with({ name: 'retired' })],
      ['/data/nested/f', ROW.with({ name: 'f' })],
      ['/data/unrequested', ROW.with({ name: 'unrequested' })],
    ])
  })
  const view = new IndexView(store, new RAMFileCacheStore(), '/data', (key) => owned.has(key))
  const reading = view.getMany(['/data/a', '/data/nested/f', '/data/retired', '/data/a'])
  try {
    expect(await settleWithin(entered, 1000)).toBe('done')
    expect(getMany.mock.calls).toEqual([[['/data/a', '/data/retired']]])
    owned.delete('/data/retired')
    release()
    expect(await reading).toEqual(new Map([['/data/a', ROW]]))
  } finally {
    release()
    await reading
  }
})

it('never forwards an empty or retired batch to the store', async () => {
  const store = new RAMIndexCacheStore()
  const getMany = vi.spyOn(store, 'getMany')
  const cache = new RAMFileCacheStore()
  const active = new IndexView(store, cache, '/data', () => true)
  const retired = new IndexView(store, cache, '/data', () => false)
  expect(await active.getMany([])).toEqual(new Map())
  expect(await retired.getMany(['/data/a'])).toEqual(new Map())
  expect(getMany).not.toHaveBeenCalled()
})

const T0 = Date.parse('2026-01-01T00:00:00Z') / 1000
const YEAR = 365 * 24 * 60 * 60

type Explicit = 'none' | 'year' | 'epoch'

function expiryOf(explicit: Explicit, clock: ManualClock): Date | undefined {
  if (explicit === 'year') return new Date((clock.now() + YEAR) * 1000)
  if (explicit === 'epoch') return new Date(0)
  return undefined
}

class ExpirySpy extends RAMIndexCacheStore {
  readonly asked: (Date | null | undefined)[] = []
  override setDir(
    path: string,
    entries: readonly [string, FileStat][],
    expiredAt?: Date | null,
    options?: SetDirOptions,
  ): Promise<Evicted[]> {
    this.asked.push(expiredAt)
    return super.setDir(path, entries, expiredAt, options)
  }
  override setPartialDir(
    path: string,
    entries: readonly [string, FileStat][],
    expiredAt?: Date | null,
  ): Promise<void> {
    this.asked.push(expiredAt)
    return super.setPartialDir(path, entries, expiredAt)
  }
}

describe('the view caps listing expiry at the mount ttl', () => {
  let clock: ManualClock
  beforeEach(() => {
    clock = new ManualClock(T0)
  })

  // [row, store ttl, read ttl, explicit expiry, seconds after the write, live]
  const ROWS: [number, number, number | undefined, Explicit, number, boolean][] = [
    [1, 86400, 2, 'none', 3, false],
    [2, 86400, 2, 'none', 1, true],
    [3, 60, 600, 'none', 61, false],
    [4, 60, 600, 'none', 59, true],
    [5, 0, 600, 'none', 0, false],
    [6, 86400, 2, 'year', 3, false],
    [7, 60, 600, 'year', 61, true],
    [8, 86400, 2, 'epoch', 0, false],
    [9, 86400, undefined, 'none', 3, true],
    [10, 86400, undefined, 'year', 3, true],
  ]
  for (const method of ['setDir', 'setPartialDir'] as const) {
    it.each(ROWS)(
      `${method} row %i: store ttl %d, read ttl %s, expiry %s, +%ds -> live=%s`,
      async (_row, storeTtl, readTtl, explicit, after, live) => {
        const cache = new RAMFileCacheStore()
        const store = new RAMIndexCacheStore({ ttl: storeTtl, clock })
        const view = new IndexView(
          store,
          cache,
          '/data',
          () => true,
          readTtl === undefined ? {} : { readTtl },
        )
        try {
          await view[method]('/data', [['a', ROW]], expiryOf(explicit, clock))
          clock.advance(after)
          const listing = await store.listDir('/data')
          if (live) expect(listing.status ?? 'live').toBe('live')
          else expect(listing.status).toBe(LookupStatus.EXPIRED)
        } finally {
          await cache.close()
        }
      },
    )

    it(`${method} row 11: takes now at the write, not at construction`, async () => {
      const cache = new RAMFileCacheStore()
      const store = new RAMIndexCacheStore({ ttl: 86400, clock })
      const view = new IndexView(store, cache, '/data', () => true, { readTtl: 2 })
      try {
        clock.advance(5)
        await view[method]('/data', [['a', ROW]])
        clock.advance(1)
        expect((await store.listDir('/data')).status ?? 'live').toBe('live')
        clock.advance(2)
        expect((await store.listDir('/data')).status).toBe(LookupStatus.EXPIRED)
      } finally {
        await cache.close()
      }
    })

    it(`${method} passes the writer's expiry through when the cap does not bite`, async () => {
      const cache = new RAMFileCacheStore()
      const store = new ExpirySpy({ ttl: 60, clock })
      const view = new IndexView(store, cache, '/data', () => true, { readTtl: 600 })
      try {
        await view[method]('/data', [['a', ROW]])
        expect(store.asked).toHaveLength(1)
        expect(store.asked[0] ?? null).toBeNull()
      } finally {
        await cache.close()
      }
    })

    it(`${method} hands the store a deadline when the cap bites`, async () => {
      const cache = new RAMFileCacheStore()
      const store = new ExpirySpy({ ttl: 86400, clock })
      const view = new IndexView(store, cache, '/data', () => true, { readTtl: 2 })
      try {
        await view[method]('/data', [['a', ROW]])
        expect(store.asked).toHaveLength(1)
        expect(store.asked[0]).toBeInstanceOf(Date)
      } finally {
        await cache.close()
      }
    })
  }

  it('clamps a seed for every folder', async () => {
    const cache = new RAMFileCacheStore()
    const store = new RAMIndexCacheStore({ ttl: 86400, clock })
    const view = new IndexView(store, cache, '/data', () => true, { readTtl: 2 })
    try {
      view.seed(
        new Map([
          ['/data/a', ROW],
          ['/data/b/a', ROW],
        ]),
        new Map([
          ['/data', ['/data/a', '/data/b']],
          ['/data/b', ['/data/b/a']],
          ['/data/c', []],
        ]),
        new Date((clock.now() + YEAR) * 1000),
      )
      clock.advance(3)
      for (const dir of ['/data', '/data/b', '/data/c'])
        expect((await store.listDir(dir)).status, dir).toBe(LookupStatus.EXPIRED)
    } finally {
      await cache.close()
    }
  })

  it('keeps an epoch-zero seed expired', async () => {
    const cache = new RAMFileCacheStore()
    const store = new RAMIndexCacheStore({ ttl: 86400, clock })
    const view = new IndexView(store, cache, '/data', () => true, { readTtl: 2 })
    try {
      view.seed(new Map([['/data/a', ROW]]), new Map([['/data', ['/data/a']]]), new Date(0))
      expect((await store.listDir('/data')).status).toBe(LookupStatus.EXPIRED)
    } finally {
      await cache.close()
    }
  })

  it('takes the deadline after waiting for the mutation lock', async () => {
    const cache = new RAMFileCacheStore()
    const store = new RAMIndexCacheStore({ ttl: 86400, clock })
    const view = new IndexView(store, cache, '/data', () => true, { readTtl: 2 })
    const held = holdMutation(cache)
    try {
      await held.entered
      const writing = view.setDir('/data', [['a', ROW]])
      clock.advance(1.5)
      held.release()
      await writing
      clock.advance(1)
      expect((await store.listDir('/data')).status ?? 'live').toBe('live')
      clock.advance(1.1)
      expect((await store.listDir('/data')).status).toBe(LookupStatus.EXPIRED)
    } finally {
      held.release()
      await held.done
      await cache.close()
    }
  })
})

describe('IndexView cleanup after a re-list', () => {
  const row = (name: string, kind = 'file'): FileStat =>
    new FileStat({
      name,
      type: kind === 'folder' ? FileType.DIRECTORY : FileType.FILE,
      fingerprint: name,
    })

  function evicted(): [Evicted[], (gone: readonly Evicted[]) => Promise<void>] {
    const seen: Evicted[] = []
    return [
      seen,
      (gone) => {
        seen.push(...gone)
        return Promise.resolve()
      },
    ]
  }

  it('hands each dropped child to cleanup', async () => {
    const [seen, onGone] = evicted()
    const view = new IndexView(
      new RAMIndexCacheStore(),
      new RAMFileCacheStore(),
      '/data',
      () => true,
      { onGone },
    )
    await view.setDir('/data', [
      ['a', row('a')],
      ['sub', row('sub', 'folder')],
    ])
    await view.setDir('/data', [])
    expect(seen).toEqual([
      { path: '/data/a', folder: false },
      { path: '/data/sub', folder: true },
    ])
  })

  it('hands nothing to cleanup for a window', async () => {
    const [seen, onGone] = evicted()
    const view = new IndexView(
      new RAMIndexCacheStore(),
      new RAMFileCacheStore(),
      '/data',
      () => true,
      { onGone },
    )
    await view.setDir('/data', [['a', row('a')]])
    await view.setDir('/data', [], null, { window: true })
    expect(seen).toEqual([])
  })

  // A nested mount took /data/n after the parent listed it.
  it('skips a key the mount no longer owns', async () => {
    const [seen, onGone] = evicted()
    const owned = new Set(['/data', '/data/a', '/data/n'])
    const view = new IndexView(
      new RAMIndexCacheStore(),
      new RAMFileCacheStore(),
      '/data',
      (k) => owned.has(k),
      {
        onGone,
      },
    )
    await view.setDir('/data', [
      ['a', row('a')],
      ['n', row('n')],
    ])
    owned.delete('/data/n')
    // What setDir hands back is filtered too, not only what cleanup sees.
    expect(await view.setDir('/data', [])).toEqual([{ path: '/data/a', folder: false }])
    expect(seen).toEqual([{ path: '/data/a', folder: false }])
  })

  // The mount table can change between the fenced write and the cleanup.
  it('rechecks ownership after the write', async () => {
    const [seen, onGone] = evicted()
    const owned = new Set(['/data', '/data/a'])
    const store = new RAMIndexCacheStore()
    const view = new IndexView(store, new RAMFileCacheStore(), '/data', (k) => owned.has(k), {
      onGone,
    })
    await view.setDir('/data', [['a', row('a')]])
    const original = store.setDir.bind(store)
    vi.spyOn(store, 'setDir').mockImplementation(async (...args) => {
      const gone = await original(...args)
      owned.delete('/data/a')
      return gone
    })
    await view.setDir('/data', [])
    expect(seen).toEqual([])
  })

  // Cleanup evicts file-cache entries; inside the fence it would wait on the
  // lock its own write holds.
  it('runs cleanup after the fence', async () => {
    const cache = new RAMFileCacheStore()
    const done: string[] = []
    const view = new IndexView(new RAMIndexCacheStore(), cache, '/data', () => true, {
      onGone: (gone) =>
        mutationLock(cache, () => {
          done.push(...gone.map((child) => child.path))
          return Promise.resolve()
        }),
    })
    await view.setDir('/data', [['a', row('a')]])
    await view.setDir('/data', [])
    expect(done).toEqual(['/data/a'])
  })

  it('hands owned reported keys to cleanup', async () => {
    const [seen, onGone] = evicted()
    const view = new IndexView(
      new RAMIndexCacheStore(),
      new RAMFileCacheStore(),
      '/data',
      (k) => k !== '/data/n',
      {
        onGone,
      },
    )
    await view.reportGone([
      { path: '/data/a', folder: false },
      { path: '/data/n', folder: true },
    ])
    expect(seen).toEqual([{ path: '/data/a', folder: false }])
  })

  it('treats reportGone on a raw store as a no-op', async () => {
    await new RAMIndexCacheStore().reportGone([{ path: '/a', folder: false }])
  })
})

describe('the listing gate', () => {
  const row = (name: string): FileStat =>
    new FileStat({ name, type: FileType.FILE, fingerprint: name })

  function gate(answer: boolean): [string[], (key: string) => Promise<boolean>] {
    const asked: string[] = []
    return [
      asked,
      (key) => {
        asked.push(key)
        return Promise.resolve(answer)
      },
    ]
  }

  function storeOf(kind: string): IndexCacheStore {
    const url = process.env.REDIS_URL
    return kind === 'ram'
      ? new RAMIndexCacheStore({ ttl: 600 })
      : new RedisIndexCacheStore({
          ttl: 600,
          ...(url === undefined ? {} : { url }),
          keyPrefix: `view-gate:${crypto.randomUUID()}:`,
        })
  }

  // Refusing is not dropping: the listing stays for the re-list to diff
  // against, and every reader already re-lists an EXPIRED answer.
  for (const kind of ['ram', 'redis']) {
    it.skipIf(kind === 'redis' && process.env.REDIS_URL === undefined).each([false, true])(
      `${kind}: a refused listing reads expired and stays stored (partial=%s)`,
      async (partial) => {
        const [asked, mayServeListing] = gate(false)
        const store = storeOf(kind)
        try {
          const view = new IndexView(store, new RAMFileCacheStore(), '/data', () => true, {
            mayServeListing,
          })
          if (partial) await view.setPartialDir('/data', [['a', row('a')]])
          else await view.setDir('/data', [['a', row('a')]])
          expect((await view.listDir('/data')).status).toBe(LookupStatus.EXPIRED)
          expect(asked).toEqual(['/data'])
          const stored = await store.listDir('/data')
          expect(partial ? stored.partialEntries : stored.entries).toEqual(['/data/a'])
        } finally {
          await store.close()
        }
      },
    )
  }

  function versionGate(answer: boolean): {
    asked: [string, string | null][]
    answer: boolean
    call: (key: string, version: string | null) => Promise<boolean>
  } {
    const spy = {
      asked: [] as [string, string | null][],
      answer,
      call: (key: string, version: string | null) => {
        spy.asked.push([key, version])
        return Promise.resolve(spy.answer)
      },
    }
    return spy
  }

  it('hands the gate the stored version', async () => {
    const spy = versionGate(true)
    const view = new IndexView(
      new RAMIndexCacheStore(),
      new RAMFileCacheStore(),
      '/data',
      () => true,
      {
        mayServeListing: spy.call,
      },
    )
    await view.setDir('/data', [['a', row('a')]], undefined, { version: 'v1' })
    await view.setPartialDir('/data/p', [['b', row('b')]])
    await view.listDir('/data')
    await view.listDir('/data/p')
    expect(spy.asked).toEqual([
      ['/data', 'v1'],
      ['/data/p', null],
    ])
  })

  it('a refusal keeps the version for the next serve', async () => {
    const spy = versionGate(false)
    const store = storeOf('ram')
    try {
      const view = new IndexView(store, new RAMFileCacheStore(), '/data', () => true, {
        mayServeListing: spy.call,
      })
      await view.setDir('/data', [['a', row('a')]], undefined, { version: 'v1' })
      expect((await view.listDir('/data')).status).toBe(LookupStatus.EXPIRED)
      spy.answer = true
      const served = await view.listDir('/data')
      expect(served.entries).toEqual(['/data/a'])
      expect(served.version).toBe('v1')
      expect(spy.asked).toEqual([
        ['/data', 'v1'],
        ['/data', 'v1'],
      ])
    } finally {
      await store.clear()
      await store.close()
    }
  })

  it('passes a served listing through', async () => {
    const [, mayServeListing] = gate(true)
    const view = new IndexView(
      new RAMIndexCacheStore(),
      new RAMFileCacheStore(),
      '/data',
      () => true,
      { mayServeListing },
    )
    await view.setDir('/data', [['a', row('a')]])
    expect((await view.listDir('/data')).entries).toEqual(['/data/a'])
  })

  it('asks only about a listing the store has', async () => {
    const [asked, mayServeListing] = gate(false)
    const store = new RAMIndexCacheStore()
    const owned = new Set(['/data', '/data/old'])
    const view = new IndexView(
      store,
      new RAMFileCacheStore(),
      '/data',
      (key) => owned.has(key) || key.startsWith('/data/x'),
      { mayServeListing },
    )
    expect((await view.listDir('/data/x')).status).toBe(LookupStatus.NOT_FOUND)
    await store.setDir('/data/old', [['a', row('a')]], new Date(Date.now() - 1000))
    expect((await view.listDir('/data/old')).status).toBe(LookupStatus.EXPIRED)
    expect((await view.listDir('/elsewhere')).status).toBe(LookupStatus.NOT_FOUND)
    expect(asked).toEqual([])
  })

  it('keeps a listing whose ownership went during the read NOT_FOUND', async () => {
    const [asked, mayServeListing] = gate(false)
    const store = new RAMIndexCacheStore()
    const owned = new Set(['/data'])
    await store.setDir('/data', [['a', row('a')]])
    const original = store.listDir.bind(store)
    vi.spyOn(store, 'listDir').mockImplementation(async (key, child) => {
      const result = await original(key, child)
      owned.clear()
      return result
    })
    const view = new IndexView(store, new RAMFileCacheStore(), '/data', (key) => owned.has(key), {
      mayServeListing,
    })
    expect((await view.listDir('/data')).status).toBe(LookupStatus.NOT_FOUND)
    expect(asked).toEqual([])
  })

  // Task 1.3's gate stats the backend; inside the mutation fence it would
  // hold every writer of the mount for that round trip.
  it('runs outside the fence', async () => {
    const cache = new RAMFileCacheStore()
    let enter = (): void => undefined
    let release = (): void => undefined
    const entered = new Promise<void>((resolve) => {
      enter = resolve
    })
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const view = new IndexView(new RAMIndexCacheStore(), cache, '/data', () => true, {
      mayServeListing: async () => {
        enter()
        await released
        return true
      },
    })
    await view.setDir('/data', [['a', row('a')]])
    const reading = view.listDir('/data')
    try {
      expect(await settleWithin(entered, 2000)).toBe('done')
      expect(
        await settleWithin(
          mutationLock(cache, () => Promise.resolve()),
          2000,
        ),
      ).toBe('done')
    } finally {
      release()
    }
    expect((await reading).entries).toEqual(['/data/a'])
  })

  // The note is what lets the same command trust the listing; noting it
  // before the store holds it would trust a listing another reader sees
  // half-written.
  it('notes every written folder after its write', async () => {
    const noted: string[] = []
    const store = new RAMIndexCacheStore()
    const original = store.setDir.bind(store)
    vi.spyOn(store, 'setDir').mockImplementation((...args) => {
      expect(noted).toEqual([])
      return original(...args)
    })
    const view = new IndexView(store, new RAMFileCacheStore(), '/data', () => true, {
      noteWritten: (folder) => noted.push(folder),
    })
    await view.setDir('/data', [['a', row('a')]])
    await view.setPartialDir('/data/p', [['b', row('b')]])
    view.seed(
      new Map([['/data/s/c', row('c')]]),
      new Map([
        ['/data/s', ['/data/s/c']],
        ['/data/t', []],
      ]),
      new Date(Date.now() + 3600000),
    )
    expect(noted).toEqual(['/data', '/data/p', '/data/s', '/data/t'])
  })
})

describe('a view probing for a subtree', () => {
  it.each([true, false])('answers from its store (owns=%s)', async (owned) => {
    const cache = new RAMFileCacheStore()
    const holding = new RAMIndexCacheStore()
    await holding.setDir('/data/dir/sub', [['f', ROW]])
    const view = new IndexView(holding, cache, '/data', () => owned)
    expect(await view.holdsSubtree('/data/dir')).toBe(true)
    const empty = new IndexView(new RAMIndexCacheStore(), cache, '/data', () => owned)
    expect(await empty.holdsSubtree('/data/dir')).toBe(false)
    await cache.close()
  })
})

describe('hints through a view', () => {
  // The probe hints through mount.index, the view, not its raw store: a row
  // the view does not own is no lead.
  it('a scratch store hints only what its view owns', async () => {
    const raw = new RAMIndexCacheStore()
    await raw.setDir('/data', [['a', ROW]])
    const owned = new IndexView(raw, new RAMFileCacheStore(), '/data', () => true)
    const foreign = new IndexView(raw, new RAMFileCacheStore(), '/data', () => false)
    expect(await new ListingCheckStore({ hints: owned }).hint('/data/a')).not.toBeNull()
    expect(await new ListingCheckStore({ hints: foreign }).hint('/data/a')).toBeNull()
  })
})

it.each([false, true])('conditional replacement keeps ownership: %s', async (owned) => {
  const store = new RAMIndexCacheStore()
  await store.put('/data/a', ROW)
  const old = (await store.get('/data/a')).entry

  if (old == null) throw new Error('missing seeded row')
  const view = new IndexView(store, new RAMFileCacheStore(), '/data', () => owned)
  expect(
    await view.replaceIfUnchanged('/data/a', JSON.stringify(old), old.with({ fingerprint: 'new' })),
  ).toBe(owned)
  expect((await store.get('/data/a')).entry?.fingerprint).toBe(owned ? 'new' : old.fingerprint)
})

it('a failed point observation does not serve a known stale listing', async () => {
  const index = new RAMIndexCacheStore()
  const view = new IndexView(index, new RAMFileCacheStore(), '/data', () => true)
  const row = new FileStat({ name: 'old', type: FileType.FILE })
  await index.setDir('/other', [['keep', row]])
  await index.setDir('/data', [['old', row]])
  const failure = vi
    .spyOn(index, 'invalidateMissing')
    .mockRejectedValueOnce(new Error('unavailable'))
  await expect(view.invalidateMissing(['/data/new'])).rejects.toThrow('unavailable')
  expect((await view.listDir('/data')).status).toBe(LookupStatus.EXPIRED)
  failure.mockRestore()
  await view.invalidateMissing(['/data/new'])
  expect((await index.listDir('/other')).entries).toEqual(['/other/keep'])
  await view.setDir('/data', [['new', new FileStat({ name: 'new', type: FileType.FILE })]])
  expect((await view.listDir('/data')).entries).toEqual(['/data/new'])
})

it('failed observation recovery cannot touch a replacement mount', async () => {
  const index = new RAMIndexCacheStore()
  let owned = true
  const view = new IndexView(index, new RAMFileCacheStore(), '/data', () => owned)
  const failure = vi
    .spyOn(index, 'invalidateMissing')
    .mockRejectedValueOnce(new Error('unavailable'))
  await expect(view.invalidateMissing(['/data/new'])).rejects.toThrow('unavailable')
  failure.mockRestore()
  owned = false
  await index.setDir('/data', [
    ['replacement', new FileStat({ name: 'replacement', type: FileType.FILE })],
  ])
  expect(await view.invalidateMissing(['/data/new'])).toBe(false)
  await view.refillToken()
  expect((await index.listDir('/data')).entries).toEqual(['/data/replacement'])
})

it('drops a guarded refill if the fetch loses its generation while publishing', async () => {
  const index = new RAMIndexCacheStore()
  const view = new IndexView(index, new RAMFileCacheStore(), '/data', () => true)
  const row = new FileStat({ name: 'old', type: FileType.FILE })
  let current = true
  const refill = index.refillDir.bind(index)
  vi.spyOn(index, 'refillDir').mockImplementation(async (...args) => {
    current = false
    return refill(...args)
  })
  const token = await view.refillToken()
  expect(await view.refillDir('/data/a', [['old', row]], token, null, {}, () => current)).toBeNull()
  expect((await view.listDir('/data/a')).status).toBe(LookupStatus.NOT_FOUND)
})

it('listing refills recover a failed observation scope', async () => {
  const index = new RAMIndexCacheStore()
  const view = new IndexView(
    index,
    new RAMFileCacheStore(),
    '/data',
    (p) => !p.startsWith('/data/nested'),
    { excludedPrefixes: () => ['/data/nested'] },
  )
  const row = new FileStat({ name: 'old', type: FileType.FILE })
  await index.setDir('/data', [['old', row]])
  await index.setDir('/other', [['keep', row]])
  await index.setDir('/data/nested', [['keep', row]])
  const old = await view.refillToken()
  const failure = vi
    .spyOn(index, 'invalidateMissing')
    .mockRejectedValueOnce(new Error('unavailable'))
  await expect(view.invalidateMissing(['/data/new'])).rejects.toThrow('unavailable')
  failure.mockRestore()
  expect(await view.refillDir('/data', [['old', row]], old)).toBe(null)
  const fresh = await view.refillToken()
  expect(await view.refillDir('/data', [['old', row]], old)).toBe(null)
  expect(await view.refillDir('/data', [['new', row]], fresh)).toEqual([
    { path: '/data/old', folder: false },
  ])
  expect((await view.listDir('/data')).entries).toEqual(['/data/new'])
  expect((await index.listDir('/other')).entries).toEqual(['/other/keep'])
  expect((await index.listDir('/data/nested')).entries).toEqual(['/data/nested/keep'])
})

describe('a tree through a view', () => {
  const file = (name: string): FileStat => ROW.with({ name })
  const dir = (name: string): FileStat => new FileStat({ name, type: FileType.DIRECTORY })
  const NESTED = '/data/sub/nested'
  const TREE: [string, [string, FileStat][]][] = [
    [
      '/data',
      [
        ['a', file('a')],
        ['sub', dir('sub')],
      ],
    ],
    [
      '/data/sub',
      [
        ['x', file('x')],
        ['nested', dir('nested')],
      ],
    ],
    [NESTED, [['theirs', file('theirs')]]],
  ]
  const KINDS = ['ram', ...(process.env.REDIS_URL === undefined ? [] : ['redis'])]

  async function withStore(
    kind: string,
    fn: (store: IndexCacheStore) => Promise<void>,
  ): Promise<void> {
    const url = process.env.REDIS_URL
    const store =
      kind === 'ram'
        ? new RAMIndexCacheStore({ ttl: 600 })
        : new RedisIndexCacheStore({
            ttl: 600,
            ...(url === undefined ? {} : { url }),
            keyPrefix: `view-tree:${crypto.randomUUID()}:`,
          })
    try {
      await fn(store)
    } finally {
      await store.clear()
      await store.close()
    }
  }

  // Twin of test_a_tree_stays_out_of_a_nested_mount.
  it.each(KINDS)('stays out of a nested mount (%s)', (kind) =>
    withStore(kind, async (store) => {
      const noted: string[] = []
      await store.setDir(NESTED, [['kept', file('kept')]])
      const view = new IndexView(
        store,
        new RAMFileCacheStore(),
        '/data',
        (key) => key !== NESTED && !key.startsWith(`${NESTED}/`),
        { noteWritten: (folder) => noted.push(folder), excludedPrefixes: () => [NESTED] },
      )
      const written = await view.refillDirs(TREE, await view.refillToken())
      expect([...written.keys()]).toEqual(['/data', '/data/sub'])
      expect(noted).toEqual(['/data', '/data/sub'])
      const names = async (): Promise<string[]> => [
        ...((await view.storedTree('/data')) ?? new Map<string, FileStat>()).keys(),
      ]
      expect(await names()).toEqual(['a', 'sub', 'sub/x'])
      expect((await store.listDir(NESTED)).entries).toEqual([`${NESTED}/kept`])
      // Listed while nothing was mounted there, and mounted since.
      await store.setDir('/data/sub', TREE[1]?.[1] ?? [])
      expect(await names()).toEqual(['a', 'sub', 'sub/x'])
      expect(await view.storedTree(NESTED)).toBeNull()
      expect([...(await view.heldDirs([NESTED, '/data'])).keys()]).toEqual(['/data'])
    }),
  )

  // Twin of test_a_tree_write_replaces_only_what_the_gate_refuses.
  it.each(KINDS)('replaces only what the gate refuses (%s)', (kind) =>
    withStore(kind, async (store) => {
      const asked: [string, string | null][] = []
      const gone: Evicted[] = []
      const cache = new RAMFileCacheStore()
      const view = new IndexView(store, cache, '/data', () => true, {
        // Outside the fence, or this would wait for its own caller.
        onGone: (children) =>
          mutationLock(cache, () => {
            gone.push(...children)
            return Promise.resolve()
          }),
        mayServeListing: (folder, version) => {
          asked.push([folder, version])
          return Promise.resolve(version === 'pinned')
        },
      })
      const token = await store.refillToken()
      await store.setDir('/data', [['stale', file('stale')]], null, { version: 'old' })
      await store.setDir('/data/sub', [['kept', file('kept')]], null, { version: 'pinned' })
      const written = await view.refillDirs(TREE, token)
      expect(gone).toEqual([{ path: '/data/stale', folder: false }])
      expect(written).toEqual(
        new Map([
          ['/data', gone],
          [NESTED, []],
        ]),
      )
      expect(asked).toEqual([
        ['/data', 'old'],
        ['/data/sub', 'pinned'],
      ])
      expect((await store.listDir('/data/sub')).entries).toEqual(['/data/sub/kept'])
    }),
  )

  // Twin of test_a_tree_asks_the_gate_of_a_folder_as_it_opens_it.
  it.each(KINDS)('asks the gate of a folder as it opens it (%s)', (kind) =>
    withStore(kind, async (store) => {
      const asked: string[] = []
      await store.refillDirs(TREE, await store.refillToken())
      const view = new IndexView(store, new RAMFileCacheStore(), '/data', () => true, {
        mayServeListing: (folder) => {
          asked.push(folder)
          return Promise.resolve(folder !== '/data/sub')
        },
      })
      expect(await view.storedTree('/data')).toBeNull()
      expect(asked).toEqual(['/data', '/data/sub'])
    }),
  )

  // Twin of test_a_tree_serves_nothing_its_mount_does_not_own.
  it.each(
    KINDS.flatMap((kind) => [
      [kind, '/data/sub/x', null],
      [kind, '/data/sub/x', '/data/sub'],
      // An empty folder, read ahead of the one the walk opens first.
      [kind, '/data/none', '/data/sub'],
      [kind, '/data/none', '/data/none'],
    ]),
  )('serves nothing its mount does not own (%s, %s taken as %s is asked)', (kind, taken, asked) =>
    withStore(kind, async (store) => {
      const lost = new Set<string>()
      await store.refillDirs(
        [
          [
            '/data',
            [
              ['none', dir('none')],
              ['sub', dir('sub')],
            ],
          ],
          ['/data/none', []],
          ['/data/sub', [['x', file('x')]]],
        ],
        await store.refillToken(),
      )
      const view = new IndexView(store, new RAMFileCacheStore(), '/data', (key) => !lost.has(key), {
        mayServeListing: (folder) => {
          if (folder === asked) lost.add(taken)
          return Promise.resolve(true)
        },
      })
      if (asked === null) lost.add(taken)
      expect(await view.storedTree('/data')).toBeNull()
    }),
  )

  // Twin of test_a_tree_opens_each_folder_as_it_is_by_then.
  const MEANWHILE: [string, Record<string, string | null> | null][] = [
    ['a child is observed', null],
    ['the folder is listed', { sub: null, 'sub/y': 'y' }],
    ['a row is written', { sub: null, 'sub/x': 'new' }],
    ['the host drops its caches', { sub: null, 'sub/x': 'x' }],
  ]
  it.each(
    KINDS.flatMap((kind) =>
      MEANWHILE.flatMap(([meanwhile, found]) =>
        ['/data', '/data/sub'].flatMap((asked) =>
          [false, true].map((kept) => ({ kind, meanwhile, found, asked, kept })),
        ),
      ),
    ),
  )(
    'opens each folder as it is by then ($kind, $meanwhile as $asked is asked, kept=$kept)',
    ({ kind, meanwhile, found, asked, kept }) =>
      withStore(kind, async (store) => {
        const row = (name: string, fingerprint = name): FileStat =>
          new FileStat({ name, type: FileType.FILE, fingerprint })
        let acting = false
        await store.refillDirs(
          [
            ['/data', [['sub', dir('sub')]]],
            ['/data/sub', [['x', row('x')]]],
          ],
          await store.refillToken(),
        )
        const view: IndexView = new IndexView(store, new RAMFileCacheStore(), '/data', () => true, {
          mayServeListing: async (folder) => {
            if (folder !== asked || !acting) return true
            if (meanwhile === 'a child is observed') await view.invalidateMissing(['/data/sub/new'])
            else if (meanwhile === 'the folder is listed')
              await store.setDir('/data/sub', [['y', row('y')]])
            else if (meanwhile === 'a row is written')
              await store.put('/data/sub/x', row('x', 'new'))
            else await store.outdate()
            return true
          },
        })
        const tree = await commandScope(async () => {
          if (kept) expect(await view.storedTree('/data')).not.toBeNull()
          acting = true
          return view.storedTree('/data')
        })
        expect(
          tree &&
            Object.fromEntries([...tree].map(([path, held]) => [path, held.fingerprint ?? null])),
        ).toEqual(found)
      }),
  )

  // Twin of test_a_gated_tree_asks_who_owns_a_path_a_few_times_only.
  it.each(KINDS)('asks who owns a path a few times only (%s)', (kind) =>
    withStore(kind, async (store) => {
      const names = Array.from({ length: 300 }, (_, i) => `d${String(i)}`)
      await store.refillDirs(
        [
          ['/data', names.map((name): [string, FileStat] => [name, dir(name)])],
          ...names.map((name): [string, [string, FileStat][]] => [
            `/data/${name}`,
            [['x', file('x')]],
          ]),
        ],
        await store.refillToken(),
      )
      let asked = 0
      const owns = (): boolean => {
        asked += 1
        return true
      }
      const view = new IndexView(store, new RAMFileCacheStore(), '/data', owns, {
        mayServeListing: () => Promise.resolve(true),
      })
      expect((await view.storedTree('/data'))?.size).toBe(600)
      expect(asked).toBeLessThan(6 * 600)
    }),
  )

  // Twin of test_a_tree_serves_no_version_its_gate_was_not_asked_about.
  it.each(KINDS)('serves no version its gate was not asked about (%s)', (kind) =>
    withStore(kind, async (store) => {
      const asked: (string | null)[] = []
      await store.setDir('/data', [['old', file('old')]], null, { version: 'v1' })
      const view = new IndexView(store, new RAMFileCacheStore(), '/data', () => true, {
        mayServeListing: async (folder, version) => {
          asked.push(version)
          if (version === 'v1')
            await store.setDir(folder, [['new', file('new')]], null, { version: 'v2' })
          return true
        },
      })
      expect(await view.storedTree('/data')).toBeNull()
      expect([...((await view.storedTree('/data')) ?? new Map<string, FileStat>()).keys()]).toEqual(
        ['new'],
      )
      expect(asked).toEqual(['v1', 'v2'])
    }),
  )

  // Twin of test_a_tree_read_leaves_out_rows_its_mount_does_not_own.
  it.skipIf(process.env.REDIS_URL === undefined)(
    'leaves out rows its mount does not own when read directly',
    () =>
      withStore('redis', async (store) => {
        await store.refillDirs(TREE, await store.refillToken())
        const view = new IndexView(
          store,
          new RAMFileCacheStore(),
          '/data',
          (key) => key !== '/data/a',
        )
        const read = (await view.readDirs(['/data'])).get('/data')
        expect(read?.rows).toEqual(new Map([['/data/sub', dir('sub')]]))
      }),
  )

  // Twin of test_a_failed_observation_ends_a_tree_being_read.
  it.each(KINDS)('is given up once an observation fails (%s)', (kind) =>
    withStore(kind, async (store) => {
      await store.refillDirs(TREE, await store.refillToken())
      const view: IndexView = new IndexView(store, new RAMFileCacheStore(), '/data', () => true, {
        mayServeListing: async (folder) => {
          if (folder === NESTED) {
            vi.spyOn(store, 'invalidateMissing').mockRejectedValueOnce(new Error('unavailable'))
            await expect(view.invalidateMissing(['/data/new'])).rejects.toThrow('unavailable')
          }
          return true
        },
      })
      expect(await view.storedTree('/data')).toBeNull()
    }),
  )

  /** Make each write of one folder's listing fail. */
  async function refuseWrites(store: IndexCacheStore, folder: string): Promise<void> {
    if (store instanceof RedisIndexCacheStore) {
      const inner = store as unknown as {
        client: () => Promise<RedisClientLike>
        childrenKey: (path: string) => string
      }
      await (await inner.client()).set(inner.childrenKey(folder), 'no listing')
      return
    }
    const refill = store.refillDir.bind(store)
    vi.spyOn(store, 'refillDir').mockImplementation((path, ...rest) =>
      path === folder ? Promise.reject(new Error('no listing')) : refill(path, ...rest),
    )
  }

  // Twin of test_a_failed_folder_leaves_the_others_cleaned_up.
  it.each(KINDS)('cleans up after the others when one folder fails (%s)', (kind) =>
    withStore(kind, async (store) => {
      const noted: string[] = []
      const gone: Evicted[] = []
      await store.setDir('/data', [['stale', file('stale')]], new Date(Date.now() - 1000))
      await refuseWrites(store, NESTED)
      const view = new IndexView(store, new RAMFileCacheStore(), '/data', () => true, {
        noteWritten: (folder) => noted.push(folder),
        onGone: (children) => {
          gone.push(...children)
          return Promise.resolve()
        },
      })
      await expect(view.refillDirs(TREE, await view.refillToken())).rejects.toThrow()
      expect(noted).toEqual(['/data', '/data/sub'])
      expect(gone).toEqual([{ path: '/data/stale', folder: false }])
    }),
  )

  // Twin of test_a_failed_observation_keeps_a_tree_out_both_ways.
  it('is kept out both ways by a failed observation', async () => {
    const store = new RAMIndexCacheStore()
    const view = new IndexView(store, new RAMFileCacheStore(), '/data', () => true)
    await store.refillDirs(TREE, await store.refillToken())
    const token = await view.refillToken()
    vi.spyOn(store, 'invalidateMissing').mockRejectedValueOnce(new Error('unavailable'))
    await expect(view.invalidateMissing(['/data/new'])).rejects.toThrow('unavailable')
    expect(await view.storedTree('/data')).toBeNull()
    expect(await view.heldDirs(['/data'])).toEqual(new Map())
    // With no live listing left to keep, only the view refuses the write.
    await store.outdate()
    expect(await view.refillDirs(TREE, token)).toEqual(new Map())
    expect((await store.refillDirs(TREE, token)).size).toBe(TREE.length)
  })

  // Twin of test_a_tree_read_answers_nothing_once_its_mount_is_gone.
  it.each(['readDirs', 'heldDirs'] as const)(
    '%s answers nothing once its mount is gone',
    async (method) => {
      let owned = true
      const store = new RAMIndexCacheStore()
      await store.refillDirs(TREE, await store.refillToken())
      const answer = await store[method](['/data'])
      vi.spyOn(store, method).mockImplementation(() => {
        owned = false
        return Promise.resolve(answer as never)
      })
      const view = new IndexView(store, new RAMFileCacheStore(), '/data', () => owned)
      expect(await view[method](['/data'])).toEqual(new Map())
    },
  )
})
