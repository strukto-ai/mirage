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

import { fsStrerror, isFsError } from '../../../../errors/fs.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import {
  FileType,
  LINK_TARGET_KEY,
  PathSpec,
  type CopyStrategy,
  type FileStat,
  type NativeMove,
} from '../../../../types.ts'
import { respelled } from '../../../../utils/key_prefix.ts'
import { resolvePath } from '../../../../utils/path.ts'
import { STAT_REFUSALS } from '../../constants.ts'
import { backupTarget } from '../../utils/backup.ts'
import { nameLocation, stdinLink, typedLink } from '../../utils/links.ts'
import { followedTarget } from '../../utils/paths.ts'
import { copyDirectory } from './directory.ts'
import { symlinked, symlinkedTree } from './linked.ts'
import { linkName, renameLink } from './links.ts'
import {
  copyFailed,
  debugLine,
  intoItselfError,
  justCreatedError,
  overwriteTypeError,
  sameFileError,
  specialFileError,
  transferLine,
  typeMismatchError,
} from './messages.ts'
import { destKind, slashRefusesFile } from './operands.ts'
import {
  backupDisplaces,
  ontoDirectory,
  overwriteGate,
  removedFirst,
  repeatedSource,
} from './overwrite.ts'
import type { CpRun } from './run.ts'
import { copyEntry, refuseClone, removedForRetry, transferFile } from './transfer.ts'
import { madeParents, makeBackup, makeLink } from './tree.ts'
import { isPrimitiveCopy, type TransferLinks } from './types.ts'

/**
 * Copy one source of a cp line, or report what kept it from its target: the
 * destination operand, or a name inside it. Mirrors Python's copy_source.
 */
export async function copySource(run: CpRun, src: PathSpec, dest: PathSpec): Promise<void> {
  const { flags, copies, errors } = run
  let target = dest
  if (copies !== undefined && flags.dereference === 'never') {
    // /dev/stdin is Linux's link to the descriptor, which no store holds, so
    // the policy copies it as it does a namespace link.
    const link = typedLink(copies.links, src, copies.cwd) ?? stdinLink(src, run.stdin)
    if (link !== null) {
      await copyLink(run, copies, src, target, link)
      return
    }
  }
  const { kind: srcKind, condition: srcErr } = await run.trees.kind(src)
  if (srcErr !== null) {
    errors.push(`cp: cannot stat '${src.rawPath}': ${posixPhrase(srcErr)}`)
    return
  }
  const srcIsDir = srcKind === FileType.DIRECTORY
  if (srcIsDir && !flags.recursive) {
    errors.push(`cp: -r not specified; omitting directory '${src.rawPath}'`)
    return
  }
  if (
    flags.parents &&
    !(await madeParents(
      run.strategy,
      run.stat,
      src,
      run.dst,
      run.cwd,
      errors,
      run.announced,
      run.keeper,
    ))
  ) {
    return
  }
  if (flags.noTargetDir && !srcIsDir && target.walkError !== null && target.rawPath === '') {
    // Under -T, GNU stats an empty destination as the directory it is typed
    // in, which a file cannot overwrite (coreutils 9.7). A directory source it
    // merges into the working directory; mirage refuses that at the create,
    // since reading the empty name as the working directory is what `walkError`
    // is for.
    errors.push(typeMismatchError('cp', src, target, false))
    return
  }
  if (flags.link !== null && copies !== undefined && !srcIsDir) {
    // A link or a hard link is made at the name, so a link standing there is a
    // taken name rather than what it leads to.
    target = linkName(copies, target) ?? target
  }
  const sameFile = isSameFile(run, src, target, srcIsDir)
  if (sameFile && !(copies !== undefined && run.freesNames && linkName(copies, target) !== null)) {
    await copyOntoItself(run, src, target, srcKind)
    return
  }
  // GNU copies a directory into its own subtree too: everything but the new
  // copy itself, before it says it could not (cp -r d d).
  const intoItself = flags.recursive && run.keyOf(target).startsWith(run.keyOf(src) + '/')
  if (flags.link === 'symbolic' && run.dispatch !== undefined) {
    if (!srcIsDir) {
      await symlinked(
        run.dispatch,
        run.stat,
        src,
        target,
        flags,
        run.policy,
        copies,
        errors,
        run.announced,
      )
      return
    }
    if (run.readdir !== undefined) {
      await symlinkedTree(
        run.dispatch,
        run.stat,
        run.readdir,
        src,
        target,
        flags,
        run.policy,
        copies,
        errors,
        run.announced,
      )
      if (intoItself) errors.push(intoItselfError(src, target))
      return
    }
  }
  const landed = await landing(run, src, srcIsDir, target)
  if (landed === null) return
  target = landed.target
  const key = run.keyOf(src)
  const repeat = repeatedSource(run.firstCopy.get(key), src, target, srcIsDir, flags, run.keyOf)
  if (repeat !== null) {
    errors.push(repeat[0])
    if (repeat[1]) run.warned += 1
    return
  }
  if (!run.firstCopy.has(key)) run.firstCopy.set(key, target)
  if (intoItself) errors.push(intoItselfError(src, target))
  if (flags.recursive && srcIsDir) {
    await copyDirectory(run, src, srcKind, target, landed.exists, landed.isDir, intoItself)
  } else {
    await copyFile(run, src, srcKind, target, landed.isDir, sameFile)
  }
}

/**
 * Copy a source that is a link as the link it is. The router followed the
 * operand, but the policy copies the link itself, whatever it leads to
 * (coreutils 9.7). Onto a destination that is no directory the link replaces
 * the name as typed, never what a link standing there leads to.
 */
async function copyLink(
  run: CpRun,
  copies: TransferLinks,
  src: PathSpec,
  target: PathSpec,
  link: FileStat,
): Promise<void> {
  const errors = run.errors
  const named = resolvePath(src.rawPath, copies.cwd)
  const place = target !== run.dst ? target.virtual : resolvePath(run.dst.rawPath, copies.cwd)
  if (named === place) {
    errors.push(sameFileError('cp', src, target))
    return
  }
  const repeat = repeatedSource(run.firstLink.get(named), src, target, false, run.flags, run.keyOf)
  if (repeat !== null) {
    errors.push(repeat[0])
    if (repeat[1]) run.warned += 1
    return
  }
  if (!run.firstLink.has(named)) run.firstLink.set(named, target)
  if (await justCreated(run, src, target)) return
  const raw = link.extra[LINK_TARGET_KEY]
  const made = await makeLink(
    copies,
    respelled(PathSpec.fromStrPath(named), src.rawPath),
    respelled(PathSpec.fromStrPath(place), target.rawPath),
    typeof raw === 'string' ? raw : '',
    run.policy,
    errors,
    run.announced,
    run.refuseLink,
  )
  if (made) run.created.add(run.keyOf(target))
}

/**
 * Whether a file this line made stands at the target, which refuses the
 * source. -i asks first: GNU only meets the just-created rule once the answer
 * says to replace.
 */
async function justCreated(run: CpRun, src: PathSpec, target: PathSpec): Promise<boolean> {
  if (!run.guardsCreated || !run.created.has(run.keyOf(target))) return false
  if (!run.policy.ask || (await run.policy.ask(target)))
    run.errors.push(justCreatedError('cp', src, target))
  return true
}

/**
 * Whether a source and its target are one file. The router followed the
 * destination operand, but a name appended inside a directory can itself link
 * back to the source.
 */
function isSameFile(run: CpRun, src: PathSpec, target: PathSpec, srcIsDir: boolean): boolean {
  if (run.keyOf(src) === run.keyOf(target)) return true
  return (
    target !== run.dst &&
    !srcIsDir &&
    run.flags.link === null &&
    run.copies !== undefined &&
    run.copies.links.statAt(target.virtual) !== null &&
    followedTarget(target, run.copies.links.resolve) === src.virtual
  )
}

/**
 * Answer a source that is its own target. A file is already its own hard link
 * (coreutils 9.7: `cp -l f f` says nothing). -n and --update=none skip the
 * name before it is compared, and --update=none-fail refuses it.
 */
async function copyOntoItself(
  run: CpRun,
  src: PathSpec,
  target: PathSpec,
  srcKind: FileType | null,
): Promise<void> {
  const { flags, errors } = run
  if (flags.noClobber || flags.update === 'none' || flags.update === 'none-fail') {
    await overwriteGate(run.policy, run.stat, src, target, errors)
  } else if (
    flags.force &&
    flags.backup !== null &&
    backupDisplaces(flags.backup) &&
    flags.link === null &&
    srcKind === FileType.FILE &&
    src.rawPath === target.rawPath &&
    target === run.dst
  ) {
    await backUpInPlace(run, src, flags.backup)
  } else if (flags.link !== 'hard' || srcKind === FileType.DIRECTORY) {
    errors.push(sameFileError('cp', src, target))
  }
}

/**
 * Back up a file named as its own destination. The manual's special case: with
 * --force and --backup, a regular file named as its own destination is backed
 * up, a copy, since the file stays where it is. Only the name typed twice is:
 * one reached through a directory is the same file. --reflink=always wants
 * that copy cloned too.
 */
async function backUpInPlace(run: CpRun, src: PathSpec, control: string): Promise<void> {
  const { copies, errors } = run
  if (run.clone === null) {
    const { backup, ok } = await makeBackup(
      { ...run.policy, rename: null },
      run.strategy,
      run.stat,
      run.readdir,
      src,
      errors,
      copies,
    )
    if (ok && backup !== null && run.flags.verbose) {
      run.lines.push(transferLine(src, backup, null))
    }
    return
  }
  let backupAt: PathSpec | null
  try {
    backupAt = await backupTarget(
      copies?.relay.readdir ?? run.readdir,
      src,
      control,
      run.flags.suffix,
    )
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(`cp: cannot backup '${src.rawPath}': ${String(fsStrerror(err))}`)
    return
  }
  if (backupAt !== null) {
    await refuseClone(
      run.deviceOf,
      { ...run.policy, backup: null },
      run.stat,
      run.readdir,
      run.dispatch,
      null,
      run.removeRefused,
      copies,
      errors,
      run.announced,
      src,
      backupAt,
    )
  }
}

/**
 * Where a source lands, whether something stands there, and whether that is a
 * directory; null where the target cannot take it, reported.
 */
async function landing(
  run: CpRun,
  src: PathSpec,
  srcIsDir: boolean,
  target: PathSpec,
): Promise<{ target: PathSpec; exists: boolean; isDir: boolean } | null> {
  const { flags, copies, errors } = run
  const { exists, isDir, condition } =
    !flags.noTargetDir && target.virtual === run.dst.virtual
      ? run.dstKind
      : await destKind(run.following, target)
  if (condition !== null && STAT_REFUSALS.has(condition)) {
    errors.push(`cp: cannot stat '${target.rawPath}': ${posixPhrase(condition)}`)
    return null
  }
  // The create fails on the absent parent before the slash matters, so a chain
  // verdict keeps its ENOENT (`cp f deep/missing/`).
  const refused = condition ?? (slashRefusesFile(target, exists, srcIsDir) ? 'ENOTDIR' : null)
  if (refused !== null) {
    const noun = srcIsDir ? 'directory' : 'regular file'
    // GNU announces a file before the create this refuses; a directory's line
    // waits for its mkdir.
    if (flags.verbose && !srcIsDir) run.lines.push(transferLine(src, target, null))
    errors.push(`cp: cannot create ${noun} '${target.rawPath}': ${posixPhrase(refused)}`)
    return null
  }
  if (srcIsDir && (copies === undefined || !backupDisplaces(flags.backup))) {
    // A directory onto a non-directory is refused before any gate, unless a
    // backup moves the entry aside; a file a directory stands in the way of
    // waits for the gates.
    const mismatch = overwriteTypeError('cp', src, srcIsDir, target, exists, isDir)
    if (mismatch !== null) {
      errors.push(mismatch)
      return null
    }
  }
  if (exists) return { target, exists, isDir }
  if (copies !== undefined && !srcIsDir && run.freesNames) {
    // A backup moves, and --remove-destination removes, a dangling link
    // itself, and the copy then lands at its name.
    const displaced = linkName(copies, target)
    if (displaced !== null) return { target: displaced, exists, isDir }
  }
  if (flags.link !== 'hard' && run.linkAt !== undefined && run.linkAt(target) !== null) {
    // A dangling link: the stat followed it to nothing, but the name is taken.
    // The reference will not create the file it points at (POSIX would), and
    // the link is a non-directory to a tree. A hard link meets the taken name
    // instead.
    if (srcIsDir) {
      errors.push(typeMismatchError('cp', src, target, true))
      return null
    }
    if (flags.verbose) run.lines.push(transferLine(src, target, null))
    errors.push(`cp: not writing through dangling symlink '${target.rawPath}'`)
    return null
  }
  return { target, exists, isDir }
}

/** Copy one file operand. `sameFile` says the target is a link to it. */
async function copyFile(
  run: CpRun,
  src: PathSpec,
  srcKind: FileType | null,
  dest: PathSpec,
  targetIsDir: boolean,
  sameFile: boolean,
): Promise<void> {
  const { flags, copies, errors } = run
  let target = dest
  if (await justCreated(run, src, target)) return
  if (!(await overwriteGate(run.policy, run.stat, src, target, errors, copies))) return
  if (targetIsDir) {
    errors.push(ontoDirectory('cp', src, target, flags.backup))
    return
  }
  const refusal = flags.recursive ? specialFileError('cp', srcKind, target) : null
  if (refusal !== null) {
    if (flags.verbose) run.lines.push(transferLine(src, target, null))
    errors.push(refusal)
    return
  }
  let copier: CopyStrategy = run.strategy
  let mover: CopyStrategy | NativeMove = run.aside ?? run.strategy
  let sourceName: PathSpec | null = null
  // A backup moves, and --remove-destination removes, a link standing at the
  // name rather than what it leads to.
  if (copies !== undefined && (run.policy.backup !== null || run.unlink !== null)) {
    const linked = linkName(copies, target)
    if (linked !== null) {
      target = linked
      if (
        sameFile &&
        flags.link === null &&
        (run.clone === null || nameLocation(copies.links, src, copies.cwd) === target.virtual)
      ) {
        sourceName = PathSpec.fromStrPath(src.rawPath, undefined, copies.cwd)
      }
      mover = { rename: (a: PathSpec, b: PathSpec) => renameLink(copies, a, b) }
      if (copies.owns !== undefined && !copies.owns(target.virtual)) {
        copier = copies.content ?? copies.relay
      }
    }
  }
  if (run.refuseLink !== null && (await run.refuseLink(src, target))) return
  if (run.clone !== null && sourceName === null) {
    await run.clone(src, target)
    run.lines.push(...(await debugLine(flags, copier, run.stat, src)))
    return
  }
  const { backup, ok } = await makeBackup(
    run.policy,
    mover,
    run.stat,
    run.readdir,
    target,
    errors,
    copies,
    src,
  )
  if (!ok) return
  if (
    run.unlink !== null &&
    !(await removedFirst(run.unlink, run.stat, target, errors, run.announced))
  ) {
    return
  }
  if (flags.verbose) run.lines.push(transferLine(src, target, backup))
  // Moving the link can also remove the name cp opens for reading. Recheck
  // that spelling, including a chain through the moved link.
  if (
    sourceName !== null &&
    copies !== undefined &&
    followedTarget(sourceName, copies.links.resolve) === target.virtual
  ) {
    await nameMovedAway(run, copies, src, target, backup)
    return
  }
  await run.keeper?.prepare(src, target)
  if (!(await bytesCopied(run, copier, src, target))) return
  run.lines.push(...(await debugLine(flags, copier, run.stat, src)))
  await run.keeper?.copied(src, target)
  run.created.add(run.keyOf(target))
}

/**
 * Report a source whose own name the backup moved, and move it back; `backup`
 * is null where the name was removed.
 */
async function nameMovedAway(
  run: CpRun,
  copies: TransferLinks,
  src: PathSpec,
  target: PathSpec,
  backup: PathSpec | null,
): Promise<void> {
  run.errors.push(`cp: cannot open '${src.rawPath}' for reading: ${posixPhrase('ENOENT')}`)
  if (backup === null) return
  try {
    await renameLink(copies, backup, target)
  } catch (err) {
    if (!isFsError(err)) throw err
    run.errors.push(`cp: cannot restore backup '${backup.rawPath}': ${String(fsStrerror(err))}`)
    return
  }
  if (run.flags.verbose) {
    run.lines.push(`'${backup.rawPath}' -> '${target.rawPath}' (unbackup)`)
  }
}

/**
 * Copy a file's bytes, once more under -f after a target that would not open
 * is removed, and return whether they arrived.
 */
async function bytesCopied(
  run: CpRun,
  copier: CopyStrategy,
  src: PathSpec,
  target: PathSpec,
): Promise<boolean> {
  const errors = run.errors
  if (isPrimitiveCopy(copier)) {
    return await transferFile(copier, src, target, 'cp', errors, run.removeRefused)
  }
  try {
    await copyEntry(copier, run.copies, src, target)
  } catch (err) {
    if (!isFsError(err)) throw err
    const theirs = (err as { virtualPath?: string }).virtualPath === src.virtual
    const said = [copyFailed('cp', src, target, err)]
    if (
      !(await removedForRetry(run.removeRefused, target, theirs ? null : err, 'cp', errors, said))
    ) {
      return false
    }
    try {
      await copyEntry(copier, run.copies, src, target)
    } catch (again) {
      if (!isFsError(again)) throw again
      errors.push(copyFailed('cp', src, target, again))
      return false
    }
  }
  return true
}
