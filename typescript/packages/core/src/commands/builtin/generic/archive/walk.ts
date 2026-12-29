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

import type { LinkView, MountView } from '../../../../view/types.ts'
import {
  type FileStat,
  FileType,
  LINK_TARGET_KEY,
  PathSpec,
  type StatFn,
} from '../../../../types.ts'
import { mountKey } from '../../../../utils/key_prefix.ts'
import { isEnotdir, isFsError, isMissingPath, isRefusal } from '../../../../errors/fs.ts'
import { classify } from '../../../../errors/classify.ts'
import { statEpoch } from '../../../../utils/dates.ts'
import { CycleError } from '../../../../utils/path.ts'
import { posixMode } from '../../../../utils/stat_view.ts'
import { rstripSlash, stripSlash } from '../../../../utils/slash.ts'
import type { Entry, MemberKind, Problem, Scan, Walked } from './types.ts'
import { linkLocation } from '../../utils/links.ts'
import { compareCodePoints } from '../../../../utils/sort.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { getLogger } from '../../../../utils/log.ts'
import { YieldBudget } from '../../../../io/yield_budget.ts'
import { callerSignal } from '../../../../context/session_context.ts'
import type { SiblingReads } from '../../../../workspace/planner/walk.ts'

const logger = getLogger('mirage.commands.builtin.generic.archive.walk')

// A mount boundary is a filesystem boundary, so both archivers stop at
// one and say so in GNU tar's --one-file-system wording. Descending
// would archive by accident exactly what the mount-root refusal forbids
// on purpose.
export const OTHER_FILESYSTEM = 'file is on a different filesystem; not dumped'

export type WalkFn = (path: PathSpec, findType: string) => Promise<Walked>
export type DirProbe = (path: PathSpec) => Promise<boolean>

// How an archiver lists the operands of one line: `subtree` lists one, and
// `reads` holds the listings read ahead of it, which run on past its end into
// the operands after it. Whoever makes one closes `reads` once the last operand
// is scanned. Mirrors Python's `OperandWalk`.
export interface OperandWalk {
  subtree: WalkFn
  reads: SiblingReads
}

// What the shared scan needs from the mount it runs on, plus the two
// knobs the formats disagree about.
export interface ScanOperandDeps {
  stat: StatFn
  walk: WalkFn
  links?: LinkView | null
  mounts?: MountView | null
  // Archive what a symlink points at rather than the link. tar sets
  // this from -h, zip from the absence of -y.
  dereference: boolean
  // Whether a directory contributes its contents as well as itself.
  // Always true for tar, only under -r for zip.
  recurse: boolean
}

function linkTarget(stat: FileStat): string {
  const target = stat.extra[LINK_TARGET_KEY]
  return typeof target === 'string' ? target : ''
}

// A PathSpec for a walked descendant of one operand. The walk reports
// absolute virtual paths; reading their bytes needs the backend key too,
// which is the virtual path with this mount's prefix removed.
function childSpec(virtual: string, root: PathSpec): PathSpec {
  const cut = rstripSlash(root.virtual).length - stripSlash(root.vfsPath).length
  const prefix = rstripSlash(root.virtual.slice(0, cut))
  const slash = virtual.lastIndexOf('/')
  return new PathSpec({
    virtual,
    directory: slash >= 0 ? virtual.slice(0, slash + 1) : '/',
    vfsPath: mountKey(virtual, prefix),
    rawPath: virtual,
  })
}

// Whether two virtual paths are served by the same mount. Outside a
// workspace (no MountView) there is only one mount.
function sameMount(mounts: MountView | null, one: string, other: string): boolean {
  if (mounts === null) return true
  return mounts.rootOf(one) === mounts.rootOf(other)
}

// Every entry under one directory, named under `nameBase`.
//
// Three sources have to be merged because no single one can see them
// all: the backend walk (files and directories), the namespace (its
// symlinks, which a walk for either kind passes over), and the mount table
// (a nested mount, whose keys live in another VFS entirely).
//
// `base` and `nameBase` differ only when a link is being followed: the
// walk runs over the target while the members keep the link's own name.
async function subtree(
  root: PathSpec,
  base: string,
  nameBase: string,
  deps: ScanOperandDeps,
): Promise<[Entry[], string[], string[]]> {
  const walked = base !== root.virtual ? childSpec(base, root) : root
  const found = new Map<string, [MemberKind, string]>()
  const dirs = await deps.walk(walked, 'd')
  for (const virtual of dirs.paths) {
    if (rstripSlash(virtual) !== base) found.set(rstripSlash(virtual), ['dir', ''])
  }
  const files = await deps.walk(walked, 'f')
  for (const virtual of files.paths) {
    found.set(rstripSlash(virtual), ['file', ''])
  }
  // Named under nameBase like the entries, once each (both listings
  // meet the same refusal).
  const unreadable = [...new Set([...(dirs.unreadable ?? []), ...(files.unreadable ?? [])])].map(
    (u) => rstripSlash(nameBase) + rstripSlash(u).slice(rstripSlash(base).length),
  )
  const links = deps.links ?? null
  if (links !== null) {
    for (const [virtual, stat] of links.subtree(base)) {
      found.set(rstripSlash(virtual), ['link', linkTarget(stat)])
    }
  }
  const mounts = deps.mounts ?? null
  // Two lists, because pruning and naming are different questions. A
  // mount the session cannot see still shadows the parent backend's
  // keys, so every descendant prunes; only the ones it may be told
  // about become a member and a "different filesystem" warning, since
  // both hand back the name a hide exists to withhold.
  const crossings = mounts !== null ? mounts.descendants(base) : []
  const visibleCrossings = mounts !== null ? mounts.visibleDescendants(base) : []
  for (const crossing of visibleCrossings) {
    // The mountpoint itself is still an entry, exactly as GNU's
    // --one-file-system keeps the directory and drops its contents.
    found.set(rstripSlash(crossing), ['dir', ''])
  }
  const below = crossings.map((c) => `${rstripSlash(c)}/`)
  const entries: Entry[] = []
  for (const [virtual, [kind, target]] of found) {
    if (below.some((c) => virtual.startsWith(c))) continue
    const named = rstripSlash(nameBase) + virtual.slice(rstripSlash(base).length)
    entries.push({
      namePath: named,
      kind,
      target,
      read: kind === 'file' ? childSpec(virtual, root) : null,
      stamped: kind === 'dir' ? childSpec(virtual, root) : null,
    })
  }
  entries.sort((a, b) => compareCodePoints(a.namePath, b.namePath))
  return [entries, visibleCrossings.map((c) => rstripSlash(c)), unreadable]
}

// Whether a link leads to a directory its own name runs through. `virtual` is
// the link's name, at or below the operand `root`.
function leadsBack(links: LinkView, root: PathSpec, virtual: string, target: string): boolean {
  const base = rstripSlash(root.virtual) || '/'
  let above = virtual
  while (above !== base) {
    above = above.slice(0, above.lastIndexOf('/')) || '/'
    if (links.resolve(above) === target) return true
  }
  return false
}

// What dereferencing puts in the archive in place of one symlink.
//
// The member keeps the link's own name and takes the target's content,
// which is what dereferencing means. The entries can be links in turn, for
// the caller to follow. Two links resolving to the same file are not a loop
// and both are archived. A chain `resolve` refuses is ELOOP, and so is a link
// back to a directory its own name runs through, which is where the real tools
// diverge: GNU tar follows one until its disk or its stack is full, and
// Info-ZIP until the kernel stops it 40 links down. Both archivers stop at the
// first turn here, as `find -L` does, with everything the loop holds already
// archived once. The third return value is why the link was unreachable, empty
// when it was not; the fourth names the directories below the target the walk
// could not open.
async function follow(
  virtual: string,
  root: PathSpec,
  deps: ScanOperandDeps,
): Promise<[Entry[], string[], string, string[]]> {
  const links = deps.links ?? null
  if (links === null) return [[], [], '', []]
  let target: string
  try {
    target = links.resolve(virtual)
  } catch (e) {
    if (!(e instanceof CycleError)) throw e
    return [[], [], posixPhrase('ELOOP'), []]
  }
  if (!sameMount(deps.mounts ?? null, virtual, target)) return [[], [OTHER_FILESYSTEM], '', []]
  const spec = childSpec(target, root)
  let targetStat: FileStat
  try {
    targetStat = await deps.stat(spec)
  } catch (err) {
    return [[], [], statProblem(err), []]
  }
  if (targetStat.type !== FileType.DIRECTORY) {
    return [[{ namePath: virtual, kind: 'file', read: spec, size: targetStat.size }], [], '', []]
  }
  if (!deps.recurse) return [[{ namePath: virtual, kind: 'dir', stamped: spec }], [], '', []]
  if (leadsBack(links, root, virtual, target)) return [[], [], posixPhrase('ELOOP'), []]
  const [entries, crossings, unreadable] = await subtree(root, target, virtual, deps)
  return [
    [{ namePath: virtual, kind: 'dir', stamped: spec }, ...entries],
    crossings.map(() => OTHER_FILESYSTEM),
    '',
    unreadable,
  ]
}

// The problems for directories a walk could not open. A rule refused each
// one. tar prints the reason after "Cannot open: " and fails the run;
// Info-ZIP stores the directory and is silent.
// The phrase a member whose stat failed is reported with: a plain file in
// its chain or a refusal keeps its errno, a path no mount owns reads as
// missing. Any other failure, a store's own among them, is thrown on: a member
// left out for it would pass for one that is not there. Mirrors Python's
// _stat_problem and the except clause around it.
function statProblem(err: unknown): string {
  if (isMissingPath(err)) return posixPhrase('ENOENT')
  if (isEnotdir(err) || isRefusal(err)) return posixPhrase(classify(err) ?? 'ENOENT')
  throw err
}

function unreadableProblems(closed: readonly string[]): Problem[] {
  return closed.map((path) => ({ path, reason: posixPhrase('EACCES'), unreadable: true }))
}

/**
 * `stat` for a line's operands, asked together as the first is, as many at a
 * time as their mount takes. A link's own row is the namespace's, so no mount
 * is asked for one. The directories among them that contribute their contents
 * (`descends`) are the ones `reads` lists ahead. Mirrors Python's
 * stat_operands.
 */
export function statOperands(
  stat: StatFn,
  paths: readonly PathSpec[],
  links: LinkView | null,
  mounts: MountView | null,
  reads: SiblingReads,
  descends: (path: PathSpec) => boolean,
): StatFn {
  if (mounts === null) return stat
  const alone = new Set(paths.filter((path) => !descends(path)).map((path) => path.virtual))
  return reads.stats(
    stat,
    paths.filter(
      (path) => path.walkError === null && (links?.statAt(path.virtual) ?? null) === null,
    ),
    (virtual) => !alone.has(virtual),
    mounts.rootOf,
  )
}

/**
 * Everything one operand contributes to an archive.
 *
 * This is the whole of what tar and zip share: which paths go in, what each
 * one is, and which of them could not be reached. The two formats disagree
 * about the defaults, not the traversal, so both are parameters: tar stores a
 * symlink unless `-h` says to follow it and always descends, zip follows
 * unless `-y` says otherwise and only descends under `-r`.
 */
export async function scanOperand(path: PathSpec, deps: ScanOperandDeps): Promise<Scan> {
  const base = rstripSlash(path.virtual) || '/'
  let entries: Entry[] = []
  let crossings: string[] = []
  const problems: Problem[] = []
  const links = deps.links ?? null
  const linkStat = links !== null ? links.statAt(path.virtual) : null
  if (linkStat !== null && !deps.dereference) {
    entries.push({ namePath: base, kind: 'link', target: linkTarget(linkStat) })
  } else if (linkStat !== null) {
    const [followed, why, unreachable, closed] = await follow(base, path, deps)
    if (unreachable !== '') {
      return {
        entries: [],
        crossings: [],
        problems: [{ path: base, reason: unreachable, fatal: true }],
        missing: true,
      }
    }
    for (const item of followed) entries.push(item)
    for (const item of why.map((reason) => ({ path: base, reason }))) problems.push(item)
    for (const item of unreadableProblems(closed)) problems.push(item)
  } else {
    let rootStat: FileStat
    try {
      rootStat = await deps.stat(path)
    } catch (err) {
      return {
        entries: [],
        crossings: [],
        problems: [{ path: base, reason: statProblem(err), fatal: true }],
        missing: true,
      }
    }
    if (rootStat.type !== FileType.DIRECTORY) {
      entries.push({
        namePath: base,
        kind: 'file',
        read: path,
        size: rootStat.size,
        found: rootStat,
      })
    } else {
      entries.push({ namePath: base, kind: 'dir', stamped: path, found: rootStat })
      if (deps.recurse) {
        try {
          const [below, found, closed] = await subtree(path, base, base, deps)
          for (const item of below) entries.push(item)
          crossings = found
          for (const item of unreadableProblems(closed)) problems.push(item)
        } catch (err) {
          if (!isFsError(err)) throw err
          // The operand itself would not open: it is reported as a
          // directory below it would be.
          problems.push({
            path: base,
            reason: posixPhrase(classify(err) ?? 'EACCES'),
            unreadable: true,
          })
        }
      }
    }
  }
  if (deps.dereference && links !== null) {
    const expanded: Entry[] = []
    const budget = new YieldBudget(callerSignal())
    // What a link leads to takes its place, links of its own included.
    const left = [...entries].reverse()
    for (let entry = left.pop(); entry !== undefined; entry = left.pop()) {
      await budget.run()
      if (entry.kind !== 'link') {
        expanded.push(entry)
        continue
      }
      const [followed, why, unreachable, closed] = await follow(entry.namePath, path, deps)
      if (unreachable !== '') {
        problems.push({ path: entry.namePath, reason: unreachable, fatal: true })
        continue
      }
      for (const item of followed.reverse()) left.push(item)
      for (const item of why.map((reason) => ({ path: entry.namePath, reason })))
        problems.push(item)
      for (const item of unreadableProblems(closed)) problems.push(item)
    }
    entries = expanded
  }
  return { entries, crossings, problems, missing: false }
}

/** When a link itself last changed; null where no time is kept. */
export function linkTime(links: LinkView | null, name: string): number | null {
  const link = links === null ? null : links.statAt(linkLocation(links, name))
  return link === null ? null : statEpoch(link.modified)
}

/**
 * What an archive records of a file or a directory from its stat: its
 * modification time, permission bits and size, none where the backend keeps
 * them not; `path` is null for a link, and `row` its stat where the scan kept
 * one. Mirrors Python's `recorded_stamp`.
 */
export async function recordedStamp(
  stat: StatFn,
  path: PathSpec | null,
  row: FileStat | null = null,
): Promise<[number | null, number | null, number | null]> {
  if (path === null) return [null, null, null]
  try {
    row ??= await stat(path)
  } catch (err) {
    if (!isFsError(err)) throw err
    logger.debug?.(`no stamp for ${path.virtual}: ${String(err)}`)
    return [null, null, null]
  }
  return [statEpoch(row.modified), posixMode(row) & 0o7777, row.size]
}
