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

import { classify } from '../../../../errors/classify.ts'
import { fsStrerror, isFsError } from '../../../../errors/fs.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { FileType, PathSpec, type NativeCopy, type PrimitiveCopy } from '../../../../types.ts'
import { parent } from '../../../../utils/path.ts'
import { rstripSlash } from '../../../../stdlib/str.ts'
import { spelledFrom } from '../../utils/paths.ts'
import { beforeFullWalk } from '../../utils/tree.ts'
import { linkInTheWay, linkMover } from './links.ts'
import { copyFailed, debugLine, justCreatedError, transferLine, treeLines } from './messages.ts'
import { holdsDirectory, ontoDirectory, overwriteGate, removedFirst } from './overwrite.ts'
import type { CpRun } from './run.ts'
import { copyEntry } from './transfer.ts'
import { clearForDirectory, copyEntries, copyTreeLinks, makeBackup, mirrorDirs } from './tree.ts'
import { isPrimitiveCopy } from './types.ts'
import { filesOf, within } from './walk.ts'

/**
 * Copy one directory operand and everything below it. `intoItself` says the
 * target lies below the source, so the copy leaves its own new tree out.
 * Mirrors Python's copy_directory.
 */
export async function copyDirectory(
  run: CpRun,
  src: PathSpec,
  srcKind: FileType | null,
  dest: PathSpec,
  targetExists: boolean,
  targetIsDir: boolean,
  intoItself: boolean,
): Promise<void> {
  let target = dest
  if (run.guardsCreated && run.created.has(run.keyOf(target))) {
    // As a file would be, but a directory is asked nothing.
    run.errors.push(justCreatedError('cp', src, target))
    return
  }
  // A whole-tree copy reads nothing here; any other copy goes file by file, so
  // the source's mount is asked before the destination is touched. It cannot
  // honor a merge's per-entry rules either (a Drive copy adds a second entry
  // of the same name, a Box one refuses the tree), so only a fresh destination
  // takes it.
  const wholeTree = run.wholeTrees && !intoItself && !targetExists
  if (!wholeTree) await run.trees.admit(src, srcKind)
  if (targetExists && !targetIsDir) {
    const freed = await clearForDirectory(
      run.policy,
      run.copies,
      run.stat,
      src,
      target,
      run.errors,
      run.announced,
    )
    if (freed === null) return
    target = freed
  }
  const strategy = run.strategy
  if (isPrimitiveCopy(strategy)) {
    await copyWalked(run, strategy, src, srcKind, target, intoItself)
    return
  }
  if (wholeTree) {
    if (await copiedWhole(run, strategy, src, target)) return
    await beforeFullWalk(run.dispatch, src, 'cp', { directory: srcKind === FileType.DIRECTORY })
  }
  await copyFound(run, strategy, src, target, intoItself)
}

/** Copy a tree entry by entry as its walk lists it. */
async function copyWalked(
  run: CpRun,
  strategy: PrimitiveCopy,
  src: PathSpec,
  srcKind: FileType | null,
  target: PathSpec,
  intoItself: boolean,
): Promise<void> {
  const { flags, copies } = run
  const [walked, nextFiles] = await run.trees.entries(src, srcKind, run.errors)
  const entries = intoItself
    ? walked.filter((entry) => !within(entry.path, target.virtual))
    : walked
  if (nextFiles !== null) run.reads?.([...filesOf(src, entries), ...nextFiles])
  const leftOut: string[] = []
  await copyEntries('cp', strategy, run.stat, src, target, entries, run.errors, {
    policy: run.policy,
    lines: run.announced,
    copies,
    blocked: leftOut,
    keeper: run.keeper,
    removeFirst: run.unlink,
    aside: run.aside,
    copiedLines: await debugLine(flags, strategy, run.stat, src),
    refuseLink: run.refuseLink,
    removeRefused: run.removeRefused,
    clone: run.clone,
  })
  if (copies !== undefined) {
    await copyTreeLinks(
      copies,
      flags.dereference,
      src,
      target,
      run.errors,
      run.announced,
      run.policy,
      [],
      leftOut,
      run.refuseLink,
      run.keeper,
      run.clone,
    )
  }
}

/**
 * Copy a tree in one backend call, and return whether that settled it: false
 * when the backend cannot copy this tree in one call, so its files are left to
 * copy one by one.
 */
async function copiedWhole(
  run: CpRun,
  strategy: NativeCopy,
  src: PathSpec,
  target: PathSpec,
): Promise<boolean> {
  if (strategy.dirCopy === undefined) return false
  const { flags, copies } = run
  const tree = flags.verbose
    ? await treeLines(
        strategy,
        run.stat,
        src,
        target,
        rstripSlash(src.virtual),
        rstripSlash(target.virtual),
        flags,
      )
    : []
  try {
    await strategy.dirCopy(src, target)
  } catch (err) {
    if (classify(err) === 'ENOTSUP') return false
    const reason = fsStrerror(err)
    if (reason === null) throw err
    run.errors.push(
      (err as { virtualPath?: unknown }).virtualPath === src.virtual
        ? `cp: cannot open directory '${src.rawPath}': ${reason}`
        : `cp: cannot create directory '${target.rawPath}': ${reason}`,
    )
    return true
  }
  for (const item of tree) run.lines.push(item)
  if (copies !== undefined) {
    await copyTreeLinks(
      copies,
      flags.dereference,
      src,
      target,
      run.errors,
      run.announced,
      run.policy,
      [],
      [],
      run.refuseLink,
      run.keeper,
    )
  }
  return true
}

/**
 * Copy a tree with the backend's own copy of each file its search finds.
 * Per-entry policy forfeits dirCopy, as does a tree copy the dispatcher
 * declines or the backend cannot make in one call, so the tree's directories
 * are recreated here: a files-only pass would drop every directory that holds
 * no files (GNU keeps them).
 */
async function copyFound(
  run: CpRun,
  strategy: NativeCopy,
  src: PathSpec,
  target: PathSpec,
  intoItself: boolean,
): Promise<void> {
  const srcBase = rstripSlash(src.virtual)
  const dstBase = rstripSlash(target.virtual)
  // A directory the walk may not open is GNU's line; it is made at the
  // destination and the rest of the tree still copies.
  const unreadable: string[] = []
  const { blocked, made } = await mirrorDirs(
    strategy,
    run.stat,
    src,
    target,
    srcBase,
    dstBase,
    run.errors,
    run.policy,
    run.copies,
    intoItself,
    run.announced,
    unreadable,
    run.keeper,
  )
  const files = await strategy.find(src, { type: 'f', unreadable })
  for (const root of new Set(unreadable)) {
    run.errors.push(
      `cp: cannot access '${spelledFrom(PathSpec.fromStrPath(root), src).rawPath}': ${posixPhrase('EACCES')}`,
    )
  }
  for (const path of files) {
    if (intoItself && within(path, dstBase)) continue
    if (blocked.some((root) => within(path, root))) continue
    const landing = dstBase + path.slice(srcBase.length)
    await copyFoundFile(
      run,
      strategy,
      spelledFrom(PathSpec.fromStrPath(path), src),
      spelledFrom(PathSpec.fromStrPath(landing), target),
      made !== null && !made.has(parent(landing)),
    )
  }
  if (run.copies !== undefined) {
    await copyTreeLinks(
      run.copies,
      run.flags.dereference,
      src,
      target,
      run.errors,
      run.announced,
      run.policy,
      [],
      blocked.map((root) => PathSpec.fromStrPath(root).virtual),
      run.refuseLink,
      run.keeper,
      run.clone,
    )
  }
}

/**
 * Copy one file of a tree with the backend's own copy. `inStandingDir` says
 * its directory stood before this copy, so a directory may stand at the file's
 * name.
 */
async function copyFoundFile(
  run: CpRun,
  strategy: NativeCopy,
  src: PathSpec,
  target: PathSpec,
  inStandingDir: boolean,
): Promise<void> {
  const { errors, copies } = run
  const standing = await linkInTheWay(
    copies,
    src,
    target,
    run.refuseLink !== null || run.freesNames,
    run.announced,
  )
  if (standing !== null) {
    errors.push(standing)
    return
  }
  if (!(await overwriteGate(run.policy, run.stat, src, target, errors, copies))) return
  if (inStandingDir && (await holdsDirectory(run.stat, target))) {
    errors.push(ontoDirectory('cp', src, target, run.flags.backup))
    return
  }
  if (run.refuseLink !== null && (await run.refuseLink(src, target))) return
  if (run.clone !== null) {
    await run.clone(src, target)
    return
  }
  const { backup, ok } = await makeBackup(
    run.policy,
    linkMover(copies, target) ?? run.aside ?? strategy,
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
  if (run.flags.verbose) run.lines.push(transferLine(src, target, backup))
  await run.keeper?.prepare(src, target)
  try {
    await copyEntry(strategy, copies, src, target)
  } catch (err) {
    if (!isFsError(err)) throw err
    errors.push(copyFailed('cp', src, target, err))
    return
  }
  run.lines.push(...(await debugLine(run.flags, strategy, run.stat, src)))
  await run.keeper?.copied(src, target)
}
