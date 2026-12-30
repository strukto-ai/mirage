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

import { VFSName } from '../types.ts'
import type { Clock } from '../utils/clock.ts'
import { underPath } from '../utils/key_prefix.ts'
import { rstripSlash } from '../utils/slash.ts'
import {
  OP_LOG_RECORDS,
  STAMP_FINGERPRINT_OPS,
  CONTENT_CHANGING_OPS,
  RETRACT_FINGERPRINT_OPS,
  SUBTREE_RETRACT_OPS,
} from './constants.ts'

// Stamps name the bytes at a path; retracts mean the line no longer knows them.
export const VERSION_OPS: ReadonlySet<string> = new Set([
  ...STAMP_FINGERPRINT_OPS,
  ...RETRACT_FINGERPRINT_OPS,
])
/**
 * A line's records indexed as they arrive, for per-path version lookups.
 * Each lookup first takes in the records appended since the last one, so a
 * record added while a caller awaits is seen, and no record is read twice.
 * The records are only ever appended to. Mirrors Python's `RecordIndex`.
 */
export class RecordIndex {
  private readonly records: readonly OpRecord[]
  private seen = 0
  private readonly at = new Map<string, number>()
  private readonly subtree: number[] = []

  constructor(records: readonly OpRecord[]) {
    this.records = records
  }

  private absorb(): void {
    for (let i = this.seen; i < this.records.length; i++) {
      const rec = this.records[i]
      if (rec === undefined) continue
      if (VERSION_OPS.has(rec.op)) this.at.set(rec.path, i)
      if (SUBTREE_RETRACT_OPS.has(rec.op)) this.subtree.push(i)
    }
    this.seen = this.records.length
  }

  /**
   * The newest record that says which version of `key` the line knows: one
   * at the path that stamps or retracts a version, or one at an ancestor
   * that moved the whole subtree, which took `key` with it. Mirrors
   * Python's `RecordIndex.newest_version`.
   */
  newestVersion(key: string): OpRecord | null {
    this.absorb()
    const at = this.at.get(key) ?? -1
    for (let j = this.subtree.length - 1; j >= 0; j--) {
      const i = this.subtree[j] ?? -1
      if (i <= at) break
      const rec = this.records[i]
      if (rec !== undefined && underPath(key, rec.path)) return rec
    }
    return at >= 0 ? (this.records[at] ?? null) : null
  }
}

export class OpRecord {
  /** In-process transfer lifecycle; excluded from serialized observations. */
  complete = true
  readonly process: string | null
  readonly op: string
  readonly path: string
  readonly source: string
  bytes: number
  readonly timestamp: number
  durationMs: number
  fingerprint: string | null
  revision: string | null
  readonly mountId: string | null

  constructor(
    init: Pick<OpRecord, 'op' | 'path' | 'source' | 'bytes' | 'timestamp' | 'durationMs'> &
      Partial<Pick<OpRecord, 'process' | 'fingerprint' | 'revision' | 'mountId'>>,
  ) {
    this.process = init.process ?? null
    this.op = init.op
    this.path = init.path
    this.source = init.source
    this.bytes = init.bytes
    this.timestamp = init.timestamp
    this.durationMs = init.durationMs
    this.fingerprint = init.fingerprint ?? null
    this.revision = init.revision ?? null
    this.mountId = init.mountId ?? null
  }

  get isCache(): boolean {
    return this.source === VFSName.RAM
  }

  toJSON(): Record<string, unknown> {
    return this.toDict()
  }

  toDict(): Record<string, unknown> {
    return {
      op: this.op,
      path: this.path,
      source: this.source,
      bytes: this.bytes,
      timestamp: this.timestamp,
      durationMs: this.durationMs,
      fingerprint: this.fingerprint,
      revision: this.revision,
      ...(this.process === null ? {} : { process: this.process }),
    }
  }
}

/**
 * Whether a snapshot's fingerprint capture changes a path's pin by `rec`:
 * it retracts one, changes the bytes, or stamps a token. A read that carries
 * no token and an op outside those sets change none. Mirrors Python's
 * `changes_pin`.
 */
export function changesPin(rec: OpRecord): boolean {
  if (RETRACT_FINGERPRINT_OPS.has(rec.op) || CONTENT_CHANGING_OPS.has(rec.op)) return true
  return STAMP_FINGERPRINT_OPS.has(rec.op) && (rec.fingerprint !== null || rec.revision !== null)
}

/**
 * The pins `rec` has the last word on until a later record has it, as
 * fingerprint capture reads the op log: the one it is overruled in first. A
 * retraction and a change of the bytes drop the pin at their path, a prefix
 * op every pin beneath it too, and a token stamps the pin of its path and
 * mount. A later drop at a path overrules an earlier one there, a later
 * prefix op only another prefix op, and a later stamp the stamps of the same
 * path and mount: a capture skips or takes both alike. Later is by
 * timestamp, as a capture orders them, so a record that arrives after one it
 * precedes changes nothing. A record that changes no pin settles none.
 * Mirrors Python's `_settles`.
 */
function settles(rec: OpRecord): string[] {
  if (RETRACT_FINGERPRINT_OPS.has(rec.op)) {
    const base = rstripSlash(rec.path)
    return SUBTREE_RETRACT_OPS.has(rec.op) ? [`sweep ${base}`, `drop ${base}`] : [`drop ${base}`]
  }
  if (
    CONTENT_CHANGING_OPS.has(rec.op) &&
    (!STAMP_FINGERPRINT_OPS.has(rec.op) || !(rec.fingerprint || rec.revision))
  ) {
    return [`drop ${rstripSlash(rec.path)}`]
  }
  if (STAMP_FINGERPRINT_OPS.has(rec.op) && (rec.fingerprint !== null || rec.revision !== null)) {
    return [`stamp ${JSON.stringify([rec.path, rec.mountId])}`]
  }
  return []
}

/**
 * A workspace's op log: every record that has the last word on a pin a
 * snapshot takes, and the newest of the rest, which only account for an op.
 *
 * It holds at most `maxRecords` of the rest: past it the oldest go first,
 * down to three quarters of it. A record a later one overrules (`settles`)
 * goes once a quarter of `maxRecords` more that change a pin arrived, or half
 * as many as the last such pass kept where that is more, so reading a file
 * again adds no record for good and a pass over the pins costs in step with
 * what arrived. The bytes a dropped record moved stay in the totals. A
 * snapshot takes the same pins from what is left, in an order that can
 * differ. Mirrors Python's `OpLog`.
 */
export class OpLog {
  readonly records: OpRecord[] = []
  readonly maxRecords: number
  private unpinned = 0
  private oldest = 0
  private settling = 0
  private settled = 0
  private droppedNetworkBytes = 0
  private droppedCacheBytes = 0

  /** @param maxRecords the most records it holds that change no pin. */
  constructor(maxRecords: number = OP_LOG_RECORDS) {
    this.maxRecords = maxRecords
  }

  /** Take the records of an op or a line that ended, oldest first. */
  add(records: Iterable<OpRecord>): void {
    for (const rec of [...records]) {
      this.records.push(rec)
      if (changesPin(rec)) this.settling += 1
      else this.unpinned += 1
    }
    if (this.settling > Math.max(Math.floor(this.maxRecords / 4), Math.floor(this.settled / 2))) {
      this.fold()
    }
    if (this.unpinned > this.maxRecords) this.trim()
  }

  /** Let go of every record a later one overrules. */
  private fold(): void {
    const settled = this.records.map(settles)
    const last = new Map<string, OpRecord>()
    this.records.forEach((rec, at) => {
      for (const pin of settled[at] ?? []) {
        const held = last.get(pin)
        if (held === undefined || held.timestamp <= rec.timestamp) last.set(pin, rec)
      }
    })
    let kept = 0
    let oldest: number | null = null
    for (const [at, rec] of this.records.entries()) {
      const judged = settled[at]?.[0]
      if (judged !== undefined && last.get(judged) !== rec) {
        this.dropped(rec)
        continue
      }
      if (judged === undefined) oldest ??= kept
      this.records[kept] = rec
      kept += 1
    }
    this.records.length = kept
    this.oldest = oldest ?? kept
    this.settling = 0
    this.settled = kept - this.unpinned
  }

  /**
   * Let go of the oldest records that change no pin, down to three quarters
   * of `maxRecords`. It reads on from the oldest of them, so the pins held
   * before it are not read again.
   */
  private trim(): void {
    let excess = this.unpinned - Math.floor((this.maxRecords * 3) / 4)
    this.unpinned -= excess
    let kept = this.oldest
    let at = this.oldest
    while (excess > 0) {
      const rec = this.records[at]
      at += 1
      if (rec === undefined) break
      if (changesPin(rec)) {
        this.records[kept] = rec
        kept += 1
      } else {
        excess -= 1
        this.dropped(rec)
      }
    }
    this.records.copyWithin(kept, at)
    this.records.length -= at - kept
    this.oldest = kept
  }

  private dropped(rec: OpRecord): void {
    if (rec.isCache) this.droppedCacheBytes += rec.bytes
    else this.droppedNetworkBytes += rec.bytes
  }

  /** Bytes every record it took moved over the network. */
  get networkBytes(): number {
    let total = this.droppedNetworkBytes
    for (const r of this.records) if (!r.isCache) total += r.bytes
    return total
  }

  /** Bytes every record it took was served from cache. */
  get cacheBytes(): number {
    let total = this.droppedCacheBytes
    for (const r of this.records) if (r.isCache) total += r.bytes
    return total
  }
}

/**
 * A line's recording: its records, the mount serving them, the workspace
 * op log the line hands its records to when it ends (null for a file call's
 * own recording, which no other call joins), and the workspace clock every
 * op recorded here is timed and stamped on.
 */
export interface Recorder {
  readonly records: OpRecord[]
  readonly index: RecordIndex
  readonly lost: LostPaths
  mountId: string | null
  opLog: OpLog | null
  clock: Clock
}

/** One lost path's mark. Mirrors Python's `LostMark`. */
export interface LostMark {
  /** Where in the line's records it was lost. */
  readonly at: number
  /** Its place among the line's marks, from 1. */
  readonly order: number
  /** The version its write lost on, if any. */
  readonly version: string | null
}

/**
 * The paths whose conditional write lost on a line. A lost path's cached
 * copy was dropped; nothing the line read of it before the loss may be
 * cached again. The version the write lost on is the one a retry sends, so
 * it is refused again until a read. A read or write of the path after the
 * loss names the bytes now there, and lifts the mark. Mirrors Python's
 * `LostPaths`. The recorder retains these marks through `keepVersions`
 * after the recording scope ends.
 */
export class LostPaths {
  readonly marks = new Map<string, LostMark>()
  /** The marks made so far. */
  count = 0

  constructor(private readonly records: readonly OpRecord[]) {}

  mark(key: string, version: string | null = null): void {
    this.count += 1
    this.marks.set(key, {
      at: this.records.length,
      order: this.count,
      version: version !== null && version !== '' ? version : null,
    })
  }

  /**
   * Lift the marks a removal or move of `key` (and, with `subtree`, below it)
   * ended: only those made by the time it began (`upto`, the `count` then), so
   * a refusal another command of the line made while it ran stays.
   */
  lift(key: string, upto: number, subtree = false): void {
    for (const [marked, mark] of [...this.marks]) {
      const covered = marked === key || (subtree && underPath(marked, key))
      if (covered && mark.order <= upto) this.marks.delete(marked)
    }
  }

  /** The version a write to `key` lost on, while it is still lost. */
  version(key: string): string | null {
    return this.holds(key) ? (this.marks.get(key)?.version ?? null) : null
  }

  holds(key: string): boolean {
    const mark = this.marks.get(key)
    if (mark === undefined) return false
    return !this.records
      .slice(mark.at)
      .some((rec) => rec.path === key && STAMP_FINGERPRINT_OPS.has(rec.op))
  }
}
