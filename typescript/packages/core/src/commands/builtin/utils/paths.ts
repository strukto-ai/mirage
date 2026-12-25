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

import type { LinkView, ReaddirPath, StatPath } from '../../../view/types.ts'
import type { Files } from '../../../workspace/files.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import type { FileStat } from '../../../types.ts'
import { FileType, LINK_TARGET_KEY, PathSpec, type StatFn } from '../../../types.ts'
import {
  dotWalkError,
  eexist,
  enoent,
  isDotWalkError,
  isMissError,
  isMissingPath,
  isRefusal,
} from '../../../errors/fs.ts'
import { operandSpelling } from '../../../errors/render.ts'
import { type FsError } from '../../../errors/types.ts'
import { respelled } from '../../../utils/key_prefix.ts'
import {
  CycleError,
  dotPrefixes,
  norm,
  parent,
  posixNormpath,
  resolvePath,
} from '../../../utils/path.ts'
import { rstripSlash, stripSlash } from '../../../utils/slash.ts'
import { flagOccurrences } from '../../spec/flag_view.ts'
import type { FlagValue } from '../../spec/types.ts'
import type { FsCondition } from '../../../errors/types.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.commands.builtin.utils.paths')

// What a path is, as its stat answers; null when nothing is there.
//
// A stat's miss is absence, as a lookup's ENOENT is: a store's stat describes
// a directory that deeper keys imply (a prefix store probes the prefix), so
// no listing is asked.
//
// A link loop in the path is absence too: the walk reaches nothing there,
// which is the question this answers, and a diagnostic that has to name
// the errno asks missCondition. Mirrors Python's resolve_path_stat.
export async function resolvePathStat(
  dispatch: DispatchFn,
  path: PathSpec,
  loopsMissing = true,
): Promise<FileStat | null> {
  try {
    const [s] = await dispatch('stat', path)
    return s as FileStat | null
  } catch (exc) {
    if (!isMissError(exc) && !(loopsMissing && (exc as { code?: string }).code === 'ELOOP'))
      throw exc
    return null
  }
}

// Stat via dispatch in the shape the generics' probes take: destKind and
// its kin are written against a backend stat that raises on a miss, so a
// dispatcher answer of nothing becomes ENOENT. Mirrors Python's
// dispatch_stat.
export function dispatchStat(dispatch: DispatchFn): StatFn {
  return async (path: PathSpec) => {
    const [stat] = await dispatch('stat', path)
    if (stat === null || stat === undefined) throw enoent(path)
    return stat as FileStat
  }
}

function statThrough(
  files: Files,
  path: string | PathSpec,
  loopsMissing: boolean,
): Promise<FileStat | null> {
  return resolvePathStat(files.dispatch, PathSpec.fromStrPath(path, undefined, '/'), loopsMissing)
}

async function readdirThrough(files: Files, path: string): Promise<string[]> {
  const [entries] = await files.dispatch('readdir', PathSpec.fromStrPath(path, undefined, '/'))
  return entries as string[]
}

// Stat one path through the session's files, null when absent, wherever it
// lives (`find -L` crosses mounts); undefined outside a workspace. Mirrors
// Python's vfs_stat_path.
export function vfsStatPath(files: Files | undefined, loopsMissing = true): StatPath | undefined {
  return files === undefined ? undefined : (path) => statThrough(files, path, loopsMissing)
}

// List one directory through the session's files, for a walk that crosses a
// mount; undefined outside a workspace. Mirrors Python's vfs_readdir_path.
export function vfsReaddirPath(files: Files | undefined): ReaddirPath | undefined {
  return files === undefined ? undefined : (path) => readdirThrough(files, path)
}

// A dispatcher lookup in the shape a chain walk reads. StatPath answers
// null for a miss, while dotRefusal and its kin read a stat that throws, so
// a command that holds only the lookup (`vfsStatPath`) wraps it here.
// Mirrors Python's stat_or_enoent.
export function statOrEnoent(statPath: StatPath): StatFn {
  return async (path: PathSpec) => {
    const row = await statPath(path)
    if (row === null) throw enoent(path)
    return row
  }
}

/**
 * `path` keyed by its whole virtual path, the shape a command's paths take:
 * the dispatcher routes each one to its mount, so no command derives a mount
 * from a path's key. Mirrors Python's virtual_key.
 */
export function virtualKey(path: PathSpec): PathSpec {
  return new PathSpec({
    virtual: path.virtual,
    directory: path.directory,
    vfsPath: stripSlash(path.virtual),
    pattern: path.pattern,
    resolved: path.resolved,
    rawPath: path.rawPath,
    dotted: path.dotted,
    walkError: path.walkError,
  })
}

/**
 * A command's flags with every path value keyed by its whole virtual path
 * (`virtualKey`): a single path (awk -f) or a list of them (repeated grep -f).
 * Everything else passes through unchanged. Mirrors Python's virtual_flags.
 */
export function virtualFlags(bag: Record<string, FlagValue>): Record<string, FlagValue> {
  const keyed: Record<string, FlagValue> = { ...bag }
  flagOccurrences(keyed).push(...flagOccurrences(bag))
  for (const [key, value] of Object.entries(bag)) {
    if (value instanceof PathSpec) keyed[key] = virtualKey(value)
    else if (Array.isArray(value))
      keyed[key] = value.map((item) => (item instanceof PathSpec ? virtualKey(item) : item))
  }
  return keyed
}

// `path` spelled from its operand as typed, the way GNU names it. Mirrors
// Python's spelled_from.
export function spelledFrom(path: PathSpec, operand: PathSpec): PathSpec {
  return respelled(path, operandSpelling(path.virtual, operand))
}

// A path at, under or above `root`, spelled the way `root` is. Mirrors
// Python's descendant_path.
export function descendantPath(root: PathSpec, virtual: string): PathSpec {
  return spelledFrom(PathSpec.fromStrPath(virtual), root)
}

// Probe a path once for {exists, isDir}. ENOTDIR counts as "does not exist":
// a path whose parent chain runs through a plain file cannot exist. This is
// the probe for a path that is not an operand (an ancestor in a chain walk,
// an overwrite target already paired); an operand itself goes through
// sourceKind or destKind, which keep the ENOTDIR a slashed spelling earns.
// isMissingPath stays ENOENT-only so read-family commands keep reporting
// "Not a directory" verbatim.
export async function entryKind(
  stat: StatFn,
  path: PathSpec,
): Promise<{ exists: boolean; isDir: boolean }> {
  let info: FileStat
  try {
    info = await stat(path)
  } catch (err) {
    const code = (err as { code?: unknown }).code
    if (!isMissingPath(err) && code !== 'ENOTDIR') throw err
    return { exists: false, isDir: false }
  }
  return { exists: true, isDir: info.type === FileType.DIRECTORY }
}

// The nearest ancestor of `path` that exists, and whether it is a
// directory. Walked upward from the immediate parent, as the kernel stops
// resolving at the first component it cannot pass. The mount root always
// exists as a directory and is never stat-ed: a backend that cannot stat
// "/" must not fail every operand under it. Mirrors Python's
// nearest_ancestor.
export async function nearestAncestor(stat: StatFn, path: PathSpec): Promise<[string, boolean]> {
  let node = parent(norm(path.virtual))
  while (node !== '/') {
    const { exists, isDir } = await entryKind(stat, descendantPath(path, node))
    if (exists) return [node, isDir]
    node = parent(node)
  }
  return ['/', true]
}

/**
 * Whether a failed or empty read was a read of a directory.
 *
 * Asked after failure or EOF without bytes: some drivers return an empty
 * stream for directories. Nonempty reads need no extra probe. One that knows
 * says so (gdrive, box, dropbox and disk throw EISDIR), a keyed store answers
 * ENOENT because a directory there is a set of keys rather than an object,
 * and sftp answers with an error carrying no errno at all.
 *
 * Two ways the answer can be yes, in probe-cost order. The code itself costs
 * nothing. The stat is one call and decides, as a lookup does: the store
 * describes a directory deeper keys imply, so a stat that finds nothing means
 * nothing is there. A denied key may be such a directory, but a store that
 * keeps modes refuses to open one its reader is shut out of, as open(2) does,
 * and that refusal stands.
 *
 * A no leaves the original error untouched, so nothing is swallowed: the
 * caller rethrows what the backend said. The probe is broad for that same
 * reason: a probe that fails is a negative probe, never an error to surface.
 * Surfacing one would replace the read's error with one from a call the user
 * never made, and it is the read that failed; each failure it absorbs is
 * logged. Mirrors Python's `read_hit_a_dir`.
 */
export async function readHitADir(
  stat: (path: PathSpec) => Promise<FileStat>,
  path: PathSpec,
  err: unknown,
): Promise<boolean> {
  if ((err as { code?: string } | null)?.code === 'EISDIR') return true
  // The path did not resolve at all, which no reading turns into a
  // directory; its parent may well list the name it simplifies to.
  if (isDotWalkError(err)) return false
  try {
    const row = await stat(path)
    return row.type === FileType.DIRECTORY && !(isRefusal(err) && row.mode !== null)
  } catch (probe) {
    logger.debug?.(`read probe: stat ${path.virtual} failed: ${String(probe)}`)
    return false
  }
}

// The condition a create at an absent path meets in its parent chain: null
// when the immediate parent is a directory, so the path can be made there;
// ENOTDIR when a plain file stands in the chain; ENOENT when a directory
// higher up is the nearest thing there, the components below it being
// absent. For a caller that already knows `target` is not there, which is
// what destKind finds out first. Mirrors Python's absent_dest_error.
export async function absentDestError(stat: StatFn, target: PathSpec): Promise<FsCondition | null> {
  const [node, isDir] = await nearestAncestor(stat, target)
  if (!isDir) return 'ENOTDIR'
  return node === parent(norm(target.virtual)) ? null : 'ENOENT'
}

// The link resolution a dot walk is handed, null while no link exists.
// Mirrors Python's link_follow.
export function linkFollow(links: LinkView | null | undefined): ((path: string) => string) | null {
  return links === null || links === undefined ? null : (path: string) => links.resolve(path)
}

// One link's target, the hop a canonicalizing walk reads, null while no
// link exists. Mirrors Python's link_target.
export function linkTarget(
  links: LinkView | null | undefined,
): ((path: string) => string | null) | null {
  if (links === null || links === undefined) return null
  return (path: string) => {
    const row = links.statAt(path)
    return row === null ? null : (row.extra[LINK_TARGET_KEY] as string)
  }
}

// Whether `virtual` is the path a dotted spelling names: the textual
// simplification, or that simplification taken through the links. The
// kernel walk (`followPaths`) resolves an operand before its command runs,
// every component or all but the last, and the operand it hands on is still
// the one typed. Mirrors Python's _spells.
function spells(
  dotted: string,
  virtual: string,
  follow: ((path: string) => string) | null,
): boolean {
  const spelled = resolvePath(dotted, '/')
  if (spelled === virtual) return true
  if (follow === null) return false
  const trimmed = rstripSlash(dotted)
  const cut = trimmed.lastIndexOf('/')
  const head = trimmed.slice(0, cut)
  const name = trimmed.slice(cut + 1)
  try {
    const whole = resolvePath(follow(dotted), '/')
    const above = follow(head === '' ? '/' : head)
    return virtual === whole || virtual === resolvePath(`${rstripSlash(above)}/${name}`, '/')
  } catch (err) {
    if (err instanceof CycleError) return false
    throw err
  }
}

/**
 * The typed spelling, links before `..`, while it names the path. Mirrors
 * Python's walk_spelling.
 *
 * Without a trailing slash: that is a final `.`, which `dotRefusal` proves,
 * and a store that keeps no directories reads a slashed key as one, so
 * `cat reg/` there was ENOENT, not ENOTDIR.
 */
export function walkSpelling(path: PathSpec, follow: ((path: string) => string) | null): string {
  const dotted = path.dotted
  if (dotted !== null && spells(dotted, path.virtual, follow)) return rstripSlash(dotted) || '/'
  return path.virtual
}

/**
 * The file a target names once its links are resolved, walked as typed, links
 * before `..`, as its open walked it; a loop of links names itself. Mirrors
 * Python's followed_target.
 */
export function followedTarget(path: PathSpec, follow: ((path: string) => string) | null): string {
  if (follow === null) return path.virtual
  try {
    return posixNormpath(follow(walkSpelling(path, follow)))
  } catch (error) {
    if (error instanceof CycleError) return path.virtual
    throw error
  }
}

/**
 * What a path's dot components answer, null when every one resolves.
 *
 * The kernel resolves `.` and `..` against the directory they sit in, so a
 * walk through a missing name fails ENOENT and one through a plain file
 * ENOTDIR (`cat nope/../f`, `cat f.txt/.`), where the textual simplification
 * in `virtual` reached `f` regardless. Each name in front of a dot is proved
 * a directory, in walk order, and one that is not is judged by its chain the
 * way a create is, so a miss under a plain file is ENOTDIR on every store.
 * A link in front of a dot is followed first, as the kernel walks (only
 * bash's `cd` reads `link/..` logically). A trailing slash is a final `.`:
 * an existing name in front of it has to be a directory too (`cat reg/`); a
 * call that creates that name (`creates`: mkdir, symlink) answers EEXIST
 * instead (`mkdir reg/`), however the store keeps the name.
 *
 * Only the path the spelling names is walked: a path derived from it (a
 * child a walker builds, a respelled match) carries the field along but no
 * longer spells it, while the operand the kernel walk followed through a
 * link (`lnk/nope/../f`) still does, which `follow` recognizes. The error
 * names the operand as typed and is a DotWalkError, final for every layer
 * that re-reads a miss. Mirrors Python's dot_refusal.
 */
export async function dotRefusal(
  stat: StatFn,
  path: PathSpec,
  follow: ((path: string) => string) | null = null,
  creates = false,
): Promise<FsError | null> {
  const dotted = path.dotted
  if (dotted === null || !spells(dotted, resolvePath(path.virtual, '/'), follow)) return null
  const proved: string[] = []
  let prefixes: string[]
  try {
    prefixes = dotPrefixes(dotted, follow)
  } catch (err) {
    if (err instanceof CycleError) return dotWalkError(path, 'ELOOP')
    throw err
  }
  for (const prefix of prefixes) {
    if (proved.some((done) => done.startsWith(`${prefix}/`))) continue
    const spec = PathSpec.fromStrPath(prefix)
    const { exists, isDir } = await entryKind(stat, spec)
    if (exists && isDir) {
      proved.push(prefix)
      continue
    }
    if (!exists && (await nearestAncestor(stat, spec))[1]) return dotWalkError(path, 'ENOENT')
    return dotWalkError(path, 'ENOTDIR')
  }
  if (dotted.endsWith('/')) {
    const { exists, isDir } = await entryKind(stat, PathSpec.fromStrPath(path.virtual))
    if (exists && !isDir) return creates ? eexist(path) : dotWalkError(path, 'ENOTDIR')
  }
  return null
}

// Resolve a file a transfer reads or writes (curl -o, wget -O) against the
// session cwd.
export function resolveTarget(o: string | PathSpec, cwd: string): PathSpec {
  return PathSpec.fromStrPath(o, undefined, cwd)
}

// Default a command's path operands the way the shell would: explicit
// operands pass through, otherwise the session cwd becomes the single
// operand. Mirrors Python's default_paths.
export function defaultPaths(paths: PathSpec[], cwd: string): PathSpec[] {
  if (paths.length > 0) return paths
  return [PathSpec.fromStrPath(cwd)]
}
