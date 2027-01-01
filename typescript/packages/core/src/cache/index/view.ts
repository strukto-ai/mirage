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

import type { FileStat } from '../../types.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { mutationLock } from '../file/io.ts'
import type { FileCacheMixin } from '../file/mixin.ts'
import {
  LookupStatus,
  type DirRead,
  type DirStamp,
  type Evicted,
  type IndexSnapshot,
  type ListResult,
  type LookupResult,
} from './config.ts'
import { RAMIndexCacheStore, statRow } from './ram.ts'
import { IndexCacheStore, type SetDirOptions } from './store.ts'
import { Stored, type Served, type StoredRow, type Terms } from '../../rs/ram_index.ts'

/** A mount-owned index view; delayed backend writes retain their original owner. */
export class IndexView extends IndexCacheStore {
  override readonly readAhead: number
  private unverified = false
  private readonly locked: boolean
  private readonly readTtl: number | undefined
  private readonly onGone: ((gone: readonly Evicted[]) => Promise<void>) | undefined
  private readonly mayServeListing:
    | ((folder: string, version: string | null) => Promise<boolean>)
    | undefined
  private readonly excludedPrefixes: () => readonly string[]
  private readonly noteWritten: ((folder: string) => void) | undefined
  private readonly commandListed: ((folder: string) => boolean) | undefined
  private readonly ownsByPrefix: boolean

  constructor(
    private readonly inner: IndexCacheStore,
    private readonly cache: FileCacheMixin,
    private readonly prefix: string,
    private readonly owns: (path: string) => boolean,
    options: {
      readonly excludedPrefixes?: () => readonly string[]
      /**
       * Skip the non-reentrant mutation lock already held by the caller.
       * The view must not outlive that hold.
       */
      readonly locked?: boolean
      /** The mount's cleanup for a child a re-list found gone. */
      readonly onGone?: (gone: readonly Evicted[]) => Promise<void>
      /** Seconds a listing may live under this mount; unset means no cap. */
      readonly readTtl?: number
      /**
       * The mount's listing gate, asked before a cached listing is served;
       * unset serves every cached listing.
       */
      readonly mayServeListing?: (folder: string, version: string | null) => Promise<boolean>
      /** Told each folder whose listing this view has just written. */
      readonly noteWritten?: (folder: string) => void
      /** Whether the running command fetched a folder's listing; unset answers false. */
      readonly listedThisCommand?: (folder: string) => boolean
      /**
       * `owns` owns exactly the keys under `prefix` and outside
       * `excludedPrefixes`, so a RAM store reads in one call and checks
       * ownership itself; unset asks `owns` of each key.
       */
      readonly ownsByPrefix?: boolean
    } = {},
  ) {
    super(inner.clock)
    this.readAhead = inner.readAhead
    this.locked = options.locked ?? false
    this.readTtl = options.readTtl
    this.onGone = options.onGone
    this.mayServeListing = options.mayServeListing
    this.noteWritten = options.noteWritten
    this.commandListed = options.listedThisCommand
    this.excludedPrefixes = options.excludedPrefixes ?? (() => [])
    this.ownsByPrefix = options.ownsByPrefix ?? false
  }

  override listedThisCommand(folder: string): boolean {
    return this.commandListed?.(folder) ?? false
  }

  /** The store this view writes through. */
  get store(): IndexCacheStore {
    return this.inner
  }

  get ttl(): number {
    return this.readTtl === undefined ? this.inner.ttl : Math.min(this.inner.ttl, this.readTtl)
  }

  private fence<T>(fn: () => Promise<T>): Promise<T> {
    return this.locked ? fn() : mutationLock(this.cache, fn)
  }

  /** Cap the expiry, preserving the store default when it is shorter. */
  private deadline(expiredAt: Date | null | undefined): Date | null | undefined {
    if (expiredAt !== null && expiredAt !== undefined) return this.cap(expiredAt)
    if (this.readTtl === undefined || this.inner.ttl <= this.readTtl) return expiredAt
    return new Date(this.clock.now() * 1000 + this.readTtl * 1000)
  }

  /** Shorten an explicit expiry to this mount's bound. */
  private cap(at: Date): Date {
    if (this.readTtl === undefined) return at
    const bound = this.clock.now() * 1000 + this.readTtl * 1000
    return at.getTime() > bound ? new Date(bound) : at
  }

  /**
   * The RAM store this view reads in one call, null where each key's
   * ownership is asked of `owns` or the store is another kind.
   */
  private ram(): RAMIndexCacheStore | null {
    const store = this.inner
    return this.ownsByPrefix && store instanceof RAMIndexCacheStore ? store : null
  }

  /**
   * This view's terms on reading a RAM store: its prefix, whether the mount
   * still owns it, the nested mounts, whether the store is unverified,
   * whether a listing gate is asked, and what the caller is served from.
   */
  private terms(store: RAMIndexCacheStore): Terms {
    return [
      this.prefix,
      this.owns(this.prefix),
      this.excludedPrefixes(),
      this.unverified,
      this.mayServeListing !== undefined,
      store.since(),
    ]
  }

  /**
   * Read a RAM store under this view's terms, in one call behind the write
   * fence, asking the listing gate of each listing the read would serve and
   * reading again with its answer.
   */
  private async read<T>(
    store: RAMIndexCacheStore,
    read: (terms: Terms, served: Served, now: number) => StoredRow<T>,
  ): Promise<StoredRow<T>> {
    const served: Served = []
    for (;;) {
      const answer = await this.fence(() =>
        Promise.resolve(read(this.terms(store), served, this.clock.now())),
      )
      const gate = this.mayServeListing
      if (answer[0] !== Stored.ASK || gate === undefined) return answer
      const [folder, version, stamp] = answer[1]
      served.push([folder, stamp, await gate(folder, version)])
    }
  }

  override async storedListing(key: string, glob = false): Promise<string[] | null> {
    const store = this.ram()
    if (store === null) return super.storedListing(key, glob)
    const answer = await this.read(store, (terms, served, now) =>
      store.rs.storedListing(key, glob, terms, served, now),
    )
    return answer[0] === Stored.ROW ? answer[1] : null
  }

  override async storedStat(
    key: string,
    proves: ((folder: string) => boolean) | null = null,
  ): Promise<FileStat | null> {
    const store = this.ram()
    if (store === null) return super.storedStat(key, proves)
    const answer = await this.read(store, (terms, served, now) =>
      store.rs.storedStat(key, terms, served, now),
    )
    return statRow(answer, key, proves)
  }

  override async storedTree(
    key: string,
    limit?: number,
    level = false,
  ): Promise<Map<string, FileStat> | null> {
    // A gated tree asks the gate of each folder as the walk reaches it,
    // which the host's walk does once a folder.
    const store = this.ram()
    if (store === null || this.mayServeListing !== undefined)
      return super.storedTree(key, limit, level)
    const answer = await this.read(store, (terms, served, now) =>
      store.rs.storedTree(key, terms, served, now, limit, level),
    )
    this.checkTreeLimit(answer[0] === Stored.OVER)
    return answer[0] === Stored.ROW ? answer[1] : null
  }

  override scopeSnapshot(snapshot: IndexSnapshot): IndexSnapshot {
    return {
      entries: new Map([...snapshot.entries].filter(([path]) => this.owns(path))),
      children: new Map(
        [...snapshot.children]
          .filter(([path]) => this.owns(path))
          .map(([path, keys]) => [path, keys.filter((key) => this.owns(key))]),
      ),
      version: snapshot.version ?? null,
    }
  }

  seed(
    entries: ReadonlyMap<string, FileStat>,
    children: ReadonlyMap<string, readonly string[]>,
    expiresAt: Date,
    version: string | null = null,
  ): void {
    if (!this.owns(this.prefix)) return
    const snapshot = this.scopeSnapshot({ entries, children, version })
    this.inner.seed(
      snapshot.entries,
      snapshot.children,
      this.cap(expiresAt),
      snapshot.version ?? null,
    )
    for (const folder of snapshot.children.keys()) this.noted(folder)
  }

  entries(): Promise<Map<string, FileStat>> {
    return this.fence(async () => {
      if (!this.owns(this.prefix)) return new Map<string, FileStat>()
      const entries = await this.inner.entries()
      return new Map([...entries].filter(([path]) => this.owns(path)))
    })
  }

  override getMany(vfsPaths: readonly string[]): Promise<Map<string, FileStat>> {
    const store = this.ram()
    if (store !== null)
      return this.fence(() => {
        const [prefix, owned, nested] = this.terms(store)
        return Promise.resolve(store.rs.getMany([...new Set(vfsPaths)], prefix, owned, nested))
      })
    return this.fence(async () => {
      const paths = [...new Set(vfsPaths)].filter((path) => this.owns(path))
      if (paths.length === 0) return new Map<string, FileStat>()
      const rows = await this.inner.getMany(paths)
      const kept = new Map<string, FileStat>()
      for (const path of paths) {
        const entry = rows.get(path)
        if (this.owns(path) && entry !== undefined) kept.set(path, entry)
      }
      return kept
    })
  }

  async get(path: string): Promise<LookupResult> {
    // Index lookups may flush queued state; keep them inside the write fence too.
    return this.fence(async () => {
      if (!this.owns(path)) return { status: LookupStatus.NOT_FOUND }
      const result = await this.inner.get(path)
      return this.owns(path) ? result : { status: LookupStatus.NOT_FOUND }
    })
  }

  async listDir(path: string, child?: string): Promise<ListResult> {
    const result = await this.fencedListDir(path, child)
    // Asked outside the fence, since a gate may reach the backend, and only
    // about a listing the store has: a NOT_FOUND must stay one. A refusal
    // leaves the listing stored for the re-list to diff.
    if (
      (result.entries != null || result.partialEntries != null) &&
      !(await this.servesListing(path, result.version ?? null))
    ) {
      return { status: LookupStatus.EXPIRED }
    }
    return result
  }

  override async servesListing(folder: string, version: string | null): Promise<boolean> {
    const served = (await this.mayServeListing?.(folder, version)) ?? true
    // Either may have changed as the gate was asked, or since a listing was
    // read ahead.
    return served && !this.unverified && this.owns(folder)
  }

  override servesAhead(read: DirRead): boolean {
    return this.inner.servesAhead(read)
  }

  override servesRow(path: string): boolean {
    return this.owns(path)
  }

  private fencedListDir(path: string, child: string | undefined): Promise<ListResult> {
    return this.fence(async () => {
      if (!this.owns(path)) return { status: LookupStatus.NOT_FOUND }
      if (this.unverified) return { status: LookupStatus.EXPIRED }
      const result = await this.inner.listDir(path, child)
      if (!this.owns(path)) return { status: LookupStatus.NOT_FOUND }
      return this.without(new Set(this.excludedPrefixes()), result)
    })
  }

  /**
   * A listing without the nested mounts it names: a child of a folder this
   * mount owns is its own too, unless a nested mount sits at that very name.
   */
  private without(nested: ReadonlySet<string>, listing: ListResult): ListResult {
    const kept = (keys: readonly string[]): string[] =>
      keys.filter((key) => !nested.has(key) || this.owns(key))
    return {
      ...listing,
      ...(listing.entries == null ? {} : { entries: kept(listing.entries) }),
      ...(listing.partialEntries == null ? {} : { partialEntries: kept(listing.partialEntries) }),
    }
  }

  override readDirs(
    folders: readonly string[],
    excluded: readonly string[] = [],
  ): Promise<Map<string, DirRead>> {
    return this.fence(async () => {
      const owned = folders.filter((folder) => this.owns(folder))
      if (this.unverified || owned.length === 0 || owned.at(-1) !== folders.at(-1))
        return new Map<string, DirRead>()
      const nested = this.excludedPrefixes()
      const read = new Map<string, DirRead>()
      for (const [folder, found] of await this.inner.readDirs(owned, [...excluded, ...nested])) {
        if (!this.owns(folder)) continue
        read.set(folder, {
          ...found,
          listing: this.without(new Set(nested), found.listing),
          rows: found.rows && new Map([...found.rows].filter(([child]) => this.owns(child))),
        })
      }
      return read
    })
  }

  put(path: string, entry: FileStat): Promise<void> {
    return this.fence(async () => {
      if (this.owns(path)) await this.inner.put(path, entry)
    })
  }

  addEntry(path: string, entry: FileStat, expiredAt?: Date | null): Promise<void> {
    return this.fence(async () => {
      if (this.owns(path)) await this.inner.addEntry(path, entry, this.deadline(expiredAt))
    })
  }

  override replaceIfUnchanged(
    path: string,
    predecessor: string,
    entry: FileStat,
  ): Promise<boolean> {
    return this.fence(() =>
      this.owns(path)
        ? this.inner.replaceIfUnchanged(path, predecessor, entry)
        : Promise.resolve(false),
    )
  }

  override setDir(
    path: string,
    entries: readonly [string, FileStat][],
    expiredAt?: Date | null,
    options: SetDirOptions = {},
  ): Promise<Evicted[]> {
    return this.storeOwned(
      path,
      entries,
      expiredAt,
      false,
      options.window === true,
      options.excluded ?? [],
      options.version ?? null,
    ).then(async (gone) => {
      await this.reportGone(gone)
      return gone
    })
  }

  override setPartialDir(
    path: string,
    entries: readonly [string, FileStat][],
    expiredAt?: Date | null,
  ): Promise<void> {
    return this.storeOwned(path, entries, expiredAt, true, false).then(() => undefined)
  }

  private storeOwned(
    path: string,
    entries: readonly [string, FileStat][],
    expiredAt: Date | null | undefined,
    partial: boolean,
    window: boolean,
    excluded: readonly string[] = [],
    version: string | null = null,
  ): Promise<Evicted[]> {
    return this.fence(async () => {
      if (!this.owns(path)) return []
      const prefix = rstripSlash(path) + '/'
      const owned = entries.filter(([name]) => this.owns(prefix + name))
      const deadline = this.deadline(expiredAt)
      if (partial) {
        await this.inner.setPartialDir(path, owned, deadline)
        this.noted(path)
        return []
      }
      const gone = await this.inner.setDir(path, owned, deadline, {
        window,
        excluded: [...excluded, ...this.excludedPrefixes()],
        version,
      })
      this.noted(path)
      return gone.filter((child) => this.owns(child.path))
    })
  }

  // After the store holds it, never before: a reader trusting the note must
  // find the listing the note is about.
  private noted(path: string): void {
    this.noteWritten?.(path)
  }

  // Outside the fence: cleanup evicts file-cache entries, and the mount table
  // can change after the write, so ownership is asked again at cleanup time.
  override async reportGone(gone: readonly Evicted[]): Promise<void> {
    if (this.onGone === undefined) return
    const owned = gone.filter((child) => this.owns(child.path))
    if (owned.length > 0) await this.onGone(owned)
  }

  override refillToken(): Promise<string> {
    return this.fence(async () => {
      if (this.unverified && this.owns(this.prefix)) {
        await this.inner.invalidatePrefix(this.prefix, this.excludedPrefixes(), true)
        this.unverified = false
      }
      return this.inner.refillToken()
    })
  }

  override invalidateMissing(paths: readonly string[]): Promise<boolean> {
    return this.fence(async () => {
      const owned = paths.filter((path) => this.owns(path))
      if (owned.length === 0) return false
      try {
        if (this.unverified)
          await this.inner.invalidatePrefix(this.prefix, this.excludedPrefixes(), true)
        const result = await this.inner.invalidateMissing(owned)
        this.unverified = false
        return result
      } catch (err) {
        this.unverified = true
        throw err
      }
    })
  }

  override async refillDir(
    path: string,
    entries: readonly [string, FileStat][],
    token: string,
    expiredAt?: Date | null,
    options: SetDirOptions & { partial?: boolean } = {},
    current?: () => boolean,
  ): Promise<Evicted[] | null> {
    const gone = await this.fence(async () => {
      if (this.unverified || !this.owns(path) || current?.() === false) return null
      const prefix = rstripSlash(path) + '/'
      const owned = entries.filter(([name]) => this.owns(prefix + name))
      const result = await this.inner.refillDir(path, owned, token, this.deadline(expiredAt), {
        ...options,
        excluded: [...(options.excluded ?? []), ...this.excludedPrefixes()],
      })
      if (result === null) return null
      if (current?.() === false) {
        await this.inner.invalidateDir(path)
        return null
      }
      this.noted(path)
      return result.filter((child) => this.owns(child.path))
    })
    if (gone !== null) await this.reportGone(gone)
    return gone
  }

  override heldDirs(folders: readonly string[]): Promise<Map<string, DirStamp>> {
    return this.fence(async () => {
      if (this.unverified) return new Map<string, DirStamp>()
      const held = await this.inner.heldDirs(folders.filter((folder) => this.owns(folder)))
      return new Map([...held].filter(([folder]) => this.owns(folder)))
    })
  }

  override async refillDirs(
    listings: readonly (readonly [string, readonly [string, FileStat][]])[],
    token: string,
    expiredAt?: Date | null,
    excluded: readonly string[] = [],
    refused: ReadonlyMap<string, string> = new Map(),
    written = new Map<string, Evicted[]>(),
  ): Promise<Map<string, Evicted[]>> {
    const givingWay = new Map(refused)
    if (this.mayServeListing !== undefined) {
      // Asked outside the fence, as for `listDir`. The stamp names the listing
      // the gate refused, so a newer one still stays.
      for (const [folder, held] of await this.heldDirs(listings.map(([folder]) => folder))) {
        if (!(await this.servesListing(folder, held.version))) givingWay.set(folder, held.stamp)
      }
    }
    // A write that fails leaves the other folders' written, and their deletions
    // are reported nowhere else.
    try {
      await this.fence(async () => {
        if (this.unverified) return
        const owned = listings
          .filter(([folder]) => this.owns(folder))
          .map(([folder, entries]): [string, [string, FileStat][]] => {
            const prefix = rstripSlash(folder) + '/'
            return [folder, entries.filter(([name]) => this.owns(prefix + name))]
          })
        const stored = new Map<string, Evicted[]>()
        try {
          await this.inner.refillDirs(
            owned,
            token,
            this.deadline(expiredAt),
            [...excluded, ...this.excludedPrefixes()],
            givingWay,
            stored,
          )
        } finally {
          for (const [folder, children] of stored) {
            this.noted(folder)
            written.set(
              folder,
              children.filter((child) => this.owns(child.path)),
            )
          }
        }
      })
    } finally {
      await this.reportGone([...written.values()].flat())
    }
    return written
  }

  invalidateEntry(vfsPath: string): Promise<void> {
    return this.fence(async () => {
      if (this.owns(vfsPath)) await this.inner.invalidateEntry(vfsPath)
    })
  }

  invalidateDir(path: string): Promise<void> {
    return this.fence(async () => {
      if (this.owns(path)) await this.inner.invalidateDir(path)
    })
  }

  invalidatePrefix(
    path: string,
    excluded: readonly string[] = [],
    remember = false,
  ): Promise<void> {
    return this.fence(async () => {
      if (this.owns(path))
        await this.inner.invalidatePrefix(path, [...excluded, ...this.excludedPrefixes()], remember)
    })
  }

  // No ownership filter: answering false for a path a nested mount owns would
  // keep that subtree cached, the non-conservative way.
  override holdsSubtree(path: string): Promise<boolean> {
    return this.fence(() => this.inner.holdsSubtree(path))
  }

  invalidate(): Promise<void> {
    return this.fence(async () => {
      if (this.owns(this.prefix)) await this.inner.invalidate()
    })
  }

  clear(): Promise<void> {
    return this.invalidatePrefix(this.prefix)
  }
}
