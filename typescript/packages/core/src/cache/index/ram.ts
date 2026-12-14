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
import { FileType } from '../../types.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { Clock } from '../../utils/clock.ts'
import { underPath } from '../../utils/key_prefix.ts'
import {
  LookupStatus,
  rowJson,
  type Evicted,
  type ListResult,
  type LookupResult,
} from './config.ts'
import { IndexCacheStore } from './store.ts'
import { rstripSlash } from '../../utils/slash.ts'

/**
 * Each mutation runs without suspending, so it finishes before another task
 * can observe it. Keep I/O outside the update.
 *
 * A folder's tombstones map each child its last full knowledge named to
 * whether it was a folder. Once an invalidation has buried every child of a
 * folder, the folder is in `fresh` with the children added or turned folder
 * since, so the next invalidation buries only those, as burying every child
 * again would have changed nothing else. A child an invalidation removes
 * waits in `dropped` until its folder's list is next read (`listed`), and
 * membership is the folder's flags: a write into a large folder costs what
 * it changes, not its size.
 */
export class RAMIndexCacheStore extends IndexCacheStore {
  readonly ttl: number
  private readonly entryMap = new Map<string, FileStat>()
  private readonly children = new Map<string, string[]>()
  private readonly folderFlags = new Map<string, Map<string, boolean>>()
  private readonly expiry = new Map<string, number>()
  private readonly partial = new Set<string>()
  private readonly windowed = new Set<string>()
  private readonly tombstones = new Map<string, Map<string, boolean>>()
  private readonly fresh = new Map<string, Set<string>>()
  private readonly dropped = new Map<string, Set<string>>()
  private readonly versions = new Map<string, string>()
  private observation = 0

  constructor(options: { ttl?: number; clock?: Clock } = {}) {
    super(options.clock)
    this.ttl = options.ttl ?? 600
  }

  seed(
    entries: ReadonlyMap<string, FileStat>,
    children: ReadonlyMap<string, readonly string[]>,
    expiresAt: Date,
    version: string | null = null,
  ): void {
    for (const [path, entry] of entries) {
      this.entryMap.set(path, entry)
      if (entry.type === FileType.DIRECTORY) this.touch(path)
    }
    for (const [path, keys] of children) {
      this.children.set(path, [...keys])
      this.fresh.delete(path)
      this.dropped.delete(path)
      this.expiry.set(path, expiresAt.getTime())
      this.partial.delete(path)
      this.windowed.delete(path)
      this.stamp(path, version)
    }
    for (const [path, keys] of children) {
      this.folderFlags.set(
        path,
        new Map(
          keys.map((child) => [
            child,
            this.children.has(child) || this.entryMap.get(child)?.type === FileType.DIRECTORY,
          ]),
        ),
      )
    }
    for (const path of children.keys()) {
      this.rememberDirectory(path)
    }
  }

  private stamp(vfsPath: string, version: string | null): void {
    if (version === null) this.versions.delete(vfsPath)
    else this.versions.set(vfsPath, version)
  }

  entries(): Promise<Map<string, FileStat>> {
    return Promise.resolve(new Map(this.entryMap))
  }

  get(vfsPath: string): Promise<LookupResult> {
    const entry = this.entryMap.get(vfsPath)
    if (entry === undefined) return Promise.resolve({ status: LookupStatus.NOT_FOUND })
    return Promise.resolve({ entry: entry })
  }

  override getMany(vfsPaths: readonly string[]): Promise<Map<string, FileStat>> {
    const rows = new Map<string, FileStat>()
    for (const path of vfsPaths) {
      const entry = this.entryMap.get(path)
      if (entry !== undefined) rows.set(path, entry)
    }
    return Promise.resolve(rows)
  }

  put(vfsPath: string, entry: FileStat): Promise<void> {
    const folder = vfsPath.slice(0, vfsPath.lastIndexOf('/')) || '/'
    if (
      this.entryMap.get(vfsPath)?.type === FileType.DIRECTORY &&
      entry.type !== FileType.DIRECTORY
    )
      this.bury(folder, [vfsPath])
    this.entryMap.set(vfsPath, entry)
    if (entry.type === FileType.DIRECTORY) this.touch(vfsPath)
    return Promise.resolve()
  }

  override addEntry(vfsPath: string, entry: FileStat, expiredAt?: Date | null): Promise<void> {
    const folder = vfsPath.slice(0, vfsPath.lastIndexOf('/')) || '/'
    const now = this.clock.now() * 1000
    const children = this.listed(folder) ?? []
    const exp = this.expiry.get(folder)
    const wasFolder =
      this.entryMap.get(vfsPath)?.type === FileType.DIRECTORY ||
      this.folderFlags.get(folder)?.get(vfsPath) === true
    const stale = !this.children.has(folder) || exp === undefined || now >= exp
    if (stale) this.bury(folder, children)
    if (wasFolder && entry.type !== FileType.DIRECTORY) {
      this.bury(folder, [vfsPath])
      this.partial.add(folder)
      this.windowed.delete(folder)
      this.versions.delete(folder)
    }
    this.entryMap.set(vfsPath, entry)
    if (stale) {
      const lifetime = now + this.ttl * 1000
      this.children.set(folder, [vfsPath])
      this.fresh.delete(folder)
      this.dropped.delete(folder)
      this.touch(folder)
      this.folderFlags.set(folder, new Map())
      this.expiry.set(
        folder,
        expiredAt == null ? lifetime : Math.min(lifetime, expiredAt.getTime()),
      )
      this.partial.add(folder)
      this.windowed.delete(folder)
      this.versions.delete(folder)
    } else if (this.folderFlags.get(folder)?.has(vfsPath) !== true) {
      const at = children.findIndex((child) => compareCodePoints(child, vfsPath) > 0)
      children.splice(at === -1 ? children.length : at, 0, vfsPath)
      this.fresh.get(folder)?.add(vfsPath)
    }
    this.folderFlags.get(folder)?.set(vfsPath, entry.type === FileType.DIRECTORY)
    if (entry.type === FileType.DIRECTORY) this.touch(vfsPath)
    return Promise.resolve()
  }

  override replaceIfUnchanged(
    path: string,
    predecessor: string,
    entry: FileStat,
  ): Promise<boolean> {
    const current = this.entryMap.get(path)
    if (current === undefined || rowJson(current) !== predecessor) return Promise.resolve(false)
    this.entryMap.set(path, entry)
    if (entry.type === FileType.DIRECTORY) this.touch(path)
    return Promise.resolve(true)
  }

  listDir(vfsPath: string, child?: string): Promise<ListResult> {
    const exp = this.expiry.get(vfsPath)
    if (exp === undefined) return Promise.resolve({ status: LookupStatus.NOT_FOUND })
    if (this.clock.now() * 1000 >= exp) return Promise.resolve({ status: LookupStatus.EXPIRED })
    // A folder's flags name exactly the children its listing holds.
    const children =
      child === undefined
        ? (this.listed(vfsPath) ?? [])
        : this.folderFlags.get(vfsPath)?.has(child) === true
          ? [child]
          : []
    const version = this.versions.get(vfsPath) ?? null
    if (this.partial.has(vfsPath)) return Promise.resolve({ partialEntries: children, version })
    return Promise.resolve({ entries: children, version, window: this.windowed.has(vfsPath) })
  }

  override setPartialDir(
    vfsPath: string,
    entries: readonly [string, FileStat][],
    expiredAt?: Date | null,
  ): Promise<void> {
    return this.storeDir(vfsPath, entries, expiredAt, true, false).then(() => undefined)
  }

  protected override storeDir(
    vfsPath: string,
    entries: readonly [string, FileStat][],
    expiredAt: Date | null | undefined,
    partial: boolean,
    evict: boolean,
    excluded: readonly string[] = [],
    version: string | null = null,
    refill: string | null = null,
  ): Promise<Evicted[] | null> {
    if (refill !== null && refill !== String(this.observation)) return Promise.resolve(null)
    const now = this.clock.now() * 1000
    const exp = expiredAt ? expiredAt.getTime() : now + this.ttl * 1000
    const prefix = vfsPath === '/' ? '/' : `${vfsPath}/`
    const rows = new Map<string, FileStat>()
    for (const [name, entry] of entries) rows.set(prefix + name, entry)
    const childKeys = [...rows.keys()]
    if (partial)
      this.bury(vfsPath, [
        ...(this.listed(vfsPath) ?? []),
        ...childKeys.filter(
          (key) => this.children.has(key) || this.entryMap.get(key)?.type === FileType.DIRECTORY,
        ),
      ])
    const gone = evict ? this.evict(vfsPath, rows, excluded) : []
    if (!partial) this.tombstones.delete(vfsPath)
    const flags = new Map<string, boolean>()
    for (const [path, row] of rows) {
      this.entryMap.set(path, row)
      flags.set(path, row.type === FileType.DIRECTORY)
    }
    this.children.set(vfsPath, childKeys)
    this.fresh.delete(vfsPath)
    this.dropped.delete(vfsPath)
    this.folderFlags.set(vfsPath, flags)
    this.rememberDirectory(vfsPath)
    this.expiry.set(vfsPath, exp)
    this.stamp(vfsPath, partial ? null : version)
    if (partial) this.partial.add(vfsPath)
    else this.partial.delete(vfsPath)
    if (partial || evict) this.windowed.delete(vfsPath)
    else this.windowed.add(vfsPath)
    return Promise.resolve(gone)
  }

  /** Report lost children in listing order and prune their subtrees together. */
  private evict(
    folder: string,
    rows: ReadonlyMap<string, FileStat>,
    excluded: readonly string[],
  ): Evicted[] {
    const flags = this.folderFlags.get(folder)
    const buried = this.tombstones.get(folder)
    const candidates = new Set(this.listed(folder))
    if (buried !== undefined) for (const key of buried.keys()) candidates.add(key)
    for (const key of rows.keys()) candidates.add(key)
    const gone: Evicted[] = []
    const roots = new Set<string>()
    for (const key of candidates) {
      const row = rows.get(key)
      if (row?.type === FileType.DIRECTORY) continue
      const wasFolder =
        buried?.get(key) === true ||
        flags?.get(key) === true ||
        this.children.has(key) ||
        this.entryMap.get(key)?.type === FileType.DIRECTORY
      if (row !== undefined && !wasFolder) continue
      if (excluded.some((prefix) => underPath(key, prefix))) continue
      this.entryMap.delete(key)
      gone.push({ path: key, folder: wasFolder })
      if (wasFolder) roots.add(rstripSlash(key))
    }
    if (roots.size > 0) this.dropSubtrees(roots, excluded)
    return gone
  }

  private bury(vfsPath: string, paths: readonly string[]): void {
    if (paths.length === 0) return
    let buried = this.tombstones.get(vfsPath)
    if (buried === undefined) {
      buried = new Map()
      this.tombstones.set(vfsPath, buried)
    }
    const flags = this.folderFlags.get(vfsPath)
    for (const child of paths) {
      if (buried.get(child) === true) continue
      buried.set(
        child,
        flags?.get(child) === true ||
          this.children.has(child) ||
          this.entryMap.get(child)?.type === FileType.DIRECTORY,
      )
    }
  }

  /** Queue a child that may have turned folder for the next invalidation of its parent to bury, as burying every child would. */
  private touch(vfsPath: string): void {
    const parent = vfsPath.slice(0, vfsPath.lastIndexOf('/')) || '/'
    if (this.folderFlags.get(parent)?.has(vfsPath) === true) this.fresh.get(parent)?.add(vfsPath)
  }

  /** The children `fresh` names, in the folder's order, the order burying every child would bury them in. */
  private since(folder: string, fresh: ReadonlySet<string>): string[] {
    if (fresh.size < 2) return [...fresh]
    return (this.listed(folder) ?? []).filter((key) => fresh.has(key))
  }

  /** A folder's children, without the ones invalidations removed since the list was last read. */
  private listed(folder: string): string[] | undefined {
    const children = this.children.get(folder)
    const dropped = this.dropped.get(folder)
    if (dropped === undefined) return children
    this.dropped.delete(folder)
    if (children === undefined) return children
    const kept = children.filter((child) => !dropped.has(child))
    this.children.set(folder, kept)
    return kept
  }

  private rememberDirectory(vfsPath: string): void {
    vfsPath = rstripSlash(vfsPath)
    if (vfsPath === '') return
    const parent = vfsPath.slice(0, vfsPath.lastIndexOf('/')) || '/'
    const flags = this.folderFlags.get(parent)
    if (flags?.has(vfsPath)) flags.set(vfsPath, true)
    const buried = this.tombstones.get(parent)
    if (buried?.has(vfsPath) === true) buried.set(vfsPath, true)
  }

  override refillToken(): Promise<string> {
    return Promise.resolve(String(this.observation))
  }

  override invalidateMissing(paths: readonly string[]): Promise<boolean> {
    let changed = false
    const now = this.clock.now() * 1000
    for (const path of paths) {
      const folder = path.slice(0, path.lastIndexOf('/')) || '/'
      const expiry = this.expiry.get(folder)
      if (expiry === undefined || now >= expiry) {
        this.observation += 1
        continue
      }
      if (this.partial.has(folder) || this.windowed.has(folder)) {
        if (this.folderFlags.get(folder)?.has(path) !== true) this.observation += 1
        continue
      }
      if (this.folderFlags.get(folder)?.has(path) === true) continue
      this.expiry.set(folder, 0)
      this.versions.delete(folder)
      changed = true
      this.observation += 1
    }
    return Promise.resolve(changed)
  }

  invalidateEntry(vfsPath: string): Promise<void> {
    const folder = vfsPath.slice(0, vfsPath.lastIndexOf('/')) || '/'
    const fresh = this.fresh.get(folder)
    this.bury(folder, fresh === undefined ? (this.listed(folder) ?? []) : this.since(folder, fresh))
    if (this.children.has(vfsPath) || this.entryMap.get(vfsPath)?.type === FileType.DIRECTORY)
      this.bury(folder, [vfsPath])
    this.entryMap.delete(vfsPath)
    if (this.children.has(folder)) {
      this.fresh.set(folder, new Set())
      if (this.folderFlags.get(folder)?.has(vfsPath) === true) {
        const dropped = this.dropped.get(folder)
        if (dropped === undefined) this.dropped.set(folder, new Set([vfsPath]))
        else dropped.add(vfsPath)
      }
      this.partial.add(folder)
      this.windowed.delete(folder)
      this.versions.delete(folder)
      this.folderFlags.get(folder)?.delete(vfsPath)
    }
    return Promise.resolve()
  }

  invalidateDir(vfsPath: string): Promise<void> {
    const listed = this.listed(vfsPath) ?? []
    this.bury(vfsPath, listed)
    for (const child of listed) this.entryMap.delete(child)
    this.dropListing(vfsPath)
    return Promise.resolve()
  }

  private dropListing(path: string): void {
    this.expiry.delete(path)
    this.children.delete(path)
    this.fresh.delete(path)
    this.dropped.delete(path)
    this.folderFlags.delete(path)
    this.partial.delete(path)
    this.windowed.delete(path)
    this.versions.delete(path)
  }

  // Forgetting what is cached is not evidence that anything went away, so an
  // existing tombstone survives for the next complete listing.
  invalidatePrefix(
    vfsPath: string,
    excluded: readonly string[] = [],
    remember = false,
  ): Promise<void> {
    this.observation += 1
    if (remember) {
      for (const folder of this.children.keys()) {
        if (underPath(folder, vfsPath) && !excluded.some((prefix) => underPath(folder, prefix))) {
          this.bury(folder, this.listed(folder) ?? [])
        }
      }
    }
    this.dropSubtrees(new Set([rstripSlash(vfsPath)]), excluded, true)
    return Promise.resolve()
  }

  override holdsSubtree(vfsPath: string): Promise<boolean> {
    for (const key of this.children.keys()) {
      if (underPath(key, vfsPath)) return Promise.resolve(true)
    }
    return Promise.resolve(false)
  }

  private dropSubtrees(
    roots: ReadonlySet<string>,
    excluded: readonly string[],
    keepTombstones = false,
  ): void {
    // A few boundary-aware prefix tests avoid walking unrelated deep paths.
    const prefixes = roots.size <= 8 ? Array.from(roots, (root) => (root ? root + '/' : '')) : null
    // Keep one extra character so /d10 cannot be truncated to /d1.
    let limit = 0
    if (prefixes === null) {
      for (const root of roots) limit = Math.max(limit, root.length + 1)
    }
    const matches = (key: string): boolean => {
      if (prefixes !== null) {
        if (!roots.has(key) && !prefixes.some((prefix) => key.startsWith(prefix))) return false
      } else {
        // Check ancestors by path component, independent of the number
        // of siblings that disappeared in this listing.
        let path = key.slice(0, limit)
        while (!roots.has(path)) {
          if (path === '') return false
          path = path.slice(0, Math.max(0, path.lastIndexOf('/')))
        }
      }
      return !excluded.some((prefix) => underPath(key, prefix))
    }
    if (!keepTombstones) {
      for (const key of this.tombstones.keys()) if (matches(key)) this.tombstones.delete(key)
    }
    for (const key of this.entryMap.keys()) if (matches(key)) this.entryMap.delete(key)
    for (const key of this.children.keys()) if (matches(key)) this.dropListing(key)
  }

  invalidate(): Promise<void> {
    this.observation += 1
    const past = this.clock.now() * 1000 - 1000
    for (const key of this.expiry.keys()) this.expiry.set(key, past)
    return Promise.resolve()
  }

  clear(): Promise<void> {
    this.observation += 1
    this.entryMap.clear()
    this.children.clear()
    this.folderFlags.clear()
    this.expiry.clear()
    this.partial.clear()
    this.windowed.clear()
    this.tombstones.clear()
    this.fresh.clear()
    this.dropped.clear()
    this.versions.clear()
    return Promise.resolve()
  }
}

/**
 * The empty, throwaway store a `read: fresh` check stats through.
 *
 * The listing gate and the read probe pass it to say a request is what they
 * want. A root stat asks the backend for its head only through this store.
 * Through any other index it names no version and reads nothing, so a getattr
 * of the root never sends a request or reads the index. A backend that lists
 * a parent to answer a miss may ask for the one path instead, since the store
 * is dropped right after.
 *
 * Mirrors Python's `ListingCheckStore`.
 */
export class ListingCheckStore extends RAMIndexCacheStore {
  readonly hintedRows = new Map<string, string>()
  private readonly hints: IndexCacheStore | null

  constructor(options: { hints?: IndexCacheStore } = {}) {
    super(options.hints === undefined ? {} : { clock: options.hints.clock })
    this.hints = options.hints ?? null
  }

  /** Offer the mount row as a lead that the backend must confirm live. */
  async hint(vfsPath: string): Promise<FileStat | null> {
    if (this.hints === null) return null
    const entry = (await this.hints.get(vfsPath)).entry ?? null
    if (entry !== null) this.hintedRows.set(vfsPath, rowJson(entry))
    return entry
  }
}
