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

/** Validate and collect file rows within the command’s memory budget. */
export class BatchCollector {
  private held = 0

  /** Collect a search cursor without dropping any candidate paths. */
  candidates(stream: AsyncIterable<FileEntry>, allowance: number): Promise<FileEntry[]> {
    return this.collect(stream, allowance, candidate)
  }

  /** Keep only unambiguous answers for the requested files. */
  async reads(
    stream: AsyncIterable<FileRead>,
    scopes: ReadonlyMap<string, PathSpec>,
    limit: number,
    whole: boolean,
  ): Promise<FileEntry[]> {
    const seen = new Set<string>()
    const duplicates = new Set<string>()
    const requested = (
      { path: answer, data, stat: row }: FileRead,
      left: number,
    ): FileEntry | null => {
      const { virtual } = answer
      const path = scopes.get(virtual)
      if (path?.vfsPath !== answer.vfsPath) return null
      if (seen.has(virtual)) {
        duplicates.add(virtual)
        return null
      }
      seen.add(virtual)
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
        (whole && stat.size !== null && stat.size !== size) ||
        (stat.size !== null && stat.size < size)
      )
        return null
      return { path, stat, content: data }
    }

    const allowance = Math.min(limit, memoryRoom() ?? limit)
    const entries = await this.collect(stream, allowance, requested)
    return duplicates.size === 0 ? entries : entries.filter((e) => !duplicates.has(e.path.virtual))
  }

  /** Drain under the mount's caller and copy bytes before the cursor can reuse its buffer. */
  private async collect<T>(
    stream: AsyncIterable<T>,
    allowance: number,
    prepare: (row: T, left: number) => FileEntry | null,
  ): Promise<FileEntry[]> {
    const entries: FileEntry[] = []
    const budget = new YieldBudget(callerSignal())
    const cursor = stream[Symbol.asyncIterator]()
    try {
      for (;;) {
        await budget.run()
        const next = await cursor.next()
        if (next.done) break
        let entry = prepare(next.value, allowance)
        if (entry === null) continue
        if (entry.content !== undefined) {
          allowance -= entry.content.byteLength
          entry = { ...entry, content: new Uint8Array(entry.content) }
        }
        entries.push(this.retain(entry))
      }
    } finally {
      await closeQuietly(cursor)
    }
    return entries
  }

  /** Charge the path, index wire row and any retained bytes. */
  private retain(entry: FileEntry): FileEntry {
    if (memoryBudget() === null) return entry
    this.held += byteLength(entry.path.virtual) + byteLength(entry.path.vfsPath)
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

/** Admitted paths and their command-local read and stat answers. */
export class FileBatch {
  constructor(
    readonly paths: ReadonlySet<string>,
    readonly candidatesCurrent: (path: PathSpec) => boolean,
    readonly read: (path: PathSpec) => Promise<Uint8Array | null>,
    readonly stat: (path: PathSpec) => Promise<FileStat | null>,
    private readonly canPrune: () => boolean,
  ) {}

  /** Whether the search can still replace listing this scope. */
  get coversTree(): boolean {
    return this.canPrune()
  }
}
