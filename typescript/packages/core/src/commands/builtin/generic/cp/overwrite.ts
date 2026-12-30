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
import { type PathSpec, type StatFn, FileType, type FileStat } from '../../../../types.ts'
import { pathExists, isDirectory } from '../../utils/copy.ts'
import {
  isFsError,
  fsStrerror,
  enoent,
  isAborting,
  isMissingPath,
  isEnotdir,
  strerrorOf,
} from '../../../../errors/fs.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { AsyncLineIterator } from '../../../../io/async_line_iterator.ts'
import { shellQuoteAlways } from '../../../../utils/quote.ts'
import type { TransferLinks, TransferPolicy, CpFlags } from './types.ts'
import { followedStat } from '../../../../view/namespace_view.ts'
import { getLogger } from '../../../../utils/log.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { typeMismatchError } from './messages.ts'
import { modifiedTs } from '../../../../core/generic/find.ts'

const logger = getLogger('mirage.commands.builtin.generic.cp.overwrite')

// Remove, under -f, a file the copy may not open, which -v names as cp does.
export async function forced(
  dispatch: DispatchFn,
  lines: string[] | undefined,
  path: PathSpec,
): Promise<void> {
  await dispatch('unlink', path)
  lines?.push(`removed '${path.rawPath}'`)
}

/**
 * --remove-destination: remove a file at the destination before the copy, a
 * link standing there itself rather than what it leads to; false when it
 * could not be removed. Mirrors Python's `removed_first`.
 */
export async function removedFirst(
  unlink: (path: PathSpec) => Promise<void>,
  stat: StatFn,
  dst: PathSpec,
  errors: string[],
  lines: string[] | undefined,
): Promise<boolean> {
  if (!(await pathExists(stat, dst))) return true
  try {
    await unlink(dst)
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(`cp: cannot remove '${dst.rawPath}': ${String(fsStrerror(err))}`)
    return false
  }
  lines?.push(`removed '${dst.rawPath}'`)
  return true
}

/**
 * GNU's -i: ask on stderr before replacing a target and read one line of
 * stdin as the answer. Only a line starting with `y` or `Y` is yes (rpmatch
 * in the C locale); the end of input is no. A yes is recorded in `accepted`,
 * since it is no failure. Mirrors Python's prompter.
 */
export function prompter(
  cmdName: string,
  stdin: ByteSource | null,
  errors: string[],
  accepted: string[],
): (target: PathSpec) => Promise<boolean> {
  const replies = stdin !== null ? new AsyncLineIterator(stdin) : null
  return async (target: PathSpec): Promise<boolean> => {
    errors.push(`${cmdName}: overwrite ${shellQuoteAlways(target.rawPath)}? `)
    const reply = replies !== null ? await replies.readline() : null
    const first = reply?.[0]
    if (first !== 0x79 && first !== 0x59) return false
    accepted.push(target.virtual)
    return true
  }
}

// Whether an --update mode can skip or fail an individual entry. 'all'
// copies unconditionally, so it needs no per-entry decision and must not
// cost a target probe or forfeit a whole-tree dirCopy.
export function updateGates(mode: string | null): boolean {
  return mode !== null && mode !== 'all'
}

// Whether a backup control actually moves an existing target aside. 'none'
// is a no-op control, so it needs no per-entry decision.
export function backupDisplaces(control: string | null): boolean {
  return control !== null && control !== 'none'
}

/**
 * stat(2) of a destination, over a table whose stat is lstat(2). cp opens its
 * destination the way open(2) does, through a link at the name: a link to a
 * directory is that directory, one to a file is the file it writes through, and
 * one that leads nowhere is no destination at all (cp then refuses to write
 * through it). Mirrors Python's dest_stat.
 */
export function destStat(stat: StatFn, copies: TransferLinks | undefined): StatFn {
  return async (path: PathSpec) => {
    const row = await followedStat(stat, copies?.links, path)
    if (row.type === FileType.SYMLINK) throw enoent(path)
    return row
  }
}

// Whether a directory stands where a file is about to be copied. A probe the
// backend refuses answers false, so the create that follows reports the
// refusal in its own words, as it did before the probe. Mirrors Python's
// holds_directory.
export async function holdsDirectory(stat: StatFn, path: PathSpec): Promise<boolean> {
  try {
    return await isDirectory(stat, path)
  } catch (err) {
    if (!isFsError(err)) throw err
    logger.debug?.(`cp: destination probe of ${path.virtual} failed: ${String(err)}`)
    return false
  }
}

// GNU's line for a file a directory stands in the way of, met once the
// overwrite gates let the file through (-n and -u skip it, -i asks first).
// Under a backup cp tries the create, which the directory refuses; otherwise
// it refuses the overwrite itself (coreutils 9.7). Mirrors Python's
// onto_directory.
export function ontoDirectory(
  cmdName: string,
  src: PathSpec,
  target: PathSpec,
  backup: string | null,
): string {
  if (backupDisplaces(backup)) {
    return `${cmdName}: cannot create regular file '${target.rawPath}': ${posixPhrase('EISDIR')}`
  }
  return typeMismatchError(cmdName, src, target, false)
}

// Decide whether an existing target may be replaced. -n and --update=none
// skip silently; --update=none-fail records GNU's `not replacing` error;
// --update=older replaces only when the source is strictly newer. A source
// or target with no usable mtime always replaces (freshness cannot be
// proven). A copy that writes through a link at the target's name compares
// the source with what the link leads to; one whose backup moves the link
// aside compares with the link itself (GNU cp 9.7). `copies` is given for a
// copy that writes through such a link, and left out for one that renames
// onto it or copies a link as a link.
export async function overwriteGate(
  policy: TransferPolicy,
  stat: StatFn,
  src: PathSpec,
  target: PathSpec,
  errors: string[],
  copies?: TransferLinks,
): Promise<boolean> {
  // No gating flag: skip the target probe entirely so API-backed mounts
  // pay no extra stat per entry.
  const ask = policy.ask ?? null
  if (!policy.noClobber && !updateGates(policy.update) && ask === null) return true

  const afterStatError = (path: PathSpec, err: unknown): boolean => {
    if (isAborting(err)) throw err
    if (isMissingPath(err) || isEnotdir(err)) return true
    errors.push(`${policy.cmdName}: cannot stat '${path.rawPath}': ${strerrorOf(err)}`)
    return false
  }

  let targetInfo: FileStat
  try {
    targetInfo = await stat(target)
  } catch (err) {
    return afterStatError(target, err)
  }
  if (policy.noClobber || policy.update === 'none') return false
  if (policy.update === 'none-fail') {
    errors.push(`${policy.cmdName}: not replacing '${target.rawPath}'`)
    return false
  }
  if (policy.update === 'older') {
    let srcInfo: FileStat
    try {
      srcInfo = await stat(src)
    } catch (err) {
      return afterStatError(src, err)
    }
    if (copies !== undefined && policy.backup === null) {
      try {
        targetInfo = await destStat(stat, copies)(target)
      } catch (err) {
        return afterStatError(target, err)
      }
    }
    const srcTs = modifiedTs(srcInfo.modified)
    const targetTs = modifiedTs(targetInfo.modified)
    if (srcTs !== null && targetTs !== null && srcTs <= targetTs) return false
  }
  // -i asks last, once the target survived the update checks.
  return ask !== null ? ask(target) : true
}

/**
 * GNU's verdict on a source this cp already began to copy, as the stderr line
 * and whether it is only a warning, or null to copy it. Copied again to the
 * same place, it is a warning and is skipped. A directory meeting a second
 * place would be a hard link to a directory, which cp refuses unless -L or -H
 * followed it there; a file is copied again (coreutils 9.7). A file under a
 * backup that moves the first copy aside goes on to the just-created rule.
 * Mirrors Python's repeated_source.
 */
export function repeatedSource(
  earlier: PathSpec | undefined,
  src: PathSpec,
  target: PathSpec,
  srcIsDir: boolean,
  flags: CpFlags,
  keyOf: (path: PathSpec) => string,
): [string, boolean] | null {
  if (earlier === undefined) return null
  if (keyOf(earlier) === keyOf(target)) {
    if (!srcIsDir && backupDisplaces(flags.backup)) return null
    const noun = srcIsDir ? 'directory' : 'file'
    return [`cp: warning: source ${noun} '${src.rawPath}' specified more than once`, true]
  }
  if (srcIsDir && flags.dereference === 'never') {
    return [
      `cp: will not create hard link '${target.rawPath}' to directory '${earlier.rawPath}'`,
      false,
    ]
  }
  return null
}
