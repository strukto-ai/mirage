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

import { HISTORY_MAX_RECORDS, HISTORY_SECONDS } from '../constants.ts'
import type { LineId } from '../types.ts'
import { SystemClock, type Clock } from '../../utils/clock.ts'
import type { LineHandle } from './handle.ts'
import type { Line } from './types.ts'

/**
 * The lines a workspace's sessions read, each from its reading on: the ones
 * running, and the newest ended ones, `HISTORY_MAX_RECORDS` of them for
 * `HISTORY_SECONDS` at most.
 *
 * Only a line its session's shell reads is one; what a line evaluates in
 * turn (`$( )`, `eval`, `source`) runs within it. Mirrors Python's
 * `LineTable`.
 */
export class LineTable {
  private readonly records = new Map<string, Line>()
  private ended: Line[] = []
  private newest?: string

  /**
   * @param clock the workspace clock ended lines age on.
   * @param note told each line's record as it is read and each time it
   *   changes, as the workspace's store keeps it.
   */
  constructor(
    readonly clock: Clock = new SystemClock(),
    private readonly note: ((record: Line) => void) | null = null,
  ) {}

  /** Track a line from its reading on. */
  start(line: LineHandle): void {
    this.prune()
    const key = line.id.value
    const previous = this.records.get(key)
    if (previous === line.record) return
    if (previous === undefined) this.newest = key
    else if (previous.endedAt !== null) this.ended = this.ended.filter((item) => item !== previous)
    // A handle's callbacks can keep the whole shell invocation alive.
    let current = line.record
    this.keep(current)
    line.noted = (record) => {
      if (this.records.get(key) !== current || current.endedAt !== null) return
      current = record
      this.keep(record)
      this.note?.(record)
    }
    this.note?.(current)
  }

  private keep(record: Line): void {
    this.records.set(record.id.value, record)
    const at = record.endedAt
    if (at === null) return
    const last = this.ended.at(-1)?.endedAt
    // Restore read order on ties when overlapping lines finish out of order,
    // and timestamp order when the wall clock moves back.
    if (last != null && (at < last || (at === last && record.id.value !== this.newest))) {
      this.ended = [...this.records.values()]
        .filter((line) => line.endedAt !== null)
        .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
    } else this.ended.push(record)
  }

  /** A line's record, while the table keeps it. */
  get(id: LineId): Line | null {
    this.prune()
    return this.records.get(id.value) ?? null
  }

  /** The records the table keeps, oldest first, a session's when one is named. */
  lines(sessionId?: string): Line[] {
    this.prune()
    return [...this.records.values()].filter(
      (line) => sessionId === undefined || line.sessionId === sessionId,
    )
  }

  private prune(): void {
    const cutoff = this.clock.now() - HISTORY_SECONDS
    for (;;) {
      const oldest = this.ended[0]
      if (oldest === undefined) return
      if (this.ended.length <= HISTORY_MAX_RECORDS && (oldest.endedAt ?? 0) > cutoff) return
      this.records.delete(oldest.id.value)
      this.ended.shift()
    }
  }
}
