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

import { currentCaller } from '../../../context/session_context.ts'
import { memoryRoom } from '../../../io/memory.ts'
import { closeQuietly, ensureStream } from '../../../io/stream.ts'
import type { ByteSource } from '../../../io/types.ts'
import { YieldBudget } from '../../../io/yield_budget.ts'
import { byteView, utf8Locale } from '../../../shell/bytes.ts'
import { concat } from '../../../utils/bytes.ts'
import { bomOf } from '../../../utils/encoding.ts'
import { BINARY_EXTENSIONS, getExtension } from '../../../utils/filetype.ts'
import { CycleError, globPrefixMatch, parent } from '../../../utils/path.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { isFsError } from '../../../errors/fs.ts'
import { revisionFor } from '../../../observe/context.ts'
import { PolicyDenied } from '../../../policy/errors.ts'
import { FileType, type FileStat, type PathSpec, type ReadStreamFn } from '../../../types.ts'
import { READ_AHEAD_BYTES } from '../../../workspace/dispatcher/read_batch.ts'
import type { FileBatch } from '../../../workspace/dispatcher/search_batch.ts'
import type { Context, WalkCharge } from '../../config.ts'
import { WalkLimitError } from '../../../errors/types.ts'
import type { LinkView, MountView } from '../../../view/types.ts'
import { readerOf } from '../../../workspace/files.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'

import { OPERAND_CONCURRENCY } from '../constants.ts'
import { parseFlags as parseGrepFlags } from '../generic/grep.ts'
import type { GrepFlags } from '../grep_binary.ts'
import { UsageError } from '../../errors.ts'
import { isImplicitCwd, parseFlags as parseRgFlags, type RgFlags } from '../generic/rg.ts'
import { searchTerms } from '../grep_pushdown.ts'
import { foldsCase } from '../rg_search.ts'
import {
  compiledTerms,
  groupedLiterals,
  openRg,
  type Compiled,
  type SearchHints,
} from '../rg_stream.ts'
import { compilePattern, patternArg } from '../grep_pattern.ts'
import type { SearchTerms } from '../types.ts'
import {
  crossesMounts,
  linksOf,
  mountRoot,
  mountsOf,
  mountView,
  ownOutput,
} from '../utils/links.ts'
import { treeWalk, type WalkCall } from '../utils/tree.ts'
import { dispatchedCall, type CommandFiles } from './files.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.commands.builtin.generic_bind.search')

/**
 * Return grep's candidate terms when they cover every possible match.
 * Pending -f paths prevent pruning. Once loaded, the patterns join -e
 * and an empty path list preserves the zero-pattern case.
 * Throws the refusal grep itself would print for a bad pattern.
 */
export function grepTerms(
  f: GrepFlags,
  fl: FlagView,
  texts: string[],
  utf8: boolean,
): SearchTerms | null {
  const pattern = patternArg(texts, fl)
  if (f.invert) return null
  if (pattern === null || fl.asPaths('file').length > 0) return null
  const matcher = compilePattern(
    byteView(pattern, utf8),
    f.ignoreCase,
    f.fixedString,
    f.wholeWord,
    f.syntax,
    utf8,
    f.lineRegexp,
  )
  const found = searchTerms(
    pattern,
    matcher.needles,
    matcher.unicodeFolds,
    f.fixedString,
    f.wholeWord,
    f.lineRegexp,
    f.ignoreCase,
  )
  if (found === null) return null
  return {
    texts: found[0],
    wholeWord: found[1],
    ignoreCase: f.ignoreCase,
    lineOutput: !(
      f.lineNumbers ||
      f.byteOffsets ||
      f.afterContext !== null ||
      f.beforeContext !== null ||
      f.nullData === true
    ),
    readsBinary: f.filters.text,
  }
}

/**
 * The grouped and legacy queries for rg. Both are null when it must read every file:
 * -v or --passthru, a listing of files that do not match
 * (--files-without-match, -c or --count-matches with --include-zero, without
 * -q; --stats, --json), -L, -z, --pre, -E naming an encoding, unresolved -f, or no plain
 * text every match holds. `f` is the line's flags, parsed. Throws the refusal
 * rg itself would print for a bad pattern. Mirrors Python's `rg_terms`.
 */
export async function rgTerms(
  f: RgFlags,
  fl: FlagView,
  texts: string[],
  grouped: boolean,
): Promise<[SearchTerms | null, SearchTerms | null]> {
  const pattern = patternArg(texts, fl)
  if (f.invert || f.passthru) return [null, null]
  if (!f.quiet && (f.filesWithoutMatch || (f.includeZero && (f.countOnly || f.countMatches)))) {
    return [null, null]
  }
  if (f.stats === true || f.json === true) return [null, null]
  if (f.follow) return [null, null]
  if (
    f.searchZip === true ||
    (f.pre ?? null) !== null ||
    !['auto', 'none'].includes(f.encoding ?? 'auto')
  ) {
    return [null, null]
  }
  if (pattern === null || fl.asPaths('file').length > 0) return [null, null]
  const program = await openRg(pattern, false, f)
  let compiled: Compiled
  try {
    compiled = compiledTerms(program)
  } finally {
    program.stream.close()
  }
  let hints = compiled.terms
  if (compiled.pcre) {
    const ignoreCase = foldsCase(pattern, f.fixedString, f)
    const found = searchTerms(
      pattern,
      hints === null ? null : hints.texts,
      ignoreCase && f.unicode,
      f.fixedString,
      f.wholeWord,
      f.lineRegexp,
      ignoreCase,
    )
    hints =
      found === null ? null : { texts: found[0], whole_word: found[1], ignore_case: ignoreCase }
  }

  const query = (terms: SearchHints | null): SearchTerms | null => {
    if (terms === null || terms.texts.some((term) => term.includes('\n'))) return null
    return {
      texts: terms.texts,
      // --no-unicode -w can match inside a Unicode word (NEEDLEſ).
      wholeWord: terms.whole_word && (f.unicode || f.lineRegexp),
      ignoreCase: terms.ignore_case,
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
    }
  }
  const legacy = query(hints)
  const full = grouped ? query(groupedLiterals(pattern, f)) : null
  return [full ?? legacy, legacy]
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
    for await (const chunk of data === null ? stream(p) : ensureStream(data)) {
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

// The operands that stat as directories, the scopes a walk covers.
async function directories(files: CommandFiles, paths: readonly PathSpec[]): Promise<PathSpec[]> {
  const found: PathSpec[] = []
  for (const path of paths) {
    let info: FileStat
    try {
      info = await files.stat(path)
    } catch (err) {
      if (!isFsError(err)) throw err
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

/**
 * Reads that stop each walk at its mount's `walkLimit`. A file counts
 * once against the deepest walked operand above it, so a file named as an
 * operand counts nothing; the one past the limit throws WalkLimitError in its
 * place, and grep or rg stops walking the directory. The charge is returned
 * too, for a file whose matching lines the mount's search hands over in place
 * of a read; a file the search rules out is never read, so it costs nothing.
 * Mirrors Python's `capped_reads`.
 */
export function cappedReads(
  stream: ReadStreamFn,
  operands: readonly PathSpec[],
  mounts: MountView | undefined,
  links?: LinkView,
  chargeWalkRead?: WalkCharge,
): [ReadStreamFn, (p: PathSpec, indexed: boolean) => void] {
  const limits = new Map<string, number>()
  const indexedLimits = new Map<string, number>()
  if (mounts?.walkLimit !== undefined) {
    for (const d of operands) {
      try {
        const virtual = links?.resolve(d.virtual) ?? d.virtual
        const limit = mounts.walkLimit(virtual)
        limits.set(d.virtual, limit)
        const bound = mounts.searchLimit?.(virtual)
        if (bound != null && bound !== limit) indexedLimits.set(d.virtual, bound)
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
        (limits.get(d.virtual) ?? -1) >= 0 ||
        (indexedLimits.get(d.virtual) ?? -1) >= 0,
    )
    .sort((a, b) => rstripSlash(b.virtual).length - rstripSlash(a.virtual).length)
  const named = new Set(operands.map((d) => d.virtual))
  const taken = new Map<string, number>()
  const indexedTaken = new Map<string, number>()
  const charged = new Set<string>()
  const charge = (p: PathSpec, indexed: boolean): void => {
    if (named.has(p.virtual) || charged.has(p.virtual)) return
    for (const d of capped) {
      if (!p.virtual.startsWith(`${rstripSlash(d.virtual)}/`)) continue
      const separate = indexed && indexedLimits.has(d.virtual)
      const limit = (separate ? indexedLimits : limits).get(d.virtual) ?? -1
      const counts = separate ? indexedTaken : taken
      const count = counts.get(d.virtual) ?? 0
      if (chargeWalkRead !== undefined) chargeWalkRead(d, limit, count, separate)
      else if (limit >= 0 && count >= limit) throw new WalkLimitError(d, limit, separate)
      counts.set(d.virtual, count + 1)
      charged.add(p.virtual)
      return
    }
  }
  if (capped.length === 0) return [stream, charge]
  return [
    async function* (p: PathSpec): AsyncIterable<Uint8Array> {
      charge(p, false)
      yield* stream(p)
    },
    charge,
  ]
}

function searchScope(scope: PathSpec, links: LinkView | undefined): boolean {
  return (
    scope.pattern === null &&
    (scope.dotted === null || scope.dotted === `${scope.virtual}/`) &&
    scope.walkError === null &&
    !linked(links, scope.virtual)
  )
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
function independentScopes(
  dirs: readonly PathSpec[],
  links: LinkView | undefined,
  rg: boolean,
): Set<string> {
  const scopes = new Set(dirs.map((dir) => dir.virtual))
  const eligible = new Set(scopes)
  for (const dir of dirs) {
    if (!searchScope(dir, links) || (rg && isImplicitCwd(dir))) eligible.delete(dir.virtual)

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

function pruneGrep(flags: GrepFlags): boolean {
  return (
    flags.recursive &&
    !flags.dereference &&
    !flags.countOnly &&
    !flags.invert &&
    !flags.filesWithoutMatch
  )
}

/** The existing single-literal grep shortcut for a complete legacy index. */
async function legacyTree(
  files: CommandFiles,
  root: PathSpec,
  flags: GrepFlags,
  fl: FlagView,
  texts: string[],
  terms: SearchTerms | null,
  links: LinkView | undefined,
): Promise<Map<string, string[]> | null> {
  const text =
    flags.fixedString && !flags.ignoreCase
      ? patternArg(texts, fl)
      : terms?.texts.length === 1
        ? terms.texts[0]
        : null
  if (!text || text.includes('\n')) return null
  const hits = await files.filesContaining(root, text, {
    wholeWord: false,
    ignoreCase: flags.ignoreCase,
    prune: true,
  })
  return hits === null
    ? null
    : candidateTree(
        root.virtual,
        hits.map((hit) => hit.virtual),
        links,
      )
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
  terms: SearchTerms,
): boolean {
  return (
    !named.has(path.virtual) &&
    revisionFor(path.virtual) === null &&
    !(terms.readsBinary && BINARY_EXTENSIONS.has(getExtension(path.virtual) ?? '')) &&
    (globs === null || globs.some((glob) => globPrefixMatch(key, glob)))
  )
}

/** Ask once per distinct scope, sharing one allowance across operands. */
async function searchBatches(
  files: CommandFiles,
  dirs: readonly PathSpec[],
  links: LinkView | undefined,
  terms: SearchTerms,
  options: { pruneScopes: ReadonlySet<string>; redirected: boolean },
): Promise<Map<string, FileBatch>> {
  const scopes = new Map(dirs.filter((d) => searchScope(d, links)).map((d) => [d.virtual, d]))
  const batches = new Map<string, FileBatch>()
  if (scopes.size === 0) return batches
  const budget = Math.min(READ_AHEAD_BYTES, memoryRoom() ?? READ_AHEAD_BYTES)
  const allowance = options.redirected ? 0 : Math.floor(budget / scopes.size)
  for (const scope of scopes.values()) {
    const batch = await files.searchFiles(scope, {
      texts: terms.texts,
      whole_word: terms.wholeWord,
      ignore_case: terms.ignoreCase,
      inline_bytes: allowance,
      prune: options.pruneScopes.has(scope.virtual) && !terms.readsBinary,
    })
    if (batch !== null) batches.set(scope.virtual, batch)
  }
  return batches
}

/**
 * A test for the walked files a search for `terms` cannot match, by the
 * search of the mount serving each of `dirs`; null when one of them does not
 * answer for every file below it, or a rule refuses the search of one: its
 * files are then read one by one, and each is judged by its own read. The
 * test is true for a file the search
 * rules out: one it does not name, among those it covers (`searchable`). A
 * path named on the line (`named`) is never ruled out by a search asked about
 * directories, nor one pinned to a revision, since a search sees the current
 * content, nor a binary-extension file a search that reads those would open,
 * nor a path a link leads elsewhere, which a mount's search never sees, nor a
 * file the read cache holds (the warm read), which a read serves as it was
 * cached. Each file ruled out is judged as the read it stands in for, so one
 * a path rule refuses reports `Permission denied`. A command on one mount
 * asks that mount; one that walks across mounts (`crossesMounts`: a CLI such
 * as git) asks the mount each directory lands on, and rules out only the
 * files of a mount that answered. Mirrors Python's `ruled_out`.
 */
export async function ruledOut(
  files: CommandFiles,
  ctx: Context,
  dirs: readonly PathSpec[],
  named: ReadonlySet<string>,
  terms: SearchTerms,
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
  const found = new Set<string>()
  const scopes = new Map(dirs.map((dir) => [dir.virtual, dir]))
  const texts = new Set(terms.texts)
  const opts = { wholeWord: terms.wholeWord, ignoreCase: terms.ignoreCase }
  const batch: Promise<PathSpec[] | null>[] = []
  let remaining = scopes.size * texts.size
  try {
    for (const scope of scopes.values()) {
      for (const text of texts) {
        batch.push(files.filesContaining(scope, text, opts))
        remaining -= 1
        if (batch.length < OPERAND_CONCURRENCY && remaining > 0) continue
        for (const answer of await Promise.all(batch)) {
          if (answer === null) return null
          for (const hit of answer) found.add(hit.vfsPath.toLowerCase())
        }
        batch.length = 0
      }
    }
  } catch (err) {
    if (!(err instanceof PolicyDenied)) throw err
    logger.debug?.(`search refused, reading each file: ${String(err)}`)
    return null
  }
  const links = linksOf(ctx)
  const reader = crossing ? readerOf(vfs) : null
  const asked = new Set(crossing ? [...scopes.keys()].map((path) => view?.rootOf(path)) : [])
  const served = mountRoot(ctx)
  const covered = mountsOf(ctx)?.searchable(first.virtual) ?? null
  return async (path) => {
    if (linked(links, path.virtual)) return false
    // A hit and a searchable glob are keyed below the mount, as its backend
    // answers them.
    const root = crossing ? view?.rootOf(path.virtual) : undefined
    if (crossing && !asked.has(root)) return false
    const key = mountKey(path.virtual, root === undefined ? served : rstripSlash(root))
    const searchable = crossing ? (view?.searchable(path.virtual) ?? null) : covered
    if (found.has(key.toLowerCase()) || !indexCovers(path, key, named, searchable, terms))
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

/** The ordinary file inputs with any answers the mount's search can supply. */
class SearchInputs {
  constructor(
    private readonly files: CommandFiles,
    readonly read: ReadStreamFn,
    private readonly retainedStat?: (path: PathSpec) => Promise<FileStat | null>,
    private readonly listing?: (path: PathSpec) => string[] | null,
    readonly refusedOperands: ReadonlySet<string> = new Set(),
  ) {}

  walk(whole: boolean, subtreeLimit?: number): [WalkCall<string[]>, WalkCall<FileStat>] {
    const [readdir, stat] = treeWalk<string[], FileStat>(
      this.files.readTree,
      this.files.readdir,
      this.files.stat,
      whole,
      this.files.signal,
      subtreeLimit,
      this.listing,
    )
    const { retainedStat } = this
    return [
      readdir,
      retainedStat === undefined ? stat : async (path) => (await retainedStat(path)) ?? stat(path),
    ]
  }
}

/**
 * Bind grep's or rg's walker and matcher to one search of each scope.
 * A grouped answer can supply contents and stat rows through the dispatcher.
 * A complete tree answer can also replace listings within its scope.
 * Otherwise the normal walk still visits directories and applies its filters.
 * A declined grouped query leaves the scope to the existing search hooks.
 */
export async function searchInputs(
  files: CommandFiles,
  name: 'grep' | 'rg',
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<SearchInputs> {
  const fl = new FlagView(ctx.flags, name === 'rg' ? specOf('rg') : specOf('grep'))
  const [first] = paths
  if (first === undefined || (name === 'rg' && (fl.asBool('files') || fl.asBool('type_list')))) {
    return new SearchInputs(files, files.read)
  }
  let grep: GrepFlags | null = null
  if (name === 'grep') {
    try {
      grep = parseGrepFlags(fl)
    } catch (err) {
      if (!(err instanceof UsageError)) throw err
      logger.debug?.(`grep search left to the scan: ${err.message}`)
      return new SearchInputs(files, files.read)
    }
  }
  const walked = grep === null || grep.recursive
  const mounts = mountsOf(ctx)
  const links = linksOf(ctx)
  const [stream, charge] = cappedReads(
    files.read,
    walked ? paths : [],
    mounts,
    grep?.dereference === true ? links : undefined,
    ctx.chargeWalkRead,
  )
  const grouped = files.answers('search_files')
  const legacy = files.answers('files_containing')
  const narrows = legacy || crossesMounts(ctx)
  const lines = files.answers('lines_containing')
  if (!grouped && !narrows && !lines) return new SearchInputs(files, stream)
  let terms: SearchTerms | null
  let fallback: SearchTerms | null
  let rg: RgFlags | null = null
  try {
    if (grep !== null) {
      terms = grepTerms(grep, fl, texts, utf8Locale(ctx.env))
      fallback = terms
    } else {
      rg = parseRgFlags(fl)
      ;[terms, fallback] = await rgTerms(rg, fl, texts, grouped)
    }
  } catch (err) {
    if (!(err instanceof Error)) throw err
    logger.debug?.(`${name} search left to the scan: ${err.message}`)
    return new SearchInputs(files, stream)
  }
  const grepTree = grep !== null && pruneGrep(grep) && fl.asPaths('file').length === 0
  const fixedTree = legacy && grepTree && grep !== null && grep.fixedString && !grep.ignoreCase
  const indexOnly = grouped && walked ? indexOnlyOperands(paths, mounts) : new Set<string>()
  if (terms === null && !fixedTree && indexOnly.size === 0) return new SearchInputs(files, stream)
  // Without a query the operand walk can classify directories itself.
  const probeDirs = terms !== null || fixedTree || paths.length === 1
  const dirs = probeDirs && walked && (grouped || narrows) ? await directories(files, paths) : []
  const root = paths.length === 1 ? dirs[0] : undefined
  const redirected = currentCaller().outputFile !== null
  const pruneScopes =
    !redirected && (grep === null || grepTree)
      ? independentScopes(dirs, links, grep === null)
      : new Set<string>()
  const batches =
    grouped && terms !== null
      ? await searchBatches(files, dirs, links, terms, { pruneScopes, redirected })
      : new Map<string, FileBatch>()

  const treeBatch = root === undefined ? undefined : batches.get(root.virtual)
  const legacyListing =
    root !== undefined &&
    treeBatch === undefined &&
    pruneScopes.has(root.virtual) &&
    legacy &&
    grep !== null &&
    grepTree
      ? await legacyTree(files, root, grep, fl, texts, terms, links)
      : null

  if (
    root !== undefined &&
    indexOnly.has(root.virtual) &&
    treeBatch === undefined &&
    legacyListing === null
  )
    throw new UsageError(`${name}: ${new WalkLimitError(root, 0).message}`)

  const dirNames = new Set(dirs.map((dir) => dir.virtual))
  const named = new Set(paths.map((p) => p.virtual).filter((v) => !dirNames.has(v)))
  const missedScopes = dirs.filter((d) => !batches.has(d.virtual))
  const misses =
    legacyListing === null && narrows && fallback !== null
      ? await ruledOut(files, ctx, missedScopes, named, fallback)
      : null

  const refusedOperands = new Set<string>()
  if (
    indexOnly.size > 0 &&
    legacyListing === null &&
    misses === null &&
    grep?.maxCount !== 0 &&
    rg?.maxCount !== 0 &&
    rg?.maxDepth !== 0
  ) {
    // A named file can also be visited under a directory operand.
    const independent = independentScopes(paths, links, grep === null)
    for (const scope of indexOnly) {
      if (independent.has(scope) && !batches.has(scope)) refusedOperands.add(scope)
    }
  }

  const budget = new YieldBudget(files.signal)
  const treeBatches = new Map(
    [...batches].filter(([scope, batch]) => pruneScopes.has(scope) && batch.coversTree),
  )
  let cachedScope: string | undefined
  let cachedTree: Map<string, string[]> | null = null
  const listing = (path: PathSpec): string[] | null => {
    if (legacyListing !== null) return legacyListing.get(path.virtual) ?? []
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
    return cachedTree === null ? null : (cachedTree.get(path.virtual) ?? [])
  }
  const pruned = legacyListing !== null || treeBatches.size > 0 ? listing : undefined
  if (terms === null || legacyListing !== null)
    return new SearchInputs(files, stream, undefined, pruned, refusedOperands)

  const asked = terms
  const dropsMark = rg !== null && rg.encoding !== 'none'
  if (batches.size === 0 && misses === null && !lines)
    return new SearchInputs(files, stream, undefined, undefined, refusedOperands)

  const covered = mounts?.searchable(dirs[0]?.virtual ?? first.virtual) ?? null
  const home = mountRoot(ctx)
  const writes = ownOutput(ctx)
  const scopesByDepth = [...batches]
    .sort(([left], [right]) => right.length - left.length)
    .map(([scope, batch]) => [rstripSlash(scope) + '/', batch] as const)

  const batchFor = (path: PathSpec): FileBatch | undefined =>
    scopesByDepth.find(([prefix]) => path.virtual.startsWith(prefix))?.[1]

  const needsSize = rg !== null && rg.maxFilesize !== null
  const retainedStat = async (path: PathSpec): Promise<FileStat | null> => {
    const batch = batchFor(path)
    if (!batch?.paths.has(path.virtual)) return null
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
        charge(path, batch.candidatesCurrent(path))
        return await batch.read(path)
      }
      const key = mountKey(path.virtual, home)
      if (
        indexCovers(path, key, named, covered, asked) &&
        batch.candidatesCurrent(path) &&
        !(await files.isWarm(path)) &&
        batch.candidatesCurrent(path)
      )
        return new Uint8Array(0)
      return null
    }
    if (misses !== null && (await misses(path))) return new Uint8Array(0)
    if (!lines || fallback === null || (await files.isWarm(path))) return null
    charge(path, false)
    return candidateLines(files, path, fallback, dropsMark)
  }
  return new SearchInputs(
    files,
    candidateReads(stream, narrowed),
    batches.size === 0 ? undefined : retainedStat,
    pruned,
    refusedOperands,
  )
}
