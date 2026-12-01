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

import type { PathSpec, Visibility } from '../../types.ts'
import type { Measured } from '../types.ts'

/**
 * One file a unit holds: what it lands with once the unit ends, and the
 * version its write was based on.
 *
 * A file the unit only appended to holds just the bytes it added, which
 * land as an append: what the store has by then stays in front of them, as
 * two appends to one file both keep their lines. Any other write holds the
 * whole content. `base` is the version the session had seen of it when the
 * unit first held it: ABSENT where it saw no file, null where it never
 * looked or only appended, so the landing is checked against nothing.
 * Mirrors Python's `StagedFile`.
 */
export interface StagedFile {
  readonly path: PathSpec
  readonly prefix: string
  readonly data: Uint8Array
  readonly base: Measured | null
  readonly vis: Visibility | null
  readonly appended: boolean
  /** The mount that held it, which must still serve its prefix for it to land; empty where none is bound. */
  readonly mountId: string
}

/**
 * One file of a landing the workspace records until every file of it is
 * written, so a restart after a crash can finish it. `before` is the
 * version the store held when the landing began: ABSENT for no file, null
 * for a store that keeps none, so a restart cannot tell whether it landed.
 * `location` is where its mount keeps its bytes (`storageLocation`), which
 * the mount at its prefix must still name for a restart to write it; empty for
 * a backend that names none, which a restart never writes. `kept` is the cache key its bytes are kept under, null
 * when they are not kept: the cache does not outlive the process, or `before`
 * is null. Mirrors Python's `LandedFile`.
 */
export interface LandedFile {
  readonly path: string
  readonly prefix: string
  readonly before: Measured | null
  readonly appended: boolean
  readonly location: string
  readonly kept: string | null
}

/**
 * A landing under way: the files of one unit that passed its check and are
 * being written. Mirrors Python's `StagedLanding`.
 */
export interface StagedLanding {
  readonly unit: string
  readonly files: readonly LandedFile[]
}

/**
 * Where the workspace records the landings under way, so a restart after a
 * crash finds the ones it cut off. `keepsLandings` is whether a record
 * outlives the process, so one is worth writing. Mirrors Python's
 * `LandingMemory`.
 */
export interface LandingMemory {
  readonly keepsLandings: boolean
  beginLanding(landing: StagedLanding): Promise<void>
  endLanding(unit: string): Promise<void>
}
