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

import { FileStat } from '../../types.ts'
import type { Clock } from '../../utils/clock.ts'
import type { DirRead, ListResult, ReadMark } from './config.ts'
import { DROPS_KEPT, LISTING_TRUST_WINDOW, ROW_READ_BATCH } from './constants.ts'
import { commandStarted, soleCommandStarted, tick } from './scope.ts'

const WRITES_BY_PREFIX = new Map<string, number>()
const ROW_WRITES_BY_PREFIX = new Map<string, number>()
// Each row written within the last window, with its write count and time.
const ROWS_WRITTEN_BY_PREFIX = new Map<string, Map<string, { count: number; at: number }>>()
// The drops by this process's host, oldest first: the tick each came at, and
// the index's generation it replaced with the one it began.
const DROPS_BY_PREFIX = new Map<string, [number, string, string][]>()
// The open memos on each prefix, which share its write count.
const HOLDERS_BY_PREFIX = new Map<string, Set<WeakRef<ListingMemo>>>()

interface Read {
  readonly writesBefore: number
  readonly readAt: number
  readonly expiresAt: number
  listing: ListResult
  rowWrites: number
  readonly rows: Map<string, FileStat | null>
  // Where each listed key sits, built on the first lookup of one.
  positions: Map<string, number> | null
}

function positions(kept: Read): ReadonlyMap<string, number> {
  const keys = kept.listing.entries ?? kept.listing.partialEntries ?? []
  kept.positions ??= new Map(keys.map((key, at) => [key, at]))
  return kept.positions
}

/** A kept row as a caller is handed it, whose edit never reaches it. */
function copied(row: FileStat): FileStat {
  return new FileStat(structuredClone(row))
}

/**
 * A listing as `read` answers it: a kept one copied, so a caller's edit never
 * reaches it, or, given `child`, narrowed to that key where it is listed.
 */
function answer(listing: ListResult, child: string | undefined, kept: Read | null): ListResult {
  if (child === undefined && kept === null) return listing
  const named =
    child !== undefined &&
    (kept === null
      ? (listing.entries ?? listing.partialEntries ?? []).includes(child)
      : positions(kept).has(child))
  const keys = (entries: string[]): string[] =>
    child === undefined ? [...entries] : named ? [child] : []
  const copy = { ...listing }
  if (copy.entries != null) copy.entries = keys(copy.entries)
  if (copy.partialEntries != null) copy.partialEntries = keys(copy.partialEntries)
  return copy
}

/**
 * The listings one store read for the running commands.
 *
 * A read is served again only to the command that made it, only while no
 * listing write to the key prefix has finished since the read began, for
 * under LISTING_TRUST_WINDOW seconds, and never past the listing's own
 * expiry. A command's first lookup of one child in a folder reads only that
 * child and keeps nothing; a later one reads and keeps the whole listing.
 * Row reads batch at most ROW_READ_BATCH siblings and share this
 * lifetime, a row the batch did not find is left to a lookup of its own,
 * and a row-only write drops that row alone. Each fill drops the oldest
 * reads no command can be served any more, so a read stays held for about
 * one window. The key prefix's write count lives while an open memo holds
 * the prefix. On the fallback storage, while more than one command is live,
 * there is no sole stamp and every read goes to Redis.
 */
export class ListingMemo {
  private readonly reads = new Map<string, Read>()
  // The folders each command looked a child up in, and when.
  private readonly looked = new Map<string, number>()
  private closed = false
  private readonly reference = new WeakRef(this)

  /**
   * @param keyPrefix the store's key prefix, whose writes count.
   * @param clock the store's clock, whose wall time a listing's expiry is
   *   compared with.
   */
  constructor(
    private readonly keyPrefix: string,
    private readonly clock: Clock,
  ) {
    const holders = HOLDERS_BY_PREFIX.get(keyPrefix) ?? new Set<WeakRef<ListingMemo>>()
    holders.add(this.reference)
    HOLDERS_BY_PREFIX.set(keyPrefix, holders)
  }

  private written(): number {
    return WRITES_BY_PREFIX.get(this.keyPrefix) ?? 0
  }

  private rowsWritten(): number {
    return ROW_WRITES_BY_PREFIX.get(this.keyPrefix) ?? 0
  }

  private current(writes: number, readAt: number, expiresAt: number | null): boolean {
    return (
      writes === this.written() &&
      performance.now() - readAt < LISTING_TRUST_WINDOW * 1000 &&
      (expiresAt === null || this.clock.now() < expiresAt)
    )
  }

  private live(kept: Read): boolean {
    return this.current(kept.writesBefore, kept.readAt, kept.expiresAt)
  }

  /**
   * Whether a listing read ahead may still be used: for as long as a kept one is
   * served, and while no row has been written either.
   */
  stands({ mark, expiresAt }: DirRead): boolean {
    return (
      mark === undefined ||
      (this.current(mark.writes, mark.at, expiresAt ?? null) &&
        mark.rowWrites === this.rowsWritten())
    )
  }

  /** Whether this command's live listings already name every observed child key. */
  allows(paths: readonly string[]): boolean {
    const stamp = soleCommandStarted()
    if (stamp === null) return false
    for (const path of paths) {
      const folder = path.slice(0, path.lastIndexOf('/')) || '/'
      const kept = this.reads.get(`${String(stamp)}:${folder}`)
      if (kept === undefined || !this.live(kept)) return false
      if (!positions(kept).has(path)) return false
    }
    return true
  }

  /** Whether a live listing any open memo on this prefix keeps leaves out an observed child key. */
  contradicts(paths: readonly string[]): boolean {
    const observed = new Map<string, string[]>()
    for (const path of paths) {
      const folder = path.slice(0, path.lastIndexOf('/')) || '/'
      observed.set(folder, [...(observed.get(folder) ?? []), path])
    }
    const holders = HOLDERS_BY_PREFIX.get(this.keyPrefix)
    for (const reference of holders ?? []) {
      const memo = reference.deref()
      if (memo === undefined) {
        holders?.delete(reference)
        continue
      }
      for (const [key, kept] of memo.reads) {
        const named = observed.get(key.slice(key.indexOf(':') + 1))
        if (named === undefined || !memo.live(kept)) continue
        if (named.some((path) => !positions(kept).has(path))) return true
      }
    }
    return false
  }

  /**
   * A folder's listing, read from Redis at most once per command.
   *
   * @param folder the listed folder's key.
   * @param fetch reads the listing from Redis and answers it with its
   *   expiry, or with null when there is no live listing to keep.
   * @param child the one key a lookup asks about, to narrow the entries to.
   * @param narrow reads the listing narrowed to `child` alone.
   */
  async read(
    folder: string,
    fetch: () => Promise<[ListResult, number | null]>,
    child?: string,
    narrow?: () => Promise<[ListResult, number | null]>,
  ): Promise<ListResult> {
    const stamp = soleCommandStarted()
    if (stamp === null) {
      if (narrow !== undefined) return (await narrow())[0]
      return answer((await fetch())[0], child, null)
    }
    const key = `${String(stamp)}:${folder}`
    const kept = this.reads.get(key)
    if (kept !== undefined && this.live(kept)) return answer(kept.listing, child, kept)
    if (narrow !== undefined && this.firstLookup(key)) return (await narrow())[0]
    const mark = this.mark()
    const [listing, expiresAt] = await fetch()
    const read = expiresAt === null ? null : this.keep(mark, folder, listing, expiresAt, new Map())
    return answer(listing, child, read)
  }

  /** Where a read of Redis begins, for `keep` once it has answered. */
  mark(): ReadMark {
    return {
      stamp: soleCommandStarted(),
      writes: this.written(),
      rowWrites: this.rowsWritten(),
      at: performance.now(),
    }
  }

  /**
   * Keep a copy of a listing for the command that read it, null where no
   * command did or a listing write has finished since.
   *
   * @param mark where the read began.
   * @param folder the listed folder's key.
   * @param listing the listing read.
   * @param expiresAt the listing's own expiry.
   * @param rows the rows read with it.
   */
  keep(
    mark: ReadMark,
    folder: string,
    listing: ListResult,
    expiresAt: number,
    rows: ReadonlyMap<string, FileStat>,
  ): Read | null {
    if (
      mark.stamp === null ||
      this.written() !== mark.writes ||
      soleCommandStarted() !== mark.stamp
    )
      return null
    for (const [held, read] of this.reads) {
      if (this.live(read)) break
      this.reads.delete(held)
    }
    const read: Read = {
      writesBefore: mark.writes,
      readAt: mark.at,
      expiresAt,
      listing,
      rowWrites: mark.rowWrites,
      rows: new Map([...rows].map(([path, row]) => [path, copied(row)])),
      positions: null,
    }
    read.listing = answer(listing, undefined, read)
    const key = `${String(mark.stamp)}:${folder}`
    this.reads.delete(key)
    this.reads.set(key, read)
    return read
  }

  /**
   * The listing the running command keeps of a folder, with the row of every
   * child, null where it lacks one.
   */
  whole(folder: string): DirRead | null {
    const stamp = soleCommandStarted()
    const kept = stamp === null ? undefined : this.reads.get(`${String(stamp)}:${folder}`)
    if (kept === undefined || !this.live(kept)) return null
    this.dropRewritten(kept)
    const rows = new Map<string, FileStat>()
    for (const child of kept.listing.entries ?? []) {
      const row = kept.rows.get(child)
      if (row == null) return null
      rows.set(child, copied(row))
    }
    return {
      listing: answer(kept.listing, undefined, kept),
      rows,
      mark: { stamp, writes: kept.writesBefore, rowWrites: kept.rowWrites, at: kept.readAt },
      expiresAt: kept.expiresAt,
    }
  }

  /** Drop the rows of a kept listing written since they were read. */
  private dropRewritten(kept: Read): void {
    const writes = this.rowsWritten()
    if (kept.rowWrites === writes) return
    for (const [done, write] of ROWS_WRITTEN_BY_PREFIX.get(this.keyPrefix) ?? []) {
      if (write.count > kept.rowWrites) kept.rows.delete(done)
    }
    kept.rowWrites = writes
  }

  private firstLookup(key: string): boolean {
    const now = performance.now()
    for (const [held, at] of this.looked) {
      if (now - at < LISTING_TRUST_WINDOW * 1000) break
      this.looked.delete(held)
    }
    if (this.looked.has(key)) return false
    this.looked.set(key, now)
    return true
  }

  /** Batch a listed row with its siblings within the listing's lifetime. */
  async row(
    path: string,
    fetch: (paths: readonly string[]) => Promise<Map<string, FileStat>>,
  ): Promise<FileStat | null> {
    const stamp = soleCommandStarted()
    if (stamp === null) return null
    const folder = path.slice(0, path.lastIndexOf('/')) || '/'
    const key = `${String(stamp)}:${folder}`
    const kept = this.reads.get(key)
    if (kept === undefined || !this.live(kept)) return null
    this.dropRewritten(kept)
    const writes = kept.rowWrites
    let row = kept.rows.get(path)
    if (row === undefined) {
      const position = positions(kept).get(path)
      if (position === undefined) return null
      const paths = kept.listing.entries ?? kept.listing.partialEntries ?? []
      const start = Math.floor(position / ROW_READ_BATCH) * ROW_READ_BATCH
      const missing = paths.slice(start, start + ROW_READ_BATCH).filter((p) => !kept.rows.has(p))
      const fetched = await fetch(missing)
      if (this.live(kept) && this.rowsWritten() === writes && soleCommandStarted() === stamp) {
        for (const p of missing) kept.rows.set(p, fetched.get(p) ?? null)
      }
      row = fetched.get(path) ?? null
    }
    return row === null ? null : copied(row)
  }

  /** Count a finished write of one row, keeping its siblings' reads. */
  rowWrote(path: string): void {
    const count = this.rowsWritten() + 1
    ROW_WRITES_BY_PREFIX.set(this.keyPrefix, count)
    let written = ROWS_WRITTEN_BY_PREFIX.get(this.keyPrefix)
    if (written === undefined) {
      written = new Map()
      ROWS_WRITTEN_BY_PREFIX.set(this.keyPrefix, written)
    }
    const at = performance.now()
    written.delete(path)
    written.set(path, { count, at })
    for (const [held, write] of written) {
      if (at - write.at < LISTING_TRUST_WINDOW * 1000) break
      written.delete(held)
    }
  }

  /** Runs `fn` and counts a listing write once it is over, whether it threw or not. */
  async writing<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn()
    } finally {
      this.wrote()
    }
  }

  /**
   * Note a drop by the host, which replaced one generation of the index with
   * the next. Each mount's store on the prefix makes one of its own.
   */
  dropped(before: string, after: string): void {
    const drops = DROPS_BY_PREFIX.get(this.keyPrefix) ?? []
    drops.push([tick(), before, after])
    if (drops.length > DROPS_KEPT) drops.shift()
    DROPS_BY_PREFIX.set(this.keyPrefix, drops)
  }

  /**
   * The generations the running command is served listings of: the current
   * one, and each that only drops by this host since it began have replaced.
   * Each drop names the generation it replaced, so they link up in whichever
   * order Redis answered them.
   */
  served(current: string): string[] {
    const served = [current]
    const started = commandStarted() ?? Infinity
    const replaced = new Map<string, string>()
    for (const [at, before, after] of DROPS_BY_PREFIX.get(this.keyPrefix) ?? [])
      if (at > started) replaced.set(after, before)
    for (let at = current; ;) {
      const before = replaced.get(at)
      if (before === undefined) return served
      replaced.delete(at)
      served.push(before)
      at = before
    }
  }

  /** Counts a finished listing write to the key prefix. */
  wrote(): void {
    WRITES_BY_PREFIX.set(this.keyPrefix, this.written() + 1)
  }

  /**
   * Drops the kept listings and releases the key prefix. The last open memo
   * on a prefix drops its write count, so a host that cycles through
   * prefixes keeps none it no longer uses.
   */
  close(): void {
    this.reads.clear()
    this.looked.clear()
    if (this.closed) return
    this.closed = true
    const holders = HOLDERS_BY_PREFIX.get(this.keyPrefix)
    if (holders !== undefined) {
      holders.delete(this.reference)
      for (const reference of holders) {
        if (reference.deref() === undefined) holders.delete(reference)
      }
      if (holders.size > 0) return
    }
    HOLDERS_BY_PREFIX.delete(this.keyPrefix)
    WRITES_BY_PREFIX.delete(this.keyPrefix)
    DROPS_BY_PREFIX.delete(this.keyPrefix)
    ROW_WRITES_BY_PREFIX.delete(this.keyPrefix)
    ROWS_WRITTEN_BY_PREFIX.delete(this.keyPrefix)
  }
}
