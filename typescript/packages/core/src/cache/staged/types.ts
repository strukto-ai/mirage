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
}
