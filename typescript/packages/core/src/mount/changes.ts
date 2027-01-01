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

import { asyncContextIsolatesTasks, createAsyncContext } from '../stdlib/contextvars.ts'
import type { Clock } from '../utils/clock.ts'
import { underPath } from '../utils/key_prefix.ts'
import { rstripSlash } from '../stdlib/str.ts'
import { abortable, makeAbortError } from '../stdlib/asyncio.ts'

/**
 * The machine whose served mount makes the file ops running now, unbound for
 * any other caller: that machine's kernel already holds what its own requests
 * changed. Mirrors Python's `SERVED_BY`.
 */
export const SERVED_BY = createAsyncContext<string>()

const EXPIRED_PATHS = 128
const EXPIRED_PATH_BYTES = 64 * 1024
const ENC = new TextEncoder()

/**
 * Whether a change at `path` reaches what is under `prefix`: it is the prefix,
 * under it, or above it.
 */
export function overlaps(path: string, prefix: string): boolean {
  const a = rstripSlash(path)
  const b = rstripSlash(prefix)
  return a === b || b.startsWith(`${a}/`) || a.startsWith(`${b}/`)
}

/** The deepest directory at or above both paths, '' when only the root is shared. */
function sharedDir(a: string, b: string): string {
  const left = a.split('/')
  const right = b.split('/')
  let shared = 0
  while (shared < left.length && shared < right.length && left[shared] === right[shared]) {
    shared += 1
  }
  return left.slice(0, shared).join('/')
}

/**
 * The file changes of the last `window` seconds, each with the machine whose
 * served mount made it, so a machine whose kernel keeps what its mounts
 * answered that long starts a program only once nothing another made there
 * may still be held. Each change is numbered as it is noted, so a reader that
 * took `count` before reading files asks `reachedSince` whether one has
 * reached them since. A bounded path history keeps older changes for
 * readers beyond that window. Every retained change predates all
 * changes still in the window. Mirrors Python's `RecentChanges`.
 */
export class RecentChanges {
  // Oldest first; slots before `head` are emptied as changes expire and
  // dropped in one slice once they make up half the list.
  private changes: ([number, string | null, string, number, boolean] | undefined)[] = []
  private head = 0
  private noted = 0
  private readonly expired = new Map<string, [number, number]>()
  private expiredBytes = 0
  private forgotten = 0
  private readonly watchers = new Set<(path: string, by: string | null) => void>()

  /**
   * @param clock the workspace's clock.
   * @param window how long a machine's kernel keeps an answer.
   */
  constructor(
    private readonly clock: Clock,
    private readonly window: number,
  ) {}

  /** How many changes have been noted so far. */
  get count(): number {
    return this.noted
  }

  /**
   * Record a change at `path`, made by `SERVED_BY`'s machine. Without task
   * isolation another task's binding can show here, so the change counts as
   * everyone's.
   *
   * @param path the virtual path changed; `/` for every mount.
   * @param dropped the host dropped its caches there and names no change: a
   *   machine lets go of what it holds, and a reader keeps what it has asked for.
   */
  note(path: string, dropped = false): void {
    const now = this.clock.monotonic()
    this.expire(now)
    const by = asyncContextIsolatesTasks ? (SERVED_BY.getStore() ?? null) : null
    if (!dropped) this.noted += 1
    this.changes.push([now, by, path, this.noted, dropped])
    for (const watcher of this.watchers) watcher(path, by)
  }

  /**
   * Whether a change noted after the first `count` reached one of `paths`: it
   * is the path, a directory above it or a file below it. A host's own drop is
   * no change. Expired changes keep their newest sequence per path. Past the
   * bound, the oldest merges into the deepest directory it shares with
   * another, and one that shares only the root counts against every path.
   *
   * @param count `count` as the reader took it.
   * @param paths the virtual paths read.
   * @param above only a change at a path or at a directory above it counts,
   *   one that reached all there is below it.
   */
  reachedSince(count: number, paths: readonly string[], above = false): boolean {
    if (this.noted === count) return false
    this.expire(this.clock.monotonic())
    if (this.forgotten > count) return true
    const reached = (path: string): boolean =>
      paths.some((p) => (above ? underPath(p, path) : overlaps(path, p)))
    for (let i = this.changes.length - 1; i >= this.head; i -= 1) {
      const change = this.changes[i]
      if (change === undefined || change[3] <= count) return false
      if (!change[4] && reached(change[2])) return true
    }
    for (const [path, [number]] of this.expired) {
      if (number > count && reached(path)) return true
    }
    return false
  }

  /**
   * Hear each change as it is noted, with the machine whose served mount
   * made it, so a machine that keeps answers longer than the window learns
   * of every change at once.
   *
   * @returns the call that stops hearing.
   */
  watch(listener: (path: string, by: string | null) => void): () => void {
    this.watchers.add(listener)
    return () => {
      this.watchers.delete(listener)
    }
  }

  /** The workspace clock's monotonic reading, which `waitOut` compares the start of a mount's caching with. */
  now(): number {
    return this.clock.monotonic()
  }

  /**
   * Wait until no change another made under a served prefix since its mount
   * began keeping answers is younger than the window, so `machine`'s kernel
   * holds none.
   *
   * @param served each prefix served into the machine, with when its mount
   *   began (`now`).
   * @param machine the machine, whose own changes do not count.
   * @param signal the line's, which ends the wait.
   */
  async waitOut(
    served: ReadonlyMap<string, number>,
    machine: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const now = this.clock.monotonic()
    this.expire(now)
    let last: number | null = null
    for (let i = this.head; i < this.changes.length; i += 1) {
      const change = this.changes[i]
      if (change === undefined) continue
      const [at, by, path] = change
      if (by === machine) continue
      for (const [prefix, since] of served) {
        if (at >= since && overlaps(path, prefix)) {
          last = last === null ? at : Math.max(last, at)
          break
        }
      }
    }
    if (last === null) return
    if (signal?.aborted === true) throw makeAbortError(signal)
    await abortable(this.clock.sleep(last + this.window - now), signal)
  }

  private expire(now: number): void {
    let first = this.changes[this.head]
    while (first !== undefined && first[0] <= now - this.window) {
      if (!first[4]) this.retainExpired(rstripSlash(first[2]), first[3])
      this.changes[this.head] = undefined
      this.head += 1
      first = this.changes[this.head]
    }
    if (this.head * 2 < this.changes.length) return
    this.changes = this.changes.slice(this.head)
    this.head = 0
  }

  private retainExpired(path: string, number: number): void {
    if (path === '' || path.length > EXPIRED_PATH_BYTES) {
      this.forgotten = Math.max(this.forgotten, number)
      return
    }
    const size = ENC.encode(path).byteLength
    if (size > EXPIRED_PATH_BYTES) {
      this.forgotten = Math.max(this.forgotten, number)
      return
    }
    this.keepExpired(path, number, size)
    while (this.expired.size > EXPIRED_PATHS || this.expiredBytes > EXPIRED_PATH_BYTES) {
      this.foldOldest()
    }
  }

  private keepExpired(path: string, number: number, size: number): void {
    const previous = this.expired.get(path)
    let kept = number
    if (previous !== undefined) {
      this.expiredBytes -= previous[1]
      this.expired.delete(path)
      kept = Math.max(number, previous[0])
    }
    this.expired.set(path, [kept, size])
    this.expiredBytes += size
  }

  /**
   * Merge the oldest retained path with the one it shares the deepest
   * directory with, into that directory, which a later change under either
   * still reaches; one that shares only the root is forgotten.
   */
  private foldOldest(): void {
    const first = this.expired.entries().next()
    if (first.done === true) return
    const [oldest, [number, size]] = first.value
    this.expired.delete(oldest)
    this.expiredBytes -= size
    let partner: string | null = null
    let shared = ''
    for (const other of this.expired.keys()) {
      const common = sharedDir(oldest, other)
      if (common.length > shared.length) {
        partner = other
        shared = common
      }
    }
    const merged = partner === null ? undefined : this.expired.get(partner)
    if (partner === null || merged === undefined) {
      this.forgotten = Math.max(this.forgotten, number)
      return
    }
    this.expired.delete(partner)
    this.expiredBytes -= merged[1]
    this.keepExpired(shared, Math.max(number, merged[0]), ENC.encode(shared).byteLength)
  }
}
