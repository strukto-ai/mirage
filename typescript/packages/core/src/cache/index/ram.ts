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
import type { Clock } from '../../utils/clock.ts'
import { RAW, Stored, type StoredRow, type Terms } from '../../rs/ram_index.ts'
import {
  LookupStatus,
  rowJson,
  type DirRead,
  type Evicted,
  type ListResult,
  type LookupResult,
} from './config.ts'
import { DROPS_KEPT } from './constants.ts'
import { commandStarted, tick } from './scope.ts'
import { IndexCacheStore } from './store.ts'
import { RAMIndex } from '../../rs/wasm/ram_index.ts'

/**
 * The row a stored stat answers with, null for one the backend must;
 * rejects with ENOENT where a complete, live listing of the parent leaves
 * the path out and `proves` says its listing proves it absent.
 */
export function statRow(
  answer: StoredRow<FileStat>,
  key: string,
  proves: ((folder: string) => boolean) | null,
): FileStat | null {
  if (answer[0] === Stored.ROW) return answer[1] instanceof FileStat ? answer[1] : null
  if (answer[0] === Stored.ABSENT) {
    const folder = key.slice(0, key.lastIndexOf('/')) || '/'
    if (proves === null || proves(folder)) throw enoent(key)
  }
  return null
}

function stamp(at: Date | null | undefined): number | null {
  return at === null || at === undefined ? null : at.getTime() / 1000
}

function rowsOf(entries: readonly (readonly [string, FileStat])[]): [string, FileStat, boolean][] {
  return entries.map(([name, row]) => [name, row, row.type === FileType.DIRECTORY])
}

/**
 * In-memory index cache, kept by mirage-rs (`rs`). Each path's row, each
 * folder's listing and the tombstones a complete re-list diffs against live
 * in the Rust store; the rows are this host's own objects. An invalidation in
 * a large folder buries what changed since the last one, not every child,
 * and a stored stat, listing or subtree read is one call.
 */
export class RAMIndexCacheStore extends IndexCacheStore {
  readonly rs: RAMIndex<FileStat>
  // The host's drops, oldest first: the tick each came at, and what a command
  // begun after it is served from.
  private readonly drops: [number, number][] = []
  private forgotten = 0

  /**
   * @param options.rows the most rows held before a write sheds the folders
   *   used longest ago, each listing and row they hold going whole; null for
   *   no bound
   */
  constructor(options: { ttl?: number; clock?: Clock; rows?: number | null } = {}) {
    super(options.clock)
    this.rs = new RAMIndex<FileStat>(options.ttl ?? 600, options.rows ?? null)
  }

  get ttl(): number {
    return this.rs.ttl
  }

  seed(
    entries: ReadonlyMap<string, FileStat>,
    children: ReadonlyMap<string, readonly string[]>,
    expiresAt: Date,
    version: string | null = null,
  ): void {
    this.rs.seed(rowsOf([...entries]), [...children], expiresAt.getTime() / 1000, version)
  }

  entries(): Promise<Map<string, FileStat>> {
    return Promise.resolve(this.rs.entries())
  }

  get(vfsPath: string): Promise<LookupResult> {
    const entry = this.rs.get(vfsPath)
    if (entry === undefined) return Promise.resolve({ status: LookupStatus.NOT_FOUND })
    return Promise.resolve({ entry })
  }

  override getMany(vfsPaths: readonly string[]): Promise<Map<string, FileStat>> {
    return Promise.resolve(this.rs.getMany([...new Set(vfsPaths)], null, true, []))
  }

  put(vfsPath: string, entry: FileStat): Promise<void> {
    this.rs.put(vfsPath, entry, entry.type === FileType.DIRECTORY)
    return Promise.resolve()
  }

  override addEntry(vfsPath: string, entry: FileStat, expiredAt?: Date | null): Promise<void> {
    this.rs.addEntry(
      vfsPath,
      entry,
      entry.type === FileType.DIRECTORY,
      stamp(expiredAt),
      this.clock.now(),
      this.since(),
    )
    return Promise.resolve()
  }

  override replaceIfUnchanged(
    path: string,
    predecessor: string,
    entry: FileStat,
  ): Promise<boolean> {
    const current = this.rs.get(path)
    if (current === undefined || rowJson(current) !== predecessor) return Promise.resolve(false)
    return Promise.resolve(this.rs.replace(path, entry, entry.type === FileType.DIRECTORY))
  }

  listDir(vfsPath: string, child?: string): Promise<ListResult> {
    const [status, children, version, partial, window] = this.rs.listDir(
      vfsPath,
      child ?? null,
      this.clock.now(),
      this.since(),
    )
    if (status === 0) return Promise.resolve({ status: LookupStatus.NOT_FOUND })
    if (status === 1) return Promise.resolve({ status: LookupStatus.EXPIRED })
    if (partial) return Promise.resolve({ partialEntries: children ?? [], version })
    return Promise.resolve({ entries: children ?? [], version, window })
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
    const gone = this.rs.setDir(
      vfsPath,
      rowsOf(entries),
      stamp(expiredAt),
      partial,
      evict,
      excluded,
      version,
      refill,
      this.clock.now(),
    )
    return Promise.resolve(gone === null ? null : gone.map(([path, folder]) => ({ path, folder })))
  }

  override refillToken(): Promise<string> {
    return Promise.resolve(String(this.rs.refillToken()))
  }

  override invalidateMissing(paths: readonly string[]): Promise<boolean> {
    return Promise.resolve(this.rs.invalidateMissing(paths, this.clock.now()))
  }

  invalidateEntry(vfsPath: string): Promise<void> {
    this.rs.invalidateEntry(vfsPath)
    return Promise.resolve()
  }

  invalidateDir(vfsPath: string): Promise<void> {
    this.rs.invalidateDir(vfsPath)
    return Promise.resolve()
  }

  invalidatePrefix(
    vfsPath: string,
    excluded: readonly string[] = [],
    remember = false,
  ): Promise<void> {
    this.rs.invalidatePrefix(vfsPath, excluded, remember)
    return Promise.resolve()
  }

  override holdsSubtree(vfsPath: string): Promise<boolean> {
    return Promise.resolve(this.rs.holdsSubtree(vfsPath))
  }

  invalidate(): Promise<void> {
    this.rs.invalidate(this.clock.now())
    return Promise.resolve()
  }

  override outdate(): Promise<void> {
    this.drops.push([tick(), this.rs.outdate()])
    if (this.drops.length > DROPS_KEPT) this.forgotten = this.drops.shift()?.[1] ?? 0
    return Promise.resolve()
  }

  /**
   * What the running command is served from: the last drop by the host that
   * came before it began, and the last of all outside any command.
   */
  since(): number {
    if (this.drops.length === 0) return 0
    const started = commandStarted() ?? Infinity
    for (let i = this.drops.length - 1; i >= 0; i -= 1) {
      const drop = this.drops[i]
      if (drop !== undefined && drop[0] < started) return drop[1]
    }
    return this.forgotten
  }

  private raw(): Terms {
    const since = this.since()
    return since === 0 ? RAW : [null, true, [], false, false, since]
  }

  clear(): Promise<void> {
    this.rs.clear()
    return Promise.resolve()
  }

  override storedListing(key: string, glob = false): Promise<string[] | null> {
    const answer = this.rs.storedListing(key, glob, this.raw(), [], this.clock.now())
    return Promise.resolve(answer[0] === Stored.ROW ? answer[1] : null)
  }

  override storedStat(
    key: string,
    proves: ((folder: string) => boolean) | null = null,
  ): Promise<FileStat | null> {
    try {
      return Promise.resolve(
        statRow(this.rs.storedStat(key, this.raw(), [], this.clock.now()), key, proves),
      )
    } catch (error) {
      return Promise.reject(error as Error)
    }
  }

  override servesAhead(_read: DirRead): boolean {
    // To read again is one call here, so a gated walk always does.
    return false
  }

  override storedTree(
    key: string,
    limit?: number,
    level = false,
  ): Promise<Map<string, FileStat> | null> {
    try {
      const answer = this.rs.storedTree(key, this.raw(), [], this.clock.now(), limit, level)
      this.checkTreeLimit(answer[0] === Stored.OVER)
      return Promise.resolve(answer[0] === Stored.ROW ? answer[1] : null)
    } catch (err) {
      return Promise.reject(err as Error)
    }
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
