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

import { PathSpec, type FileStat, MountMode, FileType } from '../../types.ts'
import type { SessionAccess } from '../../view/types.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { erofs, isEnoent, enoent, eexist, enotdir } from '../../errors/fs.ts'
import { effectivePathMode } from '../../context/session_context.ts'
import { parent } from '../../utils/path.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.dispatcher.mkdir')

/**
 * Answer a mkdir on a read-only region the way the filesystem would. A
 * read-only filesystem refuses only a create it would really make, so the
 * answer is whatever the create runs into first, walking the components from
 * the mount root: a missing one is refused with EROFS, a file in the chain is
 * ENOTDIR, an existing leaf is EEXIST, and `mkdir -p` of a directory that is
 * already there succeeds. The blamed path is the first component that would
 * have been made, as GNU's `mkdir -p` names it (`'/ro/n'` for `/ro/n/m`).
 * Pinned against GNU coreutils 9.7 on a read-only tmpfs. Mirrors Python's
 * `mkdir_on_read_only`.
 */
export async function mkdirOnReadOnly(
  stat: (path: PathSpec) => Promise<FileStat>,
  prefix: string,
  mode: MountMode,
  path: PathSpec,
  parents: boolean,
  access?: SessionAccess,
): Promise<void> {
  const base = rstripSlash(prefix)
  const leaf = rstripSlash(path.virtual) || '/'
  if (leaf !== base && !leaf.startsWith(base + '/')) {
    throw erofs(path.virtual, `mount ${prefix} is read-only`)
  }
  const parts = leaf
    .slice(base.length)
    .split('/')
    .filter((part) => part !== '')
  const chain = parts.map((_, index) =>
    PathSpec.fromStrPath(`${base}/${parts.slice(0, index + 1).join('/')}`),
  )
  for (const [index, component] of chain.entries()) {
    let row: FileStat
    try {
      row = await stat(component)
    } catch (err) {
      if (!isEnoent(err)) throw err
      if (!parents && index < chain.length - 1) throw enoent(path.virtual)
      const blame =
        chain
          .slice(index)
          .find(
            (spec) => effectivePathMode(spec.virtual, prefix, mode, access) === MountMode.READ,
          ) ?? path
      throw erofs(blame.virtual, `mount ${prefix} is read-only`)
    }
    if (row.type !== FileType.DIRECTORY) {
      if (index === chain.length - 1) throw eexist(path.virtual)
      throw enotdir(parents ? component.virtual : path.virtual)
    }
  }
  if (!parents) throw eexist(path.virtual)
}

/**
 * The directories above `path` a `mkdir -p` makes, outermost first: each
 * missing name between the path and the nearest one that exists on its
 * mount. Asked before the create, since after it a directory it made and
 * one that was there look alike. A name that answers anything but ENOENT
 * (a file in the chain) ends the walk, and the create names it. Mirrors
 * Python's `made_above`.
 */
export async function madeAbove(
  stat: (path: PathSpec) => Promise<FileStat>,
  prefix: string,
  path: PathSpec,
): Promise<PathSpec[]> {
  const base = rstripSlash(prefix)
  const made: PathSpec[] = []
  let node = parent(rstripSlash(path.virtual))
  while (node.startsWith(base + '/')) {
    const spec = PathSpec.fromStrPath(node)
    try {
      await stat(spec)
    } catch (err) {
      if (isEnoent(err)) {
        made.push(spec)
        node = parent(node)
        continue
      }
      logger.debug?.(`mkdir -p walk stops at ${node}: ${String(err)}`)
    }
    break
  }
  return made.reverse()
}
