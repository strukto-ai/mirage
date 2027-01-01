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

import { enoent } from '../../errors/fs.ts'
import { FileStat, FileType } from '../../types.ts'
import { type Clock, SystemClock } from '../../utils/clock.ts'
import type {
  DirRead,
  DirStamp,
  Evicted,
  IndexSnapshot,
  ListResult,
  LookupResult,
} from './config.ts'

export abstract class IndexCacheStore {
  /** The clock every listing deadline of this store is set and read on. */
  readonly clock: Clock

  /** @param clock the clock listings expire on; undefined means the real one. */
  constructor(clock: Clock = new SystemClock()) {
    this.clock = clock
  }

  /** Seconds a listing lives when its writer names no expiry. */
  abstract readonly ttl: number
  /**
   * Merge snapshots by path; deferred stores flush before operations or
   * close. Clear discards them. `version` replaces the version of every
   * listed folder, and null clears it.
   */
  abstract seed(
    entries: ReadonlyMap<string, FileStat>,
    children: ReadonlyMap<string, readonly string[]>,
    expiresAt: Date,
    version?: string | null,
  ): void
  /** Apply this index's ownership rules to a refill snapshot. */
  scopeSnapshot(snapshot: IndexSnapshot): IndexSnapshot {
    return snapshot
  }
  abstract entries(): Promise<Map<string, FileStat>>
  abstract get(vfsPath: string): Promise<LookupResult>
  /** Read retained rows by path, omitting missing entries. */
  async getMany(vfsPaths: readonly string[]): Promise<Map<string, FileStat>> {
    const rows = new Map<string, FileStat>()
    for (const path of new Set(vfsPaths)) {
      const entry = (await this.get(path)).entry
      if (entry != null) rows.set(path, entry)
    }
    return rows
  }
  abstract put(vfsPath: string, entry: FileStat): Promise<void>
  /**
   * Keep a row a create just made, named in its parent's listing. A listing
   * held for the parent gains the name, in order, and stays what it was: a
   * complete one stays complete, since the create is the only change to it.
   * Replacing a directory with a file leaves the parent partial so a
   * coexisting prefix can be listed again.
   * With none held, the parent gets a partial listing that names the one
   * entry, which proves it without proving anything absent; `expiredAt` is
   * the latest that listing may live, null for the store's own lifetime.
   */
  abstract addEntry(vfsPath: string, entry: FileStat, expiredAt?: Date | null): Promise<void>
  /** Atomically replace an existing row without renewing its listing; custom stores may decline. */
  replaceIfUnchanged(_path: string, _predecessor: string, _entry: FileStat): Promise<boolean> {
    return Promise.resolve(false)
  }
  /**
   * A directory's listing. Given `child`, the one key a lookup asks about,
   * its entries are narrowed to that key, kept where the listing names it,
   * so a stat of each child of a large directory costs no scan or copy of
   * the whole listing, which made `ls` of one quadratic
   * (strukto-ai/mirage#1840). A custom store may answer the whole listing
   * instead: callers check the key against the entries either way.
   */
  abstract listDir(vfsPath: string, child?: string): Promise<ListResult>
  /**
   * Cache a complete directory listing. A complete listing names every
   * child, so a child the previous listing named and this one does not is
   * gone: its row goes, and a gone directory takes its listing and every
   * row beneath it. Rows only `put` wrote were never named, so they stay. A
   * window evicts nothing. Resolves to the children that went.
   */
  setDir(
    vfsPath: string,
    entries: readonly [string, FileStat][],
    expiredAt?: Date | null,
    options: SetDirOptions = {},
  ): Promise<Evicted[]> {
    return this.storeDir(
      vfsPath,
      entries,
      expiredAt,
      false,
      options.window !== true,
      options.excluded ?? [],
      options.version ?? null,
    ).then((result) => result ?? [])
  }
  /**
   * Hand children a re-list found gone to the mount's cleanup. A raw store
   * belongs to no mount, so there is nothing to clean.
   */
  reportGone(_gone: readonly Evicted[]): Promise<void> {
    return Promise.resolve()
  }
  /** Token captured before fetching listings, including descendant seeds. */
  refillToken(): Promise<string> {
    throw new Error('refillToken is not implemented')
  }
  /** Expire complete parent listings contradicted by the observed immediate child keys. */
  invalidateMissing(_paths: readonly string[]): Promise<boolean> {
    throw new Error('invalidateMissing is not implemented')
  }
  /** null rejects an older refill without reporting any deletions. */
  refillDir(
    path: string,
    entries: readonly [string, FileStat][],
    token: string,
    expiredAt?: Date | null,
    options: SetDirOptions & { partial?: boolean } = {},
  ): Promise<Evicted[] | null> {
    return this.storeDir(
      path,
      entries,
      expiredAt,
      options.partial === true,
      options.partial !== true && options.window !== true,
      options.excluded ?? [],
      options.version ?? null,
      token,
    )
  }
  /** Which listing each folder holds, of those with a complete, live one. */
  async heldDirs(folders: readonly string[]): Promise<Map<string, DirStamp>> {
    const held = new Map<string, DirStamp>()
    for (const folder of folders) {
      const listing = await this.listDir(folder)
      if (listing.entries != null) held.set(folder, { version: listing.version ?? null, stamp: '' })
    }
    return held
  }
  /**
   * Commit the complete listings one fetch proved, a folder before those below
   * it, each as `refillDir` does.
   *
   * A folder that holds a live listing keeps it: one that landed while the
   * fetch ran may be newer, and replacing it would report its newer children
   * gone.
   *
   * @param listings each directory key with its fetched children.
   * @param token the token captured before the backend fetch.
   * @param expiredAt optional deadline.
   * @param excluded nested mounts to preserve.
   * @param refused the stamp `heldDirs` gave each live listing that may not
   *   be served, which gives way.
   * @param written what is returned, filled as folders are written, so a
   *   caller that passes it has their deletions when another folder's write
   *   fails.
   * @returns the deletions of each folder written; one that kept its listing,
   *   or whose fetch was retired, is left out.
   */
  async refillDirs(
    listings: readonly (readonly [string, readonly [string, FileStat][]])[],
    token: string,
    expiredAt?: Date | null,
    excluded: readonly string[] = [],
    refused: ReadonlyMap<string, string> = new Map(),
    written = new Map<string, Evicted[]>(),
  ): Promise<Map<string, Evicted[]>> {
    for (const [folder, entries] of listings) {
      if (!refused.has(folder) && (await this.listDir(folder)).entries != null) continue
      const gone = await this.refillDir(folder, entries, token, expiredAt, { excluded })
      if (gone !== null) written.set(folder, gone)
    }
    return written
  }
  /**
   * The one listing write setDir and refillDir go through; a stale `refill`
   * token answers null.
   */
  protected storeDir(
    _vfsPath: string,
    _entries: readonly [string, FileStat][],
    _expiredAt: Date | null | undefined,
    _partial: boolean,
    _evict: boolean,
    _excluded?: readonly string[],
    _version?: string | null,
    _refill?: string | null,
  ): Promise<Evicted[] | null> {
    throw new Error('storeDir is not implemented')
  }
  /**
   * Drop a changed row and demote its parent listing to partial.
   * Retain siblings, the original deadline and deletion history. Clear the
   * parent's version and window without recording a new observation.
   * Missing or stale membership must never become fresh.
   */
  abstract invalidateEntry(vfsPath: string): Promise<void>
  abstract invalidateDir(vfsPath: string): Promise<void>
  /**
   * Cache observed children without claiming a complete directory. Stores
   * supporting partial freshness return these keys as `partialEntries`
   * until expiry or invalidation. A partial listing proves nothing
   * complete, so it carries no version. Custom stores inherit the conservative
   * put-only fallback, which refreshes the parent on the next lookup.
   */
  async setPartialDir(
    vfsPath: string,
    entries: readonly [string, FileStat][],
    _expiredAt?: Date | null,
  ): Promise<void> {
    await this.invalidateDir(vfsPath)
    const stem = vfsPath.replace(/\/$/, '')
    for (const [name, entry] of entries) await this.put(`${stem}/${name}`, entry)
  }
  /**
   * Drop `vfsPath` and everything cached below it.
   *
   * `invalidateDir` drops one directory's listing and its direct children's
   * entries, which is enough for a mutation that named a path. A push
   * notification that can only name a scope needs the whole subtree gone,
   * because the listings further down were cached independently and nothing
   * above them expires them.
   *
   * `remember` retains current membership as deletion history for the next
   * complete listing; the default forgets it.
   * Mirrors Python `IndexCacheStore.invalidate_prefix`.
   */
  abstract invalidatePrefix(
    vfsPath: string,
    excluded?: readonly string[],
    remember?: boolean,
  ): Promise<void>
  /**
   * A directory's listing as the index holds it, null when the index holds no
   * complete, live listing for it. The mount's read policy rides the index:
   * a listing past its bound, or one a `fresh` mount's check refuses, answers
   * null here. A window (the newest messages, the last days) answers no glob:
   * the backend moves its window to the span the glob asks for.
   */
  async storedListing(key: string, glob = false): Promise<string[] | null> {
    const listing = await this.listDir(key)
    if (glob && listing.window === true) return null
    return listing.entries ?? null
  }

  /**
   * A stat the stored listings answer, null when none does. The row the
   * parent's listing holds answers it, so a listing costs one request and the
   * stat of each child after it none. A complete listing that does not name
   * the path rejects with ENOENT the same way, where `proves` says its
   * folder's listing proves a name absent; a window that does not answers
   * nothing, and neither does a listing that proves nothing. A directory whose
   * own listing is held answers with the row a subtree read kept for it.
   * `key` is below the mount root.
   */
  async storedStat(
    key: string,
    proves: ((folder: string) => boolean) | null = null,
  ): Promise<FileStat | null> {
    const folder = key.slice(0, key.lastIndexOf('/')) || '/'
    const listing = await this.listDir(folder, key)
    if (listing.entries != null) {
      if (!listing.entries.includes(key)) {
        if (listing.window === true || (proves !== null && !proves(folder))) return null
        throw enoent(key)
      }
    } else if (listing.partialEntries?.includes(key) !== true) {
      if ((await this.storedListing(key)) === null) return null
    }
    const row = (await this.get(key)).entry
    return row instanceof FileStat ? row : null
  }

  protected checkTreeLimit(over: boolean): void {
    if (over)
      throw Object.assign(new Error('cached tree exceeds walk limit'), {
        code: 'ENOTSUP',
        declined: true,
      })
  }

  /** How many of the folders still to open a walk hands `readDirs`. */
  readonly readAhead: number = 1

  /**
   * The last folder's listing, and those a walk of the tree opens after it,
   * as far as one read goes.
   *
   * A walk opens the last folder first and then the folders in it, so a store
   * that reads ahead follows that order. This one reads no further than the
   * last folder, and leaves its rows to `get`.
   *
   * @param folders the directory keys still to open.
   * @param _excluded nested mounts to stay out of.
   */
  async readDirs(
    folders: readonly string[],
    _excluded: readonly string[] = [],
  ): Promise<Map<string, DirRead>> {
    const folder = folders.at(-1)
    if (folder === undefined) return new Map()
    return new Map([[folder, { listing: await this.listDir(folder), rows: null }]])
  }

  /**
   * Whether a live listing may be served as it is. A raw store belongs to no
   * mount, so it serves each one; a mount's view asks the mount's read policy,
   * and whether it still owns the folder.
   */
  servesListing(_folder: string, _version: string | null): Promise<boolean> {
    return Promise.resolve(true)
  }

  /**
   * Whether what was read of a folder stands, asked as the walk opens it and
   * once the listing gate has answered: false once something written here since
   * may have changed it. A store that cannot tell serves what it read.
   */
  servesAhead(_read: DirRead): boolean {
    return true
  }

  /**
   * Whether a row read ahead with its listing may be served now. A raw store
   * belongs to no mount, so it serves each one; a mount's view asks whether the
   * mount still owns the key.
   */
  servesRow(_path: string): boolean {
    return true
  }

  /**
   * A subtree read the stored listings answer, null when one does not: every
   * entry below the directory as its parent's listing holds it, keyed by its
   * path below `key`, which is what a walk of `readdir` and `stat` over the
   * same listings would see. Null while any directory under it has no
   * complete, live listing; a window is not one. With `level`, ask only
   * for the ordered prefix of this directory or leave it to readdir.
   */
  async storedTree(
    key: string,
    limit?: number,
    level = false,
  ): Promise<Map<string, FileStat> | null> {
    if (level) return null
    const found = new Map<string, FileStat>()
    const base = key === '/' ? '' : key
    const pending = [key]
    let ahead = new Map<string, DirRead>()
    for (let folder = pending.at(-1); folder !== undefined; folder = pending.at(-1)) {
      let read = ahead.get(folder)
      if (read === undefined || !this.servesAhead(read)) {
        ahead = await this.readDirs(pending.slice(-this.readAhead))
        read = ahead.get(folder)
      }
      if (read?.listing.entries == null || read.listing.window === true) return null
      const version = read.listing.version ?? null
      if (!(await this.servesListing(folder, version))) return null
      if (!this.servesAhead(read)) {
        // The gate answered for a version, so what is read again may be served
        // where that has not moved.
        ahead = await this.readDirs(pending.slice(-this.readAhead))
        read = ahead.get(folder)
        if (read === undefined || read.listing.window === true) return null
        if ((read.listing.version ?? null) !== version) return null
      }
      const children = read.listing.entries ?? null
      if (children === null) return null
      pending.pop()
      ahead.delete(folder)
      if (limit !== undefined) this.checkTreeLimit(found.size + children.length > limit)
      for (const child of children) {
        let row: unknown = null
        if (read.rows === null) row = (await this.get(child)).entry
        else if (this.servesRow(child)) row = read.rows.get(child)
        if (!(row instanceof FileStat)) return null
        found.set(child.slice(base.length + 1), row)
        if (row.type === FileType.DIRECTORY) pending.push(child)
      }
    }
    return found
  }

  /**
   * Whether the running command fetched `folder`'s listing itself.
   *
   * A raw store belongs to no mount and no command, so it cannot tell and
   * answers false; a mount's view answers from its cache manager. Mirrors
   * Python's `listed_this_command`.
   */
  listedThisCommand(_folder: string): boolean {
    return false
  }

  /**
   * Whether a listing is cached at `vfsPath` or anywhere under it.
   *
   * Asked when a removed path may be a folder, to avoid a subtree scan for
   * each plain-file delete. Only a retained listing counts, even one past its
   * ttl (expiry is checked when it is read). A row or tombstone does not prove
   * a listing remains below the path. A children-first delete stream may
   * already have removed every listing before the folder's own event arrives.
   *
   * A store that cannot tell answers true, so callers conservatively drop
   * the subtree and refetch it.
   *
   * Mirrors Python `IndexCacheStore.holds_subtree`.
   */
  holdsSubtree(_vfsPath: string): Promise<boolean> {
    return Promise.resolve(true)
  }
  /**
   * Mark every entry stale without discarding it.
   *
   * The difference from `clear` is what a later lookup can tell. `clear`
   * leaves an empty store, which reads exactly like a store that was never
   * filled, so a backend whose index *is* its listing cannot tell an
   * invalidation from an empty repository. Expiring instead keeps that
   * distinction: the lookup answers EXPIRED and the backend refetches.
   */
  abstract invalidate(): Promise<void>

  /**
   * Mark every entry stale to the commands that begin after this, for a host
   * that drops its caches and names no change. One already running keeps the
   * listings it has, and any it is waiting for, as it would with no cache at
   * all. A store that cannot tell its readers apart expires them for all.
   */
  outdate(): Promise<void> {
    return this.invalidate()
  }

  abstract clear(): Promise<void>

  /**
   * Release whatever the store holds open. The default is a no-op:
   * an in-memory index owns nothing. A store backed by a connection
   * (redis) overrides this and must be idempotent — `close()` is
   * called once per owning VFS, and a VFS shared between
   * workspaces is closed by whichever one owns it.
   *
   * Mirrors Python `IndexCacheStore.close` (`cache/index/store.py`).
   */
  close(): Promise<void> {
    return Promise.resolve()
  }
}

/** How a complete listing is written. */
export interface SetDirOptions {
  /**
   * The entries are a capped window (the newest N messages, the last N
   * days): served as the listing, but they prove nothing absent.
   */
  readonly window?: boolean
  /** Nested mount roots whose rows and descendants must survive. */
  readonly excluded?: readonly string[]
  /**
   * The backend version the listing was read at. It replaces the stored
   * one, and null or unset clears it.
   */
  readonly version?: string | null
}
