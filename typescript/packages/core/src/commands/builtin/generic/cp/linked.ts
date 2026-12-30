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
import { type StatFn, PathSpec, type ReaddirFn, FileType } from '../../../../types.ts'
import type { CpFlags, TransferPolicy, TransferLinks } from './types.ts'
import { relativeLinkError, transferLine } from './messages.ts'
import { isDirectory, pathExists } from '../../utils/copy.ts'
import { linkName, renamed, unlinked } from './links.ts'
import { overwriteGate, ontoDirectory, removedFirst, backupDisplaces } from './overwrite.ts'
import { makeBackup } from './tree.ts'
import { isFsError, fsStrerror, isAborting, strerrorOf } from '../../../../errors/fs.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { spelledFrom, entryKind } from '../../utils/paths.ts'
import { within } from './walk.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { respelled } from '../../../../utils/key_prefix.ts'
import { sourceKind } from './operands.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import type { FsCondition } from '../../../../errors/types.ts'

/**
 * -s: link a source rather than copy it, the link reading the source as
 * typed. The link goes at the destination's own name, a link standing there
 * included, once the overwrite gates, a backup and --remove-destination have
 * run; a file still at the name stays, with `File exists`, unless -f replaces
 * it. -v names the link before it is made, so a refused one is named too, and
 * a relative source is refused only into a directory that exists: into a
 * missing one the link itself fails (coreutils 9.7). Mirrors Python's
 * `symlinked`.
 */
export async function symlinked(
  dispatch: DispatchFn,
  stat: StatFn,
  src: PathSpec,
  target: PathSpec,
  flags: CpFlags,
  policy: TransferPolicy,
  copies: TransferLinks | undefined,
  errors: string[],
  lines: string[] | undefined,
): Promise<void> {
  const refusal = relativeLinkError(src, target)
  if (refusal !== null && (await isDirectory(stat, PathSpec.fromStrPath(target.directory)))) {
    lines?.push(transferLine(src, target, null))
    errors.push(refusal)
    return
  }
  const name = (copies === undefined ? null : linkName(copies, target)) ?? target
  if (!(await overwriteGate(policy, stat, src, name, errors))) return
  if (await isDirectory(stat, name)) {
    errors.push(ontoDirectory('cp', src, name, flags.backup))
    return
  }
  const { backup, ok } = await makeBackup(
    policy,
    { rename: (a: PathSpec, b: PathSpec) => renamed(dispatch, a, b) },
    stat,
    undefined,
    name,
    errors,
    copies,
    src,
  )
  if (!ok) return
  if (
    flags.removeDestination &&
    !(await removedFirst((path) => unlinked(dispatch, path), stat, name, errors, lines))
  ) {
    return
  }
  lines?.push(transferLine(src, target, backup))
  try {
    if (await pathExists(stat, name)) {
      if (!flags.force) throw Object.assign(new Error('File exists'), { code: 'EEXIST' })
      await dispatch('unlink', name)
    }
    await dispatch('symlink', name, [], { target: src.rawPath })
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(
      `cp: cannot create symbolic link '${target.rawPath}' to '${src.rawPath}': ${String(fsStrerror(err))}`,
    )
  }
}

/**
 * -s -r: make a source tree's directories and link each file in it, each entry
 * spelled under the source as typed, so a relative source is refused file by
 * file, as a single file is. A destination inside the source is left out of
 * the walk. Mirrors Python's `symlinked_tree`.
 */
export async function symlinkedTree(
  dispatch: DispatchFn,
  stat: StatFn,
  readdir: ReaddirFn,
  src: PathSpec,
  target: PathSpec,
  flags: CpFlags,
  policy: TransferPolicy,
  copies: TransferLinks | undefined,
  errors: string[],
  lines: string[] | undefined,
): Promise<void> {
  const stack: [PathSpec, PathSpec][] = [[src, target]]
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const [here, there] = next
    let names: string[]
    try {
      if (!(await pathExists(stat, there))) {
        await dispatch('mkdir', there)
        lines?.push(transferLine(here, there, null))
      }
      names = [...(await readdir(here))].sort(compareCodePoints)
    } catch (err) {
      if (!isFsError(err)) throw err
      errors.push(`cp: cannot create directory '${there.rawPath}': ${String(fsStrerror(err))}`)
      continue
    }
    for (const name of [...names].reverse()) {
      const entry = spelledFrom(PathSpec.fromStrPath(name), here)
      if (within(entry.virtual, target.virtual)) continue
      const leaf = rstripSlash(name).split('/').at(-1) ?? ''
      const landing = respelled(
        PathSpec.fromStrPath(`${rstripSlash(there.virtual)}/${leaf}`),
        `${rstripSlash(there.rawPath)}/${leaf}`,
      )
      let source
      try {
        source = await sourceKind(stat, entry)
      } catch (err) {
        if (isAborting(err)) throw err
        errors.push(`cp: cannot stat '${entry.rawPath}': ${strerrorOf(err)}`)
        continue
      }
      if (source.condition !== null && source.condition !== 'ENOENT') {
        errors.push(`cp: cannot stat '${entry.rawPath}': ${posixPhrase(source.condition)}`)
        continue
      }
      if (source.kind === FileType.DIRECTORY) stack.push([entry, landing])
      else await symlinked(dispatch, stat, entry, landing, flags, policy, copies, errors, lines)
    }
  }
}

/**
 * Refuse a -l copy that link(2) would refuse; false for one that goes ahead.
 *
 * A link that would leave its source's mount is EXDEV. GNU's order, pinned on
 * coreutils 9.7 over a tmpfs: -n and --update have skipped already,
 * --remove-destination removes the name first, an occupied name is `File
 * exists` unless -f, -i or -b got past it (none of them touches it), and -v
 * names the copy before the refusal.
 *
 * On one mount a taken name, a link standing there included, is `File
 * exists`, unless -i, -b or --remove-destination deal with it, or -f, which
 * removes it first, a link itself rather than what it leads to (coreutils
 * 9.7). Mirage keeps no hard links, so a name an earlier -l copy made is
 * taken too, where GNU finds the source's own inode there and says nothing.
 * Mirrors Python's `hard_link_refused`.
 */
export async function hardLinkRefused(
  flags: CpFlags,
  deviceOf: ((path: string) => string) | null,
  stat: StatFn,
  unlink: ((path: PathSpec) => Promise<void>) | null,
  free: ((path: PathSpec) => Promise<void>) | null,
  errors: string[],
  lines: string[] | undefined,
  src: PathSpec,
  dst: PathSpec,
): Promise<boolean> {
  if (flags.link !== 'hard') return false
  if (deviceOf === null || deviceOf(src.virtual) === deviceOf(dst.virtual)) {
    if (
      unlink !== null ||
      flags.interactive ||
      backupDisplaces(flags.backup) ||
      !(await pathExists(stat, dst))
    ) {
      return false
    }
    if (flags.force && free !== null)
      return !(await removedFirst(free, stat, dst, errors, undefined))
    lines?.push(transferLine(src, dst, null))
    errors.push(
      `cp: cannot create hard link '${dst.rawPath}' to '${src.rawPath}': ${posixPhrase('EEXIST')}`,
    )
    return true
  }
  let why: FsCondition = 'EXDEV'
  if (unlink !== null) {
    if (!(await removedFirst(unlink, stat, dst, errors, lines))) return true
  } else if (
    !(flags.force || flags.interactive || backupDisplaces(flags.backup)) &&
    (await entryKind(stat, dst)).exists
  ) {
    why = 'EEXIST'
  }
  lines?.push(transferLine(src, dst, null))
  errors.push(
    `cp: cannot create hard link '${dst.rawPath}' to '${src.rawPath}': ${posixPhrase(why)}`,
  )
  return true
}
