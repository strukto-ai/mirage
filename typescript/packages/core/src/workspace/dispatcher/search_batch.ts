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

import { rowJson } from '../../cache/index/config.ts'
import { callerSignal } from '../../context/session_context.ts'
import { isFsError, MissingPathError } from '../../errors/fs.ts'
import { SearchIndexError } from '../../errors/types.ts'
import { checkMemory, memoryBudget, memoryRoom } from '../../io/memory.ts'
import { closeQuietly } from '../../io/stream.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { type FileEntry, type FileRead, FileStat, FileType, type PathSpec } from '../../types.ts'
import { hasAborted } from '../../utils/abort.ts'
import { getLogger } from '../../utils/log.ts'
import { byteLength } from '../../utils/sanitize.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { compareCodePoints, compareComponents } from '../../utils/sort.ts'
import { WALK_ROWS } from '../planner/constants.ts'

const logger = getLogger('mirage.workspace.dispatcher.search_batch')

/** The most bytes of names and metadata one page of a search answer holds. */
export const SEARCH_PAGE_BYTES = 1024 * 1024
// The pages a search can hold at once: the walk's, the one before it while its
// files are still read, one read ahead, and the next folder's first.
const PAGES_HELD = 4

/** Keep the path even when a search row cannot supply stat or data. */
function candidate(entry: FileEntry, left: number): FileEntry {
  const { path, stat, content } = entry
  if (stat !== undefined) {
    if (stat.type === FileType.DIRECTORY && content === undefined) return entry
    if (
      stat.type !== FileType.FILE ||
      (content !== undefined && stat.size !== null && stat.size !== content.byteLength)
    ) {
      return { path }
    }
  }
  if (content === undefined || left <= 0 || content.byteLength > left) {
    return stat === undefined ? { path } : { path, stat }
  }
  return entry
}

/** A row as it is kept, and the bytes of its path, index wire row and content. */
function weighed(
  entry: FileEntry | MissingPathError,
): [row: FileEntry | MissingPathError, bytes: number] {
  let bytes = byteLength(entry.path.virtual) + byteLength(entry.path.vfsPath)
  if (entry instanceof MissingPathError) return [entry, bytes]
  let kept = entry
  if (entry.stat !== undefined) {
    try {
      bytes += byteLength(rowJson(entry.stat))
    } catch (error) {
      if (!(error instanceof TypeError || error instanceof RangeError)) throw error
      logger.debug?.(`Using ordinary stat for opaque search metadata: ${String(error)}`)
      // A versioned read needs its original stamp for replay.
      const stamped = entry.stat.revision !== null || entry.stat.fingerprint !== null
      kept =
        stamped || entry.content === undefined
          ? { path: entry.path }
          : { path: entry.path, content: entry.content }
    }
  }
  return [kept, bytes + (kept.content?.byteLength ?? 0)]
}

/** The bytes of the rows that the searches of one command hold together. */
export class SearchRowsHeld {
  private whole = 0
  private readonly pages: number[] = []

  /** Count `bytes` more of an answer held to the command's end. */
  keep(bytes: number): void {
    this.whole += bytes
    this.check()
  }

  /** Take back rows of an answer that failed. */
  release(bytes: number): void {
    this.whole -= bytes
  }

  /** Begin a page, which lets go of the one PAGES_HELD before it. */
  turnPage(): void {
    this.pages.push(0)
    if (this.pages.length > PAGES_HELD) this.pages.shift()
  }

  /** Count `bytes` more of the page begun last. */
  keepOnPage(bytes: number): void {
    this.pages.push((this.pages.pop() ?? 0) + bytes)
    this.check()
  }

  private check(): void {
    checkMemory(this.pages.reduce((sum, page) => sum + page, this.whole))
  }
}

/** Validate and collect file rows within the command’s memory budget. */
export class BatchCollector {
  /** Settles once the index paged last has no more rows to send, or is closed. */
  answered: Promise<void> = Promise.resolve()

  /**
   * @param pageFiles the most files one page may name; null collects the whole answer.
   * @param held what the command's other searches hold beside this one's rows.
   */
  constructor(
    public pageFiles: number | null = null,
    private readonly held = new SearchRowsHeld(),
  ) {}

  /** Hand over a covering, ordered cursor a page at a time. */
  async *pages(
    stream: AsyncIterable<FileEntry>,
    allowance: number,
    pageFiles: number,
  ): AsyncGenerator<FileEntry[]> {
    let finish = (): void => undefined
    this.answered = new Promise((resolve) => {
      finish = resolve
    })
    const cursor = stream[Symbol.asyncIterator]()
    const budget = new YieldBudget(callerSignal())
    try {
      let done = false
      while (!done) {
        const page: FileEntry[] = []
        let size = 0
        let files = 0
        while (page.length < WALK_ROWS && files < pageFiles && size < SEARCH_PAGE_BYTES) {
          const pause = budget.run()
          if (pause !== undefined) await pause
          const next = await cursor.next()
          if (next.done === true) {
            done = true
            break
          }
          let entry = candidate(next.value, allowance)
          if (entry.content !== undefined) {
            allowance -= entry.content.byteLength
            entry = { ...entry, content: new Uint8Array(entry.content) }
          }
          const [row, bytes] = weighed(entry)
          if (page.length === 0) this.held.turnPage()
          this.held.keepOnPage(bytes)
          size += bytes
          page.push(row as FileEntry)
          if (entry.stat?.type !== FileType.DIRECTORY) files += 1
        }
        if (done) finish()
        if (page.length > 0) yield page
      }
    } finally {
      await closeQuietly(cursor)
      finish()
    }
  }

  /** Collect every row of a search. */
  candidates(stream: AsyncIterable<FileEntry>, allowance: number): Promise<FileEntry[]> {
    return this.collect(stream, allowance, candidate) as Promise<FileEntry[]>
  }

  /**
   * Keep only unambiguous answers for the requested files. `whole` says the
   * answer must cover the whole file; `rowsOnly` says the request asked for no
   * lines, so a file answers with the stat the backend gave and no bytes;
   * `each` is the most bytes one file may answer with, null for no bound, and
   * a longer one is left out before it counts toward `limit`. A bounded
   * request can supply just the stat of a file past its byte allowance.
   */
  async reads(
    stream: AsyncIterable<FileRead | MissingPathError>,
    scopes: ReadonlyMap<string, PathSpec>,
    limit: number,
    whole: boolean,
    rowsOnly: boolean,
    each: number | null = null,
    oversizeStats = false,
  ): Promise<(FileEntry | MissingPathError)[]> {
    const seen = new Set<string>()
    const duplicates = new Set<string>()
    const batch = { malformed: false }
    const requested = (
      answer: FileRead | MissingPathError,
      left: number,
    ): FileEntry | MissingPathError | null => {
      const { virtual, vfsPath } = answer.path
      const path = scopes.get(virtual)
      if (path?.vfsPath !== vfsPath) {
        batch.malformed = true
        return null
      }
      if (seen.has(virtual)) {
        duplicates.add(virtual)
        return null
      }
      seen.add(virtual)
      // A row from another copy of this package fails instanceof.
      if (answer instanceof Error) {
        return answer.name === 'MissingPathError' ? new MissingPathError(path) : null
      }
      const { data, stat: row } = answer
      if (
        rowsOnly ||
        (oversizeStats && whole && data.byteLength === 0 && row?.size != null && row.size > left)
      ) {
        return row?.type !== FileType.FILE ? null : { path, stat: row }
      }
      const size = data.byteLength
      const stat =
        row ??
        new FileStat({
          name: virtual.slice(virtual.lastIndexOf('/') + 1),
          type: FileType.FILE,
          size: whole ? size : null,
        })
      if (
        stat.type !== FileType.FILE ||
        size > left ||
        (each !== null && size > each) ||
        (whole && stat.size !== null && stat.size !== size) ||
        (stat.size !== null && stat.size < size)
      )
        return null
      return { path, stat, content: data }
    }

    const allowance = Math.min(limit, memoryRoom() ?? limit)
    const entries = await this.collect(stream, allowance, requested)
    if (duplicates.size === 0 && !batch.malformed) return entries
    return entries.filter(
      (entry) =>
        !duplicates.has(entry.path.virtual) &&
        !(batch.malformed && entry instanceof MissingPathError),
    )
  }

  /**
   * Drain under the mount's caller and copy bytes before the cursor can reuse
   * its buffer. A cursor that fails keeps none of its rows, so what they held
   * is released.
   */
  private async collect<T>(
    stream: AsyncIterable<T>,
    allowance: number,
    prepare: (row: T, left: number) => FileEntry | MissingPathError | null,
  ): Promise<(FileEntry | MissingPathError)[]> {
    const entries: (FileEntry | MissingPathError)[] = []
    const budget = new YieldBudget(callerSignal())
    const cursor = stream[Symbol.asyncIterator]()
    let kept = 0
    try {
      for (;;) {
        await budget.run()
        const next = await cursor.next()
        if (next.done) break
        let entry = prepare(next.value, allowance)
        if (entry === null) continue
        if (!(entry instanceof MissingPathError) && entry.content !== undefined) {
          allowance -= entry.content.byteLength
          entry = { ...entry, content: new Uint8Array(entry.content) }
        }
        if (memoryBudget() !== null) {
          const [row, bytes] = weighed(entry)
          entry = row
          kept += bytes
          this.held.keep(bytes)
        }
        entries.push(entry)
      }
    } catch (error) {
      // Another folder's answer can be coming in beside this one.
      this.held.release(kept)
      throw error
    } finally {
      await closeQuietly(cursor)
    }
    return entries
  }
}

/**
 * Admitted paths and their command-local read and stat answers. `read`'s
 * `ahead`, how many more of its files the reader may still read (null for no
 * cap), bounds what is fetched ahead with a file.
 */
export class FileBatch {
  constructor(
    readonly paths: ReadonlySet<string>,
    readonly candidatesCurrent: (path: PathSpec) => boolean,
    /** Set take to consume a file's bytes on its only read. */
    readonly read: (
      path: PathSpec,
      ahead?: number | null,
      take?: boolean,
    ) => Promise<Uint8Array | null>,
    readonly stat: (path: PathSpec) => Promise<FileStat | null>,
    /** Ordinary read from held bytes only, without starting read-ahead. */
    readonly retainedRead: (path: PathSpec) => Promise<Uint8Array | null>,
    private readonly canPrune: () => boolean,
  ) {}

  /** Whether the search can still replace listing this scope. */
  get coversTree(): boolean {
    return this.canPrune()
  }
}

/**
 * Whether a mount refused a search by throwing `error`: a plain `Error`,
 * Python's ValueError. A subclass (a memory or policy error, a usage error), a
 * filesystem error or an abort is no refusal.
 */
export function refusesSearch(error: unknown, signal: AbortSignal | undefined): error is Error {
  return (
    error instanceof Error &&
    Object.getPrototypeOf(error) === Error.prototype &&
    !isFsError(error) &&
    !hasAborted(signal)
  )
}

/** Holds a paged answer to its promise of unique paths in walk order. */
export class PageOrder {
  private last: string | null = null

  follow(key: string): void {
    if (key === this.last) throw new Error(`search index named '${key}' twice`)
    if (this.last !== null && compareComponents(this.last, key) > 0)
      throw new Error(`search index named '${key}' out of walk order`)
    this.last = key
  }
}

/**
 * A covering search's answer, read a page at a time as the walk moves on. It
 * lists each folder from the paths below it, and lets a page go once the walk
 * needs the next. The answer is a snapshot: a write after it adds no file and
 * takes none away. When it stops covering its scope (a policy, link or mount
 * change), the walk goes on from the ordinary listings.
 */
export class SearchCursor {
  private page: FileBatch | null
  /** The page's paths, and the place of the first one the walk has not taken. */
  private names: readonly string[]
  private at = 0
  private folder: string | null = null
  private ended = false
  private listing = false
  private ahead: IteratorResult<FileEntry[]> | null = null
  private readonly order = new PageOrder()

  constructor(
    first: readonly FileEntry[],
    private readonly pages: AsyncIterator<FileEntry[]>,
    private readonly hold: (rows: readonly FileEntry[], after: PageOrder) => FileBatch | null,
    /** Settles once the index has no more rows to send, or is closed. */
    readonly answered: Promise<void> = Promise.resolve(),
  ) {
    this.page = hold(first, this.order)
    this.names = [...(this.page?.paths ?? [])]
  }

  /** Whether the first page named nothing. */
  get empty(): boolean {
    return this.head === null
  }

  /** The next path the walk has to take from this page. */
  private get head(): string | null {
    return this.names[this.at] ?? null
  }

  /** Whether the answer still replaces listing its scope. */
  get coversTree(): boolean {
    return !this.listing && this.page?.coversTree === true
  }

  /** The page holding `path`, null for a file the ordinary reads must answer. */
  batchFor(path: PathSpec): FileBatch | null {
    return this.page?.paths.has(path.virtual) === true ? this.page : null
  }

  async stat(path: PathSpec): Promise<FileStat | null> {
    if (path.virtual === this.folder) {
      return new FileStat({
        name: path.virtual.slice(path.virtual.lastIndexOf('/') + 1),
        type: FileType.DIRECTORY,
      })
    }
    return (await this.batchFor(path)?.stat(path)) ?? null
  }

  private async peek(): Promise<string | null> {
    try {
      while (this.head === null && !this.ended) {
        const next = this.ahead ?? (await this.pages.next())
        this.ahead = null
        if (next.done === true) {
          this.ended = true
          break
        }
        this.page = this.hold(next.value, this.order)
        this.names = [...(this.page?.paths ?? [])]
        this.at = 0
      }
    } catch (error) {
      throw this.failure(error)
    }
    return this.head
  }

  private failure(error: unknown): unknown {
    this.ended = true
    return refusesSearch(error, callerSignal()) ? new SearchIndexError(error) : error
  }

  /**
   * The names in the folder the walk enters that sort no later than `last`,
   * which `rg` needs before the folder's first file: they can hold ignore
   * rules. `list` is the folder's ordinary listing, for a page that ends
   * before it can tell.
   */
  async namesUpTo(
    folder: string,
    last: string,
    list: () => Promise<string[]>,
  ): Promise<readonly string[]> {
    const prefix = folder === '/' ? '/' : rstripSlash(folder) + '/'
    const head = this.coversTree ? await this.peek() : null
    if (!this.coversTree) return list()
    const past = (path: string): boolean =>
      !path.startsWith(prefix) || compareComponents(path, prefix + last) > 0
    if (head === null || past(head)) return []
    const names = new Set<string>()
    for (let at = this.at; at < this.names.length; at += 1) {
      const path = this.names[at] ?? ''
      if (past(path)) return [...names]
      names.add(prefix + (path.slice(prefix.length).split('/')[0] ?? ''))
    }
    // The page ends inside the folder: only the last page is sure to name all.
    try {
      this.ahead ??= await this.pages.next()
    } catch (error) {
      throw this.failure(error)
    }
    return this.ahead.done === true ? [...names] : list()
  }

  /**
   * The entries of one folder the walk enters, as the pages reach them; `list`
   * is its ordinary listing, which goes on after the last entry handed over.
   */
  async *children(folder: string, list: () => Promise<string[]>): AsyncGenerator<string> {
    const prefix = folder === '/' ? '/' : rstripSlash(folder) + '/'
    let last: string | null = null
    for (;;) {
      const head = this.coversTree ? await this.peek() : null
      if (!this.coversTree) break
      if (head?.startsWith(prefix) !== true) return
      const end = head.indexOf('/', prefix.length)
      const child = end < 0 ? head : head.slice(0, end)
      if (end < 0 || child === last) this.at += 1
      if (child === last) continue
      this.folder = end < 0 ? null : child
      last = child
      yield child
    }
    this.listing = true
    await this.close()
    const names = (await list()).map((name) => rstripSlash(name) || name).sort(compareCodePoints)
    for (const name of names) {
      if (last === null || compareCodePoints(name, last) > 0) yield name
    }
  }

  async close(): Promise<void> {
    this.ended = true
    await closeQuietly(this.pages)
  }
}
