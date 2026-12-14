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

import { rowJson } from '../../cache/index/config.ts'
import { checkMemory } from '../../io/memory.ts'
import type { FileEntry, FileStat, PathSpec } from '../../types.ts'
import { byteLength } from '../../utils/sanitize.ts'

/** Retained candidate payload across all scopes of one command. */
export class SearchBudget {
  private held = 0

  /** Charge the path, index wire row and any retained bytes. */
  retain(entry: FileEntry): void {
    this.held += byteLength(entry.path.virtual) + byteLength(entry.path.vfsPath)
    if (entry.stat !== undefined) this.held += byteLength(rowJson(entry.stat))
    this.held += entry.content?.byteLength ?? 0
    checkMemory(this.held)
  }
}

/** Candidate paths with on-demand access to admitted search hits. */
export class SearchBatch {
  constructor(
    readonly paths: ReadonlySet<string>,
    readonly candidatesCurrent: (path: PathSpec) => boolean,
    readonly read: (path: PathSpec) => Promise<Uint8Array | null>,
    readonly stat: (path: PathSpec) => Promise<FileStat | null>,
    private readonly canPrune: () => boolean,
  ) {}

  /** Whether the search can still replace listing this scope. */
  get coversTree(): boolean {
    return this.canPrune()
  }
}
