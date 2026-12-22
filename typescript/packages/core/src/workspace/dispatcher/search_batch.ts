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
import { MissingPathError } from '../../errors/fs.ts'
import { checkMemory, memoryBudget, memoryRoom } from '../../io/memory.ts'
import { closeQuietly } from '../../io/stream.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { type FileEntry, type FileRead, FileStat, FileType, type PathSpec } from '../../types.ts'
import { getLogger } from '../../utils/log.ts'
import { byteLength } from '../../utils/sanitize.ts'

const logger = getLogger('mirage.workspace.dispatcher.search_batch')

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

/** True ends the cursor, false keeps probing, null drains without probing. */
export type SearchStop = (entry: FileEntry) => boolean | null | Promise<boolean>

/** Validate and collect file rows within the command’s memory budget. */
export class BatchCollector {
  private held = 0

  stopped = false

  constructor(public stop?: SearchStop | undefined) {}

  /** Collect a search cursor or an explicitly allowed ordered prefix. */
  candidates(stream: AsyncIterable<FileEntry>, allowance: number): Promise<FileEntry[]> {
    // A retry after invalidation must never reuse a prefix counter.
    const stop = this.stop
    this.stop = undefined
    this.stopped = false
    return this.collect(stream, allowance, candidate, stop) as Promise<FileEntry[]>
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
    stop?: SearchStop,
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
        const held = this.held
        try {
          entry = this.retain(entry)
        } finally {
          kept += this.held - held
        }
        entries.push(entry)
        if (stop !== undefined && !(entry instanceof MissingPathError)) {
          const decision = stop(entry)
          if (decision === null) stop = undefined
          else if (decision !== false && (await decision)) {
            this.stopped = true
            break
          }
        }
      }
    } catch (error) {
      // Another folder's answer can be coming in beside this one.
      this.held -= kept
      throw error
    } finally {
      await closeQuietly(cursor)
    }
    return entries
  }

  /** Charge the path, index wire row and any retained bytes. */
  private retain(entry: FileEntry | MissingPathError): FileEntry | MissingPathError {
    if (memoryBudget() === null) return entry
    this.held += byteLength(entry.path.virtual) + byteLength(entry.path.vfsPath)
    if (entry instanceof MissingPathError) {
      checkMemory(this.held)
      return entry
    }
    let kept = entry
    if (entry.stat !== undefined) {
      try {
        this.held += byteLength(rowJson(entry.stat))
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
    this.held += kept.content?.byteLength ?? 0
    checkMemory(this.held)
    return kept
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
