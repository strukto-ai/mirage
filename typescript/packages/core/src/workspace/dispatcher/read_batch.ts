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

import { currentCaller } from '../../context/session_context.ts'
import type { RecentChanges } from '../../mount/changes.ts'

// The most bytes a read-ahead fetches for one file, as its listing sizes it,
// and the most one held batch holds. A larger file is left to the read that
// names it, and so is a file the listing does not size, unless its store reads
// a batch (`batchRead`) or named files together (`readMany`), which leaves out
// what passes this itself.
export const READ_AHEAD_BYTES = 1 << 20

// How many files a whole read reads ahead on a mount whose bytes the
// read-ahead hands over (`ReadBatch`): one that holds its data locally, or a
// store in a workspace that keeps no reads.
export const READ_AHEAD_HELD = 64

/**
 * A file a read-ahead read for its caller: the virtual path the read reached,
 * links followed, and the file's stored bytes. Mirrors Python's `HeldFile`.
 */
export interface HeldFile {
  readonly followed: string
  readonly data: Uint8Array
}

/**
 * What a read-ahead (`batch_read`) answers.
 *
 * On a mount that keeps reads it warms the read cache, and `kept` says so. On
 * one that holds its data locally it reads the files for the caller instead,
 * past each one's checks, `holds` says so, and it holds them here: each is
 * handed out once, while no change has reached it since `count`, as the
 * workspace's changes numbered them before the reads, and no link has changed
 * since, which a path may have followed past its own name and the file it
 * reached. A file the batch left out is read on its own. Mirrors Python's
 * `ReadBatch`.
 */
export class ReadBatch {
  /** A file of the batch is on a mount that keeps reads. */
  readonly kept: boolean
  /**
   * A file of the batch is on a mount that holds its data locally, which
   * reads it for the caller, whether or not it was held.
   */
  readonly holds: boolean
  /** The files read, by the virtual path the caller named. */
  readonly held: Map<string, HeldFile>
  /** The workspace's changes; null while nothing is held. */
  readonly changes: RecentChanges | null
  /** How many changes it had noted before the reads. */
  readonly count: number
  /**
   * The namespace's links, each with its target, as they stood before the
   * reads; null while nothing is held.
   */
  readonly links: ReadonlyMap<string, string> | null
  /**
   * Answers the namespace's links as they stand, a new table once one
   * changed; null while nothing is held.
   */
  readonly currentLinks: (() => ReadonlyMap<string, string>) | null
  /**
   * Answers whether the policies and the session's visibility the reads were
   * checked against still stand, as a reused answer must; null while nothing
   * is held.
   */
  readonly checksStand: (() => boolean) | null
  /**
   * How many files the mounts it warmed, and the live sources it reads file
   * by file, read at once, the fewest any of them does
   * (`BaseVFS.concurrentReads`); null when there are none.
   */
  readonly concurrentReads: number | null

  constructor(
    fields: {
      kept?: boolean
      holds?: boolean
      held?: Map<string, HeldFile>
      changes?: RecentChanges | null
      count?: number
      links?: ReadonlyMap<string, string> | null
      currentLinks?: (() => ReadonlyMap<string, string>) | null
      checksStand?: (() => boolean) | null
      concurrentReads?: number | null
    } = {},
  ) {
    this.kept = fields.kept ?? false
    this.holds = fields.holds ?? false
    this.held = fields.held ?? new Map<string, HeldFile>()
    this.changes = fields.changes ?? null
    this.count = fields.count ?? 0
    this.links = fields.links ?? null
    this.currentLinks = fields.currentLinks ?? null
    this.checksStand = fields.checksStand ?? null
    this.concurrentReads = fields.concurrentReads ?? null
  }

  /**
   * The bytes held for `virtual`, handed out once; null when none are held, a
   * change has reached the file, a link, a policy or the session's visibility
   * has changed since they were read, or the caller's unit holds a write of it,
   * which its read is served from instead. A read left to make meets every
   * check in force then.
   *
   * @param virtual the path as the caller names it.
   */
  take(virtual: string): Uint8Array | null {
    const held = this.held.get(virtual)
    this.held.delete(virtual)
    if (held === undefined || this.changes === null) return null
    if (this.currentLinks !== null && this.currentLinks() !== this.links) return null
    if (this.changes.reachedSince(this.count, [virtual, held.followed])) return null
    if (this.checksStand !== null && !this.checksStand()) return null
    const stage = currentCaller().stage
    if (stage?.open === true && (stage.held(virtual) ?? stage.held(held.followed)) !== null)
      return null
    return held.data
  }
}
