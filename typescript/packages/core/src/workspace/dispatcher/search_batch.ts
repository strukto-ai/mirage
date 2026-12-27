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
import { fsStrerror, MissingPathError } from '../../errors/fs.ts'
import { CommandTimeoutError, SearchIndexError } from '../../errors/types.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { checkMemory, memoryBudget, memoryRoom } from '../../io/memory.ts'
import { closeQuietly, OutputStream } from '../../io/stream.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { operationSpan } from '../../observe/trace.ts'
import { PolicyError } from '../../policy/errors.ts'
import { type FileEntry, type FileRead, FileStat, FileType, type PathSpec } from '../../types.ts'
import { hasAborted } from '../../utils/abort.ts'
import { getLogger } from '../../utils/log.ts'
import { byteLength } from '../../utils/sanitize.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { compareComponents } from '../../utils/sort.ts'
import { WALK_ROWS } from '../planner/constants.ts'

const logger = getLogger('mirage.workspace.dispatcher.search_batch')

/** The most bytes of names and metadata one page of a search answer holds. */
export const SEARCH_PAGE_BYTES = 1024 * 1024
// The pages a search can hold at once: the walk's, the one before it while its
// files are still read, and the next folder's first.
const PAGES_HELD = 3

/** Trace one admitted search through handoff of its answer or first page. */
export function traceSearch<T>(method: string, ask: () => Promise<T>): Promise<T> {
  return operationSpan('search.index', { 'mirage.search.method': method }, async (span) => {
    let answer: T
    try {
      answer = await ask()
    } catch (error) {
      span.setAttribute('mirage.search.outcome', 'failed')
      throw error
    }
    if (answer == null) span.setAttribute('mirage.search.outcome', 'declined')
    else if (answer instanceof SearchCursor) span.setAttribute('mirage.search.outcome', 'paged')
    else {
      span.setAttribute('mirage.search.outcome', 'candidates')
      if (answer instanceof FileBatch)
        span.setAttribute('mirage.search.candidate_count', answer.paths.size)
      else if (Array.isArray(answer))
        span.setAttribute('mirage.search.candidate_count', answer.length)
    }
    return answer
  })
}

/**
 * Whether a failure ends the whole command, not only the folder or the store it
 * was met in: the command was stopped, its memory is full or a policy is
 * broken. Mirrors Python's `ends_command`.
 */
export function endsCommand(error: unknown): boolean {
  return (
    error instanceof MemoryExhausted ||
    error instanceof PolicyError ||
    error instanceof CommandTimeoutError ||
    hasAborted(callerSignal())
  )
}

/**
 * What a failure of a search index becomes: the end of its folder's search
 * alone, unless it ends the command. Mirrors Python's `index_failure`.
 */
export function indexFailure(error: unknown): unknown {
  if (endsCommand(error)) return error
  const message = fsStrerror(error) ?? (error instanceof Error ? error.message : String(error))
  return new SearchIndexError(message, { cause: error })
}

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

  /** Count `bytes` more of an answer held whole, until it is let go. */
  keep(bytes: number): void {
    this.whole += bytes
    this.check()
  }

  /** Take back `bytes` of an answer held whole. */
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

  /** Take back the page begun last. */
  dropPage(): void {
    this.pages.pop()
  }

  private check(): void {
    checkMemory(this.pages.reduce((sum, page) => sum + page, this.whole))
  }
}

/** One page of an index's answer. */
export interface SearchPage {
  readonly rows: readonly FileEntry[]
  /** Whether the index has sent all it has. */
  readonly last: boolean
}

/** Validate and collect file rows within the command’s memory budget. */
export class BatchCollector {
  /** The bytes counted for a whole answer. */
  private kept = 0
  /** Whether the page begun last is this answer's. */
  private paged = false

  /**
   * @param pageFiles the most files one page may name; null collects the whole answer.
   * @param held what the command's other searches hold beside this one's rows.
   * @param endsAt for a search that may stop at any file, whether a page may
   *   end at one. Its first page is then one file, and each page after it as
   *   many as all before it. Null fills every page.
   */
  constructor(
    public pageFiles: number | null = null,
    private readonly held = new SearchRowsHeld(),
    private readonly endsAt: ((path: PathSpec) => boolean) | null = null,
  ) {}

  /**
   * Hand over a covering, ordered cursor a page at a time. Closing the pages
   * closes the cursor, even before the first is pulled.
   */
  pages(stream: AsyncIterable<FileEntry>, allowance: number): AsyncIterableIterator<SearchPage> {
    const cursor = stream[Symbol.asyncIterator]()
    return new OutputStream(this.eachPage(cursor, allowance), () => closeQuietly(cursor))
  }

  private async *eachPage(
    cursor: AsyncIterator<FileEntry>,
    allowance: number,
  ): AsyncGenerator<SearchPage> {
    const pageFiles = this.pageFiles ?? WALK_ROWS
    const budget = new YieldBudget(callerSignal())
    let last = false
    let seen = 0
    while (!last) {
      const rows: FileEntry[] = []
      let size = 0
      let files = 0
      let ends = 0
      const most = this.endsAt === null ? pageFiles : Math.max(1, seen)
      while (
        rows.length < WALK_ROWS &&
        files < pageFiles &&
        ends < most &&
        size < SEARCH_PAGE_BYTES
      ) {
        const pause = budget.run()
        if (pause !== undefined) await pause
        try {
          const next = await cursor.next()
          if (next.done === true) {
            last = true
            break
          }
          let entry = candidate(next.value, allowance)
          if (entry.content !== undefined) {
            allowance -= entry.content.byteLength
            entry = { ...entry, content: new Uint8Array(entry.content) }
          }
          const [row, bytes] = weighed(entry)
          if (rows.length === 0) {
            this.held.turnPage()
            this.paged = true
          }
          this.held.keepOnPage(bytes)
          size += bytes
          rows.push(row as FileEntry)
          if (entry.stat?.type === FileType.DIRECTORY) continue
          files += 1
          if (this.endsAt?.(entry.path) !== false) ends += 1
        } catch (error) {
          throw indexFailure(error)
        }
      }
      seen += files
      yield { rows, last }
    }
  }

  /** Stop counting a whole answer the command has dropped. */
  letGo(): void {
    this.held.release(this.kept)
    this.kept = 0
  }

  /** Stop counting the page of an answer dropped for a new one. */
  dropPage(): void {
    if (this.paged) this.held.dropPage()
    this.paged = false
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
          this.kept += bytes
          this.held.keep(bytes)
        }
        entries.push(entry)
      }
    } catch (error) {
      // Another folder's answer can be coming in beside this one.
      this.letGo()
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
    /** Whether a hit is left to its own read, the batch neither holding nor fetching it. */
    readonly leaves: (path: PathSpec) => boolean,
    /**
     * Whether the batch has yet to fetch a hit, with the ones after it, when
     * the command reads it.
     */
    readonly fetches: (path: PathSpec) => boolean,
    private readonly letGo: () => void,
  ) {}

  /** Whether the search can still replace listing this scope. */
  get coversTree(): boolean {
    return this.canPrune()
  }

  /** Stop counting the rows, once the command has dropped them. */
  close(): void {
    this.letGo()
  }
}

/** Holds a paged answer to its promise of unique paths in walk order. */
export class PageOrder {
  private last: string | null = null

  follow(key: string): void {
    if (key === this.last) throw new SearchIndexError(`search index named '${key}' twice`)
    if (this.last !== null && compareComponents(this.last, key) > 0)
      throw new SearchIndexError(`search index named '${key}' out of walk order`)
    this.last = key
  }
}

/**
 * A covering search's answer, read a page at a time as the walk moves on. It
 * lists each folder from the paths below it, and lets a page go once the walk
 * needs the next. The answer is a snapshot: no later change adds a file or
 * takes one away, and each is still admitted when it is read.
 */
export class SearchCursor {
  private page: FileBatch | null = null
  /** The page's paths, and the place of the first one the walk has not taken. */
  private names: readonly string[] = []
  private at = 0
  private folder: string | null = null
  private ended = false
  private end = (): void => undefined
  private readonly order = new PageOrder()
  /** Settles once the index has sent all it has, or is closed. */
  readonly answered = new Promise<void>((resolve) => {
    this.end = () => {
      this.ended = true
      resolve()
    }
  })

  /** `hold` checks a page's rows and holds them for the walk. */
  constructor(
    private readonly pages: AsyncIterator<SearchPage>,
    private readonly hold: (rows: readonly FileEntry[], after: PageOrder) => FileBatch | null,
  ) {}

  /** Take the next page, the first before the walk begins. A failure closes the index. */
  async turn(): Promise<void> {
    try {
      const next = await this.pages.next()
      const { rows, last } = next.done === true ? { rows: [], last: true } : next.value
      this.page = this.hold(rows, this.order)
      this.names = [...(this.page?.paths ?? [])]
      this.at = 0
      if (last) this.end()
    } catch (error) {
      await this.close()
      throw error
    }
  }

  /** Whether the first page named nothing. */
  get empty(): boolean {
    return this.head === null
  }

  /** The next path the walk has to take from this page. */
  private get head(): string | null {
    return this.names[this.at] ?? null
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
    while (this.head === null && !this.ended) await this.turn()
    return this.head
  }

  /**
   * The names this page holds in the folder the walk enters that sort no
   * later than `last`, which `rg` needs before the folder's first file: they
   * can hold ignore rules. A name the next page holds comes too late.
   */
  async namesUpTo(folder: string, last: string): Promise<readonly string[]> {
    const prefix = folder === '/' ? '/' : rstripSlash(folder) + '/'
    const names = new Set<string>()
    await this.peek()
    for (let at = this.at; at < this.names.length; at += 1) {
      const path = this.names[at] ?? ''
      if (!path.startsWith(prefix) || compareComponents(path, prefix + last) > 0) break
      names.add(prefix + (path.slice(prefix.length).split('/')[0] ?? ''))
    }
    return [...names]
  }

  /** The entries of one folder the walk enters, as the pages reach them. */
  async *children(folder: string): AsyncGenerator<string> {
    const prefix = folder === '/' ? '/' : rstripSlash(folder) + '/'
    let last: string | null = null
    for (;;) {
      const head = await this.peek()
      if (head?.startsWith(prefix) !== true) return
      const end = head.indexOf('/', prefix.length)
      const child = end < 0 ? head : head.slice(0, end)
      if (end < 0 || child === last) this.at += 1
      if (child === last) continue
      this.folder = end < 0 ? null : child
      last = child
      yield child
    }
  }

  async close(): Promise<void> {
    await closeQuietly(this.pages)
    this.end()
  }
}
