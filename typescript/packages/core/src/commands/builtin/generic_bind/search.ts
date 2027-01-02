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

import { bindCaller, currentCaller } from '../../../context/session_context.ts'
import { memoryRoom } from '../../../io/memory.ts'
import { closeQuietly, OutputStream } from '../../../io/stream.ts'
import type { ByteSource } from '../../../io/types.ts'
import type { OpenStream } from '../../../rs/stream.ts'
import { YieldBudget } from '../../../io/yield_budget.ts'
import { concat } from '../../../stdlib/bytes.ts'
import { bomOf } from '../../../utils/encoding.ts'
import { getExtension, nameMatches } from '../../../utils/filetype.ts'
import { globLevel } from '../../../utils/glob_walk.ts'
import { globPrefixMatch, parent, respellOne } from '../../../utils/path.ts'
import {
  rstripSlash,
  stripSlash,
  compareCodePoints,
  compareComponents,
} from '../../../stdlib/str.ts'
import { mountKey, underPath } from '../../../utils/key_prefix.ts'
import {
  fsStrerror,
  isConfirmedMissing,
  isEacces,
  isEnoent,
  isEnotdir,
  isFsError,
} from '../../../errors/fs.ts'
import { revisionFor } from '../../../observe/context.ts'
import { PolicyDenied } from '../../../policy/errors.ts'
import {
  FileType,
  FileStat,
  PathSpec,
  type ReadStreamFn,
  type ReaddirFn,
  type StatFn,
  type FileSearchQuery,
} from '../../../types.ts'
import {
  type FileBatch,
  indexFailure,
  SearchCursor,
} from '../../../workspace/dispatcher/search_batch.ts'
import type { CommandFnResult, Context, WalkCharge } from '../../types.ts'
import { SearchIndexError, WalkLimitError } from '../../../errors/types.ts'
import type { LinkView, MountView } from '../../../view/types.ts'
import { readerOf } from '../../../workspace/files.ts'

import { OPERAND_CONCURRENCY } from '../constants.ts'
import { UsageError } from '../../errors.ts'
import { walkFilter } from '../generic/rg.ts'
import { selectsTypes } from '../rg_filetypes.ts'
import { dirAdmitted, excludedBy, fileAdmitted } from '../grep_select.ts'
import { IgnoreRules, walkCandidate } from '../rg_glob.ts'
import { lastRuleName } from '../rg_scan.ts'
import type {
  BesideSearch,
  CompiledHints,
  SearchOriginals,
  SearchHints,
  SearchInputs,
  SearchBinding,
  SearchLookup,
} from '../grep_pushdown.ts'
import type {
  SearchTerms,
  GrepFlags,
  RgFlags,
  FolderListing,
  FolderSearch,
  NextReads,
} from '../types.ts'
import {
  crossesMounts,
  linksOf,
  mountRoot,
  mountsOf,
  mountView,
  ownOutput,
} from '../utils/links.ts'
import { TreeCursor } from '../../../core/generic/find.ts'
import {
  WALK_ROWS,
  READ_AHEAD_BYTES,
  READ_AHEAD_HELD,
} from '../../../workspace/planner/constants.ts'
import {
  deferSubtrees,
  FirstRead,
  listsLocally,
  pagedSubtrees,
  SiblingReads,
  treeWalk,
} from '../../../workspace/planner/walk.ts'
import type { ReadTree } from '../../../workspace/planner/types.ts'
import { isStdin } from '../utils/stream.ts'
import { dispatchedCall, feedsPipe, type CommandFiles } from './files.ts'
import { getLogger } from '../../../utils/log.ts'
import { asyncContextIsolatesTasks } from '../../../stdlib/contextvars.ts'
import { CycleError } from '../../../utils/errors.ts'
import { hasAborted, mergeSignals } from '../../../stdlib/asyncio.ts'

const logger = getLogger('mirage.commands.builtin.generic_bind.search')

/** Only the grouped lookup can use stronger literals. Keep the conservative
 * query for any scopes it declines. */
function queries(
  hints: CompiledHints,
  grouped: boolean,
  options: Pick<SearchTerms, 'lineOutput' | 'readsBinary'>,
): [SearchTerms | null, SearchTerms | null] {
  const query = (hint: SearchHints | null): SearchTerms | null =>
    hint === null
      ? null
      : {
          texts: Object.freeze(hint.texts),
          wholeWord: hint.whole_word,
          ignoreCase: hint.ignore_case,
          ...options,
        }
  const containing = query(hints.containing)
  return [grouped && hints.grouped !== null ? query(hints.grouped) : containing, containing]
}

function grepTerms(
  f: GrepFlags,
  hints: CompiledHints,
  grouped: boolean,
): [SearchTerms | null, SearchTerms | null] {
  return queries(hints, grouped, {
    lineOutput: !(
      f.lineNumbers ||
      f.byteOffsets ||
      f.afterContext !== null ||
      f.beforeContext !== null ||
      f.nullData === true
    ),
    readsBinary: f.binaryMode === 'text',
  })
}

function rgTerms(
  f: RgFlags,
  hints: CompiledHints,
  grouped: boolean,
): [SearchTerms | null, SearchTerms | null] {
  return queries(hints, grouped, {
    lineOutput: !(
      f.lineNumbers ||
      f.byteOffsets ||
      f.column ||
      f.vimgrep ||
      f.contextAfter > 0 ||
      f.contextBefore > 0 ||
      f.stopOnNonmatch ||
      f.nullData ||
      f.multiline === true
    ),
    readsBinary: f.text || f.nullData || f.binary,
  })
}

/**
 * Reads that search what `narrowed` answers for a file. The walk still lists,
 * filters, orders and labels every file; a file `narrowed` answers empty
 * prints exactly what one with no match would (-c counts 0, -L lists it), one
 * it answers with lines is searched over them, and null reads the file.
 * Mirrors Python's `candidate_reads`.
 */
export function candidateReads(
  stream: ReadStreamFn,
  narrowed: (p: PathSpec) => Promise<ByteSource | null>,
): ReadStreamFn {
  return async function* (p: PathSpec): AsyncIterable<Uint8Array> {
    const data = await narrowed(p)
    if (data instanceof Uint8Array) {
      if (data.length > 0) yield data
      return
    }
    for await (const chunk of data ?? stream(p)) {
      if (chunk.length > 0) yield chunk
    }
  }
}

/** Use matching lines directly only when the command needs no offsets or context. */
async function candidateLines(
  files: CommandFiles,
  path: PathSpec,
  terms: SearchTerms,
  dropsMark: boolean,
): Promise<ByteSource | null> {
  const lines = files.linesContaining
  const ignoreCase = { ignoreCase: terms.ignoreCase }
  const [only] = terms.texts
  if (terms.lineOutput && terms.texts.length === 1 && only !== undefined) {
    const found = await lines(path, only, ignoreCase)
    return found !== null && dropsMark ? await unmarked(found) : found
  }
  for (const text of terms.texts) {
    const answer = await lines(path, text, ignoreCase)
    if (answer === null) return null
    if (await holdsLine(answer)) return null
  }
  return new Uint8Array(0)
}

/**
 * rg's `linesContaining` answer as it stands, or null, so the file is read,
 * when it starts with a byte-order mark: rg drops a mark only where the file
 * starts, which an answer cannot say it does. Under `-E none` rg keeps the
 * mark, so its answer is not asked here. Mirrors Python's `_unmarked`.
 */
async function unmarked(found: ByteSource): Promise<ByteSource | null> {
  if (found instanceof Uint8Array) return bomOf(found) === null ? found : null
  const rest = found[Symbol.asyncIterator]()
  let head: Uint8Array = new Uint8Array(0)
  while (head.length < 3) {
    const step = await rest.next()
    if (step.done === true) break
    head = concat([head, step.value])
  }
  if (bomOf(head) !== null) {
    await closeQuietly(found)
    return null
  }
  return replayed(head, rest)
}

async function* replayed(
  head: Uint8Array,
  rest: AsyncIterator<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  try {
    if (head.length > 0) yield head
    for (let step = await rest.next(); step.done !== true; step = await rest.next()) {
      yield step.value
    }
  } finally {
    await rest.return?.()
  }
}

// Whether a `linesContaining` answer holds a line; a stream is pulled to its
// first non-empty chunk and closed.
async function holdsLine(found: ByteSource): Promise<boolean> {
  if (found instanceof Uint8Array) return found.length > 0
  for await (const chunk of found) {
    if (chunk.length > 0) return true
  }
  return false
}

// How many calls `globLevel` makes together for a list of operands: as many as
// the mount at each takes at once, one at a time without `concurrentReads`.
// Mirrors Python's `_call_width`.
function callWidth(
  concurrentReads: ((path: string) => number) | undefined,
): ((path: PathSpec) => number) | undefined {
  return concurrentReads === undefined ? undefined : (path) => concurrentReads(path.virtual)
}

// The operands that stat as directories, the scopes a walk covers, each stat
// asked together with the others its mount takes at once
// (`concurrentReads`, one at a time without it). Mirrors Python's
// `_directories`.
async function directories(
  files: CommandFiles,
  paths: readonly PathSpec[],
  missing: Map<string, unknown>,
  concurrentReads: ((path: string) => number) | undefined,
): Promise<PathSpec[]> {
  const kind = async (path: PathSpec): Promise<[PathSpec, FileStat | null, unknown]> => {
    try {
      return [path, await files.stat(path), null]
    } catch (err) {
      if (!isFsError(err)) throw err
      return [path, null, err]
    }
  }
  const found: PathSpec[] = []
  for await (const [path, info, err] of globLevel(paths, kind, callWidth(concurrentReads))) {
    if (info === null) {
      if (isConfirmedMissing(err, path)) missing.set(path.virtual, err)
      logger.debug?.(`search scope ${path.virtual}: ${String(err)}`)
      continue
    }
    if (info.type === FileType.DIRECTORY) found.push(path)
  }
  return found
}

/**
 * Whether a link leads `virtual` elsewhere, at its name or above it. A mount's
 * search sees only what its backend holds, never a link, so it can judge no
 * such path. Mirrors Python's `_linked`.
 */
function linked(links: LinkView | undefined, virtual: string): boolean {
  if (links === undefined) return false
  try {
    return links.resolve(virtual) !== virtual
  } catch (err) {
    if (!(err instanceof CycleError)) throw err
    logger.debug?.(`${virtual}: a link loop stands in it: ${String(err)}`)
    return true
  }
}

/** One limit of a walked operand: the walk's own, or the one on an index's hits. */
interface Limit {
  readonly bound: number
  taken: number
  /** How many files waiting may still be charged to it. */
  waiting: number
}

/**
 * A file a walk found, and what was to read it then. The walk can be in another
 * folder by the time the command gets there. Mirrors Python's `FoundFile`.
 */
interface FoundFile {
  readonly virtual: string
  /**
   * The page, or the folder's whole answer, held until the command is past the
   * file; null where it holds none.
   */
  readonly page: FileBatch | null
  /** Whether its read starts no batch of the files around it. */
  alone?: boolean
  /** What the walk was reading through, where the folders of a line have one each. */
  inputs?: SearchInputs
}

/**
 * The files a walk has found that the command is not past yet. A walk that
 * goes on ahead of the command must not pass the file a limit stops it at. So
 * each file waiting counts as one the command may charge to the limit it was
 * found under, whatever the search said of it, until it is charged there or the
 * command is past it. Nor may it go so far that the command holds more than two
 * of an index's pages for the files waiting. Mirrors Python's `WaitingFiles`.
 */
class WaitingFiles {
  private readonly files: FoundFile[] = []
  private newest: FileBatch | null = null
  private reading = false
  private readonly due = new Map<string, { times: number; limit: Limit }>()
  private holds = false

  constructor(private readonly limits: ReadonlyMap<string, Limit>[]) {}

  /**
   * Count a file the walk found.
   *
   * @param limit the limit its read may charge, null for none.
   * @param page the page, or the folder's whole answer, held until the command
   *   is past the file; null where it holds none.
   */
  add(virtual: string, limit: Limit | null, page: FileBatch | null): FoundFile {
    const found = { virtual, page }
    this.files.push(found)
    this.newest = page ?? this.newest
    if (limit === null) return found
    const due = this.due.get(virtual)
    if (due !== undefined) {
      due.times += 1
      return found
    }
    this.due.set(virtual, { times: 1, limit })
    limit.waiting += 1
    return found
  }

  /** Say what reads `virtual`, the file the walk found last. */
  readThrough(virtual: string, inputs: SearchInputs): void {
    const found = this.files.at(-1)
    if (found?.virtual !== virtual) throw new Error(`${virtual} is not the file found last`)
    found.inputs = inputs
  }

  /** Keep the walk at the file it found last until the command has read it. */
  hold(): void {
    this.holds = true
  }

  /** The limit a file waiting was found under. */
  limit(virtual: string): Limit | undefined {
    return this.due.get(virtual)?.limit
  }

  /**
   * What the walk found, for the command's read of `virtual`, the file it is
   * at; undefined where no walk goes ahead.
   */
  current(virtual: string): FoundFile | undefined {
    const [found] = this.files
    if (!this.reading || found === undefined) return undefined
    if (found.virtual !== virtual) throw new Error(`${virtual} is not the file being read`)
    return found
  }

  /** Whether the command has yet to pass a file below `folder`. */
  below(folder: string): boolean {
    return this.files.some(({ virtual }) => underPath(virtual, folder))
  }

  /** The command is at the next file, and past the one before. */
  reached(): void {
    const past = this.reading ? this.files.shift() : undefined
    this.reading = true
    if (this.files.length === 1) this.holds = false
    if (past === undefined) return
    const due = this.due.get(past.virtual)
    if (due !== undefined && due.times > 1) due.times -= 1
    else this.charged(past.virtual)
  }

  /** A file that is charged costs nothing more. */
  charged(virtual: string): void {
    const due = this.due.get(virtual)
    if (due !== undefined) due.limit.waiting -= 1
    this.due.delete(virtual)
  }

  /**
   * Whether the walk may go on: it is not held, the files waiting are of one
   * page, and none may be one a limit stops it at.
   */
  room(): boolean {
    if (this.holds) return false
    const oldest = this.files.find(({ page }) => page !== null)
    if (oldest !== undefined && oldest.page !== this.newest) return false
    for (const limits of this.limits)
      for (const { bound, taken, waiting } of limits.values())
        if (waiting > 0 && bound >= 0 && taken + waiting > bound) return false
    return true
  }
}

/**
 * Count a file the mount's search hands over in place of a read. It answers
 * how many more the walk may read under that operand, null for no cap.
 */
type ChargeRead = (path: PathSpec, batch: FileBatch | null, indexed?: boolean) => number | null

/** Count a file among those waiting, as `ChargeRead` would, with the `page` held for it. */
type AwaitRead = (
  path: PathSpec,
  batch: FileBatch | null,
  indexed: boolean,
  page: FileBatch | null,
) => FoundFile

/** The readers of one search, which count each file once toward a limit. */
interface CappedReads {
  /** Reads a file the walk lists. */
  readonly walked: ReadStreamFn
  /** Reads a file a path-only index answer names, like a current indexed candidate. */
  readonly indexed: ReadStreamFn
  readonly charge: ChargeRead
  /** The files a walk found ahead of the command. */
  readonly waiting: WaitingFiles
  /** Counts a file among `waiting`. */
  readonly awaits: AwaitRead
  /**
   * How many more files a path-only index's answer may have read below the
   * operand holding a path, null for no cap.
   */
  readonly left: (virtual: string) => number | null
}

/** The files a search has counted toward its limits, each once. */
export class ChargedReads {
  private readonly files = new Set<string>()
  /** The last file counted below each operand read in walk order, which tells them all. */
  private readonly last = new Map<string, string | null>()

  /** From here on the files below the operand `root` come in walk order. */
  inWalkOrder(root: string): void {
    if (!this.last.has(root)) this.last.set(root, null)
  }

  /** Whether `path`, below the operand `root`, was counted. */
  has(root: string, path: string): boolean {
    // A file can be counted before the walk reaches its first folder of pages.
    if (this.files.has(path)) return true
    const last = this.last.get(root) ?? null
    return last !== null && compareComponents(path, last) <= 0
  }

  add(root: string, path: string): void {
    if (this.last.has(root)) this.last.set(root, path)
    else this.files.add(path)
  }
}

/**
 * Readers for ordinary walks and for complete path-only index answers. A file counts
 * once against the deepest walked operand above it, so a file named as an
 * operand counts nothing; the one past the limit throws WalkLimitError in its
 * place, and grep or rg stops walking the directory. A file the search rules
 * out is never read, so it costs nothing.
 *
 * A fetch brings no more of the directory's files than the limit leaves, also
 * when a file named as an operand starts it. With n of them, a directory limited
 * to L files has at most L + n * (L + 2) fetched, and up to L - 1 more where the
 * index leaves files out, whose own reads can use up the limit first. Mirrors
 * Python's `capped_reads`.
 */
export function cappedReads(
  stream: ReadStreamFn,
  operands: readonly PathSpec[],
  mounts: MountView | undefined,
  links?: LinkView,
  chargeWalkRead?: WalkCharge,
  charged = new ChargedReads(),
): CappedReads {
  const limits = new Map<string, Limit>()
  const indexedLimits = new Map<string, Limit>()
  if (mounts?.walkLimit !== undefined) {
    for (const d of operands) {
      try {
        const virtual = links?.resolve(d.virtual) ?? d.virtual
        const limit = mounts.walkLimit(virtual)
        limits.set(d.virtual, { bound: limit, taken: 0, waiting: 0 })
        const bound = mounts.searchLimit?.(virtual)
        if (bound != null && bound !== limit)
          indexedLimits.set(d.virtual, { bound, taken: 0, waiting: 0 })
      } catch (error) {
        if (!(error instanceof CycleError)) throw error
        logger.debug?.(`Search limit for ${d.virtual}: ${String(error)}`)
      }
    }
  }
  const capped = operands
    .filter(
      (d) =>
        chargeWalkRead !== undefined ||
        (limits.get(d.virtual)?.bound ?? -1) >= 0 ||
        (indexedLimits.get(d.virtual)?.bound ?? -1) >= 0,
    )
    .sort((a, b) => rstripSlash(b.virtual).length - rstripSlash(a.virtual).length)
  // Found twice where its folder is named too, a named file costs nothing
  // either time.
  const named = new Set(operands.map((d) => d.virtual))
  const waiting = new WaitingFiles([limits, indexedLimits])
  const allowance = (
    p: PathSpec,
    batch: FileBatch | null,
    indexed: boolean,
  ): readonly [PathSpec, boolean] | null => {
    const d = capped.find((above) => p.virtual.startsWith(`${rstripSlash(above.virtual)}/`))
    if (d === undefined) return null
    const found = waiting.limit(p.virtual)
    const kept = indexedLimits.get(d.virtual)
    const separate =
      kept !== undefined &&
      (found === undefined ? indexed || batch?.candidatesCurrent(p) === true : found === kept)
    return [d, separate]
  }
  const costs = (d: PathSpec, p: PathSpec): boolean =>
    !named.has(p.virtual) && !charged.has(d.virtual, p.virtual)
  const limitOf = (d: PathSpec, separate: boolean): Limit => {
    const kept = separate ? indexedLimits : limits
    const limit = kept.get(d.virtual) ?? { bound: -1, taken: 0, waiting: 0 }
    kept.set(d.virtual, limit)
    return limit
  }
  const charge = (p: PathSpec, batch: FileBatch | null, indexed = false): number | null => {
    const found = allowance(p, batch, indexed)
    if (found === null) return null
    const [d, separate] = found
    const limit = limitOf(d, separate)
    const { bound, taken } = limit
    if (costs(d, p)) {
      if (chargeWalkRead !== undefined) chargeWalkRead(d, bound, taken, separate)
      else if (bound >= 0 && taken >= bound) throw new WalkLimitError(d, bound, separate)
      limit.taken += 1
      charged.add(d.virtual, p.virtual)
      waiting.charged(p.virtual)
    }
    // A shared allowance (chargeWalkRead) spans other walks, so what is
    // left of it is not known here.
    if (chargeWalkRead !== undefined) return 0
    return bound < 0 ? null : Math.max(0, bound - limit.taken)
  }
  const awaits: AwaitRead = (path, batch, indexed, page) => {
    const found = allowance(path, batch, indexed)
    const limit = found !== null && costs(found[0], path) ? limitOf(...found) : null
    return waiting.add(path.virtual, limit, page)
  }
  const left = (virtual: string): number | null => {
    const d = capped.find((above) => virtual.startsWith(`${rstripSlash(above.virtual)}/`))
    if (d === undefined) return null
    const { bound, taken } = limitOf(d, indexedLimits.has(d.virtual))
    return bound < 0 ? null : Math.max(0, bound - taken)
  }
  if (capped.length === 0) return { walked: stream, indexed: stream, charge, waiting, awaits, left }
  async function* read(p: PathSpec, indexed = false): AsyncIterable<Uint8Array> {
    charge(p, null, indexed)
    yield* stream(p)
  }
  return {
    walked: read,
    indexed: indexedLimits.size ? (p) => read(p, true) : read,
    charge,
    waiting,
    awaits,
    left,
  }
}

/**
 * Whether the mount under a folder can judge a search of it, and so refuse
 * one: the dispatcher checks a dotted spelling (`/db/.`) before the mount
 * sees the call, but a mount knows no link. Mirrors Python's `_refusable`.
 */
function refusable(scope: PathSpec, links: LinkView | undefined): boolean {
  return scope.pattern === null && scope.walkError === null && !linked(links, scope.virtual)
}

/**
 * Whether a mount's answer for a folder can stand in for its walk, which also
 * needs the plain spelling the answer names its files in.
 */
function searchScope(scope: PathSpec, links: LinkView | undefined): boolean {
  return refusable(scope, links) && (scope.dotted === null || scope.dotted === `${scope.virtual}/`)
}

/** Find operands with walking disabled and a configured search limit. */
function indexOnlyOperands(paths: readonly PathSpec[], mounts: MountView | undefined): Set<string> {
  const roots = new Set<string>()
  if (mounts?.walkLimit === undefined || mounts.searchLimit === undefined) return roots
  for (const path of paths) {
    if (mounts.walkLimit(path.virtual) === 0 && mounts.searchLimit(path.virtual) != null)
      roots.add(path.virtual)
  }
  return roots
}

/** Choose explicit, unambiguous roots that do not overlap other operands. */
function independentScopes(dirs: readonly PathSpec[], links: LinkView | undefined): Set<string> {
  const scopes = new Set(dirs.map((dir) => dir.virtual))
  const eligible = new Set(scopes)
  for (const dir of dirs) {
    if (!searchScope(dir, links)) eligible.delete(dir.virtual)

    // A listing has no originating operand. Keep overlapping roots on
    // the ordinary walk so one answer cannot hide another scope.
    let ancestor = dir.virtual
    while (ancestor !== '/') {
      ancestor = parent(ancestor)
      if (scopes.has(ancestor)) {
        eligible.delete(ancestor)
        eligible.delete(dir.virtual)
        break
      }
    }
  }
  return eligible
}

/** A count can use one bounded batch for both stat and bytes. A folder the
 * mount leaves out still goes through the ordinary directory search. */
function batchCounts(
  f: RgFlags,
  paths: readonly PathSpec[],
  cwd: string,
  mounts: MountView | undefined,
  links: LinkView | undefined,
): boolean {
  return (
    !f.quiet &&
    f.maxCount === null &&
    !f.stopOnNonmatch &&
    f.pre == null &&
    f.searchZip !== true &&
    (f.sort === null || f.sort === 'none' || f.sort === 'path') &&
    mounts !== undefined &&
    !feedsPipe() &&
    paths.every(
      (p) =>
        !isStdin(p) &&
        p.dotted === null &&
        !p.rawPath.endsWith('/') &&
        p.virtual !== cwd &&
        !mounts.isRoot(p.virtual) &&
        mounts.descendants(p.virtual).length === 0,
    ) &&
    independentScopes(paths, links).size === new Set(paths.map((p) => p.virtual)).size
  )
}

function pruneGrep(flags: GrepFlags): boolean {
  return (
    flags.recursive &&
    !flags.dereference &&
    !flags.countOnly &&
    !flags.invert &&
    !flags.filesWithoutMatch
  )
}

/** A pruned tree needs virtual spellings, a walk checks case-folded mount keys.
 * Union only complete answers and keep the number of pending calls bounded.
 * With `settled`, a scope whose index fails is refused there and names no
 * file, and the others are still asked; without it the failure is thrown.
 * A search a rule denies answers null once its batch is in, so no answer
 * settles a scope after the walk began. */
async function containingHits(
  files: CommandFiles,
  scopes: readonly PathSpec[],
  literals: readonly string[],
  opts: { wholeWord: boolean; ignoreCase: boolean; prune: boolean },
  settled: Map<string, FolderSearch> | null,
): Promise<Set<string> | null> {
  const ask = async (scope: PathSpec, text: string): Promise<PathSpec[] | null> => {
    try {
      return await files.filesContaining(scope, text, opts)
    } catch (err) {
      if (err instanceof PolicyDenied) {
        logger.debug?.(`search refused, reading each file: ${String(err)}`)
        return null
      }
      if (settled === null) throw err
      const failure = indexFailure(err)
      if (!(failure instanceof SearchIndexError)) throw err
      settled.set(scope.virtual, { kind: 'refused', message: failure.message })
      return []
    }
  }
  const found = new Set<string>()
  const texts = new Set(literals)
  const batch: Promise<PathSpec[] | null>[] = []
  let remaining = scopes.length * texts.size
  for (const scope of scopes) {
    for (const text of texts) {
      batch.push(ask(scope, text))
      remaining -= 1
      if (batch.length < OPERAND_CONCURRENCY && remaining > 0) continue
      for (const answer of await Promise.all(batch)) {
        if (answer === null) return null
        for (const hit of answer) found.add(opts.prune ? hit.virtual : hit.vfsPath.toLowerCase())
      }
      batch.length = 0
    }
  }
  return found
}

/** Prune only if the index covers every alternative in the query. */
async function containingTree(
  files: CommandFiles,
  root: PathSpec,
  flags: GrepFlags | RgFlags,
  fixedPattern: string | null,
  terms: SearchTerms | null,
  links: LinkView | undefined,
  settled: Map<string, FolderSearch>,
  readAhead: boolean,
): Promise<Map<string, string[]> | null> {
  // Path-only hits carry no sizes. Keep rg's listing when a batch needs
  // those sizes to avoid downloading large files twice. grep already
  // skips the listing, so leave each hit to its own read there.
  const bounded = files.answers('bounded_read_ahead')
  if ('listFiles' in flags) {
    // A path-only answer omits ignore files whose contents did not match.
    const sources = flags.ignoreSources
    const ordered = files.answers('search_in_walk_order')
    if (
      flags.text ||
      flags.nullData ||
      flags.binary ||
      // Multiline search uses the listing's size to allocate once.
      flags.multiline ||
      flags.maxFilesize !== null ||
      (flags.sort !== null && flags.sort !== 'none' && flags.sort !== 'path') ||
      (!bounded && !(flags.quiet && ordered)) ||
      ((sources.dot || sources.vcs || sources.exclude) && !ordered)
    )
      return null
  } else if (flags.binaryMode === 'text') return null
  // -F may supply a literal too short for the compiled hints.
  const texts = terms?.texts ?? [fixedPattern ?? '']
  if (!texts.length || texts.some((text) => !text || text.includes('\n'))) return null
  const paths = await containingHits(
    files,
    [root],
    texts,
    {
      wholeWord: terms?.wholeWord ?? false,
      ignoreCase: terms?.ignoreCase ?? flags.ignoreCase,
      prune: true,
    },
    settled,
  )
  if (paths === null || settled.has(root.virtual)) return null
  const tree = candidateTree(root.virtual, paths, links)
  if (tree !== null && readAhead && bounded && paths.size > 1 && paths.size <= WALK_ROWS) {
    const base = rstripSlash(root.virtual)
    const hidden = 'recursive' in flags || flags.hidden
    files.readsTree(
      root.virtual,
      hidden ? paths : [...paths].filter((p) => !p.includes('/.', base.length)),
    )
  }
  return tree
}

/** Name the candidate files and the directories that lead to them. */
function candidateTree(
  root: string,
  hits: Iterable<string>,
  links: LinkView | undefined,
): Map<string, string[]> | null {
  const base = rstripSlash(root) || '/'
  const prefix = rstripSlash(base) + '/'
  const tree = new Map<string, Set<string>>()
  for (let child of hits) {
    if (!child.startsWith(prefix) || linked(links, child)) return null
    while (child !== base) {
      const folder = parent(child)
      const siblings = tree.get(folder) ?? new Set<string>()
      if (siblings.has(child)) break
      siblings.add(child)
      tree.set(folder, siblings)
      child = folder
    }
  }
  return new Map([...tree].map(([dir, children]) => [dir, [...children].sort(compareCodePoints)]))
}

/** Whether a directory index can rule out this file on a miss. */
function indexCovers(
  path: PathSpec,
  key: string,
  named: ReadonlySet<string>,
  globs: readonly string[] | null,
  unsearchable: readonly string[],
): boolean {
  return (
    !named.has(path.virtual) &&
    revisionFor(path.virtual) === null &&
    !nameMatches(path.virtual, unsearchable) &&
    (globs === null || globs.some((glob) => globPrefixMatch(key, glob)))
  )
}

/**
 * Combine the content query with the paths any operand may reach.
 * Match each entry as each operand's walk spells and counts it. Always
 * enter folders holding an operand, since its walk starts inside them.
 */
function queryFor(
  f: GrepFlags | RgFlags,
  paths: readonly PathSpec[],
  cwd: string,
  excluded: ((path: string) => boolean) | null,
  terms: SearchTerms | null,
  originals: SearchOriginals | null,
  scope: PathSpec,
): FileSearchQuery {
  const content = {
    texts: terms?.texts ?? Object.freeze([]),
    wholeWord: terms?.wholeWord ?? false,
    ignoreCase: terms?.ignoreCase ?? false,
    patterns: originals?.patterns ?? null,
    syntax: originals?.syntax ?? null,
    modes: originals?.modes ?? null,
  }
  // A complete batch still replaces the walk at -m0. Keep directory diagnostics.
  if (f.maxCount === 0 && !('recursive' in f)) {
    return Object.freeze({
      ...content,
      shouldSearchFile: () => false,
      shouldEnterDirectory: () => true,
    })
  }
  const root = rstripSlash(scope.virtual)
  const inside = paths
    .filter((p) => p.virtual.startsWith(`${root}/`))
    .map((p) => rstripSlash(p.virtual))
  const holdsOperand = (child: string): boolean =>
    inside.some((below) => below === child || below.startsWith(`${child}/`))
  if ('recursive' in f) {
    const filters = f.filters
    return Object.freeze({
      ...content,
      shouldSearchFile: (key: string) =>
        fileAdmitted(key, filters) && excluded?.(`${root}/${key}`) !== true,
      shouldEnterDirectory: (key: string) =>
        dirAdmitted(key, filters) || holdsOperand(`${root}/${key}`),
    })
  }
  const walk = walkFilter(f, undefined, undefined, excluded)
  const depth = f.maxDepth
  const bases = paths.map((p) => [`${rstripSlash(p.virtual)}/`, p.virtual, p.rawPath] as const)
  const admitsRg = (key: string, isDir: boolean) => {
    const child = `${root}/${key}`
    const name = key.slice(key.lastIndexOf('/') + 1)
    return (
      (isDir && holdsOperand(child)) ||
      bases.some(
        ([above, base, shown]) =>
          child.startsWith(above) &&
          (depth === null ||
            child.slice(above.length).split('/').length - 1 + Number(isDir) < depth) &&
          walk.mayAdmit(walkCandidate(respellOne(child, base, shown), cwd), name, isDir, child),
      )
    )
  }
  return Object.freeze({
    ...content,
    shouldSearchFile: (key: string) => admitsRg(key, false),
    shouldEnterDirectory: (key: string) => admitsRg(key, true),
    ...(f.maxFilesize === null ? {} : { maxFilesize: f.maxFilesize }),
  })
}

/** Whether the search prints at most one line for each file. */
function printsNames(f: GrepFlags | RgFlags): boolean {
  return (
    f.filesOnly || f.filesWithoutMatch || f.countOnly || ('countMatches' in f && f.countMatches)
  )
}

/** The most files one page of a search below `root` may name: enough to tell
 * that the search passed its limit. */
function pageLimit(root: PathSpec, mounts: MountView | undefined): number {
  const limit = mounts?.searchLimit?.(root.virtual) ?? mounts?.walkLimit?.(root.virtual) ?? -1
  return limit < 0 ? WALK_ROWS : Math.min(WALK_ROWS, limit + 1)
}

/**
 * Where a page may end in a search that may stop at any file: grep's after
 * each, and rg's after one that sorts past the names that can hold ignore
 * rules, in its folder and in those above it, which rg looks up as it enters
 * each (`SearchCursor.namesUpTo`). Mirrors Python's `_page_ends`.
 */
function pageEnds(f: GrepFlags | RgFlags, root: PathSpec): (path: PathSpec) => boolean {
  if ('recursive' in f) return () => true
  const rules = lastRuleName(f.ignoreSources)
  const above = `${rstripSlash(root.virtual)}/`
  return ({ virtual }) =>
    stripSlash(virtual.startsWith(above) ? virtual.slice(above.length) : virtual)
      .split('/')
      .every((name) => compareCodePoints(name, rules) > 0)
}

/** The row a page holds for `path`, null where a size the search needs is missing. */
async function pageStat(
  pages: SearchCursor,
  path: PathSpec,
  needsSize: boolean,
): Promise<FileStat | null> {
  const row = await pages.stat(path)
  return needsSize && row?.type === FileType.FILE && row.size === null ? null : row
}

/**
 * The scope's answer to `query`, or null when its mount declines or refuses
 * the search, its index fails or a policy denies it. The message is kept for
 * the scope, and the walk then reports the operand and reads nothing there;
 * the mount decides which errors end the command instead
 * (`indexFailure`).
 * An answer the command drops (`kept: false`) holds none of the allowance its
 * kept answers share. Mirrors Python's `_asked`.
 */
async function asked(
  files: CommandFiles,
  scope: PathSpec,
  query: FileSearchQuery,
  settled: Map<string, FolderSearch>,
  options: Parameters<CommandFiles['searchFiles']>[2],
): Promise<FileBatch | SearchCursor | null> {
  try {
    return await files.searchFiles(scope, query, options)
  } catch (err) {
    const denied = isFsError(err) && !hasAborted(files.signal)
    if (!denied && !(err instanceof SearchIndexError)) throw err
    settled.set(scope.virtual, {
      kind: 'refused',
      message: fsStrerror(err) ?? (err as Error).message,
    })
    return null
  }
}

/**
 * Ask a folder's mount only whether it refuses a search the walk runs anyway
 * (`asked`). A filesystem error is no refusal: it leaves the folder to the
 * walk, which meets and reports it as GNU's does. Mirrors Python's
 * `_ask_refusal`.
 */
async function askRefusal(
  files: CommandFiles,
  scope: PathSpec,
  query: FileSearchQuery,
  settled: Map<string, FolderSearch>,
): Promise<void> {
  try {
    await files.searchFiles(scope, query, { inline_bytes: 0, prune: false, kept: false })
  } catch (err) {
    const refused = err instanceof SearchIndexError
    if (isFsError(refused ? err.cause : err) && !hasAborted(files.signal))
      logger.debug?.(`search refusal at ${scope.virtual}: ${String(err)}`)
    else if (refused) settled.set(scope.virtual, { kind: 'refused', message: err.message })
    else throw err
  }
}

/**
 * Ask each distinct folder's mount whether it refuses the search
 * (`askRefusal`), as many together as the mount takes. Mirrors Python's
 * `_ask_refusals`.
 */
async function askRefusals(
  files: CommandFiles,
  scopes: readonly PathSpec[],
  settled: Map<string, FolderSearch>,
  queryFor: (scope: PathSpec) => FileSearchQuery,
  concurrentReads: ((path: string) => number) | undefined,
): Promise<void> {
  const distinct = [...new Map(scopes.map((scope) => [scope.virtual, scope])).values()]
  const ask = (scope: PathSpec): Promise<void> => askRefusal(files, scope, queryFor(scope), settled)
  const asking = globLevel(distinct, ask, callWidth(concurrentReads))
  while ((await asking.next()).done !== true);
}

/**
 * Ask once per distinct scope, as many together as the mount takes, sharing
 * one allowance across operands, with what the walk may search below each
 * (`queryFor`); a scope whose mount refuses is settled (`asked`). A
 * dotted scope's answer cannot stand in for its walk, so its mount is asked
 * only whether it refuses.
 */
async function searchBatches(
  files: CommandFiles,
  dirs: readonly PathSpec[],
  links: LinkView | undefined,
  readsBinary: boolean,
  settled: Map<string, FolderSearch>,
  options: {
    queryFor: (scope: PathSpec) => FileSearchQuery
    pruneScopes: ReadonlySet<string>
    redirected: boolean
    concurrentReads: ((path: string) => number) | undefined
    /** The most files a page of the answer may name; absent collects it whole. */
    pageFiles: number | undefined
    /** Where a page may end, for a search that may stop at any file (`pageEnds`). */
    endsAt: ((path: PathSpec) => boolean) | undefined
    /** The fewest answers the allowance is shared among. */
    sharing: number
    /** What the mount serving a folder raises its allowance to; null for the usual one. */
    inlineBytes: ((path: string) => number | null) | undefined
  },
): Promise<Map<string, FileBatch | SearchCursor>> {
  const scopes = new Map(dirs.filter((d) => searchScope(d, links)).map((d) => [d.virtual, d]))
  const { queryFor, pruneScopes, concurrentReads } = options
  await askRefusals(
    files,
    dirs.filter((d) => !scopes.has(d.virtual) && refusable(d, links)),
    settled,
    queryFor,
    concurrentReads,
  )
  const batches = new Map<string, FileBatch | SearchCursor>()
  if (scopes.size === 0) return batches
  const room = memoryRoom() ?? Infinity
  const among = Math.max(scopes.size, options.sharing)
  const allowance = (scope: PathSpec): number =>
    options.redirected
      ? 0
      : Math.floor(Math.min(options.inlineBytes?.(scope.virtual) ?? READ_AHEAD_BYTES, room) / among)
  const ask = async (scope: PathSpec): Promise<[string, FileBatch | SearchCursor | null]> => {
    const prune = pruneScopes.has(scope.virtual) && !readsBinary
    const batch = await asked(files, scope, queryFor(scope), settled, {
      inline_bytes: allowance(scope),
      prune,
      pageFiles: prune ? options.pageFiles : undefined,
      endsAt: options.endsAt,
    })
    return [scope.virtual, batch]
  }
  const width = callWidth(concurrentReads)
  for await (const [scope, batch] of globLevel([...scopes.values()], ask, width)) {
    if (batch !== null) batches.set(scope, batch)
  }
  return batches
}

/**
 * Before a search no index narrows reads every file below each directory
 * operand, or meets the walk limit of a folder only its index may search, ask
 * the operand's mount with no texts and no patterns, so it can refuse the
 * search (`askRefusal`). Any other answer leaves the files to the walk.
 * Mirrors Python's `_blind_refusals`.
 */
async function blindRefusals(
  files: CommandFiles,
  dirs: readonly PathSpec[],
  links: LinkView | undefined,
  settled: Map<string, FolderSearch>,
  queryFor: (scope: PathSpec) => FileSearchQuery,
  concurrentReads: ((path: string) => number) | undefined,
): Promise<void> {
  const scopes = dirs.filter((d) => refusable(d, links))
  await askRefusals(files, scopes, settled, queryFor, concurrentReads)
}

/**
 * A test for the walked files a search for `terms` cannot match, by the
 * search of the mount serving each of `dirs`; null when one of them does not
 * answer for every file below it, or a rule refuses the search of one: its
 * files are then read one by one, and each is judged by its own read. The
 * test is true for a file the search rules out: one it does not name, among
 * those it covers (`searchable`). A path named on the line (`named`) is never
 * ruled out by a search asked about directories, nor one pinned to a
 * revision, since a search sees the current content, nor a file whose name
 * the mount's search leaves out (`unsearchable`), nor a path a link leads
 * elsewhere, which a mount's search never sees, nor a file the read cache
 * holds (the warm read), which a read serves as it was cached. Each file
 * ruled out is judged as the read it stands in for, so one a path rule
 * refuses reports `Permission denied`. A command on one mount
 * asks that mount; one that walks across mounts (`crossesMounts`: a CLI such
 * as git) asks the mount each directory lands on, and rules out only the
 * files of a mount that answered. With `readAhead`, a command on one mount
 * also tells its files which of the files it lists the walk reads
 * (`readsEvery`), so the files the search leaves in are read ahead together.
 * With `settled`, a directory whose search fails is refused there
 * (`containingHits`). `hits` takes the files the search names, each as its key
 * below the mount in lower case. Mirrors Python's `ruled_out`.
 */
export async function ruledOut(
  files: CommandFiles,
  ctx: Context,
  dirs: readonly PathSpec[],
  named: ReadonlySet<string>,
  terms: SearchTerms,
  readAhead = false,
  settled: Map<string, FolderSearch> | null = null,
  left: ((path: string) => number | null) | null = null,
  hits: Set<string> | null = null,
): Promise<((path: PathSpec) => Promise<boolean>) | null> {
  const [first] = dirs
  const vfs = ctx.vfs
  if (first === undefined || vfs === undefined) return null
  const crossing = crossesMounts(ctx)
  const view = mountView(vfs)
  if (
    crossing
      ? view === undefined || dirs.some((dir) => !view.answers(dir.virtual, 'files_containing'))
      : !files.answers('files_containing')
  )
    return null
  const scopes = new Map(dirs.map((dir) => [dir.virtual, dir]))
  const found = await containingHits(
    files,
    [...scopes.values()],
    terms.texts,
    { wholeWord: terms.wholeWord, ignoreCase: terms.ignoreCase, prune: false },
    settled,
  )
  if (found === null) return null
  if (hits !== null) for (const key of found) hits.add(key)
  const links = linksOf(ctx)
  const reader = crossing ? readerOf(vfs) : null
  const asked = new Set(crossing ? [...scopes.keys()].map((path) => view?.rootOf(path)) : [])
  const served = mountRoot(ctx)
  const covered = mountsOf(ctx)?.searchable(first.virtual) ?? null
  const leftOut = mountsOf(ctx)?.unsearchable?.(first.virtual) ?? []
  if (readAhead && reader === null) {
    files.readsEvery((virtual) => {
      if (linked(links, virtual)) return true
      const key = mountKey(virtual, served)
      return (
        found.has(key.toLowerCase()) ||
        !indexCovers(PathSpec.fromStrPath(virtual), key, named, covered, leftOut)
      )
    }, left)
  }
  return async (path) => {
    if (linked(links, path.virtual)) return false
    // A hit and a searchable glob are keyed below the mount, as its backend
    // answers them.
    const root = crossing ? view?.rootOf(path.virtual) : undefined
    if (crossing && !asked.has(root)) return false
    const key = mountKey(path.virtual, root === undefined ? served : rstripSlash(root))
    const searchable = crossing ? (view?.searchable(path.virtual) ?? null) : covered
    const unsearchable = crossing ? (view?.unsearchable?.(path.virtual) ?? []) : leftOut
    if (found.has(key.toLowerCase()) || !indexCovers(path, key, named, searchable, unsearchable))
      return false
    if (reader === null) return !(await files.isWarm(path))
    // Git reads the rendering, which a stored-byte index cannot rule out.
    if (reader.owner(path.virtual)?.renders?.(getExtension(path.virtual))) return false
    return (
      (await dispatchedCall(vfs.dispatch, 'read', path, [], { filetype: null, warm: true })) !==
      true
    )
  }
}

function searchLookup(files: CommandFiles, ctx: Context): SearchLookup {
  if (files.answers('search_files')) return 'grouped'
  if (files.answers('files_containing') || files.answers('lines_containing') || crossesMounts(ctx))
    return 'containing'
  return 'none'
}

// A search's optional listing stream, or the listings it reads ahead, held
// until its output closes. Mirrors Python's `SearchWalk`.
class SearchWalk {
  private cursor?: TreeCursor
  private reads?: SiblingReads
  private readonly answers = new Map<string, FileBatch | SearchCursor>()
  private asking: Promise<unknown> = Promise.resolve()
  private readonly stop = new AbortController()
  enabled = false
  capped?: CappedReads
  readonly charged = new ChargedReads()

  /** Hold a folder's answer until the walk leaves it or the search's output closes. */
  hold(folder: string, answer: FileBatch | SearchCursor): void {
    if (answer instanceof SearchCursor) {
      this.enabled = true
      this.charged.inWalkOrder(folder)
    }
    this.answers.set(folder, answer)
  }

  /**
   * Close the index of a folder the walk is past. A whole answer is still held
   * for the files the command has yet to read, until `leave`.
   */
  async passed(folder: string): Promise<void> {
    if (this.answers.get(folder) instanceof SearchCursor) await this.leave(folder)
  }

  async leave(folder: string): Promise<void> {
    const answer = this.answers.get(folder)
    this.answers.delete(folder)
    await answer?.close()
  }

  /**
   * Run `ask` for the next folder once the index has sent all it has for
   * `folder`, so no two of its streams are open at once. `close` stops it.
   * Left to the walk after a folder the index did not answer for, whose reads
   * ahead `ask` would end (`readsEvery`), and where a runtime cannot tell which
   * task is calling.
   */
  askAfter(folder: string, ask: () => Promise<unknown>): void {
    const answer = this.answers.get(folder)
    if (answer === undefined || !asyncContextIsolatesTasks) return
    const answered = answer instanceof SearchCursor ? answer.answered : Promise.resolve()
    void answered.then(() => {
      if (this.stop.signal.aborted) return
      this.asking = this.cancelledAtEnd(ask).catch((error: unknown) => {
        logger.debug?.(`Asking for the folder after ${folder}: ${String(error)}`)
      })
    })
  }

  /**
   * Run `work` for the walk, which calls a store in no other way: `end` cancels
   * the calls it makes and the pages of an index it asks, and the mount refuses
   * the ones it would make after, the next rows of a listing included. Where a
   * runtime cannot tell which task is calling, the command's own calls would be
   * cancelled with them, so there the walk never goes on by itself (`nextReads`).
   */
  cancelledAtEnd<R>(work: () => Promise<R>): Promise<R> {
    if (!asyncContextIsolatesTasks) return work()
    const caller = currentCaller()
    const fileSignal = mergeSignals(caller.fileSignal, this.stop.signal) ?? null
    return bindCaller({ ...caller, fileSignal }, work)
  }

  /**
   * The command has ended, perhaps with the walk on its way to its next file.
   * What `cancelledAtEnd` runs is over, and the index sends no more pages.
   */
  end(): void {
    this.stop.abort()
    for (const answer of this.answers.values())
      if (answer instanceof SearchCursor) void answer.close()
  }

  async close(): Promise<void> {
    this.stop.abort()
    await this.asking
    for (const folder of [...this.answers.keys()]) await this.leave(folder)
    await this.reads?.close()
    await this.cursor?.close()
  }

  /**
   * The listings a search that opens a folder at a time reads ahead; undefined
   * where the mount lists from its own store, or the walk may stop, follow a
   * link or leave folders out by name.
   */
  siblings(
    paths: readonly PathSpec[],
    f: GrepFlags | RgFlags,
    mounts: MountView | undefined,
    signal: AbortSignal | undefined,
  ): SiblingReads | undefined {
    if (this.reads !== undefined) return this.reads
    if (mounts === undefined) return undefined
    if (paths.some((p) => listsLocally(mounts, p))) return undefined
    let maxDepth: number | null = null
    let hidden = true
    if ('recursive' in f) {
      if (!f.recursive || f.dereference || f.filters.excludeDir.length > 0) return undefined
    } else {
      if (f.follow || f.globs.length > 0 || f.iglobs.length > 0) return undefined
      maxDepth = f.maxDepth
      hidden = f.hidden
    }
    if (maxDepth !== null && paths.length !== 1) return undefined
    this.enabled = true
    this.reads = new SiblingReads(mounts.concurrentReads, {
      maxDepth,
      enters: hidden
        ? null
        : (virtual) => !virtual.slice(virtual.lastIndexOf('/') + 1).startsWith('.'),
      byName: 'sort' in f && f.sort === 'path' && !f.sortReverse,
      signal,
    })
    return this.reads
  }

  /**
   * What a listing of every file below one folder reads, asked for beside the
   * folder's own stat; undefined where the mount lists from its own store.
   */
  firstListing(
    operand: PathSpec,
    readTree: ReadTree,
    mounts: MountView | undefined,
    signal: AbortSignal | undefined,
  ): SiblingReads | undefined {
    if (this.reads !== undefined) return this.reads
    if (mounts === undefined || listsLocally(mounts, operand)) return undefined
    this.enabled = true
    this.reads = new SiblingReads(mounts.concurrentReads, {
      whole: true,
      first: new FirstRead(readTree, mounts, { whole: true, signal }),
      signal,
    })
    return this.reads
  }

  readers(
    files: CommandFiles,
    root: string,
    limit: number | undefined,
    readdir: ReaddirFn,
    stat: StatFn,
  ): [ReaddirFn, StatFn] {
    this.enabled = true
    let listed = readdir
    let stated = stat
    const listing = async (path: PathSpec) => {
      if (path.virtual === root) {
        if (this.cursor !== undefined) return readdir(path)
        let batches
        try {
          batches = await files.walkTree(path, limit)
        } catch (err) {
          if (!isEacces(err) && !isEnoent(err) && !isEnotdir(err)) throw err
          logger.debug?.(`no streamed search of ${root}`, err)
          batches = null
        }
        if (batches !== null) {
          const [level, levelStat] = treeWalk<string[], FileStat>(
            // A folder the stream has begun is listed on its own, and what is
            // below it still comes from the stream.
            (dir, bound, onlyLevel, depth) =>
              !onlyLevel && (dir.virtual === root || this.cursor?.unreached !== true)
                ? Promise.resolve(null)
                : files.readTree(dir, bound, onlyLevel, depth),
            files.readdir,
            files.stat,
            true,
            files.signal,
          )
          this.cursor = new TreeCursor(root, batches, files.signal)
          listed = this.cursor.levels(level, WALK_ROWS, false)
          stated = this.cursor.stat(levelStat)
        }
      }
      return listed(path)
    }
    return [listing, (path) => stated(path)]
  }
}

export async function searchBinding(
  files: CommandFiles,
  paths: PathSpec[],
  ctx: Context,
  run: (binding: SearchBinding | undefined) => Promise<CommandFnResult>,
): Promise<CommandFnResult> {
  if (paths.length === 0) return run(undefined)
  const lookup = searchLookup(files, ctx)
  const walk = new SearchWalk()
  let result: CommandFnResult
  try {
    const binding: SearchBinding = {
      lookup,
      inputs: (flags, hints, fixedPattern, originals, matcher, ignores, beside) =>
        searchInputs(
          files,
          paths,
          ctx,
          lookup,
          walk,
          flags,
          hints,
          fixedPattern,
          originals,
          matcher,
          ignores,
          beside,
        ),
    }
    result = await run(binding)
  } catch (err) {
    await walk.close()
    throw err
  }
  if (!walk.enabled) return result
  if (result !== null) {
    const [output, io] = result
    if (output !== null && !(output instanceof Uint8Array)) {
      const source = output[Symbol.asyncIterator]()
      // rg can still visit another page while settling a closed pipe.
      // Own return here so it runs once, before the walk is released.
      const stream = new OutputStream({ next: () => source.next() }, async () => {
        try {
          await source.return?.()
        } finally {
          await walk.close()
        }
      })
      return [stream, io]
    }
  }
  await walk.close()
  return result
}

/** Whether the walk a run over the mount at `root` belongs to began on that
 * mount, so no mount above it holds ignore files for the run. Mirrors Python's
 * `_walk_starts_on`. */
function walkStartsOn(ctx: Context, root: string | undefined): boolean {
  if (ctx.walkRoot === undefined || ctx.vfs === undefined) return true
  const home = ctx.vfs.mountOf(ctx.walkRoot)
  return home === null || home === root
}

/** The names of the files whose lines rg's walk leaves folders out by. Mirrors
 * Python's `_rule_files`. */
function ruleFiles(f: GrepFlags | RgFlags): ReadonlySet<string> {
  if ('recursive' in f) return new Set()
  const sources = f.ignoreSources
  const names = new Set(sources.vcs ? ['.gitignore'] : [])
  if (sources.dot) {
    names.add('.ignore')
    if (sources.custom !== null) names.add(sources.custom)
  }
  return names
}

/** Whether the walk takes an entry below its operands, by its virtual path and
 * whether it is a folder, as the line's own rules on names tell (a rule file
 * the walk meets may still say otherwise); null where they take every one.
 * Mirrors Python's `_admitted`. */
function admitted(
  f: GrepFlags | RgFlags,
  paths: PathSpec[],
  cwd: string,
  ignores: IgnoreRules,
): ((path: string, isDir: boolean) => boolean) | null {
  if ('recursive' in f) {
    const filters = f.filters
    if (filters.fileGlobs.length === 0 && filters.excludeDir.length === 0) return null
    return (path, isDir) => (isDir ? dirAdmitted(path, filters) : fileAdmitted(path, filters))
  }
  if (
    f.hidden &&
    ignores.empty &&
    f.globs.length === 0 &&
    f.iglobs.length === 0 &&
    !selectsTypes(f)
  )
    return null
  const walk = walkFilter(f, undefined, ignores)
  return (entry, isDir) => {
    const name = entry.slice(entry.lastIndexOf('/') + 1)
    return paths.some(
      (path) =>
        entry.startsWith(rstripSlash(path.virtual) + '/') &&
        walk.admits(walkCandidate(respellOne(entry, path.virtual, path.rawPath), cwd), name, isDir),
    )
  }
}

/** Whether the walk reads a file it lists: one `admits` takes, in folders it
 * takes. Mirrors Python's
 * `_reads_listed`. */
function readsListed(
  admits: (path: string, isDir: boolean) => boolean,
  paths: PathSpec[],
): (path: string) => boolean {
  const entered = new Map([['/', true]])
  for (const path of paths) entered.set(rstripSlash(path.virtual), true)
  const enters = (folder: string): boolean => {
    const above: string[] = []
    let at = folder
    let taken = entered.get(at)
    while (taken === undefined) {
      above.push(at)
      at = parent(at)
      taken = entered.get(at)
    }
    for (const name of above.reverse()) {
      taken = taken && admits(name, true)
      entered.set(name, taken)
    }
    return taken
  }
  return (path) => enters(parent(path)) && admits(path, false)
}

/** Whether the walk passes over a folder it meets, by the folder's virtual
 * path; null for a walk that opens every one. Mirrors Python's `_passes_over`. */
function passesOver(
  f: GrepFlags | RgFlags,
  paths: PathSpec[],
  cwd: string,
  ignores: IgnoreRules,
): ((folder: string) => boolean) | null {
  if ('recursive' in f) {
    if (f.filters.excludeDir.length === 0) return null
  } else if (
    // A time sort reads what the namespace sets on a file.
    (f.sort !== null && f.sort !== 'none' && f.sort !== 'path') ||
    (f.hidden &&
      ignores.empty &&
      f.globs.length === 0 &&
      f.iglobs.length === 0 &&
      ruleFiles(f).size === 0)
  )
    return null
  const admits = admitted(f, paths, cwd, ignores)
  return (folder) => admits !== null && !admits(folder, true)
}

/** A folder asked about before the walk reaches it. */
interface EarlyAsk {
  readonly folder: PathSpec
  readonly answer: Promise<SearchInputs>
}

/**
 * The inputs of a search over several folders that share no file. The walk
 * reaches them in turn. It can be a folder ahead of the file the command reads,
 * so a folder's answer is kept until the command is past its files. The next is
 * asked for while the last page of the one before is read, and no earlier
 * folder is kept, so the command holds two answers and one stream at a time.
 * `around` answers for every other operand.
 */
function folderByFolder(
  around: SearchInputs,
  folders: readonly PathSpec[],
  walk: SearchWalk,
  waiting: WaitingFiles,
  ask: (folder: PathSpec) => Promise<SearchInputs>,
): SearchInputs {
  const operands = new Map(folders.map((folder) => [folder.virtual, folder]))
  let at = -1
  let within: string | null = null
  let early: EarlyAsk | null = null
  const entered = new Map<string, SearchInputs>()
  const inputsFor = (path: PathSpec): SearchInputs => {
    if (within === null || !underPath(path.virtual, within)) return around
    return entered.get(within) ?? around
  }
  let askNext: (() => void) | null = null
  /** Let go of the folders before the walk's whose files the command is past. */
  const letGo = async (): Promise<void> => {
    for (const folder of [...entered.keys()]) {
      if (folder === within || waiting.below(folder)) continue
      entered.delete(folder)
      await walk.leave(folder)
    }
    if (within === null || entered.size > 1) return
    askNext?.()
    askNext = null
  }
  const { next } = around
  /** What answers for the file the walk named last. */
  let latest = around
  return {
    read: (path) => (waiting.current(path.virtual)?.inputs ?? inputsFor(path)).read(path),
    readdir: (path) => inputsFor(path).readdir(path),
    stat: (path) => inputsFor(path).stat(path),
    retainedRead: async (path) => (await inputsFor(path).retainedRead?.(path)) ?? null,
    unpruned: around.unpruned,
    settled: around.settled,
    enter: async (operand) => {
      const left = within
      within = null
      askNext = null
      if (left !== null) await walk.passed(left)
      await letGo()
      const folder = operands.get(operand)
      if (folder === undefined) return around.enter(operand)
      const ahead = early
      early = null
      if (ahead !== null && ahead.folder.virtual !== operand) {
        // The walk passed over the folder asked for early, one deleted since.
        // `askAfter` logs a failure to ask.
        await ahead.answer.catch(() => undefined)
        await walk.leave(ahead.folder.virtual)
      }
      // The line names the folder again, before its files are read.
      if (entered.has(operand)) await walk.leave(operand)
      const answer = await (ahead?.folder.virtual === operand ? ahead.answer : ask(folder))
      entered.set(operand, answer)
      within = operand
      do at += 1
      while (at < folders.length && folders[at]?.virtual !== operand)
      const following = folders[at + 1]
      if (following !== undefined && following.virtual !== operand)
        askNext = () => {
          walk.askAfter(operand, async () => {
            if (within !== operand) return
            early = { folder: following, answer: ask(following) }
            await early.answer
          })
        }
      await letGo()
      return answer.enter(operand)
    },
    next: next && {
      open: next.open,
      name: (path, stat) => {
        latest = inputsFor(path)
        const named = (latest.next ?? next).name(path, stat)
        waiting.readThrough(path.virtual, latest)
        return named
      },
      reached: () => {
        next.reached()
        if (entered.size > 1) void letGo()
      },
      // A folder the index does not answer for is walked no sooner than read.
      room: () => next.room() && latest.next !== undefined,
      step: next.step,
      ended: next.ended,
    },
  }
}

/**
 * Bind grep's or rg's walker and matcher to one search of each scope.
 * A grouped answer can supply contents and stat rows through the dispatcher.
 * A complete tree answer can also replace listings within its scope.
 * Otherwise the normal walk still visits directories and applies its filters.
 * A declined grouped query leaves the scope to the existing search hooks.
 */
async function searchInputs(
  files: CommandFiles,
  paths: PathSpec[],
  ctx: Context,
  lookup: SearchLookup,
  walk: SearchWalk,
  f: GrepFlags | RgFlags,
  hints: CompiledHints | null,
  fixedPattern: string | null,
  originals: SearchOriginals | null = null,
  matcher: OpenStream | null = null,
  ignores: IgnoreRules | null = null,
  beside?: BesideSearch,
): Promise<SearchInputs> {
  const grep = 'recursive' in f ? f : null
  const rg = 'listFiles' in f ? f : null
  const rules = ignores ?? new IgnoreRules()
  const whole = rg?.maxDepth == null && files.answers('read_tree')
  // -q can finish in the first directory. Stats, JSON and a global
  // sort still need the rest of the walk. -m limits each file alone.
  const early =
    f.quiet &&
    !(
      rg !== null &&
      (rg.stats === true || rg.json === true || (rg.sort !== null && rg.sort !== 'none'))
    )
  // A search no hint narrows reads every file its walk lists and takes by
  // name, unless it stops at the first match or a size leaves files out.
  const readsAhead = !early && ('recursive' in f || f.maxFilesize === null)
  const readsAll =
    readsAhead &&
    ('recursive' in f
      ? f.filters.fileGlobs.length === 0 && f.filters.excludeDir.length === 0
      : f.globs.length === 0 && f.iglobs.length === 0 && !selectsTypes(f) && rules.empty)
  const admits = readsAhead ? admitted(f, paths, ctx.cwd.virtual, rules) : null
  const reads = admits === null ? null : readsListed(admits, paths)
  const room = grep === null ? null : memoryRoom()
  const subtreeLimit =
    room !== null && room <= 32 * 1024 * 1024
      ? Math.max(1, Math.min(1024, Math.floor(room / 4096)))
      : undefined
  // A names-only walk can skip entire hidden folders. Keep those and
  // explicit directory exclusions out of the cursor's lookahead.
  const paged =
    files.answers('walk_tree') &&
    (rg?.listFiles !== true || rg.hidden) &&
    (grep === null || grep.filters.excludeDir.length === 0)
  const skips =
    files.answers('walk_tree') && !paths.some((path) => listsLocally(mountsOf(ctx), path))
      ? passesOver(f, paths, ctx.cwd.virtual, rules)
      : null
  const missing = new Map<string, unknown>()
  // The folder operands not to be walked, and why.
  const settled = new Map<string, FolderSearch>()
  // The inputs of a walk that reads with `read`, plus what the mounts answered.
  function inputs(
    read: ReadStreamFn,
    {
      retainedStat,
      listing,
      retainedRead,
      next,
      pages,
    }: {
      retainedStat?: ((path: PathSpec) => Promise<FileStat | null>) | undefined
      listing?: ((path: PathSpec) => string[] | null) | undefined
      retainedRead?: SearchInputs['retainedRead']
      next?: SearchInputs['next']
      pages?: FolderListing
    } = {},
  ): SearchInputs {
    let readTree = files.readTree
    if (early && whole && subtreeLimit === undefined) {
      readTree = deferSubtrees(readTree, paged ? files.walkTree : undefined)
    } else if (whole && skips !== null) {
      readTree = pagedSubtrees(readTree, files.walkTree, skips, linksOf(ctx), ruleFiles(f))
    }
    const operand = paths.length === 1 ? paths[0] : undefined
    let ahead: SiblingReads | undefined
    if (!early && listing === undefined) {
      if (!whole) ahead = walk.siblings(paths, f, mountsOf(ctx), files.signal)
      else if (rg?.listFiles === true && !paged && operand !== undefined)
        ahead = walk.firstListing(operand, readTree, mountsOf(ctx), files.signal)
    }
    let [readdir, stat] = treeWalk<string[], FileStat>(
      readTree,
      files.readdir,
      files.stat,
      whole,
      files.signal,
      subtreeLimit,
      listing,
      ahead,
    )
    if (ahead !== undefined && ahead.first !== null) stat = ahead.stats(stat, paths)
    if (
      whole &&
      !early &&
      listing === undefined &&
      operand !== undefined &&
      subtreeLimit === undefined &&
      paged &&
      operand.dotted === null &&
      refusable(operand, linksOf(ctx))
    ) {
      const root = operand.virtual
      const table = linksOf(ctx)
      const limit = mountsOf(ctx)?.walkLimit?.(root) ?? -1
      if (table === undefined || table.subtree(root).length === 0) {
        // The pages stop with the walk. A small limit counts files, which more
        // entries than it may stand between.
        const most = limit > WALK_ROWS ? limit + 1 : undefined
        ;[readdir, stat] = walk.readers(files, root, most, readdir, stat)
      }
    }
    return {
      read,
      readdir,
      stat:
        retainedStat === undefined && missing.size === 0
          ? stat
          : async (path) => {
              const absent = missing.get(path.virtual)
              if (isConfirmedMissing(absent, path)) throw absent
              return (await retainedStat?.(path)) ?? stat(path)
            },
      settled: (folder) => settled.get(folder) ?? null,
      retainedRead,
      next,
      enter: (folder) =>
        Promise.resolve(settled.get(folder) ?? { kind: 'walk', listing: pages ?? null }),
      ...(listing === undefined && pages === undefined
        ? {}
        : {
            unpruned: treeWalk<string[], FileStat>(
              readTree,
              files.readdir,
              files.stat,
              whole,
              files.signal,
              subtreeLimit,
            ),
          }),
    }
  }
  const [first] = paths
  if (first === undefined || rg?.listFiles === true) return inputs(files.read)
  const walked = grep === null || grep.recursive
  const mounts = mountsOf(ctx)
  const links = linksOf(ctx)
  const readStored = (path: PathSpec): AsyncIterable<Uint8Array> => {
    const found = waiting.current(path.virtual)
    return found === undefined ? files.read(path) : files.readFound(path, found.alone === true)
  }
  walk.capped ??= cappedReads(
    readStored,
    walked ? paths : [],
    mounts,
    grep?.dereference === true ? links : undefined,
    ctx.chargeWalkRead,
    walk.charged,
  )
  const { walked: stream, indexed: indexedRead, charge, waiting, awaits, left } = walk.capped
  const grouped = lookup === 'grouped'
  const containing = files.answers('files_containing')
  const narrows = containing || crossesMounts(ctx)
  const lines = files.answers('lines_containing')
  if (
    rg !== null &&
    (rg.countOnly || rg.countMatches) &&
    paths.length > 1 &&
    paths.length <= READ_AHEAD_HELD &&
    readsAll &&
    !lines &&
    files.answers('bounded_read_many') &&
    batchCounts(rg, paths, ctx.cwd.virtual, mounts, links)
  )
    await files.readMany(paths, { once: true })
  const [terms, fallback] =
    hints === null
      ? [null, null]
      : 'listFiles' in f
        ? rgTerms(f, hints, grouped)
        : grepTerms(f, hints, grouped)
  const grepTree = grep !== null && pruneGrep(grep)
  // Complementary listings and zero counts need coverage of nonmatching files too.
  const positive =
    'listFiles' in f
      ? !f.filesWithoutMatch && !(f.includeZero && (f.countOnly || f.countMatches))
      : grepTree
  const canGroup = grouped && (terms !== null || (positive && originals !== null))
  const fixedTree = containing && grepTree && fixedPattern !== null
  const indexOnly = grouped && walked ? indexOnlyOperands(paths, mounts) : new Set<string>()
  // When -m0 still needs all names (e.g. grep -L), skip the redundant query.
  if (
    grouped &&
    indexOnly.size === 0 &&
    f.maxCount === 0 &&
    (terms === null || terms.readsBinary || (grep !== null && !grepTree))
  )
    return inputs(stream)
  const blind = terms === null && !canGroup && !fixedTree
  let askedDirs: PathSpec[] | undefined
  if (blind && grouped && walked) {
    askedDirs = await directories(files, paths, missing, mounts?.concurrentReads)
    await blindRefusals(
      files,
      askedDirs,
      links,
      settled,
      (scope) => queryFor(f, paths, ctx.cwd.virtual, excludedBy(mounts), null, null, scope),
      mounts?.concurrentReads,
    )
  }
  if (blind && indexOnly.size === 0) {
    if (readsAhead) files.readsEvery(reads)
    return inputs(stream)
  }
  // Without a query the operand walk can classify directories itself.
  const probeDirs = canGroup || terms !== null || fixedTree || paths.length === 1
  const dirs =
    probeDirs && walked && (grouped || narrows)
      ? (askedDirs ?? (await directories(files, paths, missing, mounts?.concurrentReads)))
      : []
  const redirected = currentCaller().outputFile !== null
  // Grouped answers check for redirected output at the dispatcher. A
  // path-only answer can only replace a walk with no redirected output.
  const pruneScopes =
    grep === null || (grepTree && !redirected) ? independentScopes(dirs, links) : new Set<string>()
  const excluded = excludedBy(mounts)
  const dirNames = new Set(dirs.map((dir) => dir.virtual))
  const named = new Set(paths.map((p) => p.virtual).filter((v) => !dirNames.has(v)))
  // A named file can also be visited under a directory operand.
  const independent = indexOnly.size > 0 ? independentScopes(paths, links) : new Set<string>()
  // An index that answers in walk order is read a page at a time.
  const pages =
    canGroup &&
    positive &&
    (rg === null ||
      ((rg.sort === null || rg.sort === 'none' || rg.sort === 'path') && !rg.sortReverse)) &&
    files.answers('search_in_walk_order')
  const writes = ownOutput(ctx)
  const unsized = files.answers('bounded_read_ahead')
  const lineOutput = !printsNames(f)
  // The walk names the files it reads next, so the ones left to their own read
  // are read together. The search answered for the rest: `hitIn` is what named
  // a file, `answers` says it needs no read, and `held` is what stays held until
  // the command is past it. None are named where a runtime cannot tell which
  // task is calling: a walk ahead of its command could not be cancelled there.
  const nextReads = ({
    hitIn,
    answers,
    held,
    paged = false,
  }: {
    hitIn: (path: PathSpec) => FileBatch | null
    answers: (path: PathSpec) => boolean
    held: (path: PathSpec) => FileBatch | null
    paged?: boolean
  }): NextReads | undefined =>
    ctx.chargeWalkRead !== undefined || !asyncContextIsolatesTasks
      ? undefined
      : {
          open: () => files.readsOn(lineOutput),
          name: (path, stat) => {
            const hit = hitIn(path)
            const found = awaits(path, hit, paged && hit !== null, held(path))
            found.alone = files.searched()
            // The batch may fetch the ignore file of a later folder with this one.
            if (rg !== null && hit?.fetches(path) === true) waiting.hold()
            if (named.has(path.virtual)) return false
            if (!waiting.room() || !files.readsOn(lineOutput)) return false
            // What the command has written by then is not known here.
            if (linked(links, path.virtual) || writes(path)) return false
            if (answers(path) || hit?.leaves(path) === false) return false
            // A batch drops a file it finds empty or too large, which is then read again.
            if (!unsized && stat?.size == null) return false
            files.readsNext(path, stat)
            found.alone = false
            return true
          },
          reached: () => {
            waiting.reached()
          },
          room: () => waiting.room(),
          step: (step) => walk.cancelledAtEnd(step),
          ended: () => {
            walk.end()
          },
        }
  // The inputs once the mounts have answered for `scopes`. `root` is the folder
  // a search of one, or of several in turn, is in.
  const answered = async (
    scopes: readonly PathSpec[],
    root: PathSpec | undefined,
  ): Promise<SearchInputs> => {
    // An ancestor mount can contribute ignore rules outside this cursor.
    const localRules = grep !== null || walkStartsOn(ctx, root?.virtual)
    const pageFiles = pages && root !== undefined ? pageLimit(root, mounts) : undefined
    const answers = canGroup
      ? await walk.cancelledAtEnd(() =>
          searchBatches(
            files,
            scopes,
            links,
            'recursive' in f ? f.binaryMode === 'text' : f.text || f.nullData || f.binary,
            settled,
            {
              pruneScopes,
              redirected,
              pageFiles,
              endsAt: early && root !== undefined ? pageEnds(f, root) : undefined,
              // Folder by folder, the walk's answer and the one before or after it
              // are held at once.
              sharing: Math.min(dirs.length, 2),
              queryFor: (scope) =>
                queryFor(f, paths, ctx.cwd.virtual, excluded, terms, originals, scope),
              concurrentReads: mounts?.concurrentReads,
              inlineBytes: mounts?.searchInlineBytes,
            },
          ),
        )
      : new Map<string, FileBatch | SearchCursor>()
    const batches = new Map<string, FileBatch>()
    for (const [scope, answer] of answers) {
      walk.hold(scope, answer)
      if (!(answer instanceof SearchCursor)) {
        batches.set(scope, answer)
        continue
      }
      const read = async (path: PathSpec): Promise<ByteSource | null> => {
        if (linked(links, path.virtual) || writes(path)) return null
        // The walk can be pages on by the time the command reads a file.
        const found = waiting.current(path.virtual)
        const page = found === undefined ? answer.batchFor(path) : found.page
        return page === null ? null : page.read(path, charge(path, page, true), early)
      }
      return inputs(candidateReads(stream, read), {
        retainedStat: (path) => pageStat(answer, path, rg?.maxFilesize != null),
        retainedRead:
          rg === null
            ? undefined
            : async (path) => answer.batchFor(path)?.retainedRead(path) ?? null,
        next: nextReads({
          hitIn: (path) => answer.batchFor(path),
          answers: () => false,
          held: (path) => answer.batchFor(path),
          paged: true,
        }),
        pages: answer,
      })
    }

    const treeBatch = root === undefined ? undefined : batches.get(root.virtual)
    // A refused folder is reported and left unread, so no other search of it
    // runs, and no walk limit stands in for the mount's message.
    if (
      root !== undefined &&
      !settled.has(root.virtual) &&
      treeBatch === undefined &&
      pruneScopes.has(root.virtual) &&
      containing &&
      positive &&
      !redirected &&
      (grep !== null || !lines)
    ) {
      const readAhead =
        readsAll &&
        localRules &&
        !feedsPipe() &&
        ctx.chargeWalkRead === undefined &&
        // rg withholds its matcher when --ignore-file can skip hits.
        matcher !== null &&
        (rg === null || (rg.maxDepth === null && !rg.sortReverse))
      const tree = await containingTree(
        files,
        root,
        f,
        fixedPattern,
        fallback,
        links,
        settled,
        readAhead,
      )
      if (tree !== null) {
        if (!files.answers('search_in_walk_order') && !files.answers('bounded_read_ahead')) {
          // Such an index may include backend-native symlinks.
          return inputs(indexedRead, { listing: (path) => tree.get(path.virtual) ?? [] })
        }
        const budget = new YieldBudget(files.signal)
        const candidateStat = async (path: PathSpec): Promise<FileStat | null> => {
          if (path.virtual === root.virtual) return null
          const directory = tree.has(path.virtual)
          // grep -T sizes the number columns to each file's length.
          if (!directory && grep?.initialTab === true) return null
          await budget.run()
          // filesContaining names files. Every intermediate path
          // in a complete answer is therefore a directory.
          return new FileStat({
            name: path.virtual.slice(path.virtual.lastIndexOf('/') + 1),
            type: directory ? FileType.DIRECTORY : FileType.FILE,
          })
        }
        return inputs(indexedRead, {
          retainedStat: candidateStat,
          listing: (path) => tree.get(path.virtual) ?? [],
        })
      }
    }

    if (
      root !== undefined &&
      paths.length === 1 &&
      !settled.has(root.virtual) &&
      indexOnly.has(root.virtual) &&
      treeBatch === undefined
    )
      throw new UsageError(
        `${grep === null ? 'rg' : 'grep'}: ${new WalkLimitError(root, 0).message}`,
      )

    const missedScopes = scopes.filter((d) => !batches.has(d.virtual) && !settled.has(d.virtual))
    const hits = new Set<string>()
    const misses =
      narrows && fallback !== null
        ? await ruledOut(files, ctx, missedScopes, named, fallback, readsAll, settled, left, hits)
        : null

    if (
      indexOnly.size > 0 &&
      misses === null &&
      grep?.maxCount !== 0 &&
      rg?.maxCount !== 0 &&
      rg?.maxDepth !== 0
    ) {
      for (const scope of root === undefined ? indexOnly : [root.virtual]) {
        if (
          indexOnly.has(scope) &&
          independent.has(scope) &&
          !batches.has(scope) &&
          !settled.has(scope)
        )
          settled.set(scope, { kind: 'overLimit' })
      }
    }

    const budget = new YieldBudget(files.signal)
    const treeBatches = new Map(
      [...batches].filter(([scope, batch]) => pruneScopes.has(scope) && batch.coversTree),
    )
    let cachedScope: string | undefined
    let cachedTree: Map<string, string[]> | null = null
    const candidates = (path: PathSpec): Map<string, string[]> | null => {
      let scope = path.virtual
      while (scope !== '/' && !treeBatches.has(scope)) scope = parent(scope)
      const batch = treeBatches.get(scope)
      if (batch === undefined || named.has(path.virtual) || !batch.coversTree) {
        cachedScope = undefined
        cachedTree = null
        return null
      }
      if (cachedScope !== scope) {
        // Release the previous listings before building the next tree.
        cachedTree = null
        cachedScope = scope
        cachedTree = candidateTree(scope, batch.paths, links)
      }
      return cachedTree
    }
    const listing = (path: PathSpec): string[] | null => {
      const tree = candidates(path)
      return tree === null ? null : (tree.get(path.virtual) ?? [])
    }
    // A quiet walk of one covering scope visits each file once. Release
    // its inline bytes as soon as the matcher takes them.
    const takeOnce = early && root !== undefined && treeBatches.has(root.virtual)
    const pruned = treeBatches.size > 0 ? listing : undefined
    if (terms === null && batches.size === 0) {
      if (readsAhead) files.readsEvery(reads)
      return inputs(stream, { listing: pruned })
    }

    const dropsMark = rg !== null && rg.encoding !== 'none'
    if (batches.size === 0 && misses === null && !lines) {
      if (readsAhead) files.readsEvery(reads)
      return inputs(stream)
    }

    const covered = mounts?.searchable(scopes[0]?.virtual ?? first.virtual) ?? null
    const leftOut = mounts?.unsearchable?.(scopes[0]?.virtual ?? first.virtual) ?? []
    const home = mountRoot(ctx)
    const scopesByDepth = [...batches]
      .sort(([left], [right]) => right.length - left.length)
      .map(([scope, batch]) => [rstripSlash(scope) + '/', batch] as const)

    const batchFor = (path: PathSpec): FileBatch | undefined =>
      scopesByDepth.find(([prefix]) => path.virtual.startsWith(prefix))?.[1]
    const covers = (path: PathSpec): boolean =>
      indexCovers(path, mountKey(path.virtual, home), named, covered, leftOut)

    const next =
      batches.size > 0 && misses === null && !lines
        ? nextReads({
            hitIn: (path) => {
              const batch = batchFor(path)
              return batch?.paths.has(path.virtual) === true ? batch : null
            },
            answers: (path) => {
              const batch = batchFor(path)
              return (
                batch?.paths.has(path.virtual) === false &&
                covers(path) &&
                batch.candidatesCurrent(path)
              )
            },
            held: (path) => (root === undefined ? null : (batchFor(path) ?? null)),
          })
        : undefined

    const needsSize = rg !== null && rg.maxFilesize !== null
    const retainedRead = async (path: PathSpec): Promise<Uint8Array | null> =>
      batchFor(path)?.retainedRead(path) ?? null

    const retainedStat = async (path: PathSpec): Promise<FileStat | null> => {
      const batch = batchFor(path)
      if (batch === undefined) return null
      if (!batch.paths.has(path.virtual)) {
        // The answer names files, so a folder between its scope and one of them
        // is a directory. The operands were asked already.
        const tree = batches.has(path.virtual) ? null : candidates(path)
        if (tree?.has(path.virtual) !== true) return null
        return new FileStat({
          name: path.virtual.slice(path.virtual.lastIndexOf('/') + 1),
          type: FileType.DIRECTORY,
        })
      }
      const suspension = budget.run()
      if (suspension !== undefined) await suspension
      const row = await batch.stat(path)
      return needsSize && row?.type === FileType.FILE && row.size === null ? null : row
    }

    const narrowed = async (path: PathSpec): Promise<ByteSource | null> => {
      if (linked(links, path.virtual)) return null
      const batch = batchFor(path)
      if (batch !== undefined) {
        if (writes(path)) return null
        if (batch.paths.has(path.virtual)) {
          // The ordinary fallback uses the same idempotent read charge.
          const ahead = charge(path, batch)
          return await batch.read(path, ahead, takeOnce)
        }
        if (
          covers(path) &&
          batch.candidatesCurrent(path) &&
          !(await files.isWarm(path)) &&
          batch.candidatesCurrent(path)
        )
          return new Uint8Array(0)
        return null
      }
      if (misses !== null && (await misses(path))) return new Uint8Array(0)
      // A cached file the index does not name is the walk's to count.
      const indexed = covers(path) && hits.has(mountKey(path.virtual, home).toLowerCase())
      if (!lines || fallback === null || (await files.isWarm(path)))
        return indexed ? indexedRead(path) : null
      charge(path, null, indexed)
      return candidateLines(files, path, fallback, dropsMark)
    }
    return inputs(candidateReads(stream, narrowed), {
      retainedStat: batches.size === 0 ? undefined : retainedStat,
      listing: pruned,
      retainedRead: batches.size > 0 && rg !== null ? retainedRead : undefined,
      next,
    })
  }
  if (
    pages &&
    paths.length > 1 &&
    dirs.length > 0 &&
    dirs.every((dir) => pruneScopes.has(dir.virtual)) &&
    // A file named beside the folders still asks the mount for its lines.
    (!lines || dirs.length === paths.length)
  ) {
    // The walk follows pages only once it has begun, so say now that it may.
    walk.enabled = true
    // Not one listing here is an index's, so `unpruned` stands for them all.
    const around = inputs(stream, {
      listing: () => null,
      next: nextReads({ hitIn: () => null, answers: () => true, held: () => null }),
    })
    return folderByFolder(around, dirs, walk, waiting, (dir) => answered([dir], dir))
  }
  // A folder only its index may search is not listed before that answers.
  const walkable = dirs.filter((dir) => !indexOnly.has(dir.virtual))
  const also = walkable.length === 0 ? undefined : beside?.(walkable)
  try {
    return await answered(dirs, paths.length === 1 ? dirs[0] : undefined)
  } finally {
    await also
  }
}
