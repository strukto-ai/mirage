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

import type { MountSyncMode } from './types.ts'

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
