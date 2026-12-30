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

import type { ByteSource } from '../../../../io/types.ts'
import type { FsCondition } from '../../../../errors/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import type {
  CopyStrategy,
  FileStat,
  NativeMove,
  PathSpec,
  ReaddirFn,
  StatFn,
} from '../../../../types.ts'
import type { Keeper } from './attributes.ts'
import type { CpFlags, TransferLinks, TransferPolicy } from './types.ts'
import type { SourceTrees } from './walk.ts'

/** What one cp line copies its sources with, and what it has said. */
export interface CpRun {
  flags: CpFlags
  /** The copy capability of the mount. */
  strategy: CopyStrategy
  stat: StatFn
  /** Stats a destination through a link at its name. */
  following: StatFn
  /** Lists a folder for its backup versions. */
  readdir: ReaddirFn | undefined
  /** A path's backend storage key. */
  keyOf: (path: PathSpec) => string
  /** What a file standing at a target meets. */
  policy: TransferPolicy
  /** The walks of the sources. */
  trees: SourceTrees
  /** The destination operand. */
  dst: PathSpec
  /** Whether it exists, whether it is a directory, and what refused its
   * stat. */
  dstKind: { exists: boolean; isDir: boolean; condition: FsCondition | null }
  /** The directory a typed --parents prefix resolves against. */
  cwd: string
  /** What a source naming standard input has open. */
  stdin: ByteSource | null
  /** The link standing at a target's name. */
  linkAt: ((path: PathSpec) => FileStat | null) | undefined
  /** The namespace's links; undefined outside a workspace. */
  copies: TransferLinks | undefined
  /** The command's dispatcher; undefined outside a workspace. */
  dispatch: DispatchFn | undefined
  /** The mount a path lives on. */
  deviceOf: ((path: string) => string) | null
  /** Gives a copy its source's attributes. */
  keeper: Keeper | null
  /** Renames a target aside for its backup where the copy itself moves no
   * bytes. */
  aside: NativeMove | null
  /** --remove-destination's removal. */
  unlink: ((path: PathSpec) => Promise<void>) | null
  /** -f's removal of a target that would not open. */
  removeRefused: ((path: PathSpec) => Promise<void>) | null
  /** Refuses a file whose -l link cannot be made. */
  refuseLink: ((src: PathSpec, target: PathSpec) => Promise<boolean>) | null
  /** Refuses a file --reflink=always wants cloned. */
  clone: ((src: PathSpec, target: PathSpec) => Promise<void>) | null
  /** Told the files a copy is about to read. */
  reads: ((files: readonly PathSpec[]) => void) | undefined
  /** Whether a link standing at a target makes way for the copy: a backup
   * moves it aside, --remove-destination removes it. */
  freesNames: boolean
  /** Whether a fresh directory may be copied in one backend call, which no
   * per-entry rule allows. */
  wholeTrees: boolean
  /** Whether a file this line made is refused as the target of a later
   * source. */
  guardsCreated: boolean
  /** The lines of stderr. */
  errors: string[]
  /** How many of `errors` do not fail the line. */
  warned: number
  /** The lines of stdout. */
  lines: string[]
  /** `lines` where -v says what was copied; undefined without it. */
  announced: string[] | undefined
  /** Where each source went first, by storage key. */
  firstCopy: Map<string, PathSpec>
  /** The same for a link, by name. */
  firstLink: Map<string, PathSpec>
  /** The storage keys of the files this line made. */
  created: Set<string>
}
