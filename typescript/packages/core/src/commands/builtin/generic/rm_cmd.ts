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

import { IOResult } from '../../../io/types.ts'
import { FileType, type FileStat, type PathSpec } from '../../../types.ts'
import { isEnoent, isFsError } from '../../../errors/fs.ts'
import type { CommandFnResult } from '../../config.ts'
import { missingOperandError } from '../../spec/usage.ts'
import { descendantPath } from '../utils/paths.ts'
import { parent } from '../../../utils/path.ts'
import type { MountView } from '../../../view/types.ts'
import { rstripSlash } from '../../../utils/slash.ts'

// rm's answer to a line with no operand, in GNU's words: nothing at all under
// -f, and a missing-operand usage error otherwise (coreutils 9.7). Mirrors
// Python's rm_without_operands.
export function rmWithoutOperands(force: boolean): CommandFnResult {
  if (force) return [null, new IOResult()]
  throw missingOperandError('rm', null)
}

/**
 * Remove a directory tree entry by entry, as GNU `rm -r` does.
 *
 * For a tree whose one-call removal the dispatcher declined, so each removal
 * is judged on its own. An entry that cannot be removed, or a directory that
 * cannot be opened, is a failure, and the directories above it stay without a
 * line of their own, since they are not empty (coreutils 9.7). The links a
 * directory holds go with it; a hidden one is left to the directory's own
 * removal, which takes what the session cannot see. A mount below is never
 * entered, as GNU's `--one-file-system` does, and the directories holding one
 * stay. Under `-f` an entry gone before its removal is no failure. Mirrors
 * Python's `remove_tree`.
 */
export async function removeTree(
  root: PathSpec,
  ops: {
    readdir: (path: PathSpec) => Promise<string[]>
    stat: (path: PathSpec) => Promise<FileStat>
    unlink: (path: PathSpec) => Promise<void>
    rmdir: (path: PathSpec) => Promise<void>
    mounts: MountView | undefined
    force: boolean
  },
): Promise<{ removed: { path: string; isDir: boolean }[]; failures: [PathSpec, unknown][] }> {
  const roots = new Set(ops.mounts?.descendants(root.virtual) ?? [])
  const mountParents = new Set<string>(roots.size > 0 ? ['/'] : [])
  for (const mount of roots) {
    let directory = parent(mount)
    while (!mountParents.has(directory)) {
      mountParents.add(directory)
      directory = parent(directory)
    }
  }
  const removed: { path: string; isDir: boolean }[] = []
  const failures: [PathSpec, unknown][] = []
  const remove = async (path: PathSpec, isDir: boolean): Promise<boolean> => {
    let names: string[]
    try {
      if (!isDir) {
        await ops.unlink(path)
        removed.push({ path: path.virtual, isDir: false })
        return true
      }
      names = await ops.readdir(path)
    } catch (err) {
      if (!isFsError(err)) throw err
      if (ops.force && isEnoent(err)) return true
      failures.push([path, err])
      return false
    }
    let cleared = true
    for (const name of names) {
      const child = descendantPath(root, rstripSlash(name))
      if (roots.has(child.virtual)) continue
      let info: FileStat
      try {
        info = await ops.stat(child)
      } catch (err) {
        if (!isFsError(err)) throw err
        if ((err as { code?: string }).code === 'ENOENT') continue
        failures.push([child, err])
        cleared = false
        continue
      }
      const gone = await remove(child, info.type === FileType.DIRECTORY)
      cleared = cleared && gone
    }
    if (!cleared || mountParents.has(rstripSlash(path.virtual) || '/')) return false
    try {
      await ops.rmdir(path)
    } catch (err) {
      if (!isFsError(err)) throw err
      if (ops.force && isEnoent(err)) return true
      failures.push([path, err])
      return false
    }
    removed.push({ path: path.virtual, isDir: true })
    return true
  }
  await remove(root, true)
  return { removed, failures }
}

/**
 * The entries of a tree's listing that a failed removal still took. A
 * one-call removal that fails part-way has removed what it could, and
 * `rm -v` names each entry gone, as GNU's walk does: the entries of the
 * listing taken before it that no longer stat. One that still answers, or
 * that a directory it cannot open hides, stays. Mirrors Python's
 * `gone_entries`.
 */
export async function goneEntries(
  root: PathSpec,
  listed: readonly { path: string; isDir: boolean }[],
  stat: (path: PathSpec) => Promise<FileStat>,
): Promise<{ path: string; isDir: boolean }[]> {
  const gone: { path: string; isDir: boolean }[] = []
  for (const entry of listed) {
    try {
      await stat(descendantPath(root, entry.path))
    } catch (err) {
      if (isEnoent(err)) gone.push(entry)
      else if (!isFsError(err)) throw err
    }
  }
  return gone
}
