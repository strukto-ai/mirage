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

import { underPath } from '../../../utils/key_prefix.ts'
import { dottedSpelling, parent } from '../../../utils/path.ts'
import { IOResult, type ByteSource } from '../../../io/types.ts'
import {
  FileType,
  Follow,
  LineFacts,
  PathSpec,
  type MoveStrategy,
  type NativeMove,
  type PrimitiveMove,
  type ReaddirFn,
  type StatFn,
} from '../../../types.ts'
import { isFifo } from '../../../utils/stat_view.ts'
import { UsageError } from '../../errors.ts'
import { usageHint } from '../../spec/usage.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { beforeFullWalk } from '../utils/tree.ts'
import { backupControl, siblingPath } from '../utils/backup.ts'
import { DEFAULT_BACKUP_SUFFIX } from '../utils/constants.ts'
import { backendKeyDefault, copyTargets, pathExists, typedName } from '../utils/copy.ts'
import {
  errorVirtualPath,
  innerSuffix,
  isFsError,
  isLandedMove,
  isStaleWrite,
  strerrorOf,
  virtualOf,
  withInner,
} from '../../../errors/fs.ts'
import { rstripSlash } from '../../../stdlib/str.ts'
import { descendantPath, followedTarget } from '../utils/paths.ts'
import { Keeper } from './cp/attributes.ts'
import type { FlagView } from '../../spec/flag_view.ts'
import { posixPhrase } from '../../../errors/posix.ts'
import { InvalidNameError, MoveError } from '../../../errors/types.ts'
import type { FsCondition } from '../../../errors/types.ts'
import { getLogger } from '../../../utils/log.ts'
import { encodeText } from '../../../shell/bytes.ts'
import { STAT_REFUSALS } from '../constants.ts'
import type { TransferLinks, TransferPolicy } from './cp/types.ts'
import { linkStat, renameLink, renamed } from './cp/links.ts'
import {
  transferLine,
  justCreatedError,
  sameFileError,
  overwriteTypeError,
  stderrOf,
  typeMismatchError,
} from './cp/messages.ts'
import { backupDisplaces, destStat, overwriteGate, prompter, updateGates } from './cp/overwrite.ts'
import { backupRaw, suffixFlag, targetFlags, updateMode } from './cp/flags.ts'
import { copyEntries, makeBackup } from './cp/tree.ts'
import { filesOf, walk, within } from './cp/walk.ts'
import {
  destKind,
  sourceKind,
  slashRefusesFile,
  splitOperands,
  targetDirError,
} from './cp/operands.ts'

const logger = getLogger('mirage.commands.builtin.generic.mv')

// Bound on the --exchange staging-name probe.
const HOLDING_ATTEMPTS = 100

// What a move across mounts carries over from each source, as a rename keeps
// it: GNU mv copies and keeps the mode, owner and times.
export const MOVE_KEEPS: ReadonlySet<string> = new Set(['mode', 'ownership', 'timestamps'])

export interface MvFlags {
  noClobber: boolean
  interactive: boolean
  verbose: boolean
  update: string | null
  backup: string | null
  suffix: string
  targetDir: PathSpec | null
  noTargetDir: boolean
  exchange: boolean
  noCopy: boolean
  stripTrailingSlashes: boolean
}

export function mvFlags(init: Partial<MvFlags> = {}): MvFlags {
  return {
    noClobber: init.noClobber ?? false,
    interactive: init.interactive ?? false,
    verbose: init.verbose ?? false,
    update: init.update ?? null,
    backup: init.backup ?? null,
    suffix: init.suffix ?? DEFAULT_BACKUP_SUFFIX,
    targetDir: init.targetDir ?? null,
    noTargetDir: init.noTargetDir ?? false,
    exchange: init.exchange ?? false,
    noCopy: init.noCopy ?? false,
    stripTrailingSlashes: init.stripTrailingSlashes ?? false,
  }
}

function isPrimitiveMove(strategy: MoveStrategy): strategy is PrimitiveMove {
  return 'read' in strategy
}

// Parse the mv flag bag once into a frozen struct. The last of -f, -i and
// -n decides: -i asks before each overwrite, -n skips, -f replaces.
export function parseFlags(fl: FlagView): MvFlags {
  const update = updateMode('mv', fl)
  const suffix = suffixFlag(fl)
  const control = backupControl('mv', backupRaw(fl), suffix)
  const answer = fl.typedOrder('force', 'interactive', 'no_clobber').at(-1)
  const noClobber = answer === 'no_clobber'
  const exchange = fl.asBool('exchange')
  if (control !== null && control !== 'none' && (exchange || noClobber || update === 'none-fail')) {
    throw new UsageError(
      `mv: cannot combine --backup with --exchange, -n, or --update=none-fail\n${usageHint('mv')}`,
      1,
    )
  }
  const [targetDir, noTargetDir] = targetFlags('mv', fl)
  return mvFlags({
    noClobber,
    interactive: answer === 'interactive',
    verbose: fl.asBool('verbose'),
    update,
    backup: control,
    suffix: suffix ?? DEFAULT_BACKUP_SUFFIX,
    targetDir,
    noTargetDir,
    exchange,
    noCopy: fl.asBool('no_copy'),
    stripTrailingSlashes: fl.asBool('strip_trailing_slashes'),
  })
}

// Confirm a failed removal actually left something behind. On dirless
// object stores a directory vanishes with its last child, so a failed
// rmdir of a path that no longer exists (or that no longer lists any
// children — an existing empty directory is impossible there) is a
// completed removal, not an error. The listing check covers index
// backends whose per-entry stat can lag a just-unlinked child within a
// command.
async function entryGone(
  strategy: PrimitiveMove,
  stat: StatFn,
  spec: PathSpec,
  isDir: boolean,
): Promise<boolean> {
  if (!(await pathExists(stat, spec))) return true
  if (!isDir) return false
  let children: string[]
  try {
    children = await strategy.readdir(spec)
  } catch (err) {
    if (!isFsError(err)) throw err
    return true
  }
  return children.length === 0
}

// GNU's line for a target mv cannot replace. On one filesystem the rename
// refuses the overwrite itself. Across filesystems GNU removes the target
// before it copies, so the failed removal is what it reports (coreutils 9.7).
// Mirrors Python's _replace_error.
function replaceError(src: PathSpec, target: PathSpec, reason: string, across: boolean): string {
  if (across) {
    return `mv: inter-device move failed: '${src.rawPath}' to '${target.rawPath}'; unable to remove target: ${reason}`
  }
  return `mv: cannot overwrite '${target.rawPath}': ${reason}`
}

// The line for a rename refused with EINVAL, which mv takes for a directory
// moved below itself. Mirrors Python's _into_itself.
function intoItself(src: PathSpec, target: PathSpec): string {
  return `mv: cannot move '${src.rawPath}' to a subdirectory of itself, '${target.rawPath}'`
}

// GNU's line for a source mv could not move onto its target. Mirrors
// Python's _move_error.
function moveError(src: PathSpec, target: PathSpec, reason: string): string {
  return `mv: cannot move '${src.rawPath}' to '${target.rawPath}': ${reason}`
}

// Remove one copied entry; why it stayed, null once it is gone. Mirrors
// Python's _remove_entry.
async function removeEntry(
  strategy: PrimitiveMove,
  stat: StatFn,
  spec: PathSpec,
  isDir: boolean,
): Promise<string | null> {
  try {
    if (isDir) await strategy.rmdir(spec)
    else await strategy.unlink(spec)
  } catch (err) {
    if (!isFsError(err)) throw err
    if (!(await entryGone(strategy, stat, spec, isDir))) return strerrorOf(err)
  }
  return null
}

// Remove copied source entries children first, GNU rm style. A failed
// removal is reported per entry ('mv: cannot remove ...') and the remaining
// entries are still attempted; directories with a failed descendant are
// skipped silently like GNU, which never reports the not-empty ancestors of
// a file it could not remove. A mount root is busy: its files go, the root
// stays (coreutils 9.7). Returns whether the source is fully gone.
async function removeEntries(
  strategy: PrimitiveMove,
  stat: StatFn,
  src: PathSpec,
  entries: { path: string; kind: FileType }[],
  errors: string[],
  lines?: string[],
  mountRoot?: (path: string) => boolean,
): Promise<boolean> {
  const failed: string[] = []
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const node = entries[i]
    if (node === undefined) continue
    const isDir = node.kind === FileType.DIRECTORY
    const base = rstripSlash(node.path)
    if (isDir && failed.some((f) => f.startsWith(base + '/'))) {
      failed.push(base)
      continue
    }
    const spec = descendantPath(src, node.path)
    const reason =
      isDir && mountRoot?.(spec.virtual) === true
        ? posixPhrase('EBUSY')
        : await removeEntry(strategy, stat, spec, isDir)
    if (reason !== null) {
      errors.push(`mv: cannot remove '${spec.rawPath}': ${reason}`)
      failed.push(base)
      continue
    }
    lines?.push(`removed ${isDir ? 'directory ' : ''}'${spec.rawPath}'`)
  }
  return failed.length === 0
}

// An unused sibling of `target` to stage a swap through. The name is probed
// instead of assumed: renames overwrite on most backends, so a fixed
// `.~xchg~` would silently destroy a real file of that name. null means no
// free slot was found.
async function holdingPath(stat: StatFn, target: PathSpec): Promise<PathSpec | null> {
  for (let attempt = 0; attempt < HOLDING_ATTEMPTS; attempt += 1) {
    const tag = attempt === 0 ? '.~xchg~' : `.~xchg${String(attempt)}~`
    const candidate = siblingPath(target, tag)
    if (!(await pathExists(stat, candidate))) return candidate
  }
  return null
}

// Put a partially completed swap back the way it was. Returns true when the
// operands are back in their original places.
async function undoExchange(
  strategy: NativeMove,
  src: PathSpec,
  target: PathSpec,
  holding: PathSpec,
  staged: boolean,
  swapped: boolean,
): Promise<boolean> {
  if (!staged) return true
  try {
    if (swapped) await strategy.rename(src, target)
    await strategy.rename(holding, src)
  } catch (err) {
    if (!isFsError(err)) throw err
    return false
  }
  return true
}

// Swap two entries through a staging name (--exchange). Both sides must
// exist. Deliberate divergence: GNU issues one atomic
// renameat2(RENAME_EXCHANGE), which no backend exposes, so the swap is
// staged through an unused sibling of the target and is *not* atomic. The
// staging name is probed for a free slot so an existing `.~xchg~` is never
// clobbered, and a failure part-way rolls the operands back. Where GNU's
// renameat2 probe degrades a missing side to 'Unknown error -1', the honest
// errno text is reported instead. A cross-mount exchange fails like GNU on a
// cross-device rename.
// A rule or a hide that covers both operands and not the staging name
// refuses the swap, as their files would stand uncovered there.
async function exchangePair(
  strategy: MoveStrategy,
  stat: StatFn,
  src: PathSpec,
  target: PathSpec,
  errors: string[],
  lines: string[] | undefined,
): Promise<void> {
  const refused = `mv: cannot exchange '${src.rawPath}' and '${target.rawPath}'`
  if (isPrimitiveMove(strategy)) {
    errors.push(`${refused}: ${posixPhrase('EXDEV')}`)
    return
  }
  if (typedName(src) === '.' || typedName(src) === '..') {
    errors.push(`${refused}: ${posixPhrase('EBUSY')}`)
    return
  }
  if (!(await pathExists(stat, src)) || !(await pathExists(stat, target))) {
    errors.push(`${refused}: ${posixPhrase('ENOENT')}`)
    return
  }
  if (within(src.virtual, target.virtual) || within(target.virtual, src.virtual)) {
    errors.push(intoItself(src, target))
    return
  }
  const holding = await holdingPath(stat, target)
  if (holding === null) {
    errors.push(`${refused}: ${posixPhrase('EEXIST')}`)
    return
  }
  let staged = false
  let swapped = false
  try {
    await strategy.rename(src, holding)
    staged = true
    await strategy.rename(target, src)
    swapped = true
    await strategy.rename(holding, target)
  } catch (err) {
    if (!isFsError(err)) throw err
    const restored = await undoExchange(strategy, src, target, holding, staged, swapped)
    errors.push(`${refused}: ${strerrorOf(err)}`)
    if (!restored) {
      errors.push(`mv: '${src.rawPath}' left at '${holding.rawPath}' after a failed exchange`)
    }
    return
  }
  if (lines !== undefined) lines.push(`exchanged '${src.rawPath}' <-> '${target.rawPath}'`)
}

// Move sources to a destination, fanning out into a directory. NativeMove
// uses an atomic backend rename. PrimitiveMove handles cross-mount moves by
// copying the tree (parents first, via walk plus mkdir/write) and then
// removing the source children first. Failures follow GNU mv on a
// cross-device move: a copy failure keeps the whole source and skips
// removal, a removal failure (e.g. a source mount with no unlink) reports
// 'cannot remove' and leaves the copied destination in place; either way
// the remaining sources still move. -n/--update/--backup gate whole source
// operands (rename semantics), never individual entries of a tree.
export async function mvGeneric(
  paths: PathSpec[],
  stat: StatFn,
  strategy: MoveStrategy,
  flags: MvFlags,
  backendKey?: (path: PathSpec) => string,
  readdir?: ReaddirFn,
  // Judges one (source, target) pair before the move touches anything,
  // the backup included, throwing to refuse it; the adapter wires the
  // hidden-reveal check here so a refused move mutates nothing (no
  // half-copy, no destination renamed aside by -b). Consulted only for
  // a directory source, since a file carries nothing below it to
  // reveal.
  guard?: (src: PathSpec, dst: PathSpec) => void,
  copies?: TransferLinks,
  // Where -i reads its answers.
  stdin?: ByteSource | null,
  // Whether a path is a mount root, which a move can neither replace nor
  // rename aside, nor remove from a source moved across mounts; undefined
  // outside a workspace.
  mountRoot?: (path: string) => boolean,
  // The command's dispatcher, which lets a source's mount refuse a tree
  // copied across mounts; undefined outside a workspace.
  dispatch?: DispatchFn,
  // Whether a source can be renamed to its target, which a PrimitiveMove
  // then does through `dispatch` instead of copying it; undefined copies
  // every source.
  renames?: (src: PathSpec, target: PathSpec) => boolean,
  // The root of the mount a path lives on; undefined outside a workspace.
  mountOf?: (path: string) => string,
  // Told the files a move that skips none is about to copy, in order.
  reads?: (files: readonly PathSpec[]) => void,
  // How many folders the mount serving a path lists at once.
  concurrentReads?: (path: string) => number,
): Promise<[ByteSource | null, IOResult]> {
  if (copies !== undefined) stat = (path) => linkStat(copies, path)
  const keyOf = backendKey ?? backendKeyDefault
  const [sources, dst] = splitOperands('mv', paths, flags.targetDir, flags.noTargetDir)
  const following = destStat(stat, copies)
  let dstIsDir: boolean
  let dstExists: boolean
  let dstErr: FsCondition | null = null
  if (flags.targetDir !== null) {
    const err = await targetDirError('mv', following, dst)
    if (err !== null) {
      return [null, new IOResult({ stderr: encodeText(`${err}\n`), exitCode: 1 })]
    }
    dstIsDir = true
    dstExists = true
  } else if (flags.noTargetDir) {
    dstIsDir = false
    dstExists = true
  } else {
    const probe = await destKind(stat, dst)
    dstExists = probe.exists
    dstIsDir = probe.isDir
    dstErr = probe.condition
  }
  let versionReaddir = readdir
  if (versionReaddir === undefined && isPrimitiveMove(strategy)) {
    versionReaddir = strategy.readdir
  }
  const errors: string[] = []
  const accepted: string[] = []
  const policy: TransferPolicy = {
    cmdName: 'mv',
    noClobber: flags.noClobber,
    update: flags.update,
    backup: flags.backup,
    suffix: flags.suffix,
    ask: flags.interactive ? prompter('mv', stdin ?? null, errors, accepted) : null,
  }
  const lines: string[] = []
  const created = new Set<string>()
  const operands = flags.stripTrailingSlashes
    ? sources.map((src) =>
        src.rawPath.endsWith('/')
          ? new PathSpec({
              virtual: src.virtual,
              directory: src.directory,
              vfsPath: src.vfsPath,
              pattern: src.pattern,
              resolved: src.resolved,
              walkError: src.walkError,
              rawPath: rstripSlash(src.rawPath) || '/',
              dotted: src.dotted === null ? null : dottedSpelling(rstripSlash(src.dotted)),
            })
          : src,
      )
    : sources
  const pairs = copyTargets(operands, dst, dstIsDir, dstExists, dstErr)
  if (
    !(
      flags.noClobber ||
      flags.interactive ||
      updateGates(flags.update) ||
      flags.exchange ||
      flags.noCopy
    )
  )
    reads?.(
      pairs
        .filter(([src, target]) => keyOf(src) !== keyOf(target) && renames?.(src, target) !== true)
        .map(([src]) => src),
    )
  for (const [src, target] of pairs) {
    // A slash makes stat follow the source link, but rename cannot move
    // it as a directory. Refuse only this operand of a batch.
    const slashedLink =
      src.rawPath.endsWith('/') && copies !== undefined && copies.links.statAt(src.virtual) !== null
    if (slashedLink && flags.noClobber && (await pathExists(stat, target))) continue
    const { kind: srcKind, condition } = await sourceKind(slashedLink ? following : stat, src)
    const srcIsDir = srcKind === FileType.DIRECTORY
    const srcErr = condition ?? (slashedLink && !srcIsDir ? 'ENOTDIR' : null)
    if (srcErr !== null) {
      errors.push(`mv: cannot stat '${src.rawPath}': ${posixPhrase(srcErr)}`)
      continue
    }
    if (slashedLink) {
      const probe = target.rawPath.endsWith('/') ? following : stat
      const { exists, isDir } = await destKind(probe, target)
      if (exists && !isDir) {
        errors.push(typeMismatchError('mv', src, target, true))
      } else if (
        isDir &&
        followedTarget(src, copies.links.resolve) === followedTarget(target, copies.links.resolve)
      ) {
        errors.push(sameFileError('mv', src, target))
      } else {
        errors.push(moveError(src, target, posixPhrase('ENOTDIR')))
      }
      continue
    }
    if (target.walkError !== null && target.rawPath === '') {
      // GNU stats an empty destination as the directory it is typed in, as
      // if it were `.`: a file cannot overwrite it, and a directory renamed
      // onto it is busy (coreutils 9.7).
      errors.push(
        srcIsDir
          ? moveError(src, target, posixPhrase('EBUSY'))
          : typeMismatchError('mv', src, target, false),
      )
      continue
    }
    if (keyOf(src) === keyOf(target)) {
      errors.push(sameFileError('mv', src, target))
      continue
    }
    // A line that crosses mounts copies only the sources that must: one that
    // stays on its mount, with no mount below it, renames.
    const move: MoveStrategy =
      isPrimitiveMove(strategy) &&
      renames !== undefined &&
      dispatch !== undefined &&
      renames(src, target)
        ? { rename: (a: PathSpec, b: PathSpec) => renamed(dispatch, a, b) }
        : strategy
    if (flags.exchange) {
      await exchangePair(move, stat, src, target, errors, flags.verbose ? lines : undefined)
      continue
    }
    // A source typed as `.` or `..` names no entry a rename can take, so
    // GNU's rename answers EBUSY once the gates let it run, before any
    // subdirectory verdict (coreutils 9.7). Across mounts GNU copies it and
    // then refuses to remove it; mirage refuses first. A mount root as a
    // source is busy too: the policy refuses one typed, and this one is
    // reached through a link it cannot see.
    const busy =
      typedName(src) === '.' || typedName(src) === '..' || mountRoot?.(src.virtual) === true
    if (!busy && keyOf(target).startsWith(keyOf(src) + '/')) {
      errors.push(intoItself(src, target))
      continue
    }
    const probe =
      !flags.noTargetDir && target.virtual === dst.virtual
        ? { exists: dstExists, isDir: dstIsDir, condition: dstErr }
        : await destKind(stat, target)
    const { exists: targetExists, isDir: targetIsDir, condition: targetErr } = probe
    // mv's own order: the destination's stat refuses before the rename
    // does. A chain that is merely absent is left to the backend rename
    // below, which answers ENOENT in the same words (and on a dirless
    // store may well succeed), unless a slash asked for a directory a
    // file source can never be.
    if (targetErr !== null && STAT_REFUSALS.has(targetErr)) {
      errors.push(`mv: cannot stat '${target.rawPath}': ${posixPhrase(targetErr)}`)
      continue
    }
    if (slashRefusesFile(target, targetExists, srcIsDir)) {
      errors.push(moveError(src, target, posixPhrase(targetErr ?? 'ENOTDIR')))
      continue
    }
    // GNU lets -n, --update and -i decide before it weighs a type mismatch,
    // and -u never holds a directory back (coreutils 9.7).
    const gate = srcIsDir && policy.update === 'older' ? { ...policy, update: null } : policy
    if (!(await overwriteGate(gate, stat, src, target, errors))) continue
    // A backup renames the target aside, whatever its kind.
    const mismatch = !backupDisplaces(flags.backup)
      ? overwriteTypeError('mv', src, srcIsDir, target, targetExists, targetIsDir)
      : null
    if (mismatch !== null) {
      errors.push(mismatch)
      continue
    }
    if (
      created.has(keyOf(target)) &&
      !(flags.noClobber || updateGates(flags.update) || flags.backup === 'numbered')
    ) {
      errors.push(justCreatedError('mv', src, target))
      continue
    }
    if (busy) {
      errors.push(moveError(src, target, posixPhrase('EBUSY')))
      continue
    }
    if (mountRoot?.(target.virtual) === true) {
      // A mount root stands on another filesystem than the directory holding
      // it, so the rename crosses devices, and the root can be neither renamed
      // aside nor removed (coreutils 9.7). From the mount holding the root, the
      // rename meets the mount point itself and is busy before it crosses
      // anything.
      const busyPhrase = posixPhrase('EBUSY')
      const beside =
        mountOf !== undefined && mountOf(src.virtual) === mountOf(parent(target.virtual))
      if (backupDisplaces(flags.backup)) {
        errors.push(`mv: cannot backup '${target.rawPath}': ${busyPhrase}`)
      } else if (beside) {
        errors.push(moveError(src, target, busyPhrase))
      } else if (flags.noCopy) {
        errors.push(moveError(src, target, posixPhrase('EXDEV')))
      } else {
        errors.push(replaceError(src, target, busyPhrase, true))
      }
      continue
    }
    const across = isPrimitiveMove(move)
    // GNU refuses to replace a non-empty directory whether the target was
    // named outright (-T) or mapped under an existing destination
    // directory, so this cannot be gated on noTargetDir. It runs after the
    // clobber gate because -n and --update=none skip such a target
    // silently at exit 0, and a backup renames the target aside first, so
    // -b installs over it instead. With --no-copy a move across mounts meets
    // the other device first (all GNU 9.7).
    if (
      srcIsDir &&
      targetIsDir &&
      versionReaddir !== undefined &&
      !backupDisplaces(flags.backup) &&
      !(across && flags.noCopy)
    ) {
      let children: string[]
      try {
        children = await versionReaddir(target)
      } catch (err) {
        if (!isFsError(err)) throw err
        // Reading it as "empty" would clobber a directory whose contents
        // could not be verified.
        errors.push(replaceError(src, target, strerrorOf(err), across))
        continue
      }
      if (children.length > 0) {
        errors.push(replaceError(src, target, posixPhrase('ENOTEMPTY'), across))
        continue
      }
    }
    // The reveal guard answers before the backup so a refused move
    // cannot leave the destination renamed aside; only a directory
    // source has anything below it to re-anchor, so a file passes. The
    // dispatcher is asked then too: only it judges what is in it.
    if (guard !== undefined && srcIsDir) {
      try {
        guard(src, target)
        if (copies !== undefined && !across && backupDisplaces(flags.backup))
          await copies.dispatch('rename', src, [target], { admit_only: true })
      } catch (err) {
        if (!isFsError(err)) throw err
        errors.push(moveError(src, target, strerrorOf(err)))
        continue
      }
    }
    const backupStrategy =
      copies !== undefined
        ? { rename: (a: PathSpec, b: PathSpec) => renameLink(copies, a, b) }
        : move
    if (across && flags.noCopy) {
      // GNU renames the target aside before its rename meets the other
      // device, and leaves it there (coreutils 9.7).
      const made = await makeBackup(
        policy,
        backupStrategy,
        stat,
        versionReaddir,
        target,
        errors,
        copies,
        src,
      )
      if (made.ok) errors.push(moveError(src, target, posixPhrase('EXDEV')))
      continue
    }
    const sourceLink = copies !== undefined && copies.links.statAt(src.virtual) !== null
    // Refuse an undeletable source before a backup moves the target aside.
    if (isPrimitiveMove(move) && !sourceLink) {
      try {
        move.checkUnlink?.(src)
      } catch (err) {
        if (!isFsError(err)) throw err
        errors.push(moveError(src, target, strerrorOf(err)))
        continue
      }
    }
    // Across mounts the tree is copied file by file, so the source's mount is
    // asked, and the tree listed, before a backup or a removal touches the
    // destination. A directory the mount cannot list is GNU's `cannot access`
    // line, the source and the destination left as they were (GNU has made
    // the destination directory by then).
    let listed: { path: string; kind: FileType }[] | null = null
    if (isPrimitiveMove(move) && srcIsDir && !sourceLink) {
      await beforeFullWalk(dispatch, src, 'mv', { directory: true })
      const unlisted: string[] = []
      listed = await walk(move.readdir, stat, src, 'mv', unlisted, undefined, concurrentReads)
      if (unlisted.length > 0) {
        errors.push(...unlisted)
        continue
      }
    }
    // A cross-mount move removes the target first, and a pipe cannot be
    // removed: GNU stops there, keeping the source (`mv f >(cat)`).
    if (
      across &&
      targetExists &&
      !targetIsDir &&
      !sourceLink &&
      (await targetIsFifo(stat, target))
    ) {
      errors.push(replaceError(src, target, posixPhrase('EPERM'), across))
      continue
    }
    const made = await makeBackup(
      policy,
      backupStrategy,
      stat,
      versionReaddir,
      target,
      errors,
      copies,
      src,
    )
    if (!made.ok) continue
    if (copies !== undefined && sourceLink) {
      try {
        await renameLink(copies, src, target)
      } catch (err) {
        if (!isFsError(err)) throw err
        errors.push(moveError(src, target, strerrorOf(err)))
        continue
      }
      if (across && flags.verbose) {
        // A link moved to another mount crosses devices, which GNU does by
        // copying it and removing the original, and -v says both (coreutils
        // 9.7).
        lines.push(transferLine(src, target, made.backup, 'mv'))
        lines.push(`removed '${src.rawPath}'`)
        created.add(keyOf(target))
        continue
      }
    } else if (isPrimitiveMove(move)) {
      if (targetErr === 'ENOENT') {
        // GNU's rename meets the absent parent before it falls back to a
        // copy across devices.
        errors.push(moveError(src, target, posixPhrase(targetErr)))
        continue
      }
      if (targetIsDir && made.backup === null) {
        // GNU removes the target before it copies across devices, so an
        // empty directory there is made anew (-v: `created directory`).
        try {
          await move.rmdir(target)
        } catch (err) {
          if (!isFsError(err)) throw err
          errors.push(replaceError(src, target, strerrorOf(err), across))
          continue
        }
      }
      // Across mounts GNU copies and then removes, and -v says so entry by
      // entry instead of `renamed` (coreutils 9.7). The copy keeps each
      // entry's mode, owner and times, as a rename would.
      const verbose = flags.verbose ? lines : undefined
      const entries = listed ?? (await walk(move.readdir, stat, src))
      reads?.(filesOf(src, entries))
      const keeper = dispatch !== undefined ? new Keeper(MOVE_KEEPS, stat, dispatch) : null
      const copiedAll = await copyEntries('mv', move, stat, src, target, entries, errors, {
        copies,
        lines: verbose,
        rootBackup: made.backup,
        keeper,
      })
      await keeper?.finish()
      // GNU keeps the whole source tree when any copy failed; the
      // destination keeps the entries that landed.
      if (!copiedAll) continue
      const removedAll = await removeEntries(move, stat, src, entries, errors, verbose, mountRoot)
      // GNU leaves the copied destination in place and reports the source
      // entries it could not remove.
      if (!removedAll) continue
      if (!srcIsDir) created.add(keyOf(target))
      continue
    } else {
      try {
        await move.rename(src, target)
      } catch (err) {
        // A walk that moved what it listed found the source holding a child
        // written since: as in GNU's move across devices, the source is
        // what could not be removed.
        if (
          (err as { code?: string }).code === 'ENOTEMPTY' &&
          errorVirtualPath(err) === src.virtual
        ) {
          errors.push(`mv: cannot remove '${src.rawPath}': ${strerrorOf(err)}`)
          continue
        }
        if (err instanceof MoveError) {
          errors.push(`mv: cannot remove '${src.rawPath}': ${strerrorOf(err.error)}`)
          errors.push(
            `mv: rollback of '${target.rawPath}' incomplete: ${err.recoveryReason}; destination may remain`,
          )
          if (!srcIsDir && !err.recovered) created.add(keyOf(target))
          continue
        }
        if (!isFsError(err)) throw err
        // A stale key inside a walk is named; other refusals, the operand.
        const stale = isStaleWrite(err)
        const inner = stale ? innerSuffix(src, err) || innerSuffix(target, err) : ''
        const from = withInner(src.rawPath, inner)
        if (isLandedMove(err)) {
          // Report the source refusal even when compensation reverted the copy.
          errors.push(`mv: cannot remove '${from}': ${strerrorOf(err)}`)
          if (!srcIsDir && err.recovered !== true) created.add(keyOf(target))
          if (err.recovered === false) {
            const reason = err.recoveryError ?? err.recoveryReason ?? 'cleanup incomplete'
            errors.push(
              `mv: rollback of '${target.rawPath}' incomplete: ${reason}; destination may remain`,
            )
          }
          continue
        }
        if (err instanceof InvalidNameError) {
          errors.push(intoItself(src, target))
          continue
        }
        // A backend rename that refuses (e.g. a destination whose parent
        // chain is not all directories) is one failed operand, not an
        // aborted command: GNU reports it and keeps going with the
        // remaining sources.
        const to = withInner(target.rawPath, inner)
        // A refused write names the end that changed; its path is spelt as typed or resolved.
        const lost = errorVirtualPath(err)
        const atTarget = underPath(lost, target.virtual) || underPath(lost, virtualOf(target))
        const changed = !stale ? '' : `'${atTarget ? to : from}' `
        errors.push(`mv: cannot move '${from}' to '${to}': ${changed}${strerrorOf(err)}`)
        continue
      }
    }
    if (!srcIsDir) created.add(keyOf(target))
    if (flags.verbose) {
      let line = `renamed '${src.rawPath}' -> '${target.rawPath}'`
      if (made.backup !== null) line += ` (backup: '${made.backup.rawPath}')`
      lines.push(line)
    }
  }
  const output: ByteSource | null = lines.length > 0 ? encodeText(lines.join('\n') + '\n') : null
  return [
    output,
    new IOResult({
      stderr: stderrOf(errors),
      exitCode: errors.length > accepted.length ? 1 : 0,
    }),
  ]
}

/** Whether a move's existing target is a pipe (a process substitution's
 * descriptor). Mirrors Python's _target_is_fifo. */
async function targetIsFifo(stat: StatFn, target: PathSpec): Promise<boolean> {
  try {
    return isFifo(await stat(target))
  } catch (err) {
    if (!isFsError(err)) throw err
    logger.debug?.(`mv: target ${target.virtual} gave no stat: ${String(err)}`)
    return false
  }
}

/**
 * An mv line moves each source with everything under it, never through a
 * link, into the directory `-t` names if it names one. Mirrors Python's
 * `facts`.
 */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  return new LineFacts({
    follows: Follow.NONE,
    subtree: true,
    moveTarget: fl.asStr('target_directory') ?? null,
  })
}
