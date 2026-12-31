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

import {
  PathSpec,
  type FileType,
  type CopyStrategy,
  type FileStat,
  type NativeCopy,
  type StatFn,
} from '../../../../types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { SPECIAL_FILE_NOUNS } from './constants.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { type CpFlags, isPrimitiveCopy } from './types.ts'
import { isFsError, fsStrerror } from '../../../../errors/fs.ts'
import { getLogger } from '../../../../utils/log.ts'
import { spelledFrom } from '../../utils/paths.ts'
import { isDirectory } from '../../utils/copy.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

const logger = getLogger('mirage.commands.builtin.generic.cp.messages')

/**
 * The refusal of -s with a relative source, which it can only link from the
 * working directory. Mirrors Python's `relative_link_error`.
 */
export function relativeLinkError(src: PathSpec, target: PathSpec): string | null {
  if (src.rawPath.startsWith('/')) return null
  const cut = target.rawPath.lastIndexOf('/')
  const folder = cut === -1 ? '' : target.rawPath.slice(0, cut)
  if (folder === '' || folder === '.') return null
  return `cp: ${target.rawPath}: can make relative symbolic links only in current directory`
}

// The collected messages as stderr: one per line, except that a question
// leaves the cursor after it, as a terminal prompt does. Mirrors Python's
// stderr_of.
export function stderrOf(errors: readonly string[]): Uint8Array | null {
  if (errors.length === 0) return null
  return encodeText(errors.map((line) => (line.endsWith('? ') ? line : `${line}\n`)).join(''))
}

// GNU's line for a special file that a recursive copy cannot make, null for a
// kind copied as bytes. Under -R GNU recreates a FIFO or a device instead of
// reading it. No mount can store one, so the create fails as mknod would,
// with ENOTSUP, and the source is never read: a live pipe keeps its bytes.
// Mirrors Python's `special_file_error`.
export function specialFileError(
  cmdName: string,
  kind: FileType | null,
  dst: PathSpec,
): string | null {
  const noun = kind === null ? undefined : SPECIAL_FILE_NOUNS.get(kind)
  if (noun === undefined) return null
  return `${cmdName}: cannot create ${noun} '${dst.rawPath}': ${posixPhrase('ENOTSUP')}`
}

// GNU dir/non-dir overwrite mismatch line, or null when compatible.
export function overwriteTypeError(
  cmdName: string,
  src: PathSpec,
  srcIsDir: boolean,
  target: PathSpec,
  targetExists: boolean,
  targetIsDir: boolean,
): string | null {
  if (!targetExists || srcIsDir === targetIsDir) return null
  return typeMismatchError(cmdName, src, target, srcIsDir)
}

// GNU's line for a directory and a non-directory meeting at one name.
export function typeMismatchError(
  cmdName: string,
  src: PathSpec,
  target: PathSpec,
  srcIsDir: boolean,
): string {
  if (srcIsDir) {
    return `${cmdName}: cannot overwrite non-directory '${target.rawPath}' with directory '${src.rawPath}'`
  }
  return `${cmdName}: cannot overwrite directory '${target.rawPath}' with non-directory '${src.rawPath}'`
}

// GNU's line for a source that is its own destination.
export function sameFileError(cmdName: string, src: PathSpec, target: PathSpec): string {
  return `${cmdName}: '${src.rawPath}' and '${target.rawPath}' are the same file`
}

// GNU's line for a destination this line already wrote.
export function justCreatedError(cmdName: string, src: PathSpec, target: PathSpec): string {
  return `${cmdName}: will not overwrite just-created '${target.rawPath}' with '${src.rawPath}'`
}

// GNU's line for a directory copied below itself, printed though everything
// but the new copy went across.
export function intoItselfError(src: PathSpec, target: PathSpec): string {
  return `cp: cannot copy a directory, '${src.rawPath}', into itself, '${target.rawPath}'`
}

/** What --debug says of one file it copied, pinned on the reference image's
 * files: nothing for a copy that moved no bytes, `unsupported` for bytes read
 * and written here, as across filesystems, and `yes` or, for an empty file,
 * `unknown` for a copy the backend made. A --sparse or --reflink word other
 * than `auto` says how the copy was to be made instead, and --reflink=always
 * that nothing is known of a clone that was refused. */
export async function debugLine(
  flags: CpFlags,
  copier: CopyStrategy,
  stat: (path: PathSpec) => Promise<FileStat>,
  src: PathSpec,
): Promise<string[]> {
  if (!flags.debug || flags.attributesOnly || flags.link !== null) return []
  if (flags.reflink === 'always') {
    return ['copy offload: unknown, reflink: unsupported, sparse detection: unknown']
  }
  if (flags.sparse === 'always') {
    const cloned = flags.reflink === 'never' ? 'no' : 'unsupported'
    return [`copy offload: avoided, reflink: ${cloned}, sparse detection: zeros`]
  }
  if (flags.sparse === 'never' || flags.reflink === 'never') {
    return ['copy offload: avoided, reflink: no, sparse detection: no']
  }
  let offload = 'unsupported'
  if (!isPrimitiveCopy(copier)) {
    offload = 'yes'
    try {
      if ((await stat(src)).size === 0) offload = 'unknown'
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.(`cp: no size for ${src.virtual}: ${String(err)}`)
    }
  }
  return [`copy offload: ${offload}, reflink: unsupported, sparse detection: no`]
}

// The verbose line for one copied entry, with GNU's backup note. GNU prints
// it before the create, so a create that fails still shows it; mv words a
// copy across mounts `copied`. Mirrors Python's transfer_line.
export function transferLine(
  src: PathSpec,
  target: PathSpec,
  backup: PathSpec | null,
  cmdName = 'cp',
): string {
  let line = `'${src.rawPath}' -> '${target.rawPath}'`
  if (backup !== null) line += ` (backup: '${backup.rawPath}')`
  return cmdName === 'mv' ? `copied ${line}` : line
}

// GNU -v lines for a tree about to be copied natively, parents first. GNU
// `cp -rv` reports every file and every directory it creates, including the
// source root itself; a directory already at the destination is merged into
// without a line. Read before the copy, so the destination still shows which
// directories exist. Deliberate divergence: GNU's sibling order follows
// readdir, which no backend can reproduce, so entries are sorted
// lexicographically instead. That keeps every parent ahead of its children
// (GNU's only load-bearing ordering guarantee) and is stable across backends.
export async function treeLines(
  strategy: NativeCopy,
  stat: StatFn,
  src: PathSpec,
  target: PathSpec,
  srcBase: string,
  dstBase: string,
  flags: CpFlags,
): Promise<string[]> {
  const dirs = new Set([srcBase, ...(await strategy.find(src, { type: 'd' }))])
  const files = await strategy.find(src, { type: 'f' })
  const unique = [...new Set([...dirs, ...files])].sort(compareCodePoints)
  const lines: string[] = []
  for (const entryMount of unique) {
    const entry = spelledFrom(PathSpec.fromStrPath(entryMount), src)
    const entryDst = spelledFrom(
      PathSpec.fromStrPath(dstBase + entryMount.slice(srcBase.length)),
      target,
    )
    if (dirs.has(entryMount) && (await isDirectory(stat, entryDst))) continue
    lines.push(`'${entry.rawPath}' -> '${entryDst.rawPath}'`)
    if (!dirs.has(entryMount)) lines.push(...(await debugLine(flags, strategy, stat, entry)))
  }
  return lines
}

// cp's line for a file --reflink=always could not clone. Mirrors Python's
// clone_failed.
export function cloneFailed(src: PathSpec, dst: PathSpec, why: 'EXDEV' | 'ENOTSUP'): string {
  return `cp: failed to clone '${dst.rawPath}' from '${src.rawPath}': ${posixPhrase(why)}`
}

/**
 * GNU's line for a file copy that failed: the source's open when the error
 * names the source, else the destination's create. Mirrors Python's
 * copy_failed.
 */
export function copyFailed(cmdName: string, src: PathSpec, dst: PathSpec, err: unknown): string {
  if ((err as { virtualPath?: unknown }).virtualPath === src.virtual) {
    return `${cmdName}: cannot open '${src.rawPath}' for reading: ${String(fsStrerror(err))}`
  }
  return `${cmdName}: cannot create regular file '${dst.rawPath}': ${String(fsStrerror(err))}`
}
