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

import { edquot } from '../../errors/fs.ts'
import { KeyLock } from '../lock.ts'
import type { PathSpec, Visibility } from '../../types.ts'
import { underPath } from '../../utils/key_prefix.ts'
import type { Measured } from '../types.ts'
import type { StagedFile } from './types.ts'

// The unit a command or a tool call runs as, on the caller: added here,
// where its shape lives, so the caller's module imports no cache module.
declare module '../../context/session_context.ts' {
  interface Caller {
    /**
     * The writes the running unit (a command, a tool call) holds on its
     * staged mounts until it ends; null outside one, where a write lands at
     * once.
     */
    readonly stage: Stage | null
    /**
     * The versions the files of the staged landing running were based on, by
     * virtual path, which their writes send as a conditional write sends the
     * session's; null outside a landing.
     */
    readonly landingVersions: ReadonlyMap<string, Measured | null> | null
    /**
     * Where one write of a staged `batchWrite` notes the key its file was held
     * under, as the dispatcher reached it, so a failed landing is told to the
     * write that held it; null elsewhere.
     */
    readonly heldAs: string[] | null
  }
}

/**
 * The bytes every unit of one workspace holds at once, against the
 * workspace's `staged_limit`. Mirrors Python's `StagedRoom`.
 */
export class StagedRoom {
  held = 0

  constructor(public limit: number) {}

  /**
   * Hold `size` more bytes, or refuse the write with EDQUOT; a write that
   * shrinks a held file gives its bytes back instead.
   */
  take(size: number, path: PathSpec): void {
    this.check(size, path)
    this.held += size
  }

  /** Refuse with EDQUOT a write that would add `size` bytes past the limit, holding nothing. */
  check(size: number, path: PathSpec): void {
    if (size > 0 && this.held + size > this.limit) throw edquot(path)
  }

  /** Give back `size` bytes a unit no longer holds. */
  give(size: number): void {
    this.held -= size
  }
}

/**
 * The writes one unit holds on its staged mounts until it ends: one
 * command, or one tool call.
 *
 * Only the unit itself reads what it holds; every other command and session
 * reads the stores, which take the files once the unit ends. A file is held
 * whole, with the version the session had seen of it when the unit first
 * wrote it, which its landing is checked against. Mirrors Python's `Stage`.
 */
export class Stage {
  private readonly files_ = new Map<string, StagedFile>()
  private readonly landed_ = new Set<string>()
  private readonly writes = new KeyLock()
  private closed = false

  constructor(private readonly room: StagedRoom) {}

  /** Whether the unit holds anything. */
  get size(): number {
    return this.files_.size
  }

  /** The most bytes the workspace's units may hold together. */
  get limit(): number {
    return this.room.limit
  }

  /**
   * Whether the unit still holds its writes: once it ends, a write it makes
   * late (a stream pulled after it settled) lands at once.
   */
  get open(): boolean {
    return !this.closed
  }

  /** End the unit: it holds no write it makes from now on. */
  close(): void {
    this.closed = true
  }

  /** End the unit and land none of what it holds, as a cancelled unit does. */
  drop(): void {
    this.closed = true
    this.release(this.files())
  }

  /**
   * Run `fn` holding the unit's file at `virtual` for one write, so two writes
   * of it at once each build on what the other left. Mirrors Python's
   * `Stage.writing`.
   */
  writing<T>(virtual: string, fn: () => Promise<T>): Promise<T> {
    return this.writes.withLock(virtual, fn)
  }

  /**
   * Refuse with EDQUOT, before its bytes are made, a write that would leave
   * the unit holding `size` bytes for `path` past the workspace's
   * `staged_limit`; what it holds there now is given back first. Mirrors
   * Python's `Stage.ensure_room`.
   */
  ensureRoom(path: PathSpec, size: number): void {
    const old = this.files_.get(path.virtual)
    this.room.check(size - (old === undefined ? 0 : old.data.byteLength), path)
  }

  /** The file the unit holds at `virtual`, null when it holds none there. */
  held(virtual: string): StagedFile | null {
    return this.files_.get(virtual) ?? null
  }

  /**
   * Hold `data` for `path`: its whole content, or with `appended` all the
   * unit has appended to it. A file held already keeps the version its first
   * whole write was based on, since that is what the unit's change to it
   * starts from; an append depends on no version, so a file only appended to
   * takes the one its first whole write is based on. Throws EDQUOT where
   * holding it would pass the workspace's `staged_limit`.
   */
  hold(
    path: PathSpec,
    prefix: string,
    data: Uint8Array,
    base: Measured | null,
    vis: Visibility | null = null,
    appended = false,
    mountId = '',
  ): void {
    const old = this.files_.get(path.virtual)
    this.room.take(data.byteLength - (old === undefined ? 0 : old.data.byteLength), path)
    this.files_.set(path.virtual, {
      path,
      prefix,
      data,
      base: old === undefined || old.appended ? base : old.base,
      vis,
      appended,
      mountId,
    })
  }

  /** Every file the unit holds, in the order it first held them. */
  files(): StagedFile[] {
    return [...this.files_.values()]
  }

  /** The files the unit holds at `virtual` or below it. */
  under(virtual: string): StagedFile[] {
    return this.files().filter((held) => underPath(held.path.virtual, virtual))
  }

  /** The virtual paths of the files the unit holds directly in `folder`. */
  namesIn(folder: string): string[] {
    const parent = folder.replace(/\/+$/, '') || '/'
    return [...this.files_.keys()].filter(
      (virtual) => (virtual.slice(0, virtual.lastIndexOf('/')) || '/') === parent,
    )
  }

  /** Stop holding `files`: they landed, or the unit dropped them. */
  /**
   * Note that a landing of the unit wrote `held`: a landing that fails after
   * it is not that file's failure. Mirrors Python's `Stage.note_landed`.
   */
  noteLanded(held: StagedFile): void {
    this.landed_.add(held.path.virtual)
  }

  /** Whether a landing of the unit wrote the file at `virtual`. Mirrors Python's `Stage.landed`. */
  landed(virtual: string): boolean {
    return this.landed_.has(virtual)
  }

  release(files: Iterable<StagedFile>): void {
    for (const held of files) {
      if (this.files_.get(held.path.virtual) === held) {
        this.files_.delete(held.path.virtual)
        this.room.give(held.data.byteLength)
      }
    }
  }
}
