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

export const MOUNT_SYNC_MODES = ['lifecycle', 'command', 'never'] as const

export type MountSyncMode = (typeof MOUNT_SYNC_MODES)[number]

interface MountSyncBlock extends Partial<ScratchPolicy> {
  readonly mode: MountSyncMode
}

export type MountSyncInput = MountSyncMode | MountSyncBlock

export interface ScratchPolicy {
  readonly exclude: readonly string[]
  readonly include: readonly string[]
}

export interface MountSyncConfig extends ScratchPolicy {
  readonly mode: MountSyncMode
}
