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

import { walkFind, type WalkFindDeps } from '../../../core/generic/find.ts'
import type { PredNode } from '../../../core/generic/types.ts'
import type { ChildMounts, MountView } from '../../../view/types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { FileType, type PathSpec, type StatFn } from '../../../types.ts'
import { isEnotdir, isMissingPath } from '../../../errors/fs.ts'
import { rstripSlash, compareCodePoints } from '../../../stdlib/str.ts'
import { readdirOp, statOp } from '../generic/crossmount/utils.ts'
import type { DirProbe, OperandWalk, WalkFn } from '../generic/archive/walk.ts'
import type { CommandFiles } from './files.ts'
import { beforeFullWalk } from '../utils/tree.ts'
import { firstRead, SiblingReads, treeWalk } from '../../../workspace/planner/walk.ts'
import { callerSignal } from '../../../context/session_context.ts'
import { getLogger } from '../../../utils/log.ts'
import type { FirstRead, ReadTree, WalkCall } from '../../../workspace/planner/types.ts'

const logger = getLogger('mirage.commands.builtin.generic_bind.archive_io')

function walkWith(
  readdir: WalkFindDeps['readdir'],
  stat: WalkFindDeps['stat'],
  dispatch: DispatchFn | undefined,
  command: string,
): WalkFn {
  return async (p, findType) => {
    if (findType === 'f') await beforeFullWalk(dispatch, p, command, { directory: true })
    const unreadable: string[] = []
    const paths: string[] = []
    const tree: PredNode = { op: 'type', kind: findType }
    for await (const run of walkFind(p, { unreadable, readdir, stat }, { tree })) {
      paths.push(...run)
    }
    return { paths: paths.sort(compareCodePoints), unreadable }
  }
}

/**
 * The listings an archiver's walk reads ahead: one after another on a mount
 * that lists from its own store. A walk with `readTree` asks for each operand
 * as one subtree, and lists a level at a time below one whose mount declines; a
 * lone operand's goes out beside its stat, unless its mount is asked before any
 * walk. Mirrors Python's `_listings`.
 */
function listings(
  mounts: MountView | undefined,
  readTree: ReadTree | undefined,
  signal: AbortSignal | undefined,
): SiblingReads {
  const width = mounts?.concurrentReads
  const paced =
    width === undefined
      ? undefined
      : (virtual: string) => (mounts?.local?.(virtual) === true ? 1 : width(virtual))
  const levels = new SiblingReads(paced, { signal })
  if (readTree === undefined) return levels
  const ahead = firstRead(readTree, mounts)
  const first: FirstRead = {
    ...ahead,
    limit: () => -1,
    known: async (path) =>
      mounts?.answers(path.virtual, 'before_full_walk') !== false || (await ahead.known(path)),
  }
  return new SiblingReads(paced, { whole: true, levels, first, signal })
}

/**
 * The subtree listing tar and zip both walk with.
 *
 * Reuses find's walk so an archiver classifies an entry exactly the way find
 * does (through stat, never by name). The two calls a directory operand makes
 * share one readdir cache, so the second is answered from the index instead of
 * the backend.
 *
 * walkFind stands in for a backend's native find op, so it answers in
 * mount-relative keys; both archivers name members from virtual paths, so they
 * are lifted back here the way findGeneric lifts them. A directory the walk
 * could not open rides along (as the virtual path the walk recorded), so the
 * archiver can report it the way GNU does instead of silently leaving its
 * contents out. The files listed are every file the archiver reads, so the
 * mount that owns the operand may refuse the walk before they are listed.
 */
export function walkOf(
  files: CommandFiles,
  dispatch: DispatchFn | undefined,
  command: string,
  mounts?: MountView,
): OperandWalk {
  const whole = files.answers('read_tree')
  const reads = listings(mounts, whole ? files.readTree : undefined, files.signal)
  // tar and zip read their files once the walk has planned the archive, so
  // the walk keeps every subtree whole for the read-ahead to follow.
  const [readdir, stat] = treeWalk(
    files.readTree,
    files.readdir,
    files.stat,
    whole,
    files.signal,
    -1,
    undefined,
    reads,
  )
  return { subtree: walkWith((spec) => readdir(spec), stat, dispatch, command), reads }
}

/**
 * The directory probe tar's `-C` check uses.
 *
 * Two channels, because a stat miss alone is not absence: on a prefix store
 * a directory is the set of keys under it and nothing answers stat for it,
 * so a readdir that returns anything is the second and deciding opinion.
 */
function isDirWith(stat: StatFn, readdir: (p: PathSpec) => Promise<string[]>): DirProbe {
  return async (p) => {
    try {
      return (await stat(p)).type === FileType.DIRECTORY
    } catch (err) {
      if (!isMissingPath(err) && !isEnotdir(err)) throw err
      logger.debug?.(`archive: ${p.virtual} does not stat; asking readdir`)
    }
    try {
      return (await readdir(p)).length > 0
    } catch (err) {
      if (!isMissingPath(err) && !isEnotdir(err)) throw err
      logger.debug?.(`archive: ${p.virtual} is not a directory on either channel: ${String(err)}`)
      return false
    }
  }
}

export function isDirOf(files: CommandFiles): DirProbe {
  return isDirWith(files.stat, (p) => files.readdir(p))
}

/**
 * One directory as its own backend lists it, through the dispatcher.
 *
 * The dispatcher adds the names the namespace owes a directory (nested mount roots
 * and symlinks) to every listing. The archive scan adds those itself, from
 * the same tables, and a walk that followed one would descend into a link's
 * target under the link's name or into a mount the scan must not cross, so
 * they are left to the scan.
 */
function ownListing(
  readdir: WalkCall<string[]>,
  owed: ChildMounts | undefined,
): (p: PathSpec) => Promise<string[]> {
  return async (p) => {
    const entries = await readdir(p)
    if (owed === undefined) return entries
    const names = new Set(owed(p.virtual))
    return entries.filter((entry) => {
      const trimmed = rstripSlash(entry)
      return !names.has(trimmed.slice(trimmed.lastIndexOf('/') + 1))
    })
  }
}

/**
 * The subtree listing tar and zip walk with when a line spans mounts.
 *
 * Every directory is listed on the mount that owns it, so operands from
 * several mounts go into one archive, and find's walk classifies what it
 * lists exactly as it does on one backend. `readTree` is the walk's subtree
 * read (`dispatchedReadTree`); undefined lists every directory.
 */
export function relayWalkOf(
  dispatch: DispatchFn,
  owed: ChildMounts | undefined,
  command: string,
  readTree?: ReadTree,
  mounts?: MountView,
): OperandWalk {
  const signal = callerSignal()
  const reads = listings(mounts, readTree, signal)
  const [readdir, stat] = treeWalk(
    readTree,
    readdirOp(dispatch),
    statOp(dispatch),
    true,
    signal,
    -1,
    undefined,
    reads,
  )
  return { subtree: walkWith(ownListing(readdir, owed), stat, dispatch, command), reads }
}

// The directory probe tar's `-C` check uses when a line spans mounts.
export function relayIsDirOf(dispatch: DispatchFn): DirProbe {
  return isDirWith(statOp(dispatch), readdirOp(dispatch))
}
