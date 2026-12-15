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

import { YieldBudget } from '../../io/yield_budget.ts'
import type { PathSpec } from '../../types.ts'
import { type Clock, SystemClock } from '../../utils/clock.ts'
import { underPath } from '../../utils/key_prefix.ts'
import { parseLimit } from '../../utils/size.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { KeyLock } from '../lock.ts'
import { CacheEntry, Holds } from './entry.ts'
import { Invalidation, type Stamp } from './invalidation.ts'
import { type FileCacheMixin, validateMaxDrainBytes } from './mixin.ts'
import { tokenOrNull } from './utils.ts'

export class RAMFileCacheStore extends RAMVFS implements FileCacheMixin {
  outlivesProcess = false
  private readonly entries = new Map<string, CacheEntry>()
  private readonly lock = new KeyLock()
  private readonly limit: number
  private readonly clock: Clock
  private size = 0
  private readonly invalidation = new Invalidation()
  private maxDrainBytesValue: number | null = null

  /**
   * @param options.limit capacity, as bytes or a size string.
   * @param options.maxDrainBytes cap on a background drain's buffer; null derives it from `limit`.
   * @param options.clock the clock every entry's age is measured on; undefined means the real one.
   */
  constructor(
    options: { limit?: string | number; maxDrainBytes?: number | null; clock?: Clock } = {},
  ) {
    super()
    this.limit = parseLimit(options.limit ?? '32MB', 'limit')
    this.clock = options.clock ?? new SystemClock()
    this.maxDrainBytes = options.maxDrainBytes ?? null
  }

  private seconds(): number {
    return Math.floor(this.clock.now())
  }

  get maxDrainBytes(): number | null {
    return this.maxDrainBytesValue
  }

  set maxDrainBytes(value: number | null) {
    validateMaxDrainBytes(this.limit, value)
    this.maxDrainBytesValue = value
  }

  get cacheSize(): number {
    return this.size
  }

  get cacheEntries(): number {
    return this.entries.size
  }

  get cacheLimit(): number {
    return this.limit
  }

  snapshotEntries(): { key: string; entry: CacheEntry }[] {
    const snapshot: { key: string; entry: CacheEntry }[] = []
    for (const [key, entry] of this.entries) snapshot.push({ key, entry })
    return snapshot
  }

  /**
   * Keep an entry as it was saved, as a snapshot restores one, and drop the
   * oldest past the limit. A cache with no room keeps none, and one an entry
   * does not fit keeps no older copy of its key.
   */
  loadEntry(key: string, data: Uint8Array, entry: CacheEntry): void {
    if (entry.size !== data.byteLength) return
    this.dropEntry(key)
    if (this.limit === 0 || entry.size > this.limit) return
    this.store.files.set(key, data)
    this.entries.set(key, entry)
    this.size += entry.size
    if (this.size <= this.limit) return
    for (const oldest of this.entries.keys()) {
      this.dropEntry(oldest)
      if (this.size <= this.limit) break
    }
  }

  async get(key: string): Promise<Uint8Array | null> {
    return (await this.getVersioned(key))?.[0] ?? null
  }

  async getVersioned(key: string): Promise<[Uint8Array, string | null] | null> {
    // The lookup and LRU update never suspend. Join an existing queue
    // so a read cannot pass an earlier writer.
    const result = this.lock.held(key)
      ? await this.lock.withLock(key, this.readEntry.bind(this, key))
      : this.readEntry(key)
    if (result instanceof CacheEntry) {
      if (this.size > this.limit) await this.evict()
      return null
    }
    return result
  }

  private readEntry(key: string): [Uint8Array, string | null] | CacheEntry | null {
    const entry = this.entries.get(key)
    if (!entry?.hasBytes) return null
    if (entry.ttl === null || !entry.isExpired(this.seconds())) {
      this.entries.delete(key)
      this.entries.set(key, entry)
      const bytes = this.store.files.get(key)
      return bytes === undefined ? null : [bytes, entry.fingerprint]
    }
    this.dropEntry(key)
    // Only a version installed by this read can need eviction.
    if (
      entry.holds === Holds.BYTES_AND_VERSION &&
      entry.fingerprint !== null &&
      entry.fingerprint !== ''
    )
      return this.putVersion(key, entry.fingerprint)
    return null
  }

  // The cache's own key test, part of `FileCacheMixin` and not a driver verb:
  // the key is the cache entry's, not a path the mount resolves.
  override exists(key: string | PathSpec): Promise<boolean> {
    const k = typeof key === 'string' ? key : key.mountPath
    const entry = this.entries.get(k)
    return Promise.resolve(
      entry !== undefined && entry.hasBytes && !entry.isExpired(this.seconds()),
    )
  }

  set(
    key: string,
    data: Uint8Array,
    options: { fingerprint?: string | null; ttl?: number | null } = {},
  ): Promise<void> {
    return this.fill(key, data, options.fingerprint, options.ttl)
  }

  async keepFingerprints(fingerprints: Readonly<Record<string, string>>): Promise<void> {
    for (const [key, fingerprint] of Object.entries(fingerprints)) {
      await this.fill(key, fingerprint)
    }
  }

  private async fill(
    key: string,
    value: Uint8Array | string,
    fingerprint: string | null = null,
    ttl: number | null = null,
  ): Promise<void> {
    // Stamp before waiting so an intervening invalidation discards
    // the bytes a queued writer read earlier.
    const stamp = this.invalidation.enter(key)
    let added: CacheEntry | null
    try {
      const install = this.install.bind(this, key, stamp, value, fingerprint, ttl)
      added = await this.lock.withLock(key, install)
    } finally {
      this.invalidation.leave(key)
    }
    if (added !== null && this.size > this.limit) await this.evict()
  }

  private install(
    key: string,
    stamp: Stamp,
    value: Uint8Array | string,
    fingerprint: string | null,
    ttl: number | null,
  ): CacheEntry | null {
    if (this.invalidation.stale(key, stamp)) return null
    if (typeof value === 'string') return this.setVersion(key, value)
    this.dropEntry(key)
    const entry = new CacheEntry({
      size: value.byteLength,
      cachedAt: this.seconds(),
      fingerprint: tokenOrNull(fingerprint),
      ttl,
    })
    this.entries.set(key, entry)
    this.store.files.set(key, value)
    this.size += entry.size
    return entry
  }

  private setVersion(key: string, fingerprint: string): CacheEntry | null {
    const entry = this.entries.get(key)
    if (entry?.hasBytes && !entry.isExpired(this.seconds())) {
      if (entry.fingerprint === fingerprint) {
        const { size, cachedAt, ttl } = entry
        this.entries.set(
          key,
          new CacheEntry({ size, cachedAt, fingerprint, ttl, holds: Holds.BYTES_AND_VERSION }),
        )
      }
      return null
    }
    this.dropEntry(key)
    return this.putVersion(key, fingerprint)
  }

  private removeEntry(key: string): void {
    // Invalidate under the lock so a writer queued behind this removal
    // can see that its bytes predate the removal.
    this.invalidation.invalidate(key)
    this.dropEntry(key)
  }

  async remove(
    key: string,
    options: { subtree?: boolean; excluded?: readonly string[] } = {},
  ): Promise<void> {
    await this.lock.withLock(key, this.removeEntry.bind(this, key))
    if (options.subtree !== true) return
    const prefix = rstripSlash(key) + '/'
    const excluded = options.excluded ?? []
    // Before the removals below: a fill in flight under the prefix has no
    // entry yet, so only its registration can name it.
    this.invalidation.invalidatePrefix(prefix, excluded)
    const keys: string[] = []
    for (const k of this.entries.keys()) {
      if (k.startsWith(prefix) && !this.excluded(k, excluded)) keys.push(k)
    }
    for (const below of keys) await this.remove(below)
  }

  private excluded(key: string, boundaries: readonly string[]): boolean {
    for (const boundary of boundaries) {
      if (underPath(key, boundary)) return true
    }
    return false
  }

  sizes(keys: readonly string[]): Promise<(number | null)[]> {
    const now = this.seconds()
    const sizes: (number | null)[] = []
    for (const key of keys) {
      const entry = this.entries.get(key)
      sizes.push(entry?.hasBytes && !entry.isExpired(now) ? entry.size : null)
    }
    return Promise.resolve(sizes)
  }

  fingerprints(keys: readonly string[]): Promise<(string | null)[]> {
    const tokens: (string | null)[] = []
    for (const key of keys) tokens.push(this.entries.get(key)?.fingerprint ?? null)
    return Promise.resolve(tokens)
  }

  private dropEntry(key: string): void {
    const entry = this.entries.get(key)
    if (entry !== undefined) {
      this.size -= entry.size
      this.entries.delete(key)
    }
    this.store.files.delete(key)
  }

  private putVersion(key: string, fingerprint: string): CacheEntry {
    const version = new CacheEntry({
      size: key.length + fingerprint.length,
      cachedAt: this.seconds(),
      fingerprint,
      holds: Holds.VERSION,
    })
    this.entries.set(key, version)
    this.size += version.size
    return version
  }

  isFresh(key: string, remoteFingerprint: string): Promise<boolean> {
    const entry = this.entries.get(key)
    if (!entry?.hasBytes) return Promise.resolve(false)
    // An entry that carries no token verifies against nothing, and says
    // so here rather than relying on the caller to ask only when it holds
    // one. Without the first clause a caller arriving with no remote
    // token compares null to null and is told the copy is fresh; the
    // redis store, whose meta key is simply absent, would answer false
    // for the same pair.
    return Promise.resolve(entry.fingerprint !== null && entry.fingerprint === remoteFingerprint)
  }

  isUnbounded(key: string): Promise<boolean> {
    const entry = this.entries.get(key)
    return Promise.resolve(entry !== undefined && entry.hasBytes && entry.ttl === null)
  }

  clear(): Promise<void> {
    this.invalidation.invalidateAll()
    this.entries.clear()
    this.store.files.clear()
    this.size = 0
    return Promise.resolve()
  }

  private evictOldest(key: string): void {
    // A prior read may have promoted the key while we waited.
    if (this.size > this.limit && this.entries.keys().next().value === key) this.dropEntry(key)
  }

  private async evict(): Promise<void> {
    let budget: YieldBudget | undefined
    let batch = 0
    // Reuse the iterator for uninterrupted drops, restart after a lock wait.
    let keys = this.entries.keys()
    while (this.size > this.limit) {
      const key = keys.next().value
      if (key === undefined) return
      if (!this.lock.held(key)) this.dropEntry(key)
      else {
        await this.lock.withLock(key, this.evictOldest.bind(this, key))
        keys = this.entries.keys()
      }
      if (++batch === 512 && this.size > this.limit) {
        budget ??= new YieldBudget()
        const pending = budget.run()
        if (pending !== undefined) await pending
        batch = 0
      }
    }
  }
}
