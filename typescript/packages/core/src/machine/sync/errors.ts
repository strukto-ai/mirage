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

import type { GuestFailure, MountSyncMode } from './types.ts'

export class SyncModeNotImplementedError extends Error {
  readonly code = 'sync_mode_not_implemented'

  constructor(
    readonly mode: MountSyncMode,
    readonly prefix: string,
  ) {
    super(`sync mode '${mode}' is not implemented for mount '${prefix}'`)
    this.name = 'SyncModeNotImplementedError'
  }
}

/**
 * A host call reaches a path a machine changed under a `sync: never` mount:
 * the machine holds the only current copy, so the store's would be stale and
 * a host write would be lost behind the machine's. EBUSY at that path.
 * Mirrors Python's `DirtyOnMachineError`.
 */
export class DirtyOnMachineError extends Error {
  readonly code = 'EBUSY'
  readonly virtualPath: string

  constructor(
    path: string,
    readonly machine: string,
  ) {
    super(`${path}: changed on machine '${machine}', which keeps it (sync: never)`)
    this.name = 'DirtyOnMachineError'
    this.virtualPath = path
  }
}

/** The control channel dropped before a reply came; a repeat may succeed. */
export class GuestChannelLost extends Error {
  override readonly name = 'GuestChannelLost'
  /**
   * The guest's exit status when it ran but answered no reply line, as a
   * binary without `sync` does; undefined when the control line failed.
   */
  readonly status: number | undefined

  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options)
    this.status = options?.status
  }
}

/** The guest answered with something that is not its protocol. */
export class GuestProtocolError extends Error {
  override readonly name = 'GuestProtocolError'
}

/** The guest refused an operation; `detail` is its typed refusal. */
export class GuestHelperError extends Error {
  override readonly name = 'GuestHelperError'

  constructor(readonly detail: GuestFailure) {
    super(`${detail.code}: ${detail.message}`)
  }

  get code(): string {
    return this.detail.code
  }
}
