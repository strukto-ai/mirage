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

import { combinedExit } from './fanout/exit.ts'
import { crossesOwners, indexedLinkNames, ownedScopes } from './scopes.ts'
import type { CrossResult, RunSingle, OwnedScope, OperandOrigin } from './types.ts'
import { operandOutput, runSeparator } from './utils.ts'
import {
  GrepResult,
  afterWarnings,
  endsEarly,
  filenameMode,
  lineWarnings,
  parseFlags,
} from '../grep.ts'
import {
  betweenFiles,
  labelFlags,
  mapsAhead,
  mapsFiles,
  parseFlags as parseRgFlags,
  walkFilter,
  filtersFiles,
  haystacks,
  ignoreReader,
  ignoreRules,
  runsParallel,
  sortHaystacks,
  rgTypeListing,
  isImplicitCwd,
  RgResult,
} from '../rg.ts'
import type { GrepFlags, RgFlags } from '../../types.ts'
import { compilePattern, patternArg, patternArguments } from '../../grep_pattern.ts'
import type { LineRegex } from '../../../../rs/regex.ts'
import { dirAdmitted, excludedBy, fileAdmitted } from '../../grep_select.ts'
import { isStdin } from '../../utils/stream.ts'
import { OPERAND_CONCURRENCY, NOTHING_SEARCHED } from '../../constants.ts'
import { boundedMapStream } from '../../../../concurrency/limiter.ts'
import { IncompatibleSearchGrammar } from '../../../errors.ts'
import { specOf, type SearchName } from '../../../spec/builtins.ts'
import { FlagView, flagBag, specFlagNames } from '../../../spec/flag_view.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { IOResult, materialize } from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { FileType, PathSpec, type FileStat } from '../../../../types.ts'
import { WalkBudget } from '../../../../workspace/planner/walk.ts'
import type { IgnoreStack } from '../../rg_glob.ts'
import { parent } from '../../../../utils/path.ts'
import {
  listedRules,
  rootStack,
  walkErrorLine,
  walkHaystacks,
  type Haystack,
  type WalkFilter,
} from '../../rg_scan.ts'
import { Totals, splitFooter } from '../../rg_search.ts'
import { formatTotals, openRg } from '../../rg_stream.ts'
import { formatRecords } from '../../utils/output.ts'
import { concat, startsWith } from '../../../../stdlib/bytes.ts'
import { stripSlash } from '../../../../stdlib/str.ts'
import { YieldBudget } from '../../../../io/yield_budget.ts'
import { currentCaller, withCaller } from '../../../../context/session_context.ts'
import { LinkResolver, linkView, mountView } from '../../utils/links.ts'
import { isFsError } from '../../../../errors/fs.ts'
import { fsErrorLine } from '../../../../errors/render.ts'
import { StoreError } from '../../../../errors/types.ts'
import { byteView, encodeText } from '../../../../shell/bytes.ts'
import { Channel } from '../../../../shell/console/index.ts'
import { interleaved } from '../../../../shell/console/utils.ts'
import type { Files } from '../../../../workspace/files.ts'
import { abortable, makeAbortError } from '../../../../stdlib/asyncio.ts'

export interface SearchRequest {
  readonly name: SearchName
  readonly paths: readonly PathSpec[]
  readonly texts: readonly string[]
  readonly flags: Readonly<Record<string, FlagValue>>
}

export interface SearchContext {
  readonly dispatch: DispatchFn
  readonly runNative: RunSingle
  readonly files: Files | undefined
  readonly cwd: string
  readonly utf8: boolean
  readonly signal: AbortSignal | undefined
  readonly requiresFileScopes?: ((virtual: string) => boolean) | undefined
  readonly searchesWhole?: ((virtual: string) => boolean) | undefined
  readonly operandOrigin?: OperandOrigin | undefined
}

/**
 * Whether a search each mount makes of its own part finds what one search of
 * them all does: not where rg orders the files of the whole walk, counts its
 * depth from the operand or judges a path from there, nor where it searches
 * nothing. Mirrors Python's
 * `searches_apart`.
 */
export function searchesApart(name: string, bag: Record<string, FlagValue>): boolean {
  if (name !== 'rg') return true
  const view = new FlagView(bag, specOf('rg'))
  const rg = parseRgFlags(view)
  return !(
    rg.typeList ||
    rg.sort !== null ||
    rg.maxDepth !== null ||
    rg.follow ||
    rg.oneFileSystem ||
    filtersFiles(rg) ||
    view.raw('ignore_file') !== undefined
  )
}

/** Filter the way to each nested mount as one walk from the operand. */
function admitRg(
  root: string,
  files: Files | undefined,
  rg: RgFlags,
  walk: WalkFilter,
): (path: PathSpec) => Promise<boolean> {
  const reader = ignoreReader(files, root)
  const sources = rg.ignoreSources
  const stacks = new Map<string, IgnoreStack>()
  return async (path) => {
    const directory = parent(path.virtual)
    const name = path.virtual.split('/').at(-1) ?? ''
    if (reader === null || !(sources.vcs || sources.dot))
      return walk.admits(path.virtual, name, true)
    let stack = stacks.get(directory)
    if (stack === undefined) {
      stack = stacks.get(parent(directory)) ?? (await rootStack(directory, sources, reader))
      const own = await listedRules(directory, sources, reader)
      if (own !== null) stack = stack.within(own)
      stacks.set(directory, stack)
    }
    return walk.admits(path.virtual, name, true, stack.verdict(path.virtual, true))
  }
}

const RECORD_SWITCHES: ReadonlySet<string> = new Set(['ignore_case', 'line_number'])

/**
 * Whether the runs of this grep print plain records that a run's missing final
 * newline must not join to the next run's first record. Only a plain grep
 * qualifies: a pattern operand, two or more path operands, none of them
 * standard input, and no option but -i and -n. Any other option keeps the
 * runs' bytes as they are. Mirrors Python's `_separates_grep_records`.
 */
function separatesGrepRecords(request: SearchRequest, view: FlagView): boolean {
  if (request.name !== 'grep' || request.texts.length === 0 || request.paths.length < 2)
    return false
  if (request.paths.some((path) => isStdin(path))) return false
  const typed = view.typedOrder(...specFlagNames(specOf('grep')))
  return typed.every((name) => RECORD_SWITCHES.has(name))
}

function admitGrep(
  flags: GrepFlags,
  path: PathSpec,
  stat: FileStat,
  excluded: ((path: string) => boolean) | null,
): boolean {
  if (stat.type === FileType.DIRECTORY) return dirAdmitted(path.virtual, flags.filters)
  return (
    stat.type === FileType.FILE &&
    fileAdmitted(path.virtual, flags.filters) &&
    excluded?.(path.virtual) !== true
  )
}

/** Compose registered search handlers in operand order. Global walk modes
 * use its metadata walker, then delegate each selected file. Content
 * always stays with the registered handler. */
/**
 * Each operand's own stat, not following a link, asked ahead of the walks, at
 * most `workers` out at once (one is asked as the last answer is taken), and
 * answered in operand order as each lands: the row, or the error the stat met.
 * Mirrors Python's `_operand_stats`.
 */
function operandStats(
  paths: readonly PathSpec[],
  dispatch: DispatchFn,
  workers: number,
  signal: AbortSignal | undefined,
): AsyncGenerator<FileStat | Error> {
  // eslint-disable-next-line @typescript-eslint/require-await
  const asked = async function* (): AsyncGenerator<PathSpec> {
    yield* paths
  }
  return boundedMapStream(
    asked,
    async (path, stop): Promise<FileStat | Error> => {
      try {
        // A search closed early stops waiting on a stat nothing will use.
        const [info] = await abortable(dispatch('stat', path, [], { nofollow: true }), stop)
        return info as FileStat
      } catch (err) {
        if (!isFsError(err) || !(err instanceof Error)) throw err
        return err
      }
    },
    workers,
    signal,
  )
}

/**
 * One run's output. Each message of the run is said ahead of the output that
 * follows it. `noted` is the diagnostics every run repeats as it starts, which
 * the search says once itself, and `say` says a message of the search's. `cut`
 * cuts the footer off the whole output, held until the run has ended, and
 * `signal` stops what is then handed on. Mirrors Python's `_in_place`.
 */
async function* inPlace(
  output: AsyncGenerator<Uint8Array>,
  run: IOResult,
  noted: Uint8Array,
  say: (message: Uint8Array) => void,
  cut?: (data: Uint8Array) => Uint8Array,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const held: [Channel, Uint8Array][] = []
  let at = 0
  const hear = (message: Uint8Array): void => {
    say(startsWith(message, noted) ? message.subarray(noted.length) : message)
    noted = new Uint8Array()
  }
  try {
    for await (const [channel, data] of interleaved(output, run)) {
      if (cut !== undefined) held.push([channel, data])
      else if (channel === Channel.STDERR) hear(data)
      else yield data
    }
    if (cut !== undefined) {
      const printed = held.filter(([channel]) => channel === Channel.STDOUT)
      let left = cut(concat(printed.map(([, data]) => data))).byteLength
      const budget = new YieldBudget(signal)
      for (const [channel, data] of held) {
        const pending = budget.run()
        if (pending !== undefined) await pending
        at += 1
        if (channel === Channel.STDERR) hear(data)
        else if (left > 0) {
          yield data.subarray(0, left)
          left -= data.byteLength
        }
      }
    }
  } finally {
    for (const [channel, data] of held.slice(at)) if (channel === Channel.STDERR) hear(data)
    if (run.stderr !== null) hear(await materialize(run.stderr))
  }
}

export async function runSearch(
  request: SearchRequest,
  context: SearchContext,
): Promise<CrossResult> {
  const { name, paths, texts, flags } = request
  const { dispatch, runNative, files, cwd, utf8, signal, operandOrigin } = context
  const started = performance.now()
  const view = new FlagView(flags, specOf(name))
  const grep = name === 'grep' ? parseFlags(view) : null
  const rg = name === 'rg' ? parseRgFlags(view) : null
  const listing = rg === null ? null : rgTypeListing(rg)
  if (listing !== null) return listing
  // It looks at no operand, so a run on none of them says all the line does.
  if (grep !== null && endsEarly(grep, patternArg(texts, view))) {
    const stdin = PathSpec.fromStrPath('/dev/stdin')
    return runNative(name, [stdin], [...texts], flags, signal ? { signal } : {})
  }
  // --ignore-file's rules judge every walked file, the ones a nested mount
  // turns into operands of their own runs too; each run reads them again, so
  // a file that could not be read is noted once, here.
  const notes: string[] = []
  const ignores = rg === null ? null : await ignoreRules(view, dispatch, notes)
  const nested = paths.some((p) => (mountView(files)?.descendants(p.virtual).length ?? 0) > 0)
  const links = linkView(files)
  const linkNames =
    links !== undefined && (grep?.dereference === true || rg?.follow === true)
      ? indexedLinkNames(links)
      : undefined
  // A link that is followed can change the owner without appearing in the
  // mount table. rg passes over any other.
  const linked =
    rg !== null &&
    linkNames !== undefined &&
    paths.some((p) => linkNames(p.virtual)[Symbol.iterator]().next().done !== true)
  const planned =
    rg !== null &&
    (linked ||
      (operandOrigin !== undefined && paths.some((path) => operandOrigin(path) !== undefined)) ||
      rg.sort !== null ||
      (nested &&
        (rg.maxDepth !== null ||
          rg.follow ||
          rg.oneFileSystem ||
          filtersFiles(rg) ||
          ignores?.empty === false)))
  let matcher: LineRegex | null = null
  if (grep !== null) {
    const pattern = patternArg(texts, view)
    if (pattern !== null)
      matcher = afterWarnings(view, () =>
        compilePattern(
          byteView(pattern, utf8),
          grep.ignoreCase,
          grep.fixedString,
          grep.wholeWord,
          grep.syntax,
          utf8,
          grep.lineRegexp,
          view.asList('file'),
        ),
      )
  }
  const quiet = grep?.quiet ?? rg?.quiet ?? false
  // -q stops at the first match, but --stats and --json count every file.
  const stops = quiet && !(rg !== null && (rg.stats === true || rg.json === true))
  const owners = paths.map((p) => mountView(files)?.rootOf(p.virtual))
  const excluded = excludedBy(mountView(files, false, name))
  const walk = rg === null ? null : walkFilter(rg, undefined, ignores ?? undefined, excluded)
  if (rg !== null && !rg.listFiles) {
    const patterns = patternArguments(texts, view)
    if (rg.maxCount === 0) return [null, new IOResult({ exitCode: 1 })]
    if (patterns.length > 0) {
      const program = await openRg(patterns, rg)
      program.stream.close()
    } else if (Array.isArray(view.raw('file'))) return [null, new IOResult({ exitCode: 1 })]
  }
  const admit = (path: PathSpec, stat: FileStat): boolean => {
    if (grep === null) throw new Error(`No traversal filter for ${name}`)
    return admitGrep(grep, path, stat, excluded)
  }
  // Whether an rg walk still enters a path once its budget is spent on the
  // path's mount: only toward a mount with some left.
  const enters = (budget: WalkBudget | undefined, virtual: string): boolean =>
    budget?.stoppedAt(virtual) !== true ||
    crossesOwners(virtual, files, rg?.follow === true, budget, linkNames)
  const readdir = async (virtual: string): Promise<string[]> => {
    const [data] = await dispatch('readdir', PathSpec.fromStrPath(virtual))
    return data as string[]
  }
  const stat = async (virtual: string): Promise<FileStat> => {
    const [data] = await dispatch('stat', PathSpec.fromStrPath(virtual), [], { nofollow: true })
    return data as FileStat
  }
  async function plannedScope(haystack: Haystack): Promise<OwnedScope> {
    const original = haystack.spec === null ? undefined : operandOrigin?.(haystack.spec)
    const base = PathSpec.fromStrPath(haystack.logical ?? haystack.virtual, undefined, '/')
    const path =
      original ??
      haystack.spec ??
      new PathSpec({
        virtual: base.virtual,
        directory: base.directory,
        vfsPath: base.vfsPath,
        dotted: base.dotted,
        rawPath: haystack.shown,
      })
    const scope: OwnedScope = {
      path,
      walked: haystack.spec === null,
      ...(haystack.stat === null ? {} : { stat: haystack.stat }),
      mapped: haystack.mapped === true,
    }
    if (original === undefined && haystack.logical === undefined) return scope
    try {
      await dispatch('stat', path, [], { admit_only: true })
    } catch (err) {
      if (!(err instanceof Error) || !isFsError(err)) throw err
      return { ...scope, error: err }
    }
    return { ...scope, resolveHint: PathSpec.fromStrPath(haystack.virtual) }
  }
  async function* plannedScopes(roots: readonly PathSpec[]): AsyncIterable<OwnedScope> {
    if (rg === null || walk === null) throw new Error('Missing rg walk filters')
    const root = roots[0] ?? PathSpec.fromStrPath(cwd)
    const warnings: string[] = []
    const mounts = mountView(files) ?? null
    const budgets = roots.map((p) => new WalkBudget(p, mounts))
    const listingFiles = rg.listFiles
    const visit = (index: number, virtual: string): boolean => enters(budgets[index], virtual)
    const withCharge = async (h: Haystack): Promise<OwnedScope> => {
      const scope = await plannedScope(h)
      const at = h.operandIndex
      const [operand, budget] = at === undefined ? [] : [roots[at], budgets[at]]
      if (operand === undefined || budget === undefined) return scope
      return {
        ...scope,
        walkRoot: operand.virtual,
        ...(listingFiles ? {} : { chargeWalkFile: budget.fileCharge(h.virtual) }),
      }
    }
    const resolver = links === undefined ? null : new LinkResolver(links, dispatch, cwd)
    const found = haystacks(
      roots,
      readdir,
      stat,
      cwd,
      walk,
      rg,
      warnings,
      rg.oneFileSystem ? (mounts ?? null) : null,
      resolver,
      new Set(),
      ignoreReader(files),
      notes,
      { visit, ...(operandOrigin === undefined ? {} : { operandOrigin }) },
    )
    if (rg.sort !== null && rg.sort !== 'none' && !(rg.sort === 'path' && !rg.sortReverse)) {
      const listed = []
      for await (const h of found) listed.push(h)
      const kept = sortHaystacks(listed, rg)
      for (const message of warnings)
        yield { path: root, walked: false, diagnostic: message + '\n' }
      warnings.length = 0
      for (const h of kept) yield await withCharge(h)
      return
    }
    for await (const h of found) {
      for (const message of warnings)
        yield { path: root, walked: false, diagnostic: message + '\n' }
      warnings.length = 0
      yield await withCharge(h)
    }
    for (const message of warnings) yield { path: root, walked: false, diagnostic: message + '\n' }
  }

  // An rg operand no single run can search, a directory with a mount below it
  // or with files their own handlers search, as the files and the largest whole
  // directories rg's walk of it keeps. `budget` is absent where the line reads
  // no file.
  async function* splitScopes(
    operand: PathSpec,
    budget: WalkBudget | undefined,
  ): AsyncIterable<OwnedScope> {
    if (rg === null || walk === null) throw new Error('Missing rg walk filters')
    const warnings: string[] = []
    const reader = ignoreReader(files)
    const oneRun = (directory: string): boolean =>
      !crossesOwners(directory, files, false) && context.requiresFileScopes?.(directory) !== true
    const diagnostics = (): OwnedScope[] =>
      warnings
        .splice(0)
        .map((message) => ({ path: operand, walked: false, diagnostic: message + '\n' }))
    const found = walkHaystacks(
      readdir,
      stat,
      operand.virtual,
      operand.rawPath,
      cwd,
      walk,
      false,
      warnings,
      null,
      null,
      false,
      runsParallel(rg),
      reader === null ? null : { sources: rg.ignoreSources, reader },
      notes,
      undefined,
      budget === undefined ? undefined : (virtual) => enters(budget, virtual),
      undefined,
      null,
      oneRun,
    )
    for await (const h of found) {
      yield* diagnostics()
      yield {
        path: new PathSpec({
          virtual: h.virtual,
          directory: h.virtual,
          vfsPath: stripSlash(h.virtual),
          rawPath: h.shown,
        }),
        walked: true,
        ...(h.stat === null ? {} : { stat: h.stat }),
        ...(budget !== undefined && h.stat?.type === FileType.FILE
          ? { chargeWalkFile: budget.fileCharge(h.virtual) }
          : {}),
      }
    }
    yield* diagnostics()
  }

  async function* scopes(): AsyncIterable<OwnedScope> {
    if (planned) {
      yield* plannedScopes(paths)
      return
    }
    const requiresFiles = context.requiresFileScopes
    const walks = rg !== null || grep?.recursive === true
    // By position: two operands may share a path (a dotted spelling, two
    // links to one target), each with its own origin and stat.
    const origins = paths.map((path) => (grep === null ? undefined : operandOrigin?.(path)))
    const plain = [...paths.keys()].filter((at) => {
      const path = paths[at]
      return (
        path !== undefined && origins[at] === undefined && path.walkError === null && !isStdin(path)
      )
    })
    // The operands' own stats go out ahead of the walks, each mount's beside
    // the others', and each walk waits only for its own; a search that stops at
    // its first match (-q) asks each only when it gets there, as it may never
    // need the later ones, or when rg has to know it is a file to map the ones
    // ahead of it.
    const ahead =
      walks && paths.length > 1 && (rg !== null || !stops)
        ? operandStats(
            plain.flatMap((at) => paths[at] ?? []),
            dispatch,
            stops ? 1 : OPERAND_CONCURRENCY,
            signal,
          )
        : null
    const asked = new Set(ahead === null ? [] : plain)
    let turns = ahead
    let mapped = rg?.mmap === true
    let missing = -1
    try {
      // Standard input among them rules out mapping the rest.
      if (ahead !== null && rg !== null && plain.length === paths.length) {
        const [maps, found, rest] = await mapsAhead(rg, paths.length, ahead, (row) => row)
        mapped = maps
        turns = rest
        // ripgrep's parallel walker names a missing path before it searches
        // any. One ends the look ahead, so it is the last. A store that fails
        // is named in its turn.
        const last = found.at(-1)
        const path = paths[found.length - 1]
        if (
          last instanceof Error &&
          !(last instanceof StoreError) &&
          path !== undefined &&
          runsParallel(rg)
        ) {
          missing = found.length - 1
          yield { path, walked: false, error: last }
        }
      }
      for (const [at, path] of paths.entries()) {
        if (!walks || isStdin(path)) {
          yield { path, walked: false }
          continue
        }
        const next = turns !== null && asked.has(at) ? await turns.next() : undefined
        if (at === missing) continue
        const known = next === undefined || next.done === true ? undefined : next.value
        const mounts = mountView(files)
        const budget = rg?.listFiles === true ? undefined : new WalkBudget(path, mounts ?? null)
        const original = origins[at]
        for await (const scope of ownedScopes(
          original ?? path,
          dispatch,
          files,
          rg !== null && walk !== null ? admitRg(path.virtual, files, rg, walk) : admit,
          false,
          grep?.dereference === true,
          [],
          requiresFiles,
          budget,
          linkNames,
          original === undefined ? undefined : path.virtual,
          known,
          rg === null ? undefined : (operand) => splitScopes(operand, budget),
          context.searchesWhole,
        )) {
          const target = scope.resolveHint ?? scope.path
          // Siblings on the same mount share the operand's limit.
          // An unsplit rg mount root has its own full allowance.
          const chargeWalkRead =
            budget !== undefined &&
            scope.walked &&
            scope.stat?.type === FileType.DIRECTORY &&
            (grep !== null || !mounts?.isRoot(target.virtual))
              ? budget.chargeRead.bind(budget, target.virtual)
              : undefined
          const lone = paths.length === 1 && !scope.walked
          yield {
            ...scope,
            walkRoot: path.virtual,
            ...(chargeWalkRead === undefined ? {} : { chargeWalkRead }),
            mapped: rg !== null && lone ? mapsFiles(rg, [scope.stat]) : mapped,
          }
        }
      }
    } finally {
      await ahead?.return(undefined)
    }
  }
  const footed = rg !== null && !rg.listFiles && (rg.stats === true || rg.json === true)
  const separator = runSeparator(name, flags)
  // --stats counts the separators one thread writes.
  const counted = rg === null || runsParallel(rg) ? 0 : encodeText(separator).length
  const separatesRecords = separatesGrepRecords(request, view)
  // Keep one copy of the startup diagnostics each native run repeats.
  // Planned discovery adds its directory ignore notes to the same list.
  const showIgnoreNotes = rg !== null && !rg.noMessages && rg.noIgnoreMessages !== true
  const noted =
    grep !== null
      ? encodeText(lineWarnings(view, matcher))
      : showIgnoreNotes && notes.length > 0
        ? formatRecords(notes)
        : new Uint8Array()
  const io = new IOResult()
  // Each run's output goes on as it comes, so a reader that stops early stops
  // the search; the result settles as it drains.
  async function* body(): AsyncGenerator<Uint8Array> {
    const codes: number[] = []
    const limitCodes: number[] = []
    const errored: boolean[] = []
    let noticed = notes.length
    let spoken = 0
    const totals = new Totals()
    let printed = false
    let grouped = false
    let openRecord = false
    let searched = false
    let refusal = false
    const record = (code: number, limitCode: number | null = null): void => {
      codes.push(code)
      limitCodes.push(limitCode ?? code)
    }
    const say = (message: Uint8Array): void => {
      if (message.byteLength === 0) return
      spoken += 1
      io.addStderr(message)
    }
    const notice = (): void => {
      if (showIgnoreNotes && noticed < notes.length) say(formatRecords(notes.slice(noticed)))
      noticed = notes.length
    }
    say(noted)
    try {
      for await (const scope of scopes()) {
        if (signal?.aborted === true) throw makeAbortError(signal)
        notice()
        if (scope.warning !== undefined) {
          if (grep?.noMessages !== true) say(encodeText(scope.warning))
          continue
        }
        if (scope.error !== undefined || scope.diagnostic !== undefined) {
          const message =
            scope.diagnostic ??
            (scope.error === undefined
              ? ''
              : rg === null
                ? fsErrorLine(name, scope.path, scope.error)
                : walkErrorLine(
                    scope.path.rawPath,
                    scope.error,
                    rg.threads !== 1 && (paths.length > 1 || scope.walked),
                  ) + '\n')
          record(2)
          const quietly = grep?.noMessages === true || rg?.noMessages === true
          errored.push(!quietly)
          if (!quietly) say(encodeText(message))
          continue
        }
        const local = grep === null ? labelFlags(flags) : flagBag(flags)
        if (grep !== null && filenameMode(view) === null) {
          const target = scope.resolveHint ?? scope.path
          const owner = mountView(files)?.rootOf(target.virtual)
          const repeated = owners.filter((o) => o === owner).length > 1
          if (
            scope.stat?.type !== FileType.DIRECTORY ||
            repeated ||
            (scope.walked && !mountView(files)?.isRoot(target.virtual))
          )
            local.with_filename = true
        }
        if (rg !== null && scope.stat?.type === FileType.FILE && scope.mapped !== true)
          local.no_mmap = true
        const [out, run] = await runNative(name, [scope.path], [...texts], local, {
          ...(scope.resolveHint === undefined ? {} : { resolveHint: scope.resolveHint }),
          ...(signal === undefined ? {} : { signal }),
          ...(scope.walkRoot === undefined ? {} : { walkRoot: scope.walkRoot }),
          ...(scope.chargeWalkRead === undefined ? {} : { chargeWalkRead: scope.chargeWalkRead }),
          ...(scope.chargeWalkFile === undefined ? {} : { chargeWalkFile: scope.chargeWalkFile }),
        })
        const before = spoken
        // A match in a binary file opens no group in grep, nor in rg on one
        // thread, and the separator goes after it. A user command does not say.
        const own = run instanceof GrepResult || run instanceof RgResult ? run : null
        const groups = run instanceof GrepResult ? run : null
        const walked = scope.stat?.type === FileType.DIRECTORY
        const pieces = inPlace(
          operandOutput(name, scope.path, out, run, signal),
          run,
          noted,
          say,
          footed ? (data) => cutFooter(data, run, rg, walked, totals) : undefined,
          signal,
        )
        try {
          let first = true
          for await (const data of pieces) {
            if (data.byteLength === 0) continue
            if (first && grouped && separator !== '' && own?.opened !== false) {
              if (!(run instanceof RgResult && run.damaged)) totals.printed += counted
              yield encodeText(separator)
            }
            if (first && openRecord) yield encodeText('\n')
            first = false
            printed = true
            openRecord = separatesRecords && data[data.byteLength - 1] !== 0x0a
            yield data
          }
          // A line that was left out opens a group too.
          if (first && grouped && separator !== '' && groups?.opened === true)
            yield encodeText(separator)
          grouped ||= !first || groups?.grouped === true
        } finally {
          // Recorded even when the reader stops inside this run, so what it
          // already found is reported.
          record(run.exitCode, run.limitExitCode)
          // The status of Mirage's own grep says whether it failed, whatever
          // it warned of.
          errored.push(groups === null && run.exitCode !== 0 && spoken > before)
          // A user command or a refused run does not say.
          searched ||= !(run instanceof RgResult) || run.searchedFiles
          if (run.decision !== null) io.decision = run.decision
        }
        if (stops && run.exitCode === 0) break
      }
      notice()
      if (
        rg !== null &&
        !rg.listFiles &&
        !searched &&
        !codes.some((code) => code !== 1) &&
        paths.some(isImplicitCwd)
      ) {
        record(2)
        if (!rg.noMessages) say(formatRecords([NOTHING_SEARCHED]))
      }
      if (footed) yield await totalFooter(rg, totals, printed, started)
    } catch (err) {
      if (!(err instanceof IncompatibleSearchGrammar)) throw err
      refusal = true
      say(encodeText(`${err.message}\n`))
    } finally {
      notice()
      io.exitCode = refusal ? 2 : combinedExit(name, codes, errored, quiet)
      io.limitExitCode = refusal ? 2 : combinedExit(name, limitCodes, errored, quiet)
    }
  }
  return [withCaller(body(), currentCaller()), io]
}

/**
 * One run's output with its --stats block or --json summary cut off and added
 * to `totals`. A run that failed before it keeps every line, whatever the last
 * ones look like. A run that walked a directory on ripgrep's parallel searcher
 * set its totals off with the separator too; that goes with its footer.
 * Mirrors Python's `_cut_footer`.
 */
function cutFooter(
  data: Uint8Array,
  run: IOResult,
  f: RgFlags,
  walked: boolean,
  totals: Totals,
): Uint8Array {
  if (run instanceof RgResult && !run.footed) return data
  const summary = f.json === true
  const [head, part] = splitFooter(data, summary)
  if (part === null) return data
  totals.merge(part)
  const gap = encodeText(walked && !summary && runsParallel(f) ? betweenFiles(f) : '')
  const end = head.length - gap.length
  return end >= 0 && startsWith(head.subarray(end), gap) ? head.subarray(0, end) : head
}

/**
 * The one footer that totals the runs, as a single rg prints it. Mirrors
 * Python's `_total_footer`.
 */
async function totalFooter(
  f: RgFlags,
  totals: Totals,
  printed: boolean,
  started: number,
): Promise<Uint8Array> {
  const total = (performance.now() - started) / 1000
  if (f.json === true) return formatTotals(totals, 'summary', total)
  const apart = printed && runsParallel(f)
  return concat([
    encodeText(apart ? betweenFiles(f) : ''),
    await formatTotals(totals, 'stats', total),
  ])
}
