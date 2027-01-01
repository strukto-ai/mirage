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
import { FileStat, FileType } from '../../types.ts'
import { ManualClock } from '../../utils/clock.ts'
import { LookupStatus } from './config.ts'
import { DROPS_KEPT } from './constants.ts'
import { ListingCheckStore, RAMIndexCacheStore } from './ram.ts'
import { commandScope } from './scope.ts'

function mkEntry(id: string, name: string): FileStat {
  return new FileStat({ name, type: FileType.FILE, fingerprint: id })
}

function rows(count: number): [string, FileStat][] {
  return Array.from({ length: count }, (_, at) => {
    const name = `f${String(at)}`
    return [name, new FileStat({ name, type: FileType.FILE })]
  })
}

async function insertIntoListings(): Promise<void> {
  const store = new RAMIndexCacheStore()
  await store.setDir('/d', [
    ['a', mkEntry('a', 'a')],
    ['😀', mkEntry('x', '😀')],
  ])
  await store.addEntry('/d/\ue000', mkEntry('b', '\ue000'))
  await store.addEntry('/d/b', mkEntry('c', 'b'))
  expect((await store.listDir('/d')).entries).toEqual(['/d/a', '/d/b', '/d/\ue000', '/d/😀'])
  await store.setDir('/d', [
    ['z', mkEntry('z', 'z')],
    ['a', mkEntry('a', 'a')],
  ])
  await store.addEntry('/d/m', mkEntry('m', 'm'))
  expect((await store.listDir('/d')).entries).toEqual(['/d/m', '/d/z', '/d/a'])
}

describe('RAMIndexCacheStore', () => {
  it('inserts by code point and preserves custom listing order on refill', insertIntoListings)
  it('sheds the folders used longest ago past its row limit', async () => {
    const store = new RAMIndexCacheStore({ ttl: 60, rows: 12 })
    for (const folder of ['/a', '/b', '/c']) await store.setDir(folder, rows(4))
    expect((await store.listDir('/a')).entries).not.toBeNull()
    await store.setDir('/d', rows(4))
    for (const folder of ['/b', '/c']) {
      expect((await store.listDir(folder)).status).toBe(LookupStatus.NOT_FOUND)
      expect((await store.get(`${folder}/f0`)).status).toBe(LookupStatus.NOT_FOUND)
    }
    for (const folder of ['/a', '/d']) expect((await store.listDir(folder)).entries).toHaveLength(4)
    expect((await store.entries()).size).toBe(8)
    const gone = await store.setDir('/b', rows(1))
    expect(gone.map((child) => child.path)).toEqual(['/b/f1', '/b/f2', '/b/f3'])
  })

  it('preserves siblings and exclusions when many folders disappear', async () => {
    const store = new RAMIndexCacheStore()
    const names = Array.from({ length: 10 }, (_, i) => `d${String(i)}`)
    await store.setDir(
      '/dir',
      names.map((name) => [name, new FileStat({ name, type: FileType.DIRECTORY })]),
    )
    await store.put('/dir/d1/deep/drop', mkEntry('1', 'drop'))
    await store.put('/dir/d10/keep', mkEntry('2', 'keep'))
    await store.put('/dir/d2/pin/keep', mkEntry('3', 'keep'))
    await store.setDir('/dir', [], undefined, { excluded: ['/dir/d2/pin'] })
    expect([...(await store.entries()).keys()].sort()).toEqual([
      '/dir/d10/keep',
      '/dir/d2/pin/keep',
    ])
  })

  it('narrow invalidation preserves the exact deadline', async () => {
    const clock = new ManualClock(1000)
    const store = new RAMIndexCacheStore({ clock })
    await store.setDir('/repo', [['a', mkEntry('a', 'a')]], new Date(2000 * 1000))
    await store.invalidateEntry('/repo/a')
    clock.advance(999)
    expect((await store.listDir('/repo')).partialEntries).toEqual([])
    clock.advance(1)
    expect((await store.listDir('/repo')).status).toBe(LookupStatus.EXPIRED)
  })

  it('invalidate expires every directory without discarding it', async () => {
    const store = new RAMIndexCacheStore()
    await store.setDir('/a', [['x', mkEntry('1', 'x')]])
    await store.setDir('/b', [['y', mkEntry('2', 'y')]])
    await store.invalidate()
    expect((await store.listDir('/a')).status).toBe(LookupStatus.EXPIRED)
    expect((await store.listDir('/b')).status).toBe(LookupStatus.EXPIRED)
    await store.clear()
    expect((await store.listDir('/a')).status).toBe(LookupStatus.NOT_FOUND)
  })

  // An empty store has nothing to expire, and must not grow a row that
  // makes a never-listed directory answer EXPIRED instead of NOT_FOUND.
  it('invalidate leaves an unlisted directory absent', async () => {
    const store = new RAMIndexCacheStore()
    await store.invalidate()
    expect((await store.listDir('/dir')).status).toBe(LookupStatus.NOT_FOUND)
  })

  it('clear wipes everything', async () => {
    const store = new RAMIndexCacheStore()
    await store.put('/a', mkEntry('1', 'a'))
    await store.setDir('/dir', [['x', mkEntry('2', 'x')]])
    await store.clear()
    expect((await store.get('/a')).status).toBe(LookupStatus.NOT_FOUND)
    expect((await store.listDir('/dir')).status).toBe(LookupStatus.NOT_FOUND)
  })

  it('invalidateDir leaves the nested listing', async () => {
    const store = new RAMIndexCacheStore()
    await store.setDir('/chan/day', [['chat.jsonl', mkEntry('1', 'chat.jsonl')]])
    await store.setDir('/chan/day/files', [['a.png', mkEntry('2', 'a.png')]])
    await store.invalidateDir('/chan/day')
    expect((await store.listDir('/chan/day/files')).entries).toEqual(['/chan/day/files/a.png'])
  })

  it('handles root directory path', async () => {
    const store = new RAMIndexCacheStore()
    await store.setDir('/', [['a', mkEntry('1', 'a')]])
    const result = await store.listDir('/')
    expect(result.entries).toEqual(['/a'])
  })

  it('a scratch store hints the row its source holds', async () => {
    const src = new RAMIndexCacheStore()
    await src.setDir('/m/a', [['c.txt', mkEntry('F1', 'c.txt')]])
    const scratch = new ListingCheckStore({ hints: src })
    const row = (await src.get('/m/a/c.txt')).entry
    expect(row).toBeDefined()
    expect(await scratch.hint('/m/a/c.txt')).toBe(row)
    expect(await scratch.hint('/m/a/missing.txt')).toBeNull()
  })

  // Seeding the scratch store with the mount's rows would hand every
  // backend cached metadata as truth -- the #1040 bug.
  it('a hint is never an answer', async () => {
    const src = new RAMIndexCacheStore()
    await src.setDir('/m/a', [['c.txt', mkEntry('F1', 'c.txt')]])
    const scratch = new ListingCheckStore({ hints: src })
    expect((await scratch.get('/m/a/c.txt')).entry).toBeUndefined()
    expect((await scratch.listDir('/m/a')).entries).toBeUndefined()
    expect(await scratch.hint('/m/a/c.txt')).not.toBeNull()
  })

  // The id is confirmed by the backend before anything trusts it, so an
  // expired listing is still a usable address.
  it('an expired row still hints', async () => {
    const src = new RAMIndexCacheStore({ ttl: 60 })
    await src.setDir('/m/a', [['c.txt', mkEntry('F1', 'c.txt')]], new Date('2000-01-01T00:00:00Z'))
    expect((await src.listDir('/m/a')).status).toBe(LookupStatus.EXPIRED)
    const scratch = new ListingCheckStore({ hints: src })
    expect(await scratch.hint('/m/a/c.txt')).not.toBeNull()
  })

  // Once an invalidation has buried a folder's children, the next one buries
  // only what changed since, and a re-list still finds every child gone that
  // burying them all would have remembered, in the folder's order.
  it('an invalidation after a bury remembers what changed', async () => {
    const store = new RAMIndexCacheStore({ ttl: 60 })
    await store.setDir('/d', [
      ['a', mkEntry('a', 'a')],
      ['b', mkEntry('b', 'b')],
    ])
    await store.invalidateEntry('/d/a')
    await store.addEntry('/d/z', mkEntry('z', 'z'))
    await store.addEntry('/d/m', mkEntry('m', 'm'))
    await store.put('/d/b', new FileStat({ name: 'b', type: FileType.DIRECTORY }))
    await store.invalidateEntry('/d/x')
    await store.invalidatePrefix('/d')
    expect(await store.setDir('/d', [])).toEqual([
      { path: '/d/a', folder: false },
      { path: '/d/b', folder: true },
      { path: '/d/m', folder: false },
      { path: '/d/z', folder: false },
    ])
  })

  // What each write buries is pinned by the store's own tests in mirage-rs
  // (cache/index/ram.rs); here, the listing the writes leave.
  it('writes into a large folder leave the rest listed', async () => {
    const store = new RAMIndexCacheStore({ ttl: 60 })
    await store.setDir(
      '/d',
      Array.from({ length: 200 }, (_, i): [string, FileStat] => [
        `f${String(i)}`,
        mkEntry(String(i), `f${String(i)}`),
      ]),
    )
    for (let i = 0; i < 100; i++) await store.invalidateEntry(`/d/f${String(i)}`)
    expect((await store.listDir('/d')).partialEntries).toEqual(
      Array.from({ length: 100 }, (_, i) => `/d/f${String(i + 100)}`),
    )
  })

  it('a folder refreshed again is buried once', async () => {
    const store = new RAMIndexCacheStore({ ttl: 60 })
    const sub = new FileStat({ name: 'sub', type: FileType.DIRECTORY })
    await store.setDir('/d', [
      ['a', mkEntry('a', 'a')],
      ['sub', sub],
    ])
    await store.invalidateEntry('/d/a')
    for (let i = 0; i < 50; i++) await store.put('/d/sub', sub)
    await store.invalidateEntry('/d/x')
    expect(await store.setDir('/d', [])).toEqual([
      { path: '/d/sub', folder: true },
      { path: '/d/a', folder: false },
    ])
  })
})

describe('a listing the host dropped', () => {
  const EXPIRED = { status: LookupStatus.EXPIRED }
  const listed = async (): Promise<RAMIndexCacheStore> => {
    const store = new RAMIndexCacheStore({ ttl: 60 })
    await store.setDir('/d', [['a', mkEntry('a', 'a')]])
    return store
  }

  // Twin of test_a_dropped_listing_serves_the_command_that_was_running.
  it('serves the command that was running, and no other', async () => {
    const store = await listed()
    await commandScope(async () => {
      const token = await store.refillToken()
      await store.outdate()
      expect((await store.listDir('/d')).entries).toEqual(['/d/a'])
      expect(await store.storedListing('/d')).toEqual(['/d/a'])
      expect((await store.storedStat('/d/a'))?.name).toBe('a')
      expect((await store.storedTree('/d'))?.size).toBe(1)
      // One that was on its way is this command's too.
      await store.refillDir('/e', [['b', mkEntry('b', 'b')]], token)
      expect((await store.listDir('/e')).entries).toEqual(['/e/b'])
      await commandScope(async () => {
        for (const folder of ['/d', '/e']) expect(await store.listDir(folder)).toEqual(EXPIRED)
        expect(await store.storedStat('/d/a')).toBeNull()
        expect(await store.storedTree('/d')).toBeNull()
      })
    })
    for (const folder of ['/d', '/e']) expect(await store.listDir(folder)).toEqual(EXPIRED)
  })

  // Twin of test_a_change_drops_a_listing_for_the_running_command_too.
  it('is gone for the running command too once something changes', async () => {
    const store = await listed()
    await commandScope(async () => {
      await store.outdate()
      await store.addEntry('/d/b', mkEntry('b', 'b'))
      expect((await store.listDir('/d')).entries).toEqual(['/d/a', '/d/b'])
      await store.invalidate()
      expect(await store.listDir('/d')).toEqual(EXPIRED)
    })
  })

  // Twin of test_a_command_is_served_from_the_last_drop_before_it.
  it('serves a command from the last drop before it, however many follow', async () => {
    const store = await listed()
    await store.outdate()
    await commandScope(async () => {
      expect(await store.listDir('/d')).toEqual(EXPIRED)
      await store.setDir('/d', [['b', mkEntry('b', 'b')]])
      for (let i = 0; i < DROPS_KEPT; i += 1) await store.outdate()
      expect((await store.listDir('/d')).entries).toEqual(['/d/b'])
      // Past those it tells apart, it lists again rather than serve a wrong one.
      await store.outdate()
      expect(await store.listDir('/d')).toEqual(EXPIRED)
    })
  })
})
