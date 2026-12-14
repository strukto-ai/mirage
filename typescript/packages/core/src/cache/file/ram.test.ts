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

import { YieldBudget } from '../../io/yield_budget.ts'
import { ManualClock } from '../../utils/clock.ts'
import { md5Hex } from '../../utils/hash.ts'
import type { KeyLock } from '../lock.ts'
import { CacheEntry } from './entry.ts'
import { RAMFileCacheStore } from './ram.ts'

function encode(s: string): Uint8Array {
  return new TextEncoder().encode(s)
}

function decode(b: Uint8Array | null): string {
  return b === null ? '' : new TextDecoder().decode(b)
}

function keyLock(cache: RAMFileCacheStore): KeyLock {
  return (cache as unknown as { lock: KeyLock }).lock
}

describe('RAMFileCacheStore', () => {
  it('stores and retrieves values', async () => {
    const c = new RAMFileCacheStore({ limit: 1024 })
    await c.set('/a', encode('hello'))
    expect(decode(await c.get('/a'))).toBe('hello')
    expect(c.cacheSize).toBe(5)
  })

  it('a read waits for earlier queued writes even on a warm hit', async () => {
    const c = new RAMFileCacheStore()
    expect(await c.get('/missing')).toBeNull()
    const first = c.set('/missing', encode('first'))
    const second = c.set('/missing', encode('second'))
    const read = c.get('/missing')
    await Promise.all([first, second])
    expect(decode(await read)).toBe('second')
  })

  it('overwrites on set', async () => {
    const c = new RAMFileCacheStore()
    await c.set('/a', encode('one'))
    await c.set('/a', encode('two'))
    expect(decode(await c.get('/a'))).toBe('two')
    expect(c.cacheSize).toBe(3)
  })

  it('remove deletes entries', async () => {
    const c = new RAMFileCacheStore()
    await c.set('/a', encode('x'))
    await c.remove('/a')
    expect(await c.get('/a')).toBeNull()
    expect(c.cacheSize).toBe(0)
  })

  it('exists reflects presence', async () => {
    const c = new RAMFileCacheStore()
    expect(await c.exists('/a')).toBe(false)
    await c.set('/a', encode('x'))
    expect(await c.exists('/a')).toBe(true)
  })

  it('evicts oldest entries when over limit', async () => {
    const c = new RAMFileCacheStore({ limit: 10 })
    await c.set('/a', encode('aaaaa'))
    await c.set('/b', encode('bbbbb'))
    await c.set('/c', encode('ccccc'))
    expect(await c.get('/a')).toBeNull()
    expect(decode(await c.get('/b'))).toBe('bbbbb')
    expect(decode(await c.get('/c'))).toBe('ccccc')
  })

  it('a promoted entry survives a batch eviction', async () => {
    const c = new RAMFileCacheStore({ limit: 3 })
    for (const key of ['/a', '/b', '/c']) await c.set(key, encode('x'))
    await c.get('/a')
    await c.set('/d', encode('yy'))
    expect(await c.sizes(['/a', '/b', '/c', '/d'])).toEqual([1, null, null, 2])
    expect(c.cacheSize).toBe(3)
  })

  it('rechecks the oldest entry if capacity falls and rises during a lock wait', async () => {
    const c = new RAMFileCacheStore({ limit: 3 })
    for (const key of ['/a', '/b', '/c']) await c.set(key, encode('x'))
    const [pending] = await keyLock(c).withLock('/a', async () => {
      const write = c.set('/d', encode('d'))
      await c.get('/c')
      await c.remove('/c')
      return [write]
    })
    await Promise.all([pending, c.set('/x', encode('x'))])
    expect(c.snapshotEntries().map(({ key }) => key)).toEqual(['/b', '/d', '/x'])
  })

  it.each(['old', 'new'])('unchanged entries do not join another eviction (%s)', async (token) => {
    const c = new RAMFileCacheStore({ limit: 5 })
    await c.set('/a', encode('a'))
    await c.keepFingerprints({ '/v': 'v' })
    await c.set('/x', encode('x'), { fingerprint: 'new' })
    const lock = keyLock(c)
    const locks = vi.spyOn(lock, 'withLock')
    const pending = await lock.withLock('/a', async () => {
      const write = c.set('/b', encode('b'))
      const read = c.get('/v')
      const keep = c.keepFingerprints({ '/x': token })
      expect(await c.get('/b')).toEqual(encode('b'))
      return [write, read, keep]
    })
    await Promise.all(pending)
    expect(locks.mock.calls.filter(([key]) => key === '/a')).toHaveLength(2)
    expect(await c.fingerprints(['/v', '/x'])).toEqual(['v', 'new'])
  })

  it('ignores invalid snapshot sizes before replacing bytes', async () => {
    const c = new RAMFileCacheStore({ limit: 2 })
    await c.set('/a', encode('a'))
    for (const size of [NaN, Infinity, -1, 0, 0.5, 2])
      c.loadEntry('/a', encode('x'), new CacheEntry({ size, cachedAt: 0 }))
    expect(await c.get('/a')).toEqual(encode('a'))
    expect(c.cacheSize).toBe(1)
  })

  it('rechecks capacity after yielding during bulk eviction', async () => {
    const c = new RAMFileCacheStore({ limit: 1024 })
    const byte = encode('x')
    for (let i = 0; i < 1024; i++) await c.set(String(i), byte)
    const run = vi.spyOn(YieldBudget.prototype, 'run').mockImplementationOnce(async () => {
      await c.clear()
      await c.set('replacement', byte)
    })
    try {
      await c.set('large', new Uint8Array(1024))
      expect(await c.get('replacement')).toEqual(byte)
      expect(c.cacheSize).toBe(1)
    } finally {
      run.mockRestore()
    }
  })

  it('isFresh compares fingerprints', async () => {
    const c = new RAMFileCacheStore()
    await c.set('/a', encode('x'), { fingerprint: 'abc' })
    expect(await c.isFresh('/a', 'abc')).toBe(true)
    expect(await c.isFresh('/a', 'xyz')).toBe(false)
    expect(await c.isFresh('/missing', 'abc')).toBe(false)
  })

  it('clear empties the cache', async () => {
    const c = new RAMFileCacheStore()
    await c.set('/a', encode('x'))
    await c.set('/b', encode('y'))
    await c.clear()
    expect(c.cacheSize).toBe(0)
    expect(await c.get('/a')).toBeNull()
  })

  it('a subtree removal drops only the keys below', async () => {
    const c = new RAMFileCacheStore({ limit: 1024 })
    await c.set('/data/a.txt', encode('a'))
    await c.set('/data/sub/b.txt', encode('bb'))
    await c.set('/other/c.txt', encode('ccc'))
    await c.set('/database/d.txt', encode('d'))
    await c.remove('/data', { subtree: true })
    expect(await c.exists('/database/d.txt')).toBe(true)
    expect(await c.exists('/data/a.txt')).toBe(false)
    expect(await c.exists('/data/sub/b.txt')).toBe(false)
    expect(await c.exists('/other/c.txt')).toBe(true)
  })

  it('a subtree removal reclaims the evicted bytes', async () => {
    const c = new RAMFileCacheStore({ limit: 1024 })
    await c.set('/data/a.txt', encode('12345'))
    await c.set('/other/c.txt', encode('xy'))
    await c.remove('/data', { subtree: true })
    expect(c.cacheSize).toBe(2)
    expect(c.cacheEntries).toBe(1)
  })
})

describe('RAMFileCacheStore: a writer waiting on the lock', () => {
  // Staged by call order, not by a sleep: `invalidation.enter` runs
  // synchronously when the store method is called and `KeyLock.withLock`
  // awaits an already-resolved promise, so every writer below takes its
  // stamp before the invalidation lands and is still parked when it does.

  it('a set sees an invalidation that landed while it waited', async () => {
    const cache = new RAMFileCacheStore()
    const first = cache.set('/large', new Uint8Array([0x78]))
    const second = cache.set('/large', new Uint8Array([0x79]))
    await cache.clear()
    await Promise.all([first, second])
    expect(await cache.get('/large')).toBeNull()
  })

  it('a set parked when the cache is cleared is discarded', async () => {
    // One writer, parked on the lock rather than behind another writer.
    // Lived in io/cooperative.test.ts while the cooperative md5 was what
    // parked it; that is no longer this file's subject.
    const cache = new RAMFileCacheStore()
    const pending = cache.set('/large', new Uint8Array([0x78]))
    await cache.clear()
    await pending
    expect(await cache.get('/large')).toBeNull()
    expect(cache.cacheSize).toBe(0)
  })

  it('keepFingerprints parked when the cache is cleared keeps no version', async () => {
    // A version read before the clear must not outlive it.
    const cache = new RAMFileCacheStore()
    const pending = cache.keepFingerprints({ '/large': 'v1' })
    await cache.clear()
    await pending
    expect((await cache.fingerprints(['/large']))[0]).toBeNull()
  })

  it('a set parked when a covering subtree is removed is discarded', async () => {
    // The fill has no entry yet, so only its registration in
    // `invalidation.enter` lets the subtree removal name it; the redis
    // suite used to be the only place this was exercised in TypeScript.
    const cache = new RAMFileCacheStore()
    const pending = cache.set('/d/large', new Uint8Array([0x78]))
    await cache.remove('/d', { subtree: true })
    await pending
    expect(await cache.get('/d/large')).toBeNull()
  })

  it('a set of an unrelated key survives a subtree removal elsewhere', async () => {
    // `rm -r /a` or `mv /a ...` must not throw away a fill of another
    // key that is waiting its turn.
    const cache = new RAMFileCacheStore()
    const data = new Uint8Array([0x78])
    const fill = cache.set('/b', data)
    await cache.remove('/a', { subtree: true })
    await fill
    expect(await cache.get('/b')).toEqual(data)
  })

  it('a set queued behind a removal of its key is discarded', async () => {
    // The second writer holds bytes read before the removal, so it must
    // not repopulate the key that was just dropped.
    const cache = new RAMFileCacheStore()
    const first = cache.set('/large', new Uint8Array([0x78]))
    const removal = cache.remove('/large')
    const second = cache.set('/large', new Uint8Array([0x79]))
    await Promise.all([first, removal, second])
    expect(await cache.get('/large')).toBeNull()
  })

  it('a set of one key survives the removal of another key', async () => {
    const cache = new RAMFileCacheStore()
    const data = new Uint8Array([0x78, 0x78])
    const fill = cache.set('/large', data)
    await cache.remove('/other')
    await fill
    expect(await cache.get('/large')).toEqual(data)
  })
})

describe('a fill that carries no token', () => {
  it('a set stores null, not a hash of the bytes', async () => {
    const cache = new RAMFileCacheStore()
    await cache.set('/a', encode('data'))
    expect(await cache.isFresh('/a', 'etag-1')).toBe(false)
    // md5Hex, not node:crypto: the exact function the deleted fallback
    // called, and core's own helper, so the test stays runtime-agnostic.
    expect(await cache.isFresh('/a', md5Hex(encode('data')))).toBe(false)
  })

  it('a set treats an empty token as absent, matching the redis wire convention', async () => {
    const cache = new RAMFileCacheStore()
    await cache.set('/a', encode('data'), { fingerprint: '' })
    expect(await cache.isFresh('/a', '')).toBe(false)
  })

  it.each(['etag-1', '', null])('answers no when asked with %o', async (remote) => {
    // Including a remote that is itself absent. `_probe` never asks then
    // (it answers UNKNOWN on a stat carrying no fingerprint, one line
    // earlier), but the store is what has to hold the rule: two absences
    // comparing equal is a FRESH verdict on a copy nothing verified, and
    // the redis store, whose meta key is simply missing, already answers
    // false for the same pair. A store that disagrees with its twin only
    // for an input the caller is not supposed to send is the shape that
    // passes every RAM-backed test and diverges in production.
    const cache = new RAMFileCacheStore()
    await cache.set('/a', encode('data'))
    expect(await cache.isFresh('/a', remote as unknown as string)).toBe(false)
  })
})

describe('isUnbounded', () => {
  // One question, not `exists` plus a ttl lookup: a warm bounded read asks
  // this on every serve, and a missing entry must answer false rather than
  // reading as unbounded, or the gate would evict nothing and refuse
  // everything.
  it('distinguishes absent from bound-less', async () => {
    const cache = new RAMFileCacheStore()
    expect(await cache.isUnbounded('/absent')).toBe(false)
    await cache.set('/no-bound', new TextEncoder().encode('x'))
    expect(await cache.isUnbounded('/no-bound')).toBe(true)
    await cache.set('/bounded', new TextEncoder().encode('x'), { ttl: 30 })
    expect(await cache.isUnbounded('/bounded')).toBe(false)
  })
})

describe('a version kept without bytes', () => {
  it('is never read', async () => {
    const c = new RAMFileCacheStore()
    await c.keepFingerprints({ '/a': 'v1' })
    expect(await c.exists('/a')).toBe(false)
    expect(await c.get('/a')).toBeNull()
    expect(await c.isFresh('/a', 'v1')).toBe(false)
    expect(await c.isUnbounded('/a')).toBe(false)
    expect((await c.fingerprints(['/a']))[0]).toBe('v1')
    await c.set('/a', encode('read'), { fingerprint: 'v1' })
    expect(decode(await c.get('/a'))).toBe('read')
  })

  it('replaces bytes past their bound with a version', async () => {
    // Past its bound the entry vouches for nothing; keep the version seen since.
    const c = new RAMFileCacheStore()
    await c.set('/a', encode('old'), { fingerprint: 'v1', ttl: 0 })
    await c.keepFingerprints({ '/a': 'v2' })
    expect((await c.fingerprints(['/a']))[0]).toBe('v2')
    expect(await c.get('/a')).toBeNull()
    // The old bytes leave the store with their entry, not outside the limit.
    expect(
      (c as unknown as { store: { files: Map<string, Uint8Array> } }).store.files.has('/a'),
    ).toBe(false)
  })

  it('counts a restamped version once', async () => {
    const c = new RAMFileCacheStore()
    for (const token of ['v1', 'v2', 'v3']) await c.keepFingerprints({ '/a': token })
    expect(c.cacheSize).toBe('/a'.length + 'v3'.length)
  })

  it('never replaces bytes written since', async () => {
    const c = new RAMFileCacheStore()
    await c.set('/a', encode('theirs'), { fingerprint: 'v2' })
    await c.keepFingerprints({ '/a': 'v1' })
    expect(decode(await c.get('/a'))).toBe('theirs')
    expect((await c.fingerprints(['/a']))[0]).toBe('v2')
    await c.remove('/a')
    expect((await c.fingerprints(['/a']))[0]).toBeNull()
  })

  it('answers sizes only for live bytes, in key order', async () => {
    const clock = new ManualClock(1000)
    const c = new RAMFileCacheStore({ clock })
    await c.set('/a', encode('abc'))
    await c.set('/empty', new Uint8Array(0))
    await c.set('/old', encode('x'), { ttl: 1 })
    await c.keepFingerprints({ '/v': 'v1' })
    clock.advance(10)
    expect(await c.sizes(['/a', '/empty', '/old', '/v', '/none'])).toEqual([3, 0, null, null, null])
  })

  it('keeps a version an expiry leaves within the limit', async () => {
    const clock = new ManualClock(1000)
    const c = new RAMFileCacheStore({ limit: 20, clock })
    await c.set('/a-long-key', encode('x'), { fingerprint: 'v1234567890', ttl: 1 })
    await c.keepFingerprints({ '/a-long-key': 'v1234567890' })
    clock.advance(10)
    expect(await c.get('/a-long-key')).toBeNull()
    expect(c.cacheSize).toBeLessThanOrEqual(20)
  })

  it.each([
    ['kept', true],
    ['not kept', false],
  ] as const)('answers the version of an expired entry: %s', async (_name, kept) => {
    // The token stays true for the bytes read, all a condition says; a
    // version kept for a conditional mount outlives its bytes, as on redis.
    const clock = new ManualClock(1000)
    const c = new RAMFileCacheStore({ clock })
    await c.set('/a', encode('x'), { fingerprint: 'v1', ttl: 1 })
    if (kept) await c.keepFingerprints({ '/a': 'v1' })
    clock.advance(10)
    expect(await c.exists('/a')).toBe(false)
    expect((await c.fingerprints(['/a']))[0]).toBe('v1')
    expect(await c.get('/a')).toBeNull()
    expect((await c.fingerprints(['/a']))[0]).toBe(kept ? 'v1' : null)
  })

  it('serves an entry at ttl-1 and expires it at ttl', async () => {
    const clock = new ManualClock(1000)
    const c = new RAMFileCacheStore({ limit: 1024, clock })
    await c.set('/f.txt', encode('hello'), { ttl: 10 })
    clock.advance(9)
    expect(await c.exists('/f.txt')).toBe(true)
    expect(decode(await c.get('/f.txt'))).toBe('hello')
    clock.advance(1)
    expect(await c.exists('/f.txt')).toBe(false)
    expect(await c.get('/f.txt')).toBeNull()
    expect(c.cacheEntries).toBe(0)
  })

  it('stamps cachedAt in whole seconds of its clock', async () => {
    const c = new RAMFileCacheStore({ limit: 1024, clock: new ManualClock(4242.7) })
    await c.set('/f.txt', encode('hello'))
    expect(c.snapshotEntries()[0]?.entry.cachedAt).toBe(4242)
  })
})

it('versioned read pairs bytes with their token', async () => {
  const cache = new RAMFileCacheStore()
  await cache.set('/f', encode('one'), { fingerprint: 'v1' })
  const read = await cache.getVersioned('/f')
  await cache.set('/f', encode('two'), { fingerprint: 'v2' })
  expect(read).toEqual([encode('one'), 'v1'])
  expect(await cache.getVersioned('/f')).toEqual([encode('two'), 'v2'])
  await cache.set('/f', encode(''))
  expect(await cache.getVersioned('/f')).toEqual([encode(''), null])
  await cache.remove('/f')
  await cache.keepFingerprints({ '/f': 'v3' })
  expect(await cache.getVersioned('/f')).toBeNull()
})
