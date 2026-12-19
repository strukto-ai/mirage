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

import { classify } from '../../../errors/classify.ts'
import { bindCaller, currentCaller } from '../../../context/session_context.ts'
import { abortable, mergeSignals } from '../../../utils/abort.ts'
import { asyncContextIsolatesTasks } from '../../../utils/async_context.ts'
import { YieldBudget } from '../../../io/yield_budget.ts'
import { isEnotdir, isFsError } from '../../../errors/fs.ts'
import { type FsCondition, type WalkDeclinedError, WalkLimitError } from '../../../errors/types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import type { MountView } from '../../../view/types.ts'
import { UsageError } from '../../errors.ts'
import { WALK_ROWS } from '../constants.ts'
import { rstripSlash, stripSlash } from '../../../utils/slash.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.commands.builtin.utils.tree')

// The conditions under which a guard's path reaches no directory to walk.
const REPORTED_BY_WALK: ReadonlySet<FsCondition> = new Set([
  'ENOENT',
  'ENOTDIR',
  'ELOOP',
  'EACCES',
  'EPERM',
])

export type ReadTree = (
  path: PathSpec,
  limit?: number,
  level?: boolean,
  remainingDepth?: number,
) => Promise<Map<string, FileStat> | null>

export type WalkTree = (path: PathSpec) => Promise<AsyncIterable<[string, FileStat][]> | null>

export type WalkCall<R> = (
  path: PathSpec,
  nofollow?: boolean,
  limit?: number,
  remainingDepth?: number,
) => Promise<R>

type DirectoryLevel = [Map<string, FileStat>, string[]] | null
type SiblingReads = Map<string, Promise<LevelOutcome>>
type LevelOutcome = { answer: DirectoryLevel } | { error: unknown }

/**
 * Let the mount that owns `path` refuse a command about to read every file
 * under it. The mount is asked at the resolved path: the command already
 * judged the spelling it was typed in, and reports a path that reaches no
 * directory (missing, not one, a link loop) itself. The mount refuses by
 * rejecting, which becomes the command's own error, `command: message` and
 * its trouble status, `exitCode` (1, or 2 for a command whose 1 says its
 * operands differ), on one mount or across several; any other filesystem
 * error stays one. Mirrors Python's `before_full_walk`.
 */
export async function beforeFullWalk(
  dispatch: DispatchFn | undefined,
  path: PathSpec,
  command: string,
  exitCode = 1,
): Promise<void> {
  if (dispatch === undefined) return
  try {
    await dispatch('before_full_walk', PathSpec.fromStrPath(path.virtual))
  } catch (err) {
    const condition = classify(err)
    if (condition !== null && REPORTED_BY_WALK.has(condition)) {
      logger.debug?.(`walk guard at ${path.virtual}: ${String(err)}`)
      return
    }
    if (err instanceof UsageError || isFsError(err) || !(err instanceof Error)) throw err
    throw new UsageError(`${command}: ${err.message}`, exitCode)
  }
}

/** The allowance of one walked file across candidate handlers. */
export interface WalkFileCharge {
  checkOwner: (limit: number) => boolean
  chargeHandler: (limit: number) => boolean
}

/**
 * The entries one walk of an operand may still list.
 *
 * A walk lists at most `walkLimit` entries of each mount it crosses: an
 * entry is charged to the mount serving the directory that lists it, counted
 * under the operand, or under the mount's root where that mount starts below
 * the operand. Once a count runs out the walk lists nothing more there, and
 * `stopped` holds what the command says about it, one line per folder,
 * without the command's name, in the order the walk met them. Mirrors
 * Python's `WalkBudget`.
 */
export class WalkBudget {
  readonly spent = new Map<string, number>()
  readonly stopped: string[] = []
  private readonly indexedSpent = new Map<string, number>()
  private readonly stoppedOwners = new Set<string>()
  private readonly reportedLimits = new Map<string, Set<number>>()
  private last: [string, number, string] | null = null

  constructor(
    readonly operand: PathSpec,
    readonly mounts: MountView | null,
  ) {}

  /**
   * The `walkLimit` of `directory` and the mount its entries count under.
   * The last directory asked is kept: a listing charges each of its entries
   * to the same one.
   */
  private counted(directory: string, countUnlimited = false): [number, string] {
    const last = this.last
    if (last !== null && last[0] === directory && (last[2] !== '' || !countUnlimited))
      return [last[1], last[2]]
    const limit = this.mounts?.walkLimit?.(directory) ?? -1
    const owner =
      limit >= 0 || countUnlimited ? rstripSlash(this.mounts?.rootOf(directory) ?? '/') || '/' : ''
    this.last = [directory, limit, owner]
    return [limit, owner]
  }

  private limitScope(owner: string): PathSpec {
    const below = `${rstripSlash(this.operand.virtual)}/`
    return owner !== '/' && owner.startsWith(below) ? PathSpec.fromStrPath(owner) : this.operand
  }

  private stop(
    owner: string,
    limit: number,
    stopsOwner = true,
    indexed = false,
  ): WalkLimitError | null {
    if (stopsOwner && !indexed) this.stoppedOwners.add(owner)
    const scope = this.limitScope(owner)
    const key = `${indexed ? 'search' : 'walk'}:${scope.rawPath || '.'}`
    const reported = this.reportedLimits.get(key) ?? new Set<number>()
    if (reported.has(limit)) return null
    reported.add(limit)
    this.reportedLimits.set(key, reported)
    const error = new WalkLimitError(scope, limit, indexed)
    this.stopped.push(error.message)
    return error
  }

  /**
   * Charge one entry `directory` lists, or the one file a search reads when
   * `directory` is that file: true if the walk may keep it, false once its
   * folder's count is out, which records the stop.
   */
  spend(directory: string): boolean {
    const [limit, owner] = this.counted(directory)
    if (limit < 0) return true
    const used = this.spent.get(owner) ?? 0
    if (used < limit) {
      this.spent.set(owner, used + 1)
      return true
    }
    this.stop(owner, limit)
    return false
  }

  /** Whether this walk has already reported a stop on the effective path's owner. */
  stoppedAt(directory: string): boolean {
    return this.stoppedOwners.size > 0 && this.stoppedOwners.has(this.counted(directory)[1])
  }

  /** Charge a native directory read against this walk and its own cap. */
  chargeRead(
    directory: string,
    scope: PathSpec,
    localLimit: number,
    read: number,
    stopsOwner = false,
    separate = false,
  ): void {
    const [, owner] = this.counted(directory, true)
    const counts = separate ? this.indexedSpent : this.spent
    const used = counts.get(owner) ?? 0
    if (localLimit >= 0 && localLimit <= used) {
      if (!stopsOwner && used === read) throw new WalkLimitError(scope, localLimit, separate)
      throw (
        this.stop(owner, localLimit, stopsOwner, separate) ??
        new WalkLimitError(this.limitScope(owner), localLimit, separate)
      )
    }
    counts.set(owner, used + 1)
  }

  /** Charge a walked file before its handler runs. Fallbacks reuse its position. */
  fileCharge(virtual: string): WalkFileCharge {
    const [, owner] = this.counted(virtual, true)
    const position = this.spent.get(owner) ?? 0
    const withinLimit = (limit: number, stopsOwner: boolean): boolean => {
      if (limit >= 0 && limit <= position) {
        const failure = this.stop(owner, limit, stopsOwner)
        if (failure !== null) throw failure
        return false
      }
      return true
    }
    return {
      checkOwner: (limit) => withinLimit(limit, true),
      chargeHandler: (limit) => {
        if (!withinLimit(limit, false)) return false
        this.spent.set(owner, position + 1)
        return true
      },
    }
  }

  /**
   * Whether the walk may still list `directory`; a folder whose count is out
   * records the stop and is not listed at all.
   */
  opens(directory: string): boolean {
    const [limit, owner] = this.counted(directory)
    if (limit < 0) return true
    if ((this.spent.get(owner) ?? 0) < limit) return true
    this.stop(owner, limit)
    return false
  }

  /**
   * The `limit` a listing of `directory` hands its backend: one entry past
   * what the walk may still keep there, so a backend that stops at it still
   * leaves the walk the entry that records its stop; null when nothing caps
   * the walk.
   */
  listingLimit(directory: string): number | null {
    const [limit, owner] = this.counted(directory)
    if (limit < 0) return null
    const used = this.spent.get(owner) ?? 0
    return Math.max(limit - used, 0) + 1
  }

  /**
   * `readdir` of `directory`, cut to what the walk may still list; the
   * backend is handed the `limit` past which it may stop.
   */
  async listing(
    readdir: WalkCall<string[]>,
    directory: PathSpec,
    remainingDepth?: number,
  ): Promise<string[]> {
    if (!this.opens(directory.virtual)) return []
    const limit = this.listingLimit(directory.virtual)
    const names = await readdir(
      directory,
      limit === null ? undefined : false,
      limit ?? undefined,
      remainingDepth,
    )
    return names.filter(() => this.spend(directory.virtual))
  }
}

// Each directory's children in name order, keyed by its path below the walk's
// root ('' for the root itself). A directory a deeper key implies is added to
// `found` as a bare one. Mirrors Python's `_listings`.
function listings(found: Map<string, FileStat>): Map<string, string[]> {
  const children = new Map<string, string[]>([['', []]])
  for (const [key, st] of found) {
    if (children.has(key)) continue
    if (st.type === FileType.DIRECTORY) children.set(key, [])
    let rel = key
    for (;;) {
      const parent = rel.slice(0, Math.max(0, rel.lastIndexOf('/')))
      const siblings = children.get(parent)
      if (siblings !== undefined) {
        siblings.push(rel)
        break
      }
      children.set(parent, [rel])
      rel = parent
    }
  }
  for (const [rel, names] of children) {
    names.sort(compareCodePoints)
    if (rel !== '' && !found.has(rel)) {
      found.set(
        rel,
        new FileStat({ name: rel.slice(rel.lastIndexOf('/') + 1), type: FileType.DIRECTORY }),
      )
    }
  }
  return children
}

/**
 * Whether an earlier answer may stand for `path`. A spelling with dots or a
 * trailing slash (`dotted`) or one the walk refused (`walkError`) goes to the
 * call, so the dispatcher checks it. Mirrors Python's `_answerable`.
 */
function answerable(path: PathSpec): boolean {
  return path.dotted === null && path.walkError === null
}

/**
 * One level of `path`: each child's stat by its name, and the listing, in the
 * order the answer gives it; null where the read gives way to the walk's own
 * listing. A name only an entry below implies (a link's parent the namespace
 * holds) is listed with no row, so its stat asks the dispatcher. Mirrors
 * Python's `_level`.
 */
async function level(
  readTree: ReadTree,
  path: PathSpec,
  limit: number | undefined,
  remainingDepth?: number,
): Promise<DirectoryLevel> {
  let found: Map<string, FileStat> | null
  try {
    found = await readTree(path, limit, true, remainingDepth)
  } catch (err) {
    if ((err as Partial<WalkDeclinedError>).declined === true || isEnotdir(err)) return null
    if ((err as { code?: unknown }).code !== 'ENOTSUP') throw err
    logger.debug?.(`no level read of ${path.virtual}: ${String(err)}`)
    return null
  }
  if (found === null) return null
  const rows = new Map<string, FileStat>()
  const names = new Set<string>()
  for (const [key, row] of found) {
    const name = key.split('/', 1)[0] ?? key
    names.add(name)
    if (name === key) rows.set(name, row)
  }
  return [rows, [...names]]
}

/**
 * A walk's `readdir` and `stat`, answered from the mount's `readTree`.
 *
 * The first `readdir` of a directory no answer covers asks `readTree` for
 * everything under it, and every later `readdir` and `stat` below it answers
 * from that, so a walk costs one call. An answer of null, a mount without
 * `readTree`, or a dispatcher that declines it (a path rule below the
 * directory) leaves the walk to `readdir` and `stat`, each judged on its own,
 * as does a path the answer does not hold; under a hide the dispatcher
 * answers without the hidden entries. A subtree read stops at a link
 * (ENOTDIR), so a directory a walk reached through one is opened by
 * `readdir`, which follows it as opendir(3) does and meets whatever refuses
 * the directory it leads to. Both take the path first and pass the rest
 * through; a listing's `limit` reaches `readTree` too, which may then answer
 * null for a subtree past it.
 *
 * A directory no whole answer covers is read one level at a time
 * (`readTree(path, limit, true)`): its listing and each child's stat in one
 * call, so a walk the mount reads no subtree for, or one a depth bounds,
 * stats no child on its own either. A listing a limit cuts is read again
 * under the next one, as `readdir` would be. `whole` false reads levels only,
 * for a walk a depth bounds or a single listing. A subtree is read whole only
 * within `subtreeLimit` entries, and never past WALK_ROWS: a folder holding
 * more is read a level at a time, and a depth-first walk keeps only the
 * subtrees it is in and their ancestors' levels, so what it holds grows with
 * the folders on its path, not with the tree; a folder's own level is read
 * whole, as its listing is one list. A `subtreeLimit` of -1 reads every
 * subtree whole, for a command that reads its files only after its walk
 * (tar, zip), whose read-ahead follows the order of the tree it holds.
 * `listingFor` can supply a listing after completed subtrees are released.
 * A null result requests the ordinary walk. Mirrors Python's `tree_walk`.
 *
 * With `concurrentReads`, the first request for a known directory can also
 * read a bounded group of siblings. The depth-first walk consumes each
 * answer or error when it reaches that sibling.
 *
 * An answer from the tree resolves in a microtask, so the walk spends a
 * yield budget under `signal` (the line's abort and deadline) and stops once
 * it fires.
 */
export function treeWalk<D, S>(
  readTree: ReadTree | undefined,
  readdir: WalkCall<D>,
  stat: WalkCall<S>,
  whole = true,
  signal?: AbortSignal,
  subtreeLimit?: number,
  listingFor?: (path: PathSpec) => D | null,
  concurrentReads?: (path: string) => number,
): [WalkCall<D>, WalkCall<S>] {
  if (readTree === undefined && listingFor === undefined) return [readdir, stat]
  const bound = subtreeLimit === -1 ? undefined : Math.min(subtreeLimit ?? WALK_ROWS, WALK_ROWS)
  const budget = new YieldBudget(signal)
  const roots = new Map<string, [Map<string, FileStat>, Map<string, string[]>]>()
  const levels = new Map<string, DirectoryLevel>()
  const siblings = new Map<string, string[]>()
  const pending: SiblingReads = new Map()
  const asked = new Set<string>()
  const ancestors: string[] = []
  const covering = (virtual: string): [string, string] | null => {
    // Look up ancestors instead of scanning all deferred sibling roots.
    if (roots.size > 1) {
      let ancestor = virtual
      for (;;) {
        if (roots.has(ancestor)) return [ancestor, virtual.slice(rstripSlash(ancestor).length + 1)]
        if (ancestor === '/') return null
        ancestor = ancestor.slice(0, ancestor.lastIndexOf('/')) || '/'
      }
    }
    for (const root of roots.keys()) {
      if (virtual === root) return [root, '']
      const base = rstripSlash(root) + '/'
      if (virtual.startsWith(base)) return [root, virtual.slice(base.length)]
    }
    return null
  }
  const siblingLevel = async (
    path: PathSpec,
    virtual: string,
    limit: number | undefined,
    remainingDepth: number | undefined,
  ): Promise<LevelOutcome | undefined> => {
    if (readTree === undefined || concurrentReads === undefined) return
    signal?.throwIfAborted()
    const ready = pending.get(virtual)
    if (ready !== undefined) {
      pending.delete(virtual)
      return abortable(ready, signal)
    }
    const folder = virtual.slice(0, virtual.lastIndexOf('/')) || '/'
    const left = siblings.get(folder)
    if (left?.at(-1) !== virtual) return
    left.pop()
    // Deeper levels share the same window with outstanding siblings.
    const room = Math.floor(concurrentReads(virtual)) - pending.size - 1
    const count = limit === undefined ? room : Math.min(room, limit - 2)
    const read = (spec: PathSpec): Promise<LevelOutcome> =>
      level(readTree, spec, limit, remainingDepth).then(
        (answer) => ({ answer }),
        (error: unknown) => ({ error }),
      )
    const caller = currentCaller()
    // A shared caller stack would expose the walk signal to unrelated operations.
    const fileSignal = asyncContextIsolatesTasks
      ? mergeSignals(caller.fileSignal, signal)
      : undefined
    const current = read(path)
    for (let i = 0; i < count; i++) {
      if (signal?.aborted) break
      const child = left.pop()
      if (child === undefined) break
      const spec = new PathSpec({
        virtual: child,
        directory: child,
        vfsPath: stripSlash(child),
        resolved: false,
      })
      pending.set(
        child,
        fileSignal === undefined
          ? read(spec)
          : bindCaller({ ...caller, fileSignal }, () => read(spec)),
      )
    }
    // On a shared stack, settle the batch before the walk leaves its caller frames.
    if (!asyncContextIsolatesTasks) {
      await Promise.all([current, ...pending.values()])
    }
    return abortable(current, signal)
  }
  const treeReaddir: WalkCall<D> = async (path, nofollow, limit, remainingDepth) => {
    await budget.run()
    const virtual = rstripSlash(path.virtual) || '/'
    let last = ancestors.at(-1)
    while (
      last !== undefined &&
      last !== virtual &&
      !virtual.startsWith(last === '/' ? '/' : last + '/')
    ) {
      ancestors.pop()
      levels.delete(last)
      siblings.delete(last)
      roots.delete(last)
      asked.delete(last)
      last = ancestors.at(-1)
    }
    if (last !== virtual) ancestors.push(virtual)
    if (listingFor !== undefined) {
      const names = listingFor(path)
      if (names !== null) return names
    }
    let hit = answerable(path) ? covering(virtual) : null
    if (
      readTree !== undefined &&
      hit === null &&
      whole &&
      !asked.has(virtual) &&
      path.pattern === null
    ) {
      asked.add(virtual)
      let found: Map<string, FileStat> | null
      try {
        found = await readTree(
          path,
          bound === undefined || limit === undefined ? (limit ?? bound) : Math.min(limit, bound),
        )
      } catch (err) {
        if ((err as Partial<WalkDeclinedError>).declined !== true && !isEnotdir(err)) throw err
        found = null
      }
      if (found !== null && (bound === undefined || found.size <= bound)) {
        const copy = new Map(found)
        roots.set(virtual, [copy, listings(copy)])
        hit = [virtual, '']
      }
    }
    if (hit !== null) {
      const [root, rel] = hit
      const listing = roots.get(root)?.[1].get(rel)
      if (listing !== undefined) {
        const base = rstripSlash(root) + '/'
        return listing.map((name) => base + name) as D
      }
    } else if (readTree !== undefined && answerable(path) && path.pattern === null) {
      if (limit !== undefined || !levels.has(virtual)) {
        const prepared =
          concurrentReads === undefined
            ? undefined
            : await siblingLevel(path, virtual, limit, remainingDepth)
        if (prepared !== undefined && 'error' in prepared) throw prepared.error
        levels.set(
          virtual,
          prepared === undefined
            ? await level(readTree, path, limit, remainingDepth)
            : prepared.answer,
        )
      }
      const answer = levels.get(virtual)
      if (answer != null) {
        const base = rstripSlash(virtual) + '/'
        if (concurrentReads !== undefined) {
          const directories = [...answer[0]]
            .filter(([, row]) => row.type === FileType.DIRECTORY)
            .map(([name]) => base + name)
            .sort(compareCodePoints)
            .reverse()
          siblings.set(virtual, directories)
        }
        return answer[1].map((name) => base + name) as D
      }
    }
    return readdir(path, nofollow, limit, remainingDepth)
  }
  const treeStat: WalkCall<S> = async (path, nofollow) => {
    await budget.run()
    const virtual = rstripSlash(path.virtual) || '/'
    const hit = answerable(path) ? covering(virtual) : null
    if (hit !== null && hit[1] !== '') {
      const found = roots.get(hit[0])?.[0].get(hit[1])
      if (found !== undefined) return found as S
    }
    if (answerable(path)) {
      const cut = virtual.lastIndexOf('/')
      const row = levels.get(virtual.slice(0, cut) || '/')?.[0].get(virtual.slice(cut + 1))
      if (row !== undefined) return row as S
    }
    return stat(path, nofollow)
  }
  return [treeReaddir, treeStat]
}

/** Read one level first, sharing a parent batch only when the walk descends
 * into one of several sibling directories. Mirrors Python's defer_subtrees. */
export function deferSubtrees(read: ReadTree): ReadTree {
  const first = new Map<string, Map<string, FileStat>>()
  const parents = new Map<string, [PathSpec, number | undefined]>()
  const children = new Set<string>()
  const ready = new Map<string, Map<string, FileStat>>()
  return async (path, limit, level = false, remainingDepth) => {
    const key = rstripSlash(path.virtual) || '/'
    if (level) {
      const prior = first.get(key)
      first.delete(key)
      return prior ?? read(path, limit, true, remainingDepth)
    }
    if (!answerable(path) || path.pattern !== null) return read(path, limit)
    const hit = ready.get(key)
    if (hit !== undefined) {
      children.delete(key)
      ready.delete(key)
      return hit
    }
    if (children.delete(key)) {
      const parent = key.slice(0, key.lastIndexOf('/')) || '/'
      const pending = parents.get(parent)
      if (pending === undefined) return read(path, limit)
      parents.delete(parent)
      const rows = await read(...pending)
      if (rows === null) return null
      const base = rstripSlash(parent) + '/'
      for (const [rel, row] of rows) {
        const slash = rel.indexOf('/')
        if (slash < 0) continue
        const child = base + rel.slice(0, slash)
        if (child === key || children.has(child)) {
          const batch = ready.get(child) ?? new Map<string, FileStat>()
          batch.set(rel.slice(slash + 1), row)
          ready.set(child, batch)
        }
      }
      const result = ready.get(key)
      ready.delete(key)
      return result ?? new Map()
    }
    let rows: Map<string, FileStat> | null
    try {
      rows = await read(path, limit, true)
    } catch (err) {
      if (
        (err as Partial<WalkDeclinedError>).declined !== true &&
        !isEnotdir(err) &&
        (err as { code?: unknown }).code !== 'ENOTSUP'
      )
        throw err
      logger.debug?.(`no first level for ${key}: ${String(err)}`)
      rows = null
    }
    if (rows === null) return read(path, limit)
    const base = rstripSlash(key) + '/'
    let dirs = 0
    for (const [name, row] of rows) {
      if (!name.includes('/') && row.type === FileType.DIRECTORY) {
        children.add(base + name)
        dirs++
      }
    }
    if (dirs > 1) parents.set(key, [path, limit])
    first.set(key, rows)
    return null
  }
}
