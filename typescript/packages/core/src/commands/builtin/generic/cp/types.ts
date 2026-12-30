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

import type { PathSpec, CopyDeref, PrimitiveCopy, StatFn, CopyStrategy } from '../../../../types.ts'
import type { LinkView } from '../../../../view/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { DEFAULT_BACKUP_SUFFIX } from '../../utils/constants.ts'

/**
 * The cp flag bag, parsed once. From `preserve` on: the attributes -p, -a,
 * --preserve and --no-preserve keep, in the order typed; --parents, each
 * source landing under the destination at the name it was typed as; `link`,
 * `hard` for -l and `symbolic` for -s; --remove-destination, a file at the
 * destination removed before the copy, a link standing there replaced rather
 * than written through; --attributes-only, no bytes moving; -f, which
 * under -s replaces a file at the destination with the link; --sparse's
 * word, which only changes what --debug reports, since no mount keeps
 * holes; --reflink's word, `always` refusing every file it would copy, since
 * no mount clones one; and what the options earned before any file was
 * looked at, in the order typed.
 */
export interface CpFlags {
  recursive: boolean
  noClobber: boolean
  interactive: boolean
  verbose: boolean
  debug: boolean
  update: string | null
  backup: string | null
  suffix: string
  targetDir: PathSpec | null
  noTargetDir: boolean
  dereference: CopyDeref
  preserve: ReadonlySet<string>
  // A --no-preserve took the mode away: a new copy is made with the default
  // mode under the umask, not its source's.
  defaultMode: boolean
  parents: boolean
  link: 'hard' | 'symbolic' | null
  removeDestination: boolean
  attributesOnly: boolean
  force: boolean
  sparse: string
  reflink: string
  warnings: readonly string[]
}

/**
 * Namespace symlink facts and dispatcher primitives for cp and mv.
 * Links live above every backend, so no copy strategy lists one and a tree
 * copy has to recreate each by name. `relay` and `relayStat` are the dispatcher's
 * own transfer primitives, which copy what a followed link leads to on
 * whatever mount it lives. Mirrors Python's TransferLinks.
 */
export interface TransferLinks {
  links: LinkView
  dispatch: DispatchFn
  cwd: string
  relay: PrimitiveCopy
  relayStat: StatFn
  /** Whether the mount the copy runs on serves a path; absent where every path
   * is its own. */
  owns?: (virtual: string) => boolean
  /** What copies the bytes the relay would, under --attributes-only none;
   * absent for the relay. A backup always goes through the relay. */
  content?: PrimitiveCopy
}

// Per-entry overwrite policy shared by cp and mv: the command name for
// error prefixes, -n, the --update mode, the canonical backup control, the
// simple-backup suffix, -i's question for one target, and what renames a file
// aside on its own mount for its backup, as GNU's cp does, so the backup keeps
// its times and mode and the copy makes a new file (none copies it).
export interface TransferPolicy {
  cmdName: string
  noClobber: boolean
  update: string | null
  backup: string | null
  suffix: string
  ask?: ((target: PathSpec) => Promise<boolean>) | null
  rename?: ((src: PathSpec, dst: PathSpec) => Promise<void>) | null
}

export function isPrimitiveCopy(strategy: CopyStrategy): strategy is PrimitiveCopy {
  return 'read' in strategy
}

export function cpFlags(init: Partial<CpFlags> = {}): CpFlags {
  return {
    recursive: init.recursive ?? false,
    noClobber: init.noClobber ?? false,
    interactive: init.interactive ?? false,
    verbose: init.verbose ?? false,
    debug: init.debug ?? false,
    update: init.update ?? null,
    backup: init.backup ?? null,
    suffix: init.suffix ?? DEFAULT_BACKUP_SUFFIX,
    targetDir: init.targetDir ?? null,
    noTargetDir: init.noTargetDir ?? false,
    dereference: init.dereference ?? 'always',
    preserve: init.preserve ?? new Set(),
    defaultMode: init.defaultMode ?? false,
    parents: init.parents ?? false,
    link: init.link ?? null,
    removeDestination: init.removeDestination ?? false,
    attributesOnly: init.attributesOnly ?? false,
    force: init.force ?? false,
    sparse: init.sparse ?? 'auto',
    reflink: init.reflink ?? 'auto',
    warnings: init.warnings ?? [],
  }
}
