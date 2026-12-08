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

// What the host knows of each machine's upper layer under one `sync: never`
// mount: the layer's id, the epoch its markers are fenced by, and the paths
// the machine changed, each covering what is under it.

import { asyncContextIsolatesTasks, createAsyncContext } from '../../utils/async_context.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { MountMode } from '../../types.ts'
import { DirtyOnMachineError } from './errors.ts'

// The machine whose own client is reading the store under its mount, while
// it does: those reads are the lower layer it merges, so its own markers do
// not refuse them.
const LOWER_ONLY = createAsyncContext<string>()

/**
 * `fn` run as `machine`'s own client reading the store. Mirrors Python's
 * `run_lower_only`.
 */
export function runLowerOnly<T>(machine: string, fn: () => Promise<T>): Promise<T> {
  return Promise.resolve(LOWER_ONLY.run(machine, fn))
}

/**
 * The machine whose client is reading the store in this call, if any. None
 * without task isolation (a browser), where the one slot would show it to
 * every call beside it.
 */
export function lowerReader(): string | null {
  return asyncContextIsolatesTasks ? (LOWER_ONLY.getStore() ?? null) : null
}

/**
 * The machine whose upper layer a mount is bound to: its name, the layer's
 * id, the epoch its markers carry, and the paths it changed.
 */
export interface UpperLease {
  machine: string
  incarnation: string
  epoch: number
  covered: Set<string>
}

/** Whether `path` is `marker`, under it, or above it. */
export function overlaps(path: string, marker: string): boolean {
  const a = path.replace(/\/+$/, '') || '/'
  const b = marker.replace(/\/+$/, '') || '/'
  if (a === b || a === '/' || b === '/') return true
  return a.startsWith(b + '/') || b.startsWith(a + '/')
}

/**
 * The paths a machine changed under one `sync: never` mount, kept for this
 * host process only. One machine holds the mount's lease at a time; a layer
 * the host does not know, holding changes, counts as changed at the mount
 * root. Mirrors Python's `MachineChanges`.
 */
export class MachineChanges {
  readonly root: string
  lease: UpperLease | null = null
  private epoch = 0

  /**
   * @param prefix the mount's prefix, ending in `/`.
   * @param mode the mount's mode, the most a machine may change under it.
   */
  constructor(
    prefix: string,
    readonly mode: MountMode,
  ) {
    this.root = prefix.replace(/\/+$/, '') || '/'
  }

  /**
   * Bind `machine`'s layer under a new epoch, so a request from an earlier
   * serve is refused: the epoch and the paths already covered.
   *
   * @throws EBUSY while another machine holds changes here.
   */
  bind(machine: string, incarnation: string, nonempty: boolean): [number, string[]] {
    let lease = this.lease
    if (lease !== null && lease.machine !== machine && lease.covered.size > 0) {
      throw Object.assign(new Error(`${this.root}: changed on machine '${lease.machine}'`), {
        code: 'EBUSY',
      })
    }
    this.epoch += 1
    if (lease?.machine !== machine || lease.incarnation !== incarnation) {
      lease = { machine, incarnation, epoch: this.epoch, covered: new Set() }
      if (nonempty) lease.covered.add(this.root)
      this.lease = lease
    }
    lease.epoch = this.epoch
    return [lease.epoch, [...lease.covered].sort(compareCodePoints)]
  }

  /**
   * Record `paths` as changed on `machine`.
   *
   * @throws ESTALE unless the machine holds the lease at that epoch, EINVAL
   *   for a path outside the mount.
   */
  dirty(machine: string, epoch: number, paths: readonly string[]): string[] {
    const lease = this.lease
    if (lease?.machine !== machine || lease.epoch !== epoch)
      throw Object.assign(new Error(`${machine}: the layer was bound again`), { code: 'ESTALE' })
    for (const path of paths) {
      const inside = path === this.root || this.root === '/' || path.startsWith(this.root + '/')
      if (!path.startsWith('/') || !inside)
        throw Object.assign(new Error(`${path}: not under the mount`), { code: 'EINVAL' })
    }
    for (const path of paths) lease.covered.add(path)
    return [...paths]
  }

  /** The machine whose changes `path` overlaps, if any. */
  holder(path: string): string | null {
    const lease = this.lease
    if (lease === null) return null
    for (const marker of lease.covered) if (overlaps(path, marker)) return lease.machine
    return null
  }

  /**
   * Refuse a call at `path` that a machine's changes overlap, unless that
   * machine's own client is reading the store.
   *
   * @throws DirtyOnMachineError a machine changed it, or something under or above it.
   */
  check(path: string): void {
    const machine = this.holder(path)
    if (machine !== null && machine !== lowerReader()) throw new DirtyOnMachineError(path, machine)
  }
}
