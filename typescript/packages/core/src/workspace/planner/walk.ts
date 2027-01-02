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

import { ROW_BYTES } from '../../cache/index/constants.ts'
import { bindCaller, type Caller, currentCaller } from '../../context/session_context.ts'
import { asyncContextIsolatesTasks } from '../../stdlib/contextvars.ts'
import { memoryRoom } from '../../io/memory.ts'
import { closeQuietly } from '../../io/stream.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { isEacces, isEnoent, isEnotdir } from '../../errors/fs.ts'
import { type WalkDeclinedError, WalkLimitError } from '../../errors/types.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { FileStat, FileType, PathSpec } from '../../types.ts'
import { type LinkView, type MountRoot, type MountView, WalkRows } from '../../view/types.ts'
import { CycleError } from '../../utils/errors.ts'
import { WALK_REMAINING_DEPTH } from '../../view/constants.ts'
import { LISTINGS_HELD, WALK_ROWS } from './constants.ts'
import { rstripSlash, stripSlash, compareCodePoints, compareComponents } from '../../stdlib/str.ts'
import { getLogger } from '../../utils/log.ts'
import type { WalkTree, WalkFileCharge, ReadTree, WalkCall } from './types.ts'
import { abortable, mergeSignals } from '../../stdlib/asyncio.ts'
import { splitext } from '../../stdlib/posixpath.ts'

const logger = getLogger('mirage.workspace.planner.walk')

type DirectoryLevel = [Map<string, FileStat>, string[] | undefined, number | undefined] | null
type LevelOutcome = { answer: DirectoryLevel } | { error: unknown }

/** Bind a walk's remaining depth to the directory being listed, alongside its entry limit. */
export function listingOptions(path: PathSpec, limit?: number, remainingDepth = 1) {
  return {
    ...(limit === undefined ? {} : { limit }),
    ...(remainingDepth > 1 ? { [WALK_REMAINING_DEPTH]: { path, depth: remainingDepth } } : {}),
  }
}

function walkLanding(path: PathSpec, landing: ((virtual: string) => string) | null): string | null {
  try {
    return landing === null ? path.virtual : landing(path.virtual)
  } catch (err) {
    if (!(err instanceof CycleError)) throw err
    logger.debug?.(`following the links above ${path.virtual} failed: ${String(err)}`)
    return null
  }
}

/**
 * Whether the mount serving `path` lists from its own store, where asking for
 * several folders at once gains nothing. Mirrors Python's `lists_locally`.
 */
export function listsLocally(mounts: MountView | undefined, path: PathSpec): boolean {
  return mounts?.local?.(path.virtual) === true
}

/**
 * The `limit` a subtree read of `at` is asked with, undefined for no bound.
 *
 * A mount that lists from its own store is read a folder at a time past
 * `WALK_ROWS`, since each folder costs no request. Elsewhere each one is a
 * request, so a subtree is read whole up to what the workspace's memory
 * holds. `limit` is the walk's own bound, -1 for a walk that keeps every
 * subtree whole whatever its mount. Mirrors Python's `_subtree_rows`.
 */
function subtreeRows(mounts: MountView, at: string, limit: number | undefined): number | undefined {
  if (limit !== undefined && limit < 0) return undefined
  let most = WALK_ROWS
  if (mounts.local?.(at) !== true) {
    const held = rowsHeld()
    if (held === null) return limit
    most = held
  }
  return limit === undefined ? most : Math.min(limit, most)
}

/** The most rows of one subtree the workspace's memory holds, null for no
 * bound. Mirrors Python's `_rows_held`. */
function rowsHeld(): number | null {
  const room = memoryRoom()
  return room === null ? null : Math.max(WALK_ROWS, Math.floor(room / ROW_BYTES))
}

/**
 * The `readTree` a walk through the dispatcher takes, asked only where the
 * mount a subtree lands on answers one; elsewhere null, and the walk lists
 * instead.
 *
 * The serving mount's answer is no guide: a walk through the dispatcher also
 * reaches the mounts below it and those a link above the subtree leads to, so
 * a subtree on one that answers no read_tree (a disk mount under the root RAM)
 * is walked rather than refused with ENOTSUP. A walk across mounts
 * (`crossing`) asks only where no mount sits below the subtree either: the
 * serving backend's answer holds keys a mount there shadows, and lacks the
 * mount's own. A subtree read stops at a link at the final name (ENOTDIR), so
 * a walk that follows links lists them directory by directory instead. One
 * level (`level`) is the listing a `readdir` answers with each child's stat,
 * which every mount that keeps listings answers, asked only where no mount
 * sits below, whose root the listing would name.
 * `mounts` is the boundary view a walk that does not cross them sees
 * (`mountView(files)`), undefined to take no shortcut; `landing` where a path lands, every link above its
 * final name followed (`linkLocation`, `NamespaceLinks.followParent`), null
 * for a walk whose paths name their own place. Mirrors Python's
 * `dispatched_read_tree`.
 */
export function dispatchedReadTree(
  dispatch: DispatchFn,
  mounts: MountView | undefined,
  landing: ((virtual: string) => string) | null,
  crossing: boolean,
): ReadTree {
  return async (path, limit, level = false, remainingDepth) => {
    const at = walkLanding(path, landing)
    if (
      at === null ||
      mounts === undefined ||
      (!level && !mounts.answers(at, 'read_tree')) ||
      ((crossing || level) && mounts.descendants(at).length > 0)
    )
      return null
    const [result] = await dispatch('read_tree', path, [], {
      nofollow: true,
      ...listingOptions(
        path,
        level ? limit : subtreeRows(mounts, at, limit),
        level ? remainingDepth : undefined,
      ),
      ...(level ? { level: true } : {}),
    })
    return result as Map<string, FileStat> | null
  }
}

/**
 * The `walkTree` a walk through the dispatcher takes, asked only where the
 * mount a subtree lands on answers one and no mount sits below it, whose root
 * the listing would not name; elsewhere, and where the dispatcher declines it
 * (a path rule or a hide below, a unit holding files there), null, and the
 * walk lists instead. `mounts` is the boundary view (`mountView(files)`),
 * undefined to take no shortcut; `landing` where a path lands, every link
 * above its final name followed, null for a walk whose paths name their own
 * place. Mirrors Python's `dispatched_walk_tree`.
 */
export function dispatchedWalkTree(
  dispatch: DispatchFn,
  mounts: MountView | undefined,
  landing: ((virtual: string) => string) | null,
): WalkTree {
  return async (path, limit) => {
    const at = walkLanding(path, landing)
    if (
      at === null ||
      mounts === undefined ||
      !mounts.answers(at, 'walk_tree') ||
      mounts.descendants(at).length > 0
    )
      return null
    try {
      const [result] = await dispatch('walk_tree', path, [], {
        nofollow: true,
        ...listingOptions(path, limit),
      })
      return result as AsyncIterable<[string, FileStat][]> | null
    } catch (err) {
      if (
        (err as Partial<WalkDeclinedError>).declined !== true &&
        (err as { code?: unknown }).code !== 'ENOTSUP' &&
        !isEnotdir(err)
      )
        throw err
      logger.debug?.(`no streamed walk of ${path.virtual}: ${String(err)}`)
      return null
    }
  }
}

/**
 * The entries one walk of an operand may still list.
 *
 * A walk lists at most `walkLimit` entries of each mount it crosses: an
 * entry is charged to the mount serving the directory that lists it, wherever
 * the links on its path lead, counted under the operand, or under the mount's
 * root where that mount starts below the operand. Once a count runs out the
 * walk lists nothing more there, and `stopped` holds what the command says
 * about it, one line per folder, without the command's name, in the order the
 * walk met them. Mirrors Python's `WalkBudget`.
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
    const at = this.mounts?.landing?.(directory) ?? directory
    const limit = this.mounts?.walkLimit?.(at) ?? -1
    const owner =
      limit >= 0 || countUnlimited ? rstripSlash(this.mounts?.rootOf(at) ?? '/') || '/' : ''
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
    return this.stoppedOwners.size > 0 && this.stoppedOwners.has(this.counted(directory, true)[1])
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
      if (!separate && !stopsOwner && used === read) throw new WalkLimitError(scope, localLimit)
      throw (
        this.stop(owner, localLimit, stopsOwner, separate) ??
        new WalkLimitError(this.limitScope(owner), localLimit, separate, true)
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

/** Only a listing that reached its limit may omit rows. */
function cutoff(rows: Map<string, FileStat>, limit: number | undefined): number | undefined {
  const count = rows instanceof WalkRows && rows.names !== undefined ? rows.names.length : rows.size
  return limit !== undefined && count >= limit ? limit : undefined
}

function needsMore(bound: number | undefined, limit: number | undefined): boolean {
  return bound !== undefined && (limit === undefined || limit > bound)
}

/**
 * Where a walk is: which operand it is in, the directory, and, for a walk that
 * goes by listing, the positions of the folders on its path in their listings.
 */
interface Place {
  run: number
  virtual: string
  stands?: readonly number[]
}

/**
 * What a walk reads first below its one operand, asked for together with the
 * operand's own stat (`beside`). The walk reads through `readTree`, which
 * answers that first read with the one under way.
 *
 * `whole` says the walk reads the operand as one subtree, not its own level
 * alone, and `depth` how many levels down it goes, undefined for a walk that
 * gives no number. `limit` is the most entries it reads there, undefined for no
 * bound; a `budgeted` walk counts what it reads (`WalkBudget`), so the
 * operand's own limit bounds the read instead. `asksMount` says the walk lets a
 * mount refuse it before it reads anything (`before_full_walk`), and `signal`
 * is the line's abort. Mirrors Python's `FirstRead`.
 */
export class FirstRead {
  private begun = false
  // The read under way, and the call of the walk's that it answers.
  private read: Promise<Map<string, FileStat> | null> | null = null
  private call: string | null = null
  private readonly stop = new AbortController()

  constructor(
    private readonly ask: ReadTree,
    private readonly mounts: MountView | undefined,
    private readonly options: {
      whole: boolean
      depth?: number | undefined
      limit?: number | undefined
      budgeted?: boolean
      asksMount?: boolean
      signal?: AbortSignal | undefined
    },
  ) {}

  /**
   * `stat`, which asks for the walk's first read along with the operand's row,
   * and drops the read where the walk does not open the operand, which `opens`
   * says by its virtual path and row; null for one it always opens.
   */
  beside<S extends FileStat | null>(
    stat: (path: PathSpec) => Promise<S>,
    operand: PathSpec,
    opens: ((virtual: string, row: FileStat) => boolean) | null = null,
  ): (path: PathSpec) => Promise<S> {
    if (!asyncContextIsolatesTasks) return stat
    return async (path) => {
      if (
        this.begun ||
        path.virtual !== operand.virtual ||
        path.pattern !== null ||
        !answerable(path) ||
        !answerable(operand)
      )
        return stat(path)
      this.begun = true
      if (await this.waitsForStat(operand)) return stat(path)
      const stopped = mergeSignals(this.options.signal, this.stop.signal)
      // A stat already out would hear of a line that was ended with nothing
      // waiting for it.
      stopped?.throwIfAborted()
      const asked = stat(path)
      const call = this.callOf(path)
      this.call = callKey(...call)
      this.read = bindCaller(endedBy(stopped), () => this.ask(...call))
      this.read.catch((error: unknown) => {
        logFailure({ error })
      })
      let opened = false
      try {
        const row = await asked
        opened = row?.type === FileType.DIRECTORY && (opens === null || opens(path.virtual, row))
        return row
      } finally {
        if (!opened) {
          this.call = null
          this.stop.abort()
        }
      }
    }
  }

  /** The walk's `readTree`. Another call than the one under way asks the mount. */
  readonly readTree: ReadTree = (...call) => {
    const { read } = this
    if (read === null || this.call !== callKey(...call)) return this.ask(...call)
    // The rows are the walk's from here on.
    this.read = this.call = null
    return read
  }

  /** End a read still under way, and wait for it. */
  async close(): Promise<void> {
    this.stop.abort()
    await Promise.allSettled([this.read])
  }

  /** How the walk reads its operand. */
  private callOf(path: PathSpec): Parameters<ReadTree> {
    const { whole, depth, limit, budgeted } = this.options
    const most =
      budgeted === true
        ? (new WalkBudget(path, this.mounts ?? null).listingLimit(path.virtual) ?? undefined)
        : limit
    return whole ? [path, most] : [path, most, true, depth]
  }

  /**
   * Whether nothing may be read before the operand's stat is in: the stat costs
   * no call, so it tells for free, the mount may refuse the walk, or the word
   * has an extension, so it most likely names a file, which has nothing to read
   * below it.
   */
  private async waitsForStat(path: PathSpec): Promise<boolean> {
    if (splitext(path.rawPath)[1] !== '') return true
    const { mounts } = this
    if (
      this.options.asksMount === true &&
      mounts?.answers(path.virtual, 'before_full_walk') !== false
    )
      return true
    return (await mounts?.keepsStat?.(path.virtual)) === true
  }
}

/** One call of a `ReadTree`, to tell it from another. */
function callKey(path: PathSpec, limit?: number, level?: boolean, remainingDepth?: number): string {
  return JSON.stringify([rstripSlash(path.virtual), limit, level === true, remainingDepth ?? 1])
}

/** The caller running, whose file calls `signal` ends too. */
function endedBy(signal: AbortSignal | undefined): Caller {
  const caller = currentCaller()
  const fileSignal = mergeSignals(caller.fileSignal, signal)
  return fileSignal === undefined ? caller : { ...caller, fileSignal }
}

/**
 * The listings a walk reads ahead of itself: the directories it has met and
 * not opened yet, asked in the order it opens them, as many at a time as their
 * mount reads at once. A listing read ahead names more of
 * them, so the window runs on into the levels below, and past an operand's
 * last one into the operands after it. A directory the walk passes over after
 * all (an ignore file named it) costs a listing it does not use, and the
 * window moves past it: the listing the walk opens next goes out beside
 * those, so a slow one it does not need never holds it up, and the mount reads
 * one more at once until it ends. One walk owns every outstanding read,
 * including on early exit.
 *
 * `width` is how many listings the mount serving a path reads at once,
 * undefined to read none ahead; `operands` the directories the line names, in
 * the order the walk takes them (one inside an earlier one is left to the
 * walk, and one missing here is added as it is opened); `maxDepth` the last
 * level the walk shows, whose directories it does not open; `enters` whether
 * the walk opens a directory it meets, by the directory's virtual path and its
 * row; `whole` that the walk reads each operand as one subtree (`subtree`), so
 * it is those that are read ahead; `byName` that the walk opens a folder's
 * directories in name order, false in the order the folder's listing names
 * them; `signal` the line's abort. Mirrors Python's `SiblingReads`.
 */
export class SiblingReads {
  readonly operands: PathSpec[] = []
  readonly whole: boolean
  readonly byName: boolean
  // Where `whole`, what reads ahead below an operand whose subtree declines, a
  // level at a time; null reads none ahead there.
  readonly levels: SiblingReads | null
  // What the walk reads below the one operand of its line, asked for beside
  // that operand's stat (`stats`).
  readonly first: FirstRead | null
  readonly pending = new Map<string, { place: Place; answer: Promise<LevelOutcome> }>()
  // By operand, then by component, as the walk opens them, a directory after
  // the one holding it and before that one's next sibling; the one it opens
  // next is last. An operand has no depth of its own and takes the last one's.
  private readonly met: { place: Place; remainingDepth: number | undefined }[] = []
  private readonly runs = new Map<string, number>()
  // The positions of the directories met and those holding them, where the
  // walk goes by listing, and the ones it is in.
  private readonly stands = new Map<string, readonly number[]>()
  private readonly inside: string[] = []
  private at: Place = { run: 0, virtual: '' }
  private limit: number | undefined
  private depth: number | undefined
  // How many subtrees to hold: one until it answers, then twice as many.
  private room = 1
  private readonly running = new Set<Promise<LevelOutcome>>()
  private readonly maxDepth: number | null
  readonly enters: ((virtual: string, row: FileStat) => boolean) | null
  private readonly signal: AbortSignal | undefined
  private stop = new AbortController()
  private stopped: AbortSignal | undefined
  // Whom the reads ahead are made as, null where a runtime cannot tell which
  // task is calling.
  private caller: Caller | null = null

  constructor(
    readonly width: ((path: string) => number) | undefined,
    options: {
      operands?: readonly PathSpec[]
      maxDepth?: number | null
      enters?: ((virtual: string, row: FileStat) => boolean) | null
      whole?: boolean
      byName?: boolean
      levels?: SiblingReads
      first?: FirstRead | null
      signal?: AbortSignal | undefined
    } = {},
  ) {
    this.maxDepth = options.maxDepth ?? null
    this.enters = options.enters ?? null
    this.whole = options.whole ?? false
    this.byName = options.byName ?? true
    this.levels = options.levels ?? null
    this.first = options.first ?? null
    this.signal = options.signal
    if (width !== undefined) this.stopped = mergeSignals(this.signal, this.stop.signal)
    for (const operand of options.operands ?? []) this.add(operand)
  }

  /**
   * `stat` for a line's operands, asked a window at a time: each is answered,
   * or its failure raised, when the command comes to it. The directories among
   * them are the operands read ahead, less those `opens` says the walk leaves
   * closed, by virtual path and row. A window ends where another mount serves
   * the next operand, by `rootOf`, since that one has its own limit and may be
   * slower to answer. A lone operand's stat goes out with what the walk reads
   * below it (`first`).
   */
  stats<S extends FileStat | null>(
    stat: (path: PathSpec) => Promise<S>,
    paths: readonly PathSpec[],
    opens: ((virtual: string, row: FileStat) => boolean) | null = null,
    rootOf?: MountRoot,
  ): (path: PathSpec) => Promise<S> {
    const width = this.width
    if (width === undefined) return stat
    if (paths.length < 2) {
      const first = this.maxDepth === 0 ? null : this.first
      return paths[0] === undefined || first === null ? stat : first.beside(stat, paths[0], opens)
    }
    // By identity: `a` and `a/` name one path and stat apart.
    const places = new Map(paths.map((path, place) => [path, place]))
    const held = new Map<PathSpec, PromiseSettledResult<S>>()
    let asked = 0
    return async (path) => {
      const place = places.get(path) ?? -1
      if (place >= asked) {
        let batch = paths.slice(place, place + Math.floor(width(path.virtual)))
        if (rootOf !== undefined) {
          const root = rootOf(path.virtual)
          const other = batch.findIndex((each) => rootOf(each.virtual) !== root)
          if (other >= 0) batch = batch.slice(0, other)
        }
        asked = place + batch.length
        const rows = await Promise.allSettled(batch.map((each) => stat(each)))
        batch.forEach((each, index) => {
          const row = rows[index]
          if (row === undefined) return
          held.set(each, row)
          if (
            row.status === 'fulfilled' &&
            row.value?.type === FileType.DIRECTORY &&
            answerable(each) &&
            (opens === null || opens(each.virtual, row.value))
          ) {
            this.add(each)
            this.levels?.add(each)
          }
        })
      }
      const row = held.get(path)
      if (row === undefined) return stat(path)
      held.delete(path)
      if (row.status === 'rejected') throw row.reason
      return row.value
    }
  }

  /** One level of `path`, read ahead or read now, with the directories after it asked for beside it. */
  async level(
    readTree: ReadTree,
    path: PathSpec,
    limit: number | undefined,
    remainingDepth: number | undefined,
  ): Promise<DirectoryLevel> {
    if (this.whole && this.levels !== null)
      return this.levels.level(readTree, path, limit, remainingDepth)
    if (this.width === undefined || this.whole) return level(readTree, path, limit, remainingDepth)
    const place = this.enter(path)
    this.limit = limit
    if (this.runs.has(place.virtual)) this.depth = remainingDepth
    const ready =
      this.pending.get(keyOf(place))?.answer ??
      this.ask(readTree, place, path, remainingDepth, false)
    this.pending.delete(keyOf(place))
    this.fill(readTree)
    return this.settled(ready)
  }

  /** Everything below `path`, read ahead or read now, with the operands after it asked for beside it. */
  async subtree(
    readTree: ReadTree,
    path: PathSpec,
    limit: number | undefined,
  ): Promise<Map<string, FileStat> | null> {
    const ahead = await this.ahead(readTree, path, limit)
    if (ahead === null) return readTree(path, limit)
    this.pending.delete(keyOf(this.enter(path)))
    this.fill(readTree)
    return ahead
  }

  /**
   * What was read ahead below `path`, kept for `subtree`, with the operands
   * after it asked for; null where nothing was, or the read declined.
   */
  async ahead(
    readTree: ReadTree,
    path: PathSpec,
    limit: number | undefined,
  ): Promise<Map<string, FileStat> | null> {
    if (this.width === undefined || !this.whole) return null
    const key = keyOf(this.enter(path))
    this.limit = limit
    this.fill(readTree)
    const ready = this.pending.get(key)
    if (ready === undefined) return null
    let found: DirectoryLevel = null
    try {
      found = await this.settled(ready.answer)
    } finally {
      if (found === null) this.pending.delete(key)
    }
    return found === null ? null : found[0]
  }

  private async settled(ready: Promise<LevelOutcome>): Promise<DirectoryLevel> {
    // On a shared stack, settle the batch before the walk leaves its caller frames.
    if (!asyncContextIsolatesTasks) await Promise.all(this.running)
    const outcome = await abortable(ready, this.stopped)
    if ('error' in outcome) throw outcome.error
    return outcome.answer
  }

  /** An operand's place among those walked, its own or that of the one holding it. */
  private add(operand: PathSpec): number {
    const virtual = rstripSlash(operand.virtual) || '/'
    let folder = virtual
    while (!this.runs.has(folder) && folder !== '/')
      folder = folder.slice(0, folder.lastIndexOf('/')) || '/'
    const holding = this.runs.get(folder)
    if (holding !== undefined) return holding
    const run = this.operands.length
    this.runs.set(virtual, run)
    this.operands.push(operand)
    this.stands.set(virtual, [])
    this.insert([{ place: this.place(run, virtual), remainingDepth: undefined }])
    return run
  }

  /** Where a directory stands in the order the walk opens them. */
  private place(run: number, virtual: string): Place {
    if (this.byName) return { run, virtual }
    const inside = this.at.run === run ? this.at.stands : undefined
    return { run, virtual, stands: this.stands.get(virtual) ?? inside ?? [] }
  }

  /** Move on to `path`, in this operand, or in the one it is or is in where the walk has left this one. */
  private enter(path: PathSpec): Place {
    this.stopped?.throwIfAborted()
    if (asyncContextIsolatesTasks) {
      // A shared caller stack would expose the walk signal to unrelated operations.
      this.caller = endedBy(this.stopped)
    }
    const virtual = rstripSlash(path.virtual) || '/'
    let run = this.at.run
    const operand = this.operands[run]
    if (
      (this.runs.get(virtual) ?? -1) > run ||
      operand === undefined ||
      !within(virtual, operand.virtual)
    )
      run = this.add(path)
    this.at = this.place(run, virtual)
    if (!this.byName) {
      for (let last = this.inside.at(-1); last !== undefined; last = this.inside.at(-1)) {
        if (within(virtual, last)) break
        this.inside.pop()
        this.stands.delete(last)
      }
      this.inside.push(virtual)
    }
    return this.at
  }

  private ask(
    readTree: ReadTree,
    place: Place,
    path: PathSpec,
    remainingDepth: number | undefined,
    ahead: boolean,
  ): Promise<LevelOutcome> {
    const limit = this.limit
    const caller = ahead ? this.caller : null
    const read = async (): Promise<DirectoryLevel> => {
      if (!this.whole) return level(readTree, path, limit, remainingDepth)
      const found = await bounded(readTree, path, limit)
      // One of more entries than that has to be read again, so none is read
      // ahead after it.
      this.room = found === null ? 0 : 2 * this.room
      return found === null ? null : [found, undefined, undefined]
    }
    const task = (caller === null ? read() : bindCaller(caller, read)).then(
      (answer): LevelOutcome => {
        this.running.delete(task)
        if (answer !== null && !this.whole) this.meet(place, answer[0], answer[1], remainingDepth)
        // Ahead of the walk, which asks for more itself once it has charged a
        // listing it waits for.
        if (asyncContextIsolatesTasks && this.pending.has(keyOf(place))) this.fill(readTree)
        return { answer }
      },
      (error: unknown): LevelOutcome => {
        this.running.delete(task)
        if (asyncContextIsolatesTasks && this.pending.has(keyOf(place))) this.fill(readTree)
        return { error }
      },
    )
    this.running.add(task)
    return task
  }

  private meet(
    place: Place,
    rows: Map<string, FileStat>,
    names: readonly string[] | undefined,
    remainingDepth: number | undefined,
  ): void {
    const operand = this.operands[place.run]
    if (operand === undefined) return
    const base = rstripSlash(place.virtual) + '/'
    const depth = base.slice(rstripSlash(operand.virtual).length).split('/').length - 1
    if (this.maxDepth !== null && depth >= this.maxDepth) return
    const left = remainingDepth === undefined ? undefined : Math.max(1, remainingDepth - 1)
    const above = this.stands.get(place.virtual)
    if (!this.byName && above === undefined) return
    const below: string[] = []
    for (const [position, name] of [...(names ?? rows.keys())].entries()) {
      const row = rows.get(name)
      if (row?.type !== FileType.DIRECTORY) continue
      if (this.enters !== null && !this.enters(base + name, row)) continue
      if (!this.byName) this.stands.set(base + name, [...(above ?? []), position])
      below.push(name)
    }
    if (this.byName) below.sort(compareCodePoints)
    this.insert(
      below.reverse().map((name) => ({
        place: this.place(place.run, base + name),
        remainingDepth: left ?? 1,
      })),
    )
  }

  /**
   * Add directories that lie together, latest first, before everything the walk
   * opens after them.
   */
  private insert(items: { place: Place; remainingDepth: number | undefined }[]): void {
    const first = items[0]
    if (first === undefined) return
    let low = 0
    let high = this.met.length
    while (low < high) {
      const middle = (low + high) >> 1
      const other = this.met[middle]
      if (other !== undefined && comparePlaces(other.place, first.place) > 0) low = middle + 1
      else high = middle
    }
    const after = this.met.splice(low)
    for (const item of items) this.met.push(item)
    for (const item of after) this.met.push(item)
  }

  /**
   * Ask for the next directories while the mount reads more at once, holding
   * no more listings than the walk soon opens, nor than it may still list, and
   * no more subtrees than the mount reads at once.
   */
  private fill(readTree: ReadTree): void {
    if (this.width === undefined || this.stopped?.aborted === true) return
    const passed: string[] = []
    for (const [key, { place }] of this.pending)
      if (comparePlaces(place, this.at) < 0) passed.push(key)
    let waiting = this.pending.size - passed.length
    for (;;) {
      const next = this.met.at(-1)
      if (next === undefined) return
      const { place, remainingDepth } = next
      if (comparePlaces(place, this.at) <= 0) {
        this.met.pop()
        if (!this.inside.includes(place.virtual)) this.stands.delete(place.virtual)
        continue
      }
      const width = Math.floor(this.width(place.virtual))
      const held = Math.min(
        this.whole ? Math.min(width, this.room) : width * LISTINGS_HELD,
        this.limit === undefined || this.limit < 0 ? Infinity : this.limit - 2,
      )
      if (passed.length > 0 && waiting + passed.length >= held) this.drop(passed.splice(0))
      if (this.running.size >= width || waiting >= held) return
      waiting++
      this.met.pop()
      const operand = remainingDepth === undefined ? this.operands[place.run] : undefined
      const spec =
        operand ??
        new PathSpec({
          virtual: place.virtual,
          directory: place.virtual,
          vfsPath: stripSlash(place.virtual),
          resolved: false,
        })
      const answer = this.ask(readTree, place, spec, remainingDepth ?? this.depth, true)
      this.pending.set(keyOf(place), { place, answer })
    }
  }

  /** Let go of listings the walk went past; `close` waits for those still read. */
  private drop(passed: readonly string[]): void {
    for (const key of passed) {
      const read = this.pending.get(key)
      void read?.answer.then(logFailure)
      if (read !== undefined) this.stands.delete(read.place.virtual)
      this.pending.delete(key)
    }
  }

  /** End the walk's reads: abort those still running and wait for them. */
  async close(): Promise<void> {
    await this.first?.close()
    await this.levels?.close()
    this.pending.clear()
    this.stop.abort()
    await Promise.all(this.running)
    this.met.length = 0
    if (this.width === undefined) return
    this.stop = new AbortController()
    this.stopped = mergeSignals(this.signal, this.stop.signal)
  }
}

function keyOf(place: Place): string {
  return `${String(place.run)}:${place.virtual}`
}

function comparePlaces(a: Place, b: Place): number {
  if (a.run !== b.run) return a.run - b.run
  if (a.stands === undefined || b.stands === undefined)
    return compareComponents(a.virtual, b.virtual)
  const differ = a.stands.findIndex((stand, level) => stand !== b.stands?.[level])
  if (differ < 0) return a.stands.length - b.stands.length
  return (a.stands[differ] ?? 0) - (b.stands[differ] ?? -1)
}

function within(virtual: string, root: string): boolean {
  const base = rstripSlash(root)
  return virtual === (base || '/') || virtual.startsWith(base + '/')
}

/**
 * A subtree read ahead of the walk, null past WALK_ROWS entries, or the fewer
 * the walk would read whole. Mirrors Python's `_bounded`.
 */
async function bounded(
  readTree: ReadTree,
  path: PathSpec,
  limit: number | undefined,
): Promise<Map<string, FileStat> | null> {
  const most = limit === undefined || limit < 0 ? WALK_ROWS : Math.min(limit, WALK_ROWS)
  try {
    return await readTree(path, most)
  } catch (err) {
    if ((err as Partial<WalkDeclinedError>).declined === true || isEnotdir(err)) return null
    throw err
  }
}

function logFailure(outcome: LevelOutcome): void {
  if ('error' in outcome)
    logger.debug?.(`a listing the walk went past failed: ${String(outcome.error)}`)
}

/**
 * One level of `path`: each child's stat by its name, and the listing, in the
 * order the answer gives it; null where the read gives way to the walk's own
 * listing. A name only an entry below implies (a link's parent the namespace
 * holds) is listed with no row, so its stat asks the dispatcher. A level
 * without implied names lists the keys of its direct rows. Mirrors Python's
 * `_level`.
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
  if (found instanceof WalkRows && found.names !== undefined)
    return [found, found.names, cutoff(found, limit)]
  const rows =
    found instanceof WalkRows
      ? new WalkRows(new Map(), found.allowsReuse, found.current)
      : new Map<string, FileStat>()
  let names: Set<string> | undefined
  for (const [key, row] of found) {
    const slash = key.indexOf('/')
    if (slash < 0) {
      rows.set(key, row)
      names?.add(key)
    } else {
      names ??= new Set(rows.keys())
      names.add(key.slice(0, slash))
    }
  }
  return [rows, names === undefined ? undefined : [...names], cutoff(found, limit)]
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
 * the directory it leads to, and each directory below it is asked for as one
 * no answer covers. Both take the path first and pass the rest through; a
 * listing's `limit` reaches `readTree` too, which may then answer null for a
 * subtree past it.
 *
 * A directory no whole answer covers is read one level at a time
 * (`readTree(path, limit, true)`): its listing and each child's stat in one
 * call, so a walk the mount reads no subtree for, or one a depth bounds,
 * stats no child on its own either. A listing a limit cuts is read again
 * under the next one, as `readdir` would be. `whole` false reads levels only,
 * for a walk a depth bounds or a single listing. `subtreeLimit` is the most
 * entries a subtree is read whole with, never more than WALK_ROWS; undefined
 * leaves it to the mount (`dispatchedReadTree`). A folder whose read declines
 * is read a level at a time, and a depth-first walk keeps only the subtrees
 * it is in and their ancestors' levels, so what it holds grows with the
 * folders on its path, not with the tree; a folder's own level is read whole,
 * as its listing is one list. An answer that comes past the bound is kept:
 * its rows are here, and each folder below would be asked for again. A
 * `subtreeLimit` of -1 reads every subtree whole, for a command that reads
 * its files only after its walk (tar, zip), whose read-ahead follows the
 * order of the tree it holds.
 * `listingFor` can supply a listing after completed subtrees are released.
 * A null result requests the ordinary walk. Mirrors Python's `tree_walk`.
 *
 * `reads` holds the listings read ahead, for a walk that opens the
 * directories it meets in name order, or the operands' subtrees where it reads
 * those whole.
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
  reads?: SiblingReads,
): [WalkCall<D>, WalkCall<S>] {
  if (readTree === undefined && listingFor === undefined) return [readdir, stat]
  if (readTree !== undefined && reads?.first != null) readTree = reads.first.readTree
  const most =
    subtreeLimit === undefined || subtreeLimit < 0
      ? subtreeLimit
      : Math.min(subtreeLimit, WALK_ROWS)
  const budget = new YieldBudget(signal)
  const roots = new Map<string, [Map<string, FileStat>, Map<string, string[]>]>()
  const levels = new Map<string, DirectoryLevel>()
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
    // Below a link, which the answer holds as a leaf.
    if (hit !== null && roots.get(hit[0])?.[1].has(hit[1]) !== true) hit = null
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
        const bound =
          limit === undefined || most === undefined
            ? (limit ?? most)
            : most < 0
              ? limit
              : Math.min(limit, most)
        found = await (reads?.whole === true
          ? reads.subtree(readTree, path, bound)
          : readTree(path, bound))
      } catch (err) {
        if ((err as Partial<WalkDeclinedError>).declined !== true && !isEnotdir(err)) throw err
        found = null
      }
      if (found !== null) {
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
        levels.set(
          virtual,
          await (reads === undefined
            ? level(readTree, path, limit, remainingDepth)
            : reads.level(readTree, path, limit, remainingDepth)),
        )
      }
      let answer = levels.get(virtual)
      if (answer != null && needsMore(answer[2], limit)) {
        answer = await level(readTree, path, limit, remainingDepth)
        levels.set(virtual, answer)
      }
      if (
        answer != null &&
        (!(answer[0] instanceof WalkRows) ||
          ((await answer[0].allowsReuse()) && answer[0].current()))
      ) {
        const [rows, names] = answer
        const base = rstripSlash(virtual) + '/'
        return Array.from(names ?? rows.keys(), (name) => base + name) as D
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
      const rows = levels.get(virtual.slice(0, cut) || '/')?.[0]
      const row = rows?.get(virtual.slice(cut + 1))
      if (
        row !== undefined &&
        (!(rows instanceof WalkRows) || ((await rows.allowsReuse()) && rows.current()))
      )
        return row as S
    }
    return stat(path, nofollow)
  }
  return [treeReaddir, treeStat]
}

/**
 * A `readdir` and a `stat` for one walk of one tree, answered from a single
 * `readTree` where the mount has one and no other mount sits below the tree,
 * and otherwise the walk's own. Each walk takes a pair of its own, so several
 * run at once. `signal` is the line's abort. Mirrors Python's `subtree_walk`.
 */
export function subtreeWalk(
  readTree: ReadTree,
  readdir: WalkCall<string[]>,
  stat: WalkCall<FileStat>,
  mounts: MountView | undefined,
  signal?: AbortSignal,
): [WalkCall<string[]>, WalkCall<FileStat>] {
  const whole: ReadTree = async (path, limit, level = false) =>
    level || (mounts?.descendants(path.virtual).length ?? 0) > 0 ? null : readTree(path, limit)
  return treeWalk(whole, readdir, stat, true, signal)
}

/**
 * Read a subtree a page at a time, for a walk that passes over some of the
 * folders it meets.
 *
 * A whole read lists a folder the walk never opens, however much it holds.
 * This one gives up once more than WALK_ROWS of its entries sit in such
 * folders, and the walk goes on from the folder's own level, so a folder it
 * passes over costs no more than that. Its rows carry what a listing does:
 * names, types and sizes, without what the namespace sets on them (a mode, an
 * owner). A subtree the mount hands no pages of or does not vouch for (its own
 * row, under `''`), one holding `links`, or one a `limit` bounds as tightly, is
 * read whole.
 *
 * `skips` says whether the walk passes over a folder it meets, by its virtual
 * path. `rules` are the names of files whose lines may leave folders out
 * (`.gitignore`). Only the walk reads them, so a folder beside or below one
 * may be passed over, and the read gives up at more than WALK_ROWS entries in
 * it. Mirrors Python's `paged_subtrees`.
 */
export function pagedSubtrees(
  read: ReadTree,
  streamed: WalkTree,
  skips: (folder: string) => boolean,
  links?: LinkView,
  rules: ReadonlySet<string> = new Set(),
): ReadTree {
  // The folders seen to hold one of `rules`, for the reads below them.
  const ruling = new Set<string>()
  const ruledFrom = (folder: string): boolean => {
    while (folder !== '' && !ruling.has(folder)) folder = folder.slice(0, folder.lastIndexOf('/'))
    return ruling.has(folder)
  }
  return async (path, limit, level = false, remainingDepth) => {
    if (level) {
      const listed = await read(path, limit, true, remainingDepth)
      if (listed !== null && [...rules].some((name) => listed.has(name)))
        ruling.add(rstripSlash(path.virtual))
      return listed
    }
    const held = rowsHeld() ?? Infinity
    const most = Math.min(limit ?? Infinity, held)
    const batches =
      most <= WALK_ROWS || (links !== undefined && links.subtree(path.virtual).length > 0)
        ? null
        : await streamed(path, most === Infinity ? undefined : most)
    if (batches === null) return read(path, limit)
    const base = rstripSlash(path.virtual) + '/'
    const rows = new Map<string, FileStat>()
    const passed = new Map<string, boolean>([['', false]])
    let over = 0
    let files = 0
    let unsure = 0
    // The outermost folder known to hold a rule file, while in it.
    let scope = ruledFrom(base.slice(0, -1)) ? '' : null
    let whole = false
    let child: string | undefined
    const iterator = batches[Symbol.asyncIterator]()
    try {
      for (;;) {
        const step = await iterator.next()
        if (step.done === true) break
        for (const [rel, row] of step.value) {
          if (rel === '') {
            whole = true
            continue
          }
          rows.set(rel, row)
          if (row.type !== FileType.DIRECTORY) files++
          const slash = rel.lastIndexOf('/')
          const folder = slash < 0 ? '' : rel.slice(0, slash)
          let out = passed.get(folder)
          if (out === undefined) {
            const parent = folder.slice(0, Math.max(0, folder.lastIndexOf('/')))
            out = passed.get(parent) === true || skips(base + folder)
            passed.set(folder, out)
          }
          if (out) over++
          if (scope !== null && !rel.startsWith(scope)) scope = null
          if (rules.has(rel.slice(slash + 1))) {
            ruling.add(rstripSlash(base + folder))
            if (scope === null) {
              scope = folder && folder + '/'
              child = undefined
            }
          }
          if (scope === null) continue
          const top = rel.slice(scope.length).split('/', 1)[0]
          if (top !== child) {
            child = top
            unsure = 0
            continue
          }
          if (++unsure > WALK_ROWS) return null
        }
        if (over > WALK_ROWS || files > (limit ?? Infinity) || rows.size > held) return null
      }
    } catch (err) {
      if (
        (err as Partial<WalkDeclinedError>).declined !== true &&
        (err as { code?: unknown }).code !== 'ENOTSUP' &&
        !isEnotdir(err) &&
        !isEnoent(err) &&
        !isEacces(err)
      )
        throw err
      logger.debug?.(`no paged read of ${path.virtual}`, err)
      return null
    } finally {
      await closeQuietly(iterator)
    }
    if (whole || rows.size === 0) return whole ? rows : null
    rows.clear()
    return read(path, limit)
  }
}

/** Read a full level, keeping at most one batch of descendants. */
async function streamedLevel(
  walk: WalkTree,
  path: PathSpec,
  limit: number | undefined,
  bound: number | undefined,
): Promise<[Map<string, FileStat>, Map<string, Map<string, FileStat>>] | null> {
  const direct = new Map<string, FileStat>()
  const descendants = new Map<string, Map<string, FileStat>>()
  const base = rstripSlash(path.virtual) + '/'
  let room = Math.min(bound ?? WALK_ROWS, WALK_ROWS)
  try {
    const batches = await walk(path, limit)
    if (batches === null) return null
    const iterator = batches[Symbol.asyncIterator]()
    try {
      for (;;) {
        const step = await iterator.next()
        if (step.done === true) break
        for (const [rel, row] of step.value) {
          if (rel === '') continue
          const slash = rel.indexOf('/')
          if (slash < 0) {
            direct.set(rel, row)
            if (row.type === FileType.DIRECTORY && !descendants.has(base + rel)) {
              descendants.set(base + rel, new Map())
            }
            continue
          }
          if (room === 0) return null
          room--
          const child = base + rel.slice(0, slash)
          const rows = descendants.get(child) ?? new Map<string, FileStat>()
          rows.set(rel.slice(slash + 1), row)
          descendants.set(child, rows)
        }
      }
    } finally {
      await closeQuietly(iterator)
    }
  } catch (err) {
    if (
      (err as Partial<WalkDeclinedError>).declined !== true &&
      (err as { code?: unknown }).code !== 'ENOTSUP' &&
      !isEnotdir(err) &&
      !isEnoent(err) &&
      !isEacces(err)
    )
      throw err
    logger.debug?.(`no streamed level for ${path.virtual}`, err)
    return null
  }
  return [direct, descendants]
}

/** Read one level before a walk that can quit or prune descends.
 * Siblings share one subtree read on first descent. An only child can
 * stream its own level, keeping its descendants under the same subtree
 * budget. A complete batch covers the whole descent into its children.
 * Release skipped siblings before starting the next batch, including
 * directories pruned by the caller. Mirrors Python's defer_subtrees. */
export function deferSubtrees(read: ReadTree, streamed?: WalkTree): ReadTree {
  const first = new Map<string, [Map<string, FileStat>, number | undefined]>()
  const parents = new Map<string, [PathSpec, number | undefined]>()
  const single = new Map<string, number | undefined>()
  const children = new Set<string>()
  let ready = new Map<string, Map<string, FileStat>>()
  function remember(path: PathSpec, rows: Map<string, FileStat>, bound: number | undefined) {
    const key = rstripSlash(path.virtual) || '/'
    const base = rstripSlash(key) + '/'
    const direct: string[] = []
    for (const [name, row] of rows) {
      if (!name.includes('/') && row.type === FileType.DIRECTORY) direct.push(base + name)
    }
    if (streamed && direct.length === 1 && direct[0] !== undefined) {
      single.set(direct[0], bound)
      return
    }
    for (const child of direct) children.add(child)
    if (direct.length > 1) parents.set(key, [path, bound])
  }
  return async (path, limit, level = false, remainingDepth) => {
    const key = rstripSlash(path.virtual) || '/'
    if (level) {
      const prior = first.get(key)
      first.delete(key)
      if (prior !== undefined && !needsMore(prior[1], limit)) return prior[0]
      if (!single.has(key) || streamed === undefined || (remainingDepth ?? 1) > 1) {
        single.delete(key)
        return read(path, limit, true, remainingDepth)
      }
      const childBound = single.get(key)
      single.delete(key)
      ready.clear()
      const listed = await streamedLevel(streamed, path, limit, childBound)
      if (listed !== null) {
        ready = listed[1]
        return listed[0]
      }
      const rows = await read(path, limit, true)
      if (rows !== null) remember(path, rows, childBound)
      return rows
    }
    // A walk that can stop early pages no further than it must.
    if (streamed !== undefined) limit = Math.min(limit ?? WALK_ROWS, WALK_ROWS)
    if (!answerable(path) || path.pattern !== null) return read(path, limit)
    if (single.has(key)) {
      single.set(key, limit)
      return null
    }
    const hit = ready.get(key)
    if (hit !== undefined) {
      children.delete(key)
      ready.delete(key)
      return hit
    }
    if (children.delete(key)) {
      const parent = key.slice(0, key.lastIndexOf('/')) || '/'
      const pending = parents.get(parent)
      if (pending === undefined) return streamed ? null : read(path, limit)
      parents.delete(parent)
      ready.clear()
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
    remember(path, rows, limit)
    first.set(key, [rows, cutoff(rows, limit)])
    return null
  }
}
