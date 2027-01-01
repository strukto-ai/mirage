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

import { IOResult, type ByteSource } from '../../../../io/types.ts'
import {
  LineFacts,
  type PathSpec,
  type CopyStrategy,
  type FileStat,
  type NativeMove,
  type ReaddirFn,
  type StatFn,
} from '../../../../types.ts'
import { UsageError } from '../../../errors.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { beforeFullWalk } from '../../utils/tree.ts'
import { usageHint } from '../../../spec/usage.ts'
import type { FlagView } from '../../../spec/flag_view.ts'
import { backendKeyDefault, copyTargets } from '../../utils/copy.ts'
import { errorVirtualPath, fsStrerror, isFsError } from '../../../../errors/fs.ts'
import { attachedStat, isStdin } from '../../utils/stream.ts'
import type { MountRoot } from '../../../../view/types.ts'
import { SiblingReads } from '../../../../workspace/planner/walk.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import type { FsCondition } from '../../../../errors/types.ts'
import { sessionUmask } from '../../../../context/session_context.ts'
import { type CpFlags, type TransferLinks, type TransferPolicy, isPrimitiveCopy } from './types.ts'
import { after } from './flags.ts'
import type { CpRun } from './run.ts'
import { copySource } from './source.ts'
import { Keeper, attributesOnly } from './attributes.ts'
import { stderrOf } from './messages.ts'
import { splitOperands, targetDirError, destKind, parentedTargets } from './operands.ts'
import { prompter, updateGates, destStat, backupDisplaces, forced } from './overwrite.ts'
import { renameLink, unlinked, renamed } from './links.ts'
import { hardLinkRefused } from './linked.ts'
import { SourceTrees, apartSources } from './walk.ts'
import { refuseClone, attachedRead } from './transfer.ts'

// Copy sources to a destination, fanning out into a directory. NativeCopy
// uses backend copy/find operations for an efficient same-store copy.
// PrimitiveCopy handles cross-mount copies by walking via readdir/stat and
// applying mkdir or write(read(...)) to each entry. --update/--backup
// force the per-entry native loop (a whole-tree dirCopy cannot honor
// per-file decisions).
export async function cpGeneric(
  paths: PathSpec[],
  stat: StatFn,
  strategy: CopyStrategy,
  flags: CpFlags,
  backendKey?: (path: PathSpec) => string,
  readdir?: ReaddirFn,
  // The link standing at the name a destination was typed as, its own row,
  // null where none stands (the router has followed the operand by the time
  // cp runs); undefined outside a workspace. Mirrors Python's link_at.
  linkAt?: (path: PathSpec) => FileStat | null,
  // The namespace's links and the dispatcher that makes them, so a link is copied
  // as a link where the policy says to; undefined outside a workspace, where
  // no link can stand.
  copies?: TransferLinks,
  // Where -i reads its answers.
  stdin?: ByteSource | null,
  // The command's dispatcher, which lets a source's mount refuse a tree
  // copied file by file; undefined outside a workspace.
  dispatch?: DispatchFn,
  // The session's creation mask, which a new copy's mode is under; the live
  // session's when undefined.
  umask?: number,
  // The working directory a typed --parents prefix resolves against.
  cwd = '/',
  // The mount a path lives on, which a -l link cannot leave; undefined where
  // one mount holds every path.
  deviceOf?: (path: string) => string,
  // Whether a source's mount copies it to its target by itself, so nothing
  // reads it; undefined where every source may be read.
  duplicates?: (src: PathSpec, target: PathSpec) => boolean,
  // Told the files a copy that skips none is about to read, in order.
  reads?: (files: readonly PathSpec[]) => void,
  // How many folders the mount serving a path lists at once, and how many
  // sources it is asked for together.
  concurrentReads?: (path: string) => number,
  // The mount serving a path; undefined where one serves every source.
  rootOf?: MountRoot,
  // The listing and the stat one walk of a source's tree takes
  // (`subtreeWalk`); undefined walks with the strategy's own.
  walker?: () => readonly [ReaddirFn, StatFn],
  answers?: (path: string, name: string) => boolean,
): Promise<[ByteSource | null, IOResult]> {
  const keyOf = backendKey ?? backendKeyDefault
  let sources: PathSpec[]
  let dst: PathSpec
  try {
    ;[sources, dst] = splitOperands('cp', paths, flags.targetDir, flags.noTargetDir)
  } catch (refused) {
    if (!(refused instanceof UsageError)) throw refused
    throw after(flags.warnings, refused)
  }
  if (
    isPrimitiveCopy(strategy) &&
    flags.dereference !== 'never' &&
    sources.some((src) => isStdin(src, false))
  ) {
    // A source naming standard input copies what the descriptor has open,
    // its bytes read off the descriptor, never store to store.
    const attached = stdin ?? null
    const backendRead = strategy.read
    stat = attachedStat(stat, attached)
    strategy = {
      write: strategy.write,
      mkdir: strategy.mkdir,
      readdir: strategy.readdir,
      read: (path) => attachedRead(backendRead, attached, path),
    }
  }
  const following = destStat(stat, copies)
  let dstIsDir: boolean
  let dstExists: boolean
  let dstErr: FsCondition | null = null
  if (flags.targetDir !== null) {
    const err = await targetDirError('cp', following, dst)
    if (err !== null) {
      return [null, new IOResult({ stderr: stderrOf([...flags.warnings, err]), exitCode: 1 })]
    }
    dstIsDir = true
    dstExists = true
  } else if (flags.noTargetDir) {
    dstIsDir = false
    dstExists = true
  } else {
    const probe = await destKind(following, dst)
    dstExists = probe.exists
    dstIsDir = probe.isDir
    dstErr = probe.condition
  }
  if (flags.parents && !dstIsDir) {
    return [
      null,
      new IOResult({
        stderr: stderrOf([
          ...flags.warnings,
          'cp: with --parents, the destination must be a directory',
          usageHint('cp'),
        ]),
        exitCode: 1,
      }),
    ]
  }
  let versionReaddir = readdir
  if (versionReaddir === undefined && isPrimitiveCopy(strategy)) {
    versionReaddir = strategy.readdir
  }
  if (
    !isPrimitiveCopy(strategy) ||
    flags.noClobber ||
    flags.interactive ||
    updateGates(flags.update) ||
    flags.link !== null ||
    flags.attributesOnly ||
    flags.reflink === 'always'
  )
    reads = undefined
  const kept = new Set(
    [...flags.preserve].filter((word) =>
      ['mode', 'ownership', 'timestamps', 'xattr'].includes(word),
    ),
  )
  const keeper =
    dispatch !== undefined
      ? new Keeper(kept, stat, dispatch, umask ?? sessionUmask(), flags.defaultMode)
      : null
  const cloning = flags.reflink === 'always' && !flags.attributesOnly && flags.link === null
  if (flags.attributesOnly && dispatch !== undefined) {
    strategy = attributesOnly(strategy, stat, dispatch)
    // What the relay copies where a link leads off the copy's mount moves no
    // bytes either; a backup still copies them.
    if (copies !== undefined) {
      copies = {
        ...copies,
        content: attributesOnly(copies.relay, copies.relayStat, dispatch),
      }
    }
  }
  // A backup under --attributes-only renames the destination aside, so the
  // copy then makes a new empty file: copying it would go
  // through the strategy, which moves no bytes.
  const aside: NativeMove | null =
    flags.attributesOnly && copies !== undefined
      ? { rename: (a: PathSpec, b: PathSpec) => renameLink(copies, a, b) }
      : null
  const unlink =
    flags.removeDestination && dispatch !== undefined
      ? (path: PathSpec) => unlinked(dispatch, path)
      : null
  const errors: string[] = [...flags.warnings]
  const accepted: string[] = []
  const policy: TransferPolicy = {
    cmdName: 'cp',
    noClobber: flags.noClobber,
    update: flags.update,
    backup: flags.backup,
    suffix: flags.suffix,
    ask: flags.interactive ? prompter('cp', stdin ?? null, errors, accepted) : null,
    rename: dispatch !== undefined ? (src, dst) => renamed(dispatch, src, dst) : null,
  }
  const wholeTrees =
    !isPrimitiveCopy(strategy) &&
    strategy.dirCopy !== undefined &&
    !(
      flags.noClobber ||
      flags.interactive ||
      updateGates(flags.update) ||
      backupDisplaces(flags.backup) ||
      keeper?.perEntry === true ||
      unlink !== null ||
      cloning
    )
  const lines: string[] = []
  const announced = flags.verbose ? lines : undefined
  const removeRefused =
    flags.force && dispatch !== undefined
      ? (path: PathSpec) => forced(dispatch, announced, path)
      : null
  const refuseLink =
    flags.link === 'hard'
      ? (src: PathSpec, dst: PathSpec): Promise<boolean> =>
          hardLinkRefused(
            flags,
            deviceOf ?? null,
            stat,
            unlink,
            dispatch !== undefined ? (path: PathSpec) => unlinked(dispatch, path) : null,
            errors,
            announced,
            src,
            dst,
          )
      : null
  const clone = cloning
    ? (src: PathSpec, dst: PathSpec): Promise<void> =>
        refuseClone(
          deviceOf ?? null,
          policy,
          stat,
          versionReaddir,
          dispatch,
          unlink,
          removeRefused,
          copies,
          errors,
          announced,
          src,
          dst,
        )
    : null
  const guardsCreated = !(
    flags.noClobber ||
    updateGates(flags.update) ||
    flags.backup === 'numbered'
  )
  let pairs: [PathSpec, PathSpec][]
  try {
    pairs = flags.parents
      ? parentedTargets(sources, dst)
      : copyTargets(sources, dst, dstIsDir, dstExists, dstErr, '.')
  } catch (err) {
    if (!isFsError(err) || flags.warnings.length === 0) throw err
    // What the options earned comes before the target's refusal.
    const said = `cp: ${errorVirtualPath(err)}: ${String(fsStrerror(err))}`
    return [null, new IOResult({ stderr: stderrOf([...flags.warnings, said]), exitCode: 1 })]
  }
  if (!flags.recursive)
    reads?.(
      pairs
        .filter(
          ([src, target]) => keyOf(src) !== keyOf(target) && duplicates?.(src, target) !== true,
        )
        .map(([src]) => src),
    )
  // A copy made earlier on the line may land on a later source, so that one is
  // asked for in its turn. A backup and --parents make names besides the
  // targets, so under them every source is.
  const [together, whole] =
    flags.parents || backupDisplaces(flags.backup)
      ? [[], []]
      : apartSources(pairs, copies?.links, keyOf)
  const look = destStat(
    new SiblingReads(concurrentReads).stats(stat, together, null, rootOf),
    copies,
  )
  const ownWalk = (): readonly [ReaddirFn, StatFn] => {
    if (!isPrimitiveCopy(strategy)) throw new TypeError('cp: only a copy file by file walks')
    return [strategy.readdir, stat]
  }
  // Ask a mount's own walk guard in operand order before starting any
  // later walk. On other mounts the dispatcher's walk-limit checks
  // themselves list the trees, and can run together.
  const ahead =
    flags.recursive && isPrimitiveCopy(strategy)
      ? whole.filter(
          (src) => dispatch === undefined || answers?.(src.virtual, 'before_full_walk') === false,
        )
      : []
  const trees = new SourceTrees(
    walker ?? ownWalk,
    look,
    (src, directory) => beforeFullWalk(dispatch, src, 'cp', { directory }),
    copies?.links,
    ahead,
    concurrentReads,
    rootOf,
  )
  const run: CpRun = {
    flags,
    strategy,
    stat,
    following,
    readdir: versionReaddir,
    keyOf,
    policy,
    trees,
    dst,
    dstKind: { exists: dstExists, isDir: dstIsDir, condition: dstErr },
    cwd,
    stdin: stdin ?? null,
    linkAt,
    copies,
    dispatch,
    deviceOf: deviceOf ?? null,
    keeper,
    aside,
    unlink,
    removeRefused,
    refuseLink,
    clone,
    reads,
    freesNames: backupDisplaces(flags.backup) || unlink !== null,
    wholeTrees,
    guardsCreated,
    errors,
    warned: flags.warnings.length,
    lines,
    announced,
    firstCopy: new Map(),
    firstLink: new Map(),
    created: new Set(),
  }
  for (const [src, target] of pairs) await copySource(run, src, target)
  await keeper?.finish()
  const output: ByteSource | null = lines.length > 0 ? encodeText(lines.join('\n') + '\n') : null
  return [
    output,
    new IOResult({
      stderr: stderrOf(errors),
      exitCode: errors.length > run.warned + accepted.length ? 1 : 0,
    }),
  ]
}

/**
 * A cp line reads below its sources when it copies recursively (`-r`, `-R`,
 * `-a`), and copies into the directory `-t` names if it names one. Mirrors
 * Python's `facts`.
 */
export function facts(fl: FlagView, _operands: readonly (string | PathSpec)[]): LineFacts {
  return new LineFacts({
    readsSubtree: ['recursive', 'archive'].some((dest) => fl.asBool(dest)),
    moveTarget: fl.asStr('target_directory') ?? null,
  })
}
