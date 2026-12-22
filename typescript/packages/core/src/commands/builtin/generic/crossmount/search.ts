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
import { filenameMode, lineWarnings, parseFlags } from '../grep.ts'
import {
  labelFlags,
  parseFlags as parseRgFlags,
  walkFilter,
  filtersFiles,
  haystacks,
  ignoreReader,
  headed,
  ignoreRules,
  jsonSummary,
  runsParallel,
  sortHaystacks,
  rgTypeListing,
  isImplicitCwd,
  NOTHING_SEARCHED,
  RgResult,
} from '../rg.ts'
import type { GrepFlags } from '../../grep_binary.ts'
import { patternArg, compilePattern } from '../../grep_pattern.ts'
import type { LineRegex } from '../../../../rs/regex.ts'
import { dirAdmitted, excludedBy, fileAdmitted } from '../../grep_select.ts'
import { isStdin } from '../../utils/stream.ts'
import { OPERAND_CONCURRENCY } from '../../constants.ts'
import { boundedMapStream } from '../../../../concurrency/limiter.ts'
import { IncompatibleSearchGrammar } from '../../../errors.ts'
import { specOf, type SearchName } from '../../../spec/builtins.ts'
import { FlagView, flagOccurrences, specFlagNames } from '../../../spec/flag_view.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { IOResult, materialize } from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { FileType, PathSpec, type FileStat } from '../../../../types.ts'
import { WalkBudget } from '../../../../workspace/planner/walk.ts'
import { walkErrorLine, walkHaystacks, type Haystack } from '../../rg_scan.ts'
import { Totals, splitFooter, type RgFlags } from '../../rg_search.ts'
import { formatTotals, openRg } from '../../rg_stream.ts'
import { formatRecords } from '../../utils/output.ts'
import { concat } from '../../../../utils/bytes.ts'
import { stripSlash } from '../../../../utils/slash.ts'
import { abortable, makeAbortError } from '../../../../utils/abort.ts'
import { chunks } from '../../../../io/cooperative.ts'
import { currentCaller, withCaller } from '../../../../context/session_context.ts'
import { LinkResolver, linkView, mountView } from '../../utils/links.ts'
import { isFsError } from '../../../../errors/fs.ts'
import { fsErrorLine } from '../../../../errors/render.ts'
import { byteView, encodeText } from '../../../../shell/bytes.ts'
import type { Files } from '../../../../workspace/files.ts'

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
  readonly operandOrigin?: OperandOrigin | undefined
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
 * most `OPERAND_CONCURRENCY` out at once, and answered in operand order as each
 * lands: the row, or the error the stat met. Mirrors Python's
 * `_operand_stats`.
 */
function operandStats(
  paths: readonly PathSpec[],
  dispatch: DispatchFn,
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
    OPERAND_CONCURRENCY,
    signal,
  )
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
  const linked =
    rg !== null &&
    links !== undefined &&
    paths.some((p) =>
      linkNames === undefined
        ? links.subtree(p.virtual).length > 0
        : linkNames(p.virtual)[Symbol.iterator]().next().done !== true,
    )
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
      matcher = compilePattern(
        byteView(pattern, utf8),
        grep.ignoreCase,
        grep.fixedString,
        grep.wholeWord,
        grep.syntax,
        utf8,
        grep.lineRegexp,
      )
  }
  if (rg !== null && !rg.listFiles) {
    const pattern = patternArg(texts, view)
    if (pattern !== null) {
      const program = await openRg(pattern, false, rg)
      program.stream.close()
    }
  }
  const quiet = grep?.quiet ?? rg?.quiet ?? false
  // -q stops at the first match, but --stats and --json count every file.
  const stops = quiet && !(rg !== null && (rg.stats === true || rg.json === true))
  const owners = paths.map((p) => mountView(files)?.rootOf(p.virtual))
  const excluded = excludedBy(mountView(files, false, name))
  const walk = rg === null ? null : walkFilter(rg, undefined, ignores ?? undefined, excluded)
  const admit = (path: PathSpec, stat: FileStat): boolean => {
    // rg's own walker filters what lies below its operands.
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
      const budget = h.operandIndex === undefined ? undefined : budgets[h.operandIndex]
      return listingFiles || budget === undefined
        ? scope
        : { ...scope, chargeWalkFile: budget.fileCharge(h.virtual) }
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

  // rg's walk of one directory, through the dispatcher. `budget` is what
  // it may still enter (absent to enter everything), `badLines` collects the
  // ignore-file lines that do not compile, `whole` is whether a directory is one
  // entry, and `walkRoot` the operand a walk began at, for a directory below it.
  const walkOperand = (
    operand: PathSpec,
    budget?: WalkBudget,
    warnings: string[] | null = null,
    badLines: string[] | null = null,
    whole?: (directory: string) => boolean,
    walkRoot?: string,
  ): AsyncGenerator<Haystack> => {
    if (rg === null || walk === null) throw new Error('Missing rg walk filters')
    const reader = ignoreReader(files, walkRoot)
    return walkHaystacks(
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
      badLines,
      undefined,
      budget === undefined ? undefined : (virtual) => enters(budget, virtual),
      undefined,
      null,
      whole,
    )
  }

  // Whether any run whose index named no file had one to search.
  const holdsAFile = async (unseen: readonly OwnedScope[]): Promise<boolean> => {
    for (const { path, stat, walkRoot } of unseen) {
      if (stat?.type !== FileType.DIRECTORY) return true
      const found = walkOperand(path, undefined, null, null, undefined, walkRoot)
      for await (const _ of found) return true
    }
    return false
  }

  // An rg operand no single run can search, a directory with a mount below it
  // or with files their own handlers search, as the files and the largest whole
  // directories rg's walk of it keeps. `budget` is absent where the line reads
  // no file.
  async function* splitScopes(
    operand: PathSpec,
    budget: WalkBudget | undefined,
  ): AsyncIterable<OwnedScope> {
    const warnings: string[] = []
    const oneRun = (directory: string): boolean =>
      !crossesOwners(directory, files, false) && context.requiresFileScopes?.(directory) !== true
    const diagnostics = (): OwnedScope[] =>
      warnings
        .splice(0)
        .map((message) => ({ path: operand, walked: false, diagnostic: message + '\n' }))
    for await (const h of walkOperand(operand, budget, warnings, notes, oneRun)) {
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
    // need the later ones.
    const ahead =
      walks && paths.length > 1 && !stops
        ? operandStats(
            plain.flatMap((at) => paths[at] ?? []),
            dispatch,
            signal,
          )
        : null
    const asked = new Set(ahead === null ? [] : plain)
    try {
      for (const [at, path] of paths.entries()) {
        if (!walks || isStdin(path)) {
          yield { path, walked: false }
          continue
        }
        const next = ahead !== null && asked.has(at) ? await ahead.next() : undefined
        const known = next === undefined || next.done === true ? undefined : next.value
        const mounts = mountView(files)
        const budget = rg?.listFiles === true ? undefined : new WalkBudget(path, mounts ?? null)
        const original = origins[at]
        for await (const scope of ownedScopes(
          original ?? path,
          dispatch,
          files,
          admit,
          false,
          grep?.dereference === true,
          [],
          requiresFiles,
          budget,
          linkNames,
          original === undefined ? undefined : path.virtual,
          known,
          rg === null ? undefined : (operand) => splitScopes(operand, budget),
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
          yield {
            ...scope,
            walkRoot: path.virtual,
            ...(chargeWalkRead === undefined ? {} : { chargeWalkRead }),
          }
        }
      }
    } finally {
      await ahead?.return(undefined)
    }
  }
  const footed = rg !== null && (rg.stats === true || rg.json === true)
  const separator = runSeparator(name, flags)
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
    const errored: boolean[] = []
    const said: Uint8Array[] = []
    const totals = new Totals()
    let footers = false
    let printed = false
    let openRecord = false
    let searched = false
    const unseen: OwnedScope[] = []
    let refusal = false
    try {
      for await (const scope of scopes()) {
        if (signal?.aborted === true) throw makeAbortError(signal)
        if (scope.warning !== undefined) {
          if (grep?.noMessages !== true) said.push(encodeText(scope.warning))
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
          codes.push(2)
          const quietly = grep?.noMessages === true || rg?.noMessages === true
          errored.push(!quietly)
          if (!quietly) said.push(encodeText(message))
          continue
        }
        const local = grep === null ? labelFlags(flags) : { ...flags }
        if (grep !== null) flagOccurrences(local).push(...flagOccurrences(flags))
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
        const [out, run] = await runNative(name, [scope.path], [...texts], local, {
          ...(scope.resolveHint === undefined ? {} : { resolveHint: scope.resolveHint }),
          ...(signal === undefined ? {} : { signal }),
          ...(scope.walkRoot === undefined ? {} : { walkRoot: scope.walkRoot }),
          ...(scope.chargeWalkRead === undefined ? {} : { chargeWalkRead: scope.chargeWalkRead }),
          ...(scope.chargeWalkFile === undefined ? {} : { chargeWalkFile: scope.chargeWalkFile }),
        })
        try {
          let pieces: AsyncIterable<Uint8Array> = operandOutput(name, scope.path, out, run, signal)
          if (footed) {
            const parts: Uint8Array[] = []
            for await (const piece of pieces) parts.push(piece)
            const walked = scope.stat?.type === FileType.DIRECTORY
            const [head, cut] = cutFooter(concat(parts), rg, walked, totals)
            footers ||= cut
            pieces = chunks(head, signal)
          }
          let first = true
          for await (const data of pieces) {
            if (data.byteLength === 0) continue
            if (first && printed && separator !== '') yield encodeText(separator)
            if (first && openRecord) yield encodeText('\n')
            first = false
            printed = true
            openRecord = separatesRecords && data[data.byteLength - 1] !== 0x0a
            yield data
          }
        } finally {
          // Recorded even when the reader stops inside this run, so what it
          // already found is reported.
          codes.push(run.exitCode)
          // Mirage's own rg fails with 2, so what it says beside a 1 is an ignore
          // file's bad line. A user command promises neither that nor what it
          // searched.
          const unmatched = run instanceof RgResult && run.exitCode === 1
          errored.push(run.exitCode !== 0 && run.stderr !== null && !unmatched)
          const hadFiles = run instanceof RgResult ? run.searchedFiles : true
          searched ||= hadFiles === true
          if (hadFiles === null) unseen.push(scope)
          if (run.stderr !== null) {
            const err = await materialize(run.stderr)
            said.push(
              noted.length > 0 &&
                err.length >= noted.length &&
                noted.every((byte, i) => err[i] === byte)
                ? err.subarray(noted.length)
                : err,
            )
          }
          if (run.decision !== null) io.decision = run.decision
        }
        if (stops && run.exitCode === 0) break
      }
      if (rg !== null && !rg.listFiles && !searched && !codes.some((code) => code !== 1)) {
        if (codes.length === 0) footers = rg.stats === true || jsonSummary(rg)
        if (paths.some(isImplicitCwd) && !(await holdsAFile(unseen))) {
          codes.push(2)
          if (!rg.noMessages) said.push(formatRecords([NOTHING_SEARCHED]))
        }
      }
      if (footers && rg !== null) yield await totalFooter(rg, totals, printed, started)
    } catch (err) {
      if (!(err instanceof IncompatibleSearchGrammar)) throw err
      refusal = true
      said.push(encodeText(`${err.message}\n`))
    } finally {
      const prefix = showIgnoreNotes && notes.length > 0 ? formatRecords(notes) : noted
      const stderr = concat([prefix, ...said])
      io.stderr = stderr.length > 0 ? stderr : null
      io.exitCode = refusal ? 2 : combinedExit(name, codes, errored, quiet)
    }
  }
  return [withCaller(body(), currentCaller()), io]
}

/**
 * One run's output with its --stats block or --json summary cut off and added
 * to `totals`, and whether it had one. A run that walked a directory on
 * ripgrep's parallel searcher closed its last --heading group with a blank
 * line too; that line goes with its footer. Mirrors Python's `_cut_footer`.
 */
function cutFooter(
  data: Uint8Array,
  f: RgFlags,
  walked: boolean,
  totals: Totals,
): [Uint8Array, boolean] {
  const summary = jsonSummary(f)
  const [head, part] = splitFooter(data, summary)
  if (part === null) return [data, false]
  totals.merge(part)
  const blank = !summary && headed(f) && runsParallel(f)
  return [blank && head.length > 0 && walked ? head.subarray(0, -1) : head, true]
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
  if (jsonSummary(f)) return formatTotals(totals, 'summary', total)
  const blank = headed(f) && runsParallel(f)
  return concat([
    blank && printed ? encodeText('\n') : new Uint8Array(),
    await formatTotals(totals, 'stats', total),
  ])
}
