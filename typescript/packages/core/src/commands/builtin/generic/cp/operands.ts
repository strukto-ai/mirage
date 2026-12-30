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

import { PathSpec, type StatFn, FileType, type FileStat } from '../../../../types.ts'
import { respelled } from '../../../../utils/key_prefix.ts'
import { resolvePath } from '../../../../utils/path.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { usageHint, extraOperandError } from '../../../spec/usage.ts'
import { UsageError } from '../../../errors.ts'
import type { FsCondition } from '../../../../errors/types.ts'
import { isEnotdir, isRefusal, isMissingPath, isDotWalkError } from '../../../../errors/fs.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { absentDestError, nearestAncestor } from '../../utils/paths.ts'

/**
 * --parents: each source lands under the destination at the name it was typed
 * as, `cp --parents a/b/f d` at `d/a/b/f`. Mirrors Python's
 * `parented_targets`.
 */
export function parentedTargets(sources: PathSpec[], dst: PathSpec): [PathSpec, PathSpec][] {
  return sources.map((src) => [
    src,
    respelled(
      PathSpec.fromStrPath(resolvePath(`${rstripSlash(dst.virtual)}/${src.rawPath}`, '/')),
      `${rstripSlash(dst.rawPath)}/${src.rawPath}`,
    ),
  ])
}

// Split operands into sources and destination, GNU arity errors. With -t
// every operand is a source and the target directory is the destination.
// -T requires exactly two operands.
export function splitOperands(
  cmdName: string,
  paths: PathSpec[],
  targetDir: PathSpec | null,
  noTargetDir: boolean,
): [PathSpec[], PathSpec] {
  const hint = usageHint(cmdName)
  const first = paths[0]
  if (first === undefined) {
    throw new UsageError(`${cmdName}: missing file operand\n${hint}`, 1)
  }
  if (targetDir !== null) return [[...paths], targetDir]
  if (paths.length === 1) {
    throw new UsageError(
      `${cmdName}: missing destination file operand after '${first.rawPath}'\n${hint}`,
      1,
    )
  }
  if (noTargetDir && paths.length > 2) {
    throw extraOperandError(cmdName, paths[2]?.rawPath ?? '')
  }
  return [paths.slice(0, -1), paths[paths.length - 1] ?? first]
}

// The error line when a -t operand is missing or not a directory.
export async function targetDirError(
  cmdName: string,
  stat: StatFn,
  target: PathSpec,
): Promise<string | null> {
  let condition: FsCondition
  try {
    const info = await stat(target)
    if (info.type === FileType.DIRECTORY) return null
    condition = 'ENOTDIR'
  } catch (err) {
    if (isEnotdir(err)) condition = 'ENOTDIR'
    else if ((err as { code?: unknown }).code === 'ELOOP') condition = 'ELOOP'
    else if (isRefusal(err)) condition = 'EACCES'
    else if (isMissingPath(err)) condition = 'ENOENT'
    else throw err
  }
  return `${cmdName}: target directory '${target.rawPath}': ${posixPhrase(condition)}`
}

// Probe a destination for {exists, isDir, condition}. cp and mv are not
// `mkdir -p`: neither creates the destination's parent, so a missing or
// non-directory component is a per-operand failure, and GNU surfaces the two
// at different phases. A non-directory fails the destination stat itself:
// `reg/x` at any depth, and `reg/` typed with a slash over a plain file, are
// both "cannot stat 'DST': Not a directory". A merely absent parent fails the
// create or the rename ("cannot create regular file" for cp, "cannot move"
// for mv), so the condition comes back bare and each caller words it in its
// own voice. null means the destination exists or its parent is a usable
// directory.
//
// The backends answer ENOENT for a path under a plain file just as they do
// for a genuinely absent one (only a slashed operand makes the stat itself
// say ENOTDIR), so the chain is walked upward until something exists
// (absentDestError); the common case (the parent is there) costs a
// single stat.
export async function destKind(
  stat: StatFn,
  target: PathSpec,
): Promise<{ exists: boolean; isDir: boolean; condition: FsCondition | null }> {
  let info: FileStat | null = null
  try {
    info = await stat(target)
  } catch (err) {
    const code = (err as { code?: unknown }).code
    if (code === 'ENOTDIR') return { exists: false, isDir: false, condition: 'ENOTDIR' }
    if (code === 'ELOOP') return { exists: false, isDir: false, condition: 'ELOOP' }
    // Its `..` passes a name that is not there: the chain of the path it
    // simplifies to says nothing about this one.
    if (isDotWalkError(err)) return { exists: false, isDir: false, condition: 'ENOENT' }
    if (isRefusal(err)) return { exists: false, isDir: false, condition: 'EACCES' }
    if (!isMissingPath(err)) throw err
  }
  if (info !== null)
    return { exists: true, isDir: info.type === FileType.DIRECTORY, condition: null }
  try {
    return { exists: false, isDir: false, condition: await absentDestError(stat, target) }
  } catch (err) {
    if (!isRefusal(err)) throw err
    return { exists: false, isDir: false, condition: 'EACCES' }
  }
}

// Whether a slash-terminated destination refuses a non-directory. POSIX
// resolves `missing/` as `missing/.`, so the name may only ever be a
// directory: rename(2) and open(2) refuse to put a file there with ENOTDIR
// where a bare `missing` would take it. GNU 9.7 words it at the create
// ("mv: cannot move 'f' to 'missing/': Not a directory", "cp: cannot create
// regular file 'missing/': Not a directory"); a directory source passes,
// since the slash asked for exactly what it is. An existing destination
// never reaches this: a directory receives the move inside it, and a
// non-directory has already failed the stat.
export function slashRefusesFile(
  target: PathSpec,
  targetExists: boolean,
  srcIsDir: boolean,
): boolean {
  return !targetExists && target.rawPath.endsWith('/') && !srcIsDir
}

// Probe a source operand, keeping the errno the kernel reports: `cp /plain/child /dst`
// is `cannot stat 'X': Not a directory`, not "No such file or directory". The
// backends cannot supply that distinction, because stat answers ENOENT for a
// path under a plain file just as it does for a genuinely absent one (only
// readdir splits the two). So the chain is walked the way destKind walks
// a destination's: the first component that does exist decides, and a plain
// file there means ENOTDIR. Walking happens only on the failure path.
export async function sourceKind(
  stat: StatFn,
  path: PathSpec,
): Promise<{ kind: FileType | null; condition: FsCondition | null }> {
  let info: FileStat | null = null
  try {
    info = await stat(path)
  } catch (err) {
    const code = (err as { code?: unknown }).code
    if (code === 'ENOTDIR') return { kind: null, condition: 'ENOTDIR' }
    if (code === 'ELOOP') return { kind: null, condition: 'ELOOP' }
    if (isRefusal(err)) return { kind: null, condition: 'EACCES' }
    if (!isMissingPath(err)) throw err
  }
  if (info !== null) return { kind: info.type, condition: null }
  let isDir: boolean
  try {
    ;[, isDir] = await nearestAncestor(stat, path)
  } catch (err) {
    if (!isRefusal(err)) throw err
    return { kind: null, condition: 'EACCES' }
  }
  return { kind: null, condition: isDir ? 'ENOENT' : 'ENOTDIR' }
}
