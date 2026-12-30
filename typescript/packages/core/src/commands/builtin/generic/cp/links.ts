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

import type { DispatchFn } from '../../../../runtime/types.ts'
import { PathSpec, type FileStat, type NativeMove } from '../../../../types.ts'
import { isMissingPath, isEnotdir, isFsError } from '../../../../errors/fs.ts'
import type { TransferLinks } from './types.ts'
import { nameLocation } from '../../utils/links.ts'
import { stripSlash } from '../../../../utils/slash.ts'
import { sameFileError, transferLine } from './messages.ts'

// Unlink one path through the dispatcher, a link itself.
export async function unlinked(dispatch: DispatchFn, path: PathSpec): Promise<void> {
  await dispatch('unlink', path)
}

// Rename one path through the dispatcher, a link itself.
export async function renamed(dispatch: DispatchFn, src: PathSpec, dst: PathSpec): Promise<void> {
  await dispatch('rename', src, [dst])
}

// What stands at a path, asked through the dispatcher; null where nothing does,
// which is where a new link goes. Mirrors Python's entry_at.
export async function entryAt(dispatch: DispatchFn, spec: PathSpec): Promise<FileStat | null> {
  try {
    const [there] = await dispatch('stat', spec)
    return there !== null && typeof there === 'object' && 'type' in there
      ? (there as FileStat)
      : null
  } catch (err) {
    if (isMissingPath(err) || isEnotdir(err) || (err as { code?: string }).code === 'ELOOP')
      return null
    throw err
  }
}

/** Stat the entry itself for overwrite and backup decisions. */
export async function linkStat(copies: TransferLinks, path: PathSpec): Promise<FileStat> {
  return copies.links.statAt(path.virtual) ?? (await copies.relayStat(path))
}

export async function renameLink(
  copies: TransferLinks,
  src: PathSpec,
  target: PathSpec,
): Promise<void> {
  await copies.dispatch('rename', src, [target])
}

/**
 * The destination as the link standing at its name, null where none does. The
 * router follows a destination to what its link leads to, which is what a plain
 * copy writes, through the link. GNU's backup renames the destination itself, a
 * link included, and the copy then lands at the name, so a backup is made of
 * this and the copy goes here: through the mount's own copy, which keeps the
 * source's mode, or through the dispatcher where the name sits on another mount
 * (`owns`). Mirrors Python's link_name.
 */
export function linkName(copies: TransferLinks, target: PathSpec): PathSpec | null {
  const where = nameLocation(copies.links, target, copies.cwd)
  if (where === null || copies.links.statAt(where) === null) return null
  if (where === target.virtual) return target
  return new PathSpec({
    virtual: where,
    directory: where.slice(0, where.lastIndexOf('/') + 1) || '/',
    vfsPath: stripSlash(where),
    rawPath: target.rawPath,
  })
}

/**
 * What backs up a link standing at a tree entry's destination: a rename of the
 * link itself, as GNU's backup moves the name aside (coreutils 9.7); null
 * where no link stands there. Mirrors Python's `link_mover`.
 */
export function linkMover(copies: TransferLinks | undefined, path: PathSpec): NativeMove | null {
  if (copies?.links.statAt(path.virtual) == null) return null
  return { rename: (a: PathSpec, b: PathSpec) => renameLink(copies, a, b) }
}

/**
 * GNU's refusal of a tree entry whose destination holds a link the copy would
 * write through: one leading back to the entry is the same file, and one
 * leading nowhere is not written through, -v naming the copy first; null where
 * the copy goes ahead (coreutils 9.7). A copy that meets the name rather than
 * writing through it, a -l link, a backup or --remove-destination, deals with
 * the link itself and is never refused here. Mirrors Python's
 * `link_in_the_way`.
 */
export async function linkInTheWay(
  copies: TransferLinks | undefined,
  entry: PathSpec,
  entryDst: PathSpec,
  meetsName: boolean,
  lines: string[] | undefined,
): Promise<string | null> {
  if (meetsName || copies?.links.statAt(entryDst.virtual) == null) return null
  if (copies.links.resolve(entryDst.virtual) === copies.links.resolve(entry.virtual)) {
    return sameFileError('cp', entry, entryDst)
  }
  try {
    if ((await copies.links.targetStat(entryDst.virtual)) !== null) return null
  } catch (err) {
    // A target it may not stat leads somewhere: the copy's own gates meet the
    // refusal and name it.
    if (!isFsError(err)) throw err
    return null
  }
  lines?.push(transferLine(entry, entryDst, null))
  return `cp: not writing through dangling symlink '${entryDst.rawPath}'`
}
