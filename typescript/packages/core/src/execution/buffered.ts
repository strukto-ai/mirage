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

import { KeyLock } from '../cache/lock.ts'
import { getLogger } from '../utils/log.ts'
import type { RecordFields } from '../workspace/record/types.ts'
import { ExecutionStore } from './base.ts'
import type { Line } from './line/types.ts'
import type { Process } from './process/types.ts'
import { lineFromFields, lineToFields, processFromFields, processToFields } from './serde.ts'
import { type LineId, ProcessId } from './types.ts'

const logger = getLogger('mirage.execution.buffered')

export type RecordKind = 'line' | 'process'
export type HistoryRow = [kind: RecordKind, name: string, json: string, endedAt: number | null]

/**
 * Batch line and process updates for a persistent store. Line names are strings
 * and pids are numbers, so the two can share a map. A batch stays visible to
 * local readers until the write completes. A listing that overlaps a commit
 * reads storage again for the records the backend kept after pruning, then
 * overlays uncommitted updates.
 */
export abstract class BufferedExecutionStore extends ExecutionStore {
  private pending = new Map<string | number, Line | Process>()
  private inflight = new Map<string | number, Line | Process>()
  private commits = 0
  private readonly commitLock = new KeyLock()
  private writing: Promise<void> | null = null

  protected abstract writeRecords(rows: Iterable<HistoryRow>): Promise<void>
  protected abstract fields(kind: RecordKind, name: string): Promise<RecordFields | null>
  protected abstract records(kind: RecordKind): Promise<Iterable<string>>

  private isProcess(record: Line | Process): record is Process {
    return record.id instanceof ProcessId
  }

  note(record: Line | Process): void {
    const key = this.isProcess(record) ? record.id.pid : record.id.value
    this.pending.set(key, record)
    this.writing ??= Promise.resolve().then(() => this.writePending())
  }

  /** Serialize only the last update for each id in this batch. */
  private *rows(): Iterable<HistoryRow> {
    for (const record of this.inflight.values()) {
      if (this.isProcess(record)) {
        yield [
          'process',
          String(record.id.pid),
          JSON.stringify(processToFields(record)),
          record.endedAt,
        ]
      } else {
        yield ['line', record.id.value, JSON.stringify(lineToFields(record)), record.endedAt]
      }
    }
  }

  private async writePending(): Promise<void> {
    while (this.pending.size > 0) {
      this.inflight = this.pending
      this.pending = new Map()
      await this.commitLock.withLock('records', async () => {
        try {
          await this.writeRecords(this.rows())
          this.commits++
        } catch {
          logger.debug?.('execution records not written')
        } finally {
          this.inflight.clear()
        }
      })
    }
    this.writing = null
  }

  protected async flush(): Promise<void> {
    await this.writing
  }

  async getLine(lineId: LineId): Promise<Line | null> {
    const key = lineId.value
    const noted = this.pending.get(key) ?? this.inflight.get(key)
    if (noted !== undefined && !this.isProcess(noted)) return noted
    const fields = await this.fields('line', key)
    return fields === null ? null : lineFromFields(fields)
  }

  async getProcess(processId: ProcessId): Promise<Process | null> {
    const key = processId.pid
    const noted = this.pending.get(key) ?? this.inflight.get(key)
    if (noted !== undefined && this.isProcess(noted)) return noted
    const fields = await this.fields('process', String(key))
    return fields === null ? null : processFromFields(fields)
  }

  private async listed(
    kind: RecordKind,
    collect: (record: Line | Process) => void,
  ): Promise<Iterable<string>> {
    const overlay = (rows: Iterable<string>): Iterable<string> => {
      for (const batch of [this.inflight, this.pending]) {
        for (const record of batch.values()) collect(record)
      }
      return rows
    }
    const commits = this.commits
    const rows = await this.records(kind)
    if (commits === this.commits) return overlay(rows)
    // Serialize only the refresh so a busy writer cannot force retries.
    return this.commitLock.withLock('records', async () => overlay(await this.records(kind)))
  }

  async findLines(sessionId?: string): Promise<Line[]> {
    const found = new Map<string, Line>()
    const rows = await this.listed('line', (record) => {
      if (!this.isProcess(record)) found.set(record.id.value, record)
    })
    for (const row of rows) {
      const line = lineFromFields(JSON.parse(row) as RecordFields)
      if (!found.has(line.id.value)) found.set(line.id.value, line)
    }
    return [...found.values()]
      .filter((line) => sessionId === undefined || line.sessionId === sessionId)
      .sort((a, b) => a.startedAt - b.startedAt)
  }

  async findProcesses(sessionId?: string): Promise<Process[]> {
    const found = new Map<number, Process>()
    const rows = await this.listed('process', (record) => {
      if (this.isProcess(record)) found.set(record.id.pid, record)
    })
    for (const row of rows) {
      const record = processFromFields(JSON.parse(row) as RecordFields)
      if (!found.has(record.id.pid)) found.set(record.id.pid, record)
    }
    return [...found.values()]
      .filter((record) => sessionId === undefined || record.sessionId === sessionId)
      .sort((a, b) => a.id.pid - b.id.pid)
  }
}
