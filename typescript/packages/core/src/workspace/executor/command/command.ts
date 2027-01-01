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

import { shellVoice } from '../../../shell/voice.ts'
import {
  FANOUT_COMMANDS,
  RELAY_COMMANDS,
} from '../../../commands/builtin/generic/crossmount/constants.ts'
import { aggregateFor } from '../../../commands/builtin/generic/crossmount/detect.ts'
import {
  handleCrossMount,
  isCrossMount,
  type RunSingle,
} from '../../../commands/builtin/generic/crossmount/index.ts'
import type { OperandMount } from '../../../commands/builtin/generic/crossmount/types.ts'
import { execdirRefusal } from '../../../commands/builtin/generic/find.ts'
import { parseFlags as rgFlags, rgTypeListing } from '../../../commands/builtin/generic/rg.ts'
import { STDIN_OPERAND } from '../../../commands/builtin/utils/constants.ts'
import { isStdin } from '../../../commands/builtin/utils/stream.ts'
import {
  prepareProgram,
  programFiles,
  valueRefusal,
} from '../../../commands/builtin/generic/program.ts'
import { findIds, identityFrom } from '../../../commands/builtin/utils/identity.ts'
import type { CLI } from '../../../commands/cli/types.ts'
import { invokedEnvNames, reachesService, suppliedEnvNames } from '../../../commands/cli/walk.ts'
import { IncompatibleSearchGrammar, UsageError } from '../../../commands/errors.ts'
import {
  isBuiltinGrammar,
  isSearchCommand,
  registeredSpec,
  specOf,
} from '../../../commands/spec/builtins.ts'
import {
  BZIP2_FAMILY,
  FAILURE_EXIT,
  STANDARD_AFTER_SCAN,
} from '../../../commands/spec/constants.ts'
import { FlagView, spreadOperands } from '../../../commands/spec/flag_view.ts'
import { SPECS } from '../../../commands/spec/index.ts'
import { standardRequest } from '../../../commands/spec/standard.ts'
import type { CommandSpec } from '../../../commands/spec/types.ts'
import { failureExitCode } from '../../../commands/spec/usage.ts'
import { missingProgram } from '../../../context/session_context.ts'
import {
  currentCaller,
  getAdmission,
  sessionAccess,
  type CallerDispatchFn,
} from '../../../context/session_context.ts'
import { enoent } from '../../../errors/fs.ts'
import { fsErrorLine } from '../../../errors/render.ts'
import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import { framed, mountVoice } from './handler.ts'
import { getLogger } from '../../../utils/log.ts'
import type { EntryGate } from '../../../policy/types.ts'
import { parseFind, type FindExpr } from '../../../rs/find.ts'
import { encodeText, utf8Locale } from '../../../shell/bytes.ts'
import type { CallStack } from '../../../shell/call_stack.ts'
import type { JobConsole } from '../../../shell/console/index.ts'
import { NOT_FOUND_STATUS } from '../../../shell/constants.ts'
import { Follow, PathSpec, wordText } from '../../../types.ts'
import { normDir } from '../../../utils/path.ts'
import type { FollowOperands, SessionView } from '../../../view/types.ts'
import type { EvaluationContext } from '../../evaluation.ts'
import type { NamespaceReader } from '../../dispatcher/reader.ts'
import { globOptions, resolveGlobs } from '../../expand/globs.ts'
import type { ExecuteFn } from '../../expand/types.ts'
import type { ExecuteNodeDeps } from '../deps.ts'
import type { CommandWorker, HandlerTarget, ResolvedCommand } from './resolved.ts'
import { Files, readerOf } from '../../files.ts'
import type { Argv } from '../../expand/argv.ts'
import type { Runtime } from '../../../runtime/base.ts'
import { picksMachine, runsPrograms } from '../../lookup/lookup.ts'
import { MACHINE_VIEW } from '../../lookup/constants.ts'
import { Consumer, lineFacts, lookup } from '../../lookup/index.ts'
import { MountCommandAmbiguous, MountCommandUnsupported } from '../../mount/errors.ts'
import type { MountEntry } from '../../mount/mount.ts'
import type { Namespace } from '../../mount/namespace/namespace.ts'
import { pathStat } from '../../mount/namespace/probe.ts'
import type { MountRegistry } from '../../mount/registry.ts'
import { makeCheckUnlink, makeStorageKey } from '../../mount/storage.ts'
import type { SessionState } from '../../session/session.ts'
import { asyncContextIsolatesTasks } from '../../../stdlib/contextvars.ts'
import type { Context } from '../../../commands/types.ts'
import { envSnapshot, sessionView, visibleEnv } from '../../session/state.ts'
import { ExecutionNode } from '../../types.ts'
import { followPaths, operandFollow } from '../builtins/links/links.ts'
import {
  fanOutTraversal,
  readsApart,
  requiresFileScopes,
  runWithFanout,
  shouldFanOut,
} from '../fanout.ts'
import { searchesApart } from '../../../commands/builtin/generic/crossmount/search.ts'
import { listsApart, runListings } from '../../../commands/builtin/generic/crossmount/sections.ts'
import { readAlike, sharedReading } from './grammar.ts'
import {
  applyFindActions,
  execWidth,
  openFindFiles,
  runListedFind,
} from '../find_action_dispatch.ts'
import { entryPaths, resolveNewerRefs, resolveSameFiles } from '../find_refs.ts'
import { handleDisown } from '../builtins/disown/disown.ts'
import { handleJobs } from '../builtins/jobs/jobs.ts'
import { handleKill } from '../builtins/kill/kill.ts'
import { handleKillall } from '../builtins/pgrep/killall.ts'
import { handlePgrep, handlePkill } from '../builtins/pgrep/pgrep.ts'
import { handlePidof } from '../builtins/pgrep/pidof.ts'
import { handlePs } from '../builtins/ps/ps.ts'
import { handleFree } from '../builtins/resources/free.ts'
import { handleHostname } from '../builtins/resources/hostname.ts'
import { handleLscpu } from '../builtins/resources/lscpu.ts'
import { handleNproc } from '../builtins/resources/nproc.ts'
import { handleTop } from '../builtins/resources/top.ts'
import { handleUptime } from '../builtins/resources/uptime.ts'
import { handleWait } from '../builtins/wait/wait.ts'
import { handleCli, handleMountCli, walkLeaf, type CLIContext, type LeafCall } from './cli.ts'
import { dispatchStat } from '../../../commands/builtin/utils/paths.ts'
import { loopOptionError, optionError, parseFlags } from './flags.ts'
import { runShellFunction } from './functions.ts'
import {
  CWD_DEFAULT_RAW,
  defaultCwdOperand,
  followedStdin,
  STDIN_FOLLOWERS,
  mergeScopes,
  operandPaths,
  operandsSpanMounts,
  optionLoopExits,
  pathFlagScopes,
  routableScopes,
  routedOperands,
  walkedStdin,
} from './routing.ts'
import { execNode, findStartPoints, nestedShell, runOnMount, type RunOnMountCtx } from './run.ts'
import { type ExecuteNodeFn, type ParsedCommand, type ProgramInput } from './types.ts'
import { PROGRAM_FILE_COMMANDS } from '../../../commands/builtin/constants.ts'
import { ENOENT_REASON } from '../../../context/constants.ts'
import type { RedirectResult } from '../../../context/types.ts'
import { compareCodePoints } from '../../../stdlib/str.ts'
import { abortable, mergeSignals } from '../../../stdlib/asyncio.ts'

const logger = getLogger('mirage.workspace.executor.command.command')

const JOB_HANDLERS = new Map<string, CommandWorker>([
  ['ps', handlePs],
  ['wait', handleWait],
  ['kill', handleKill],
  ['jobs', handleJobs],
  ['disown', handleDisown],
  ['pgrep', handlePgrep],
  ['pkill', handlePkill],
  ['pidof', handlePidof],
  ['killall', handleKillall],
])

const MACHINE_HANDLERS = new Map<string, CommandWorker>([
  ['free', handleFree],
  ['uptime', handleUptime],
  ['top', handleTop],
  ['nproc', handleNproc],
  ['hostname', handleHostname],
  ['lscpu', handleLscpu],
])

export function commandWorker(
  argv: Argv,
  bindings: Readonly<Record<string, Runtime | null | undefined>>,
): CommandWorker | undefined {
  const name = argv.name
  const machine = MACHINE_HANDLERS.get(name)
  if (
    machine !== undefined &&
    (name === 'free' || runsPrograms(bindings)) &&
    !(name === 'nproc' && argv.operands.some((p) => p === '--help' || p === '--version')) &&
    ((name !== 'hostname' && name !== MACHINE_VIEW) ||
      picksMachine(argv.operands.map((p) => (typeof p === 'string' ? p : p.virtual))))
  )
    return machine
  return JOB_HANDLERS.get(name)
}

/**
 * Apply find's actions once, at the command boundary. Every runner below
 * this point (one mount, a fan-out over nested mounts, one native run per
 * cross-mount operand) only selects rows and hands them back as
 * `io.records`; the actions run here over all of them together, so
 * a batched `-exec {} +` is one invocation across every start point, as
 * GNU's is, and a per-match action runs in start-point order. They run as
 * the rows returned are read, and `io` settles as those end
 * (`applyFindActions`).
 */
async function finishFind(
  stdout: ByteSource | null,
  io: IOResult,
  expr: FindExpr,
  runCtx: RunOnMountCtx,
  vfs: Files,
  stdin: ByteSource | null,
  starts: readonly PathSpec[],
): Promise<ByteSource | null> {
  const { registry, context, executeFn, dispatch, sink, processes } = runCtx
  const signal = mergeSignals(runCtx.signal, context.frame.abortSignal)
  const session = context.session
  return applyFindActions(stdout, io, expr, registry, session.cwd, {
    ...(executeFn !== undefined ? { executeFn } : {}),
    session,
    vfs,
    statPath: (path) => pathStat(dispatch, path),
    dispatch,
    identity: identityFrom(sessionView(session, context.frame.diagnostics)),
    stdin,
    starts,
    ...(signal !== undefined ? { signal } : {}),
    ...(sink !== undefined ? { sink } : {}),
    ...(processes !== undefined ? { processes } : {}),
  })
}

/**
 * Each path operand with what the cross-mount decision reads of it: the
 * mount that owns it, the reducer of what `cmdName` resolves to there, and
 * whether a mount sits below it. Mirrors Python's `_operand_mounts`.
 */
function operandMounts(
  registry: MountRegistry,
  cmdName: string,
  scopes: readonly PathSpec[],
): OperandMount[] {
  return scopes.map((scope) => {
    const mount = registry.tryMountFor(scope.virtual)
    return {
      path: scope,
      mount: mount?.prefix ?? null,
      aggregate: mount?.resolveCommand(cmdName)?.aggregate ?? null,
      nests: registry.descendantMounts(scope.virtual).length > 0,
    }
  })
}

/** The command's words as the line spelled them, an operand as typed.
 * Mirrors Python's spelled_words. */
function spelledWords(parts: readonly (string | PathSpec)[]): string[] {
  return parts.map(wordText)
}

/**
 * Fetch the managed names the tree a mount serves under `name` reads. The
 * line's fill covers installed CLIs only: which mount's tree a head word
 * reaches is known only when the command runs, after any `cd` before it on the
 * line. The names are fetched ahead of the command's admission, as an
 * installed CLI's are, so the gate walks the tree under the values the run
 * reads; an env-filled required option would otherwise stop that walk short
 * of the leaf, and a writing leaf would read as a reader. A name the
 * invocation assigns (`TOKEN=x tok`, `skip`) is the invocation's, so it is
 * never fetched. A failed fetch throws SecretsError. Resolves to whether a
 * value was fetched, which changes how the words read. Mirrors Python's
 * `fill_tree_env`.
 */
export async function fillTreeEnv(
  name: string,
  args: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  skip: ReadonlySet<string> = new Set(),
  signal?: AbortSignal,
): Promise<boolean> {
  if (
    registry.fillEnv === undefined ||
    registry.tools.get(name) !== null ||
    lookup(name, session, registry) !== Consumer.MOUNT
  )
    return false
  const candidates = registry.invocationCandidates(
    name,
    [],
    session.cwd,
    args,
    sessionAccess(session),
  )
  if (candidates.length !== 1) return false
  const tree = candidates[0]?.cliFor(name) ?? null
  if (tree === null) return false
  const verbs = new Set(args.filter((w) => !w.startsWith('-')))
  const supplied = suppliedEnvNames(tree.spec, [...args])
  const names = new Set(
    [...invokedEnvNames(tree.spec, verbs)].filter((n) => !supplied.has(n) && !skip.has(n)),
  )
  // A fill fetches scalars only, so a scalar's text is what it changes.
  const scalar = (n: string): string | null => {
    const value = session.vars.get(n)?.value
    return typeof value === 'string' ? value : null
  }
  const before = new Map([...names].map((n) => [n, scalar(n)]))
  await registry.fillEnv(session, names, signal)
  return [...names].some((n) => scalar(n) !== before.get(n))
}

/**
 * The dispatch a command's own ops go through: every op it issues is made by
 * the command, its admission gate included, so a rule scoped to the command
 * reaches the entries below its operands, and a CLI's own reads and every
 * mount run below (one run, a fan-out or a cross-mount) included. Without task
 * isolation the async context may hold another command's caller, so there it says
 * whose descriptors the command has, and where it writes (`sink`). Mirrors
 * Python's made_by_command.
 */
export function madeByCommand(
  dispatch: CallerDispatchFn,
  admission: EntryGate | null,
  session: SessionState,
  sink: JobConsole | null,
): CallerDispatchFn {
  return (op, path, args, kwargs, report, caller) => {
    const made = caller ?? { ...currentCaller(), ruleGate: admission }
    const own = asyncContextIsolatesTasks ? made : { ...made, session, enclosing: sink }
    return dispatch(op, path, args, kwargs, report, own)
  }
}

/** The result of a line that ended before anything ran. Mirrors Python's `_failed`. */
function failed(command: string, exitCode: number, stderr: Uint8Array): RedirectResult {
  return [
    null,
    new IOResult({ exitCode, stderr }),
    new ExecutionNode({ command, exitCode, stderr }),
  ]
}

/**
 * Parse and bind a find line's expression. Resolves to the bound expression,
 * or to the result that ends the line: one find refuses, a -newer reference
 * it cannot stat, a -files0-from run, or a file -fprint cannot create.
 * Mirrors Python's `_bound_find`.
 */
async function boundFind(
  cmdStr: string,
  parts: readonly (string | PathSpec)[],
  context: EvaluationContext,
  registry: MountRegistry,
  dispatch: CallerDispatchFn,
  namespace: Namespace | undefined,
  executeFn: ExecuteFn | undefined,
  view: SessionView,
  stdin: ByteSource | null,
  sink?: JobConsole,
): Promise<FindExpr | RedirectResult> {
  const session = context.session
  let findExpr: FindExpr
  try {
    const utf8 = utf8Locale(envSnapshot(session))
    const parsedFind = parseFind(spelledWords(parts.slice(1)), utf8, execWidth(session))
    // Every -newer and -samefile reference is statted through the
    // dispatcher here, once, before the expression is bound; a date GNU
    // refuses stops the stats at the references typed before it, and a
    // batched -exec too wide for the line stops the reading of the words
    // there.
    const badDate = parsedFind.dateRefusal()
    let refs = badDate === null ? parsedFind.newer : parsedFind.newer.slice(0, badDate[0])
    let newerTimes: number[] = []
    const followsRefs = lineFacts('find', parts, session.cwd).follows !== Follow.NONE
    // A -samefile reference is read where it was typed among the -newer
    // ones, so the first of either that is missing is the one named: the
    // -newer references typed before it are statted first.
    const same = badDate === null ? parsedFind.samefile : parsedFind.samefile.slice(0, badDate[1])
    let sameFiles: string[] = []
    let missed: [number, Uint8Array] | null = null
    if (same.length > 0) {
      ;[sameFiles, missed] = await resolveSameFiles(
        same.map(([ref]) => ref),
        registry,
        session.cwd,
        (path) => pathStat(dispatch, path),
        namespace ?? null,
        followsRefs,
        utf8,
      )
    }
    if (missed !== null) refs = refs.slice(0, same[missed[0]]?.[1] ?? 0)
    if (refs.length > 0) {
      let refErr: Uint8Array | null
      ;[newerTimes, refErr] = await resolveNewerRefs(
        refs,
        registry,
        session.cwd,
        (path) => pathStat(dispatch, path),
        namespace ?? null,
        followsRefs,
        utf8,
      )
      if (refErr !== null) {
        return failed(cmdStr, 1, refErr)
      }
    }
    if (missed !== null) return failed(cmdStr, 1, missed[1])
    if (badDate !== null) throw badDate[2]
    const tooWide = parsedFind.refusal()
    if (tooWide !== null) throw tooWide
    // Only -L, the last of the leading options, or -follow has the walk
    // follow the links it meets; any other reads a link's own name.
    const leading = spelledWords(parts.slice(1))
      .slice(0, parsedFind.start)
      .filter((word) => word === '-P' || word === '-H' || word === '-L')
    const links = namespace === undefined ? null : namespace.sessionLinks()
    const real =
      links === null ? null : entryPaths(links, parsedFind.follow || leading.at(-1) === '-L')
    const starts = parts.slice(1).flatMap((p) => (typeof p === 'string' ? [] : [p.virtual]))
    findExpr = parsedFind.bind(
      newerTimes,
      undefined,
      envSnapshot(session),
      findIds(identityFrom(view)),
      registry.tryMountFor(starts[0] ?? session.cwd)?.vfs.name ?? null,
      sameFiles,
      real,
    )
  } catch (err) {
    if (err instanceof UsageError) {
      const errBytes = encodeText(`${err.message}\n`)
      return failed(cmdStr, err.exitCode, errBytes)
    }
    throw err
  }
  const environ = envSnapshot(session)
  const refused = execdirRefusal(findExpr, environ, utf8Locale(environ))
  if (refused !== null) return failed(cmdStr, 1, encodeText(refused))
  if (findExpr.files0From !== null && findExpr.files0From !== undefined) {
    const listed = await runListedFind(
      findExpr,
      spelledWords(parts.slice(1)),
      session.cwd,
      dispatch,
      executeFn ?? null,
      session.sessionId,
      stdin,
      sink,
    )
    return [listed.stdout, listed, await execNode(cmdStr, listed)]
  }
  // The reference opens every file -fprint names while it parses, so one it cannot
  // create ends the line before any walk.
  const unopened = await openFindFiles(findExpr, session.cwd, dispatch)
  if (unopened !== null) {
    return failed(cmdStr, 1, unopened)
  }
  return findExpr
}

/**
 * One operand as the line's glob rules expand it: a glob into its matches, an
 * unmatched one into itself, like bash. Mirrors Python's `_expand_operand`.
 */
async function expandOperand(
  registry: MountRegistry,
  namespace: Namespace | undefined,
  session: SessionState,
  path: PathSpec,
): Promise<PathSpec[]> {
  const expanded = await resolveGlobs(
    [path],
    registry,
    false,
    namespace === undefined ? null : namespace.sessionLinks(session),
    globOptions(session),
  )
  return expanded.filter((p): p is PathSpec => typeof p !== 'string')
}

/**
 * The result of a command that failed before it ran: its own to report, as a
 * failure met on an operand is. What mountVoice passes goes on to the line.
 * Mirrors Python's `_failed_before_run`.
 */
function failedBeforeRun(
  cmdName: string,
  cmdStr: string,
  paths: readonly PathSpec[],
  err: unknown,
): RedirectResult {
  const voice = mountVoice(cmdName, paths)
  if (voice.passes(err)) throw err
  const [, stderr, exitCode] = voice.fail(err)
  return failed(cmdStr, exitCode, stderr)
}

/**
 * The result of a command whose mount is not ready. One named in
 * `FAILURE_EXIT` reports it; another's goes on to the line. Mirrors Python's
 * `_failed_to_mount`.
 */
function failedToMount(
  cmdName: string,
  cmdStr: string,
  paths: readonly PathSpec[],
  err: unknown,
): RedirectResult {
  if (!Object.hasOwn(FAILURE_EXIT, cmdName)) throw err
  return failedBeforeRun(cmdName, cmdStr, paths, err)
}

// The commands a line runs over mounts that register their own: each reads only
// its operands, and the parts of one add up to what a single run prints.
const COMPOSES_OWN: ReadonlySet<string> = new Set(['cat', 'stat', 'ls', 'grep', 'rg'])
/** Commands whose mount's own version keeps its files where a line is split. */
const RUNS_EACH: ReadonlySet<string> = new Set([...FANOUT_COMMANDS, 'cat', 'grep', 'rg'])

/**
 * Whether a line names a file the session does not see beside one it does, on a
 * mount with its own version of the command. That one takes the files it may be
 * handed, and the line reports the others as missing. Mirrors Python's
 * `_hides_beside`.
 */
function hidesBeside(
  registry: MountRegistry,
  reader: NamespaceReader,
  cmdName: string,
  operands: readonly PathSpec[],
): boolean {
  const hidden = operands.filter((path) => path.walkError === null && !reader.visible(path))
  return (
    hidden.length < operands.length &&
    hidden.some((path) => registry.tryMountFor(path.virtual)?.overrides(cmdName) === true)
  )
}

/**
 * A line over several mounts, one of which has its own command by this name, as
 * the builtin's grammar reads it.
 *
 * The line runs a mount at a time only where every mount reads it alike
 * (`readAlike`), so the words the session was let use as paths are the ones each
 * command opens. Null leaves it to one mount's command or to a refusal; a mount
 * that lacks an option refuses the line in its own words. Mirrors Python's
 * `_composed_reading`.
 */
function composedReading(
  cmdName: string,
  parts: readonly (string | PathSpec)[],
  registry: MountRegistry,
  files: Files,
  session: SessionState,
): ParsedCommand | [Uint8Array, number] | null {
  const shared = sharedReading(cmdName, parts, session.cwd)
  if (shared === null) return null
  const reader = readerOf(files)
  const owners = new Set<MountEntry>()
  let unseen = 0
  for (const path of shared.paths) {
    if (path.walkError !== null || isStdin(path)) continue
    if (!reader.visible(path)) {
      // Not there for the session, so on none of these mounts.
      unseen = 1
      continue
    }
    const prefix = reader.mountOf(path)
    const mount = prefix === null ? null : registry.tryMountForPrefix(prefix, true)
    if (mount !== null) owners.add(mount)
  }
  if (
    owners.size + unseen < 2 &&
    !shouldFanOut(cmdName, shared.paths, parts, session.cwd, registry, files)
  )
    return null
  if (cmdName === 'ls' && shared.paths.length > 1 && !listsApart(shared.flagKwargs)) return null
  if (isSearchCommand(cmdName) && !searchesApart(cmdName, shared.flagKwargs)) return null
  if (
    [...owners].some(
      (mount) =>
        mount.ownGrammar(cmdName) === null && !isBuiltinGrammar(cmdName, mount.specFor(cmdName)),
    )
  )
    return null
  const alike = readAlike(cmdName, parts, shared, owners, session.cwd)
  if (typeof alike !== 'boolean') return alike
  return alike ? shared : null
}

/**
 * Check each operand's mount for a grammar the line cannot run under. A stat
 * that fails decides nothing here: the search meets the same failure and
 * reports it. Where the line is `composed`, the mounts with their own command
 * read it as the builtin's grammar does. Mirrors Python's
 * `_validate_search_grammar`.
 */
async function validateSearchGrammar(
  cmdName: string,
  candidate: ParsedCommand,
  registry: MountRegistry,
  files: Files,
  view: SessionView,
  composed: boolean,
): Promise<void> {
  const reader = readerOf(files)
  for (const path of candidate.paths) {
    if (
      path.walkError !== null ||
      (path.pattern !== null && !path.resolved) ||
      isStdin(path) ||
      !reader.visible(path)
    )
      continue
    const prefix = reader.mountOf(path)
    const owner = prefix === null ? null : registry.tryMountForPrefix(prefix, true)
    if (composed && (owner?.ownGrammar(cmdName) ?? null) !== null) continue
    try {
      await owner?.validateSearchGrammar(cmdName, path, candidate.flagKwargs, {
        vfs: files,
        session: view,
      })
    } catch (err) {
      if (
        err instanceof IncompatibleSearchGrammar ||
        err instanceof UsageError ||
        mountVoice(cmdName, [path]).passes(err)
      )
        throw err
      logger.debug?.(`${cmdName} target metadata unavailable`, err)
    }
  }
}

/** Run a line whose operands span mounts. Mirrors Python's `_run_cross_mount`. */
async function runCrossMount(
  runCtx: RunOnMountCtx,
  cmdName: string,
  cmdStr: string,
  parts: readonly (string | PathSpec)[],
  rawArgv: readonly string[],
  pathScopes: PathSpec[],
  producerScopes: readonly PathSpec[],
  files: Files,
  view: SessionView,
  cmdMount: MountEntry | null,
  prepared: ParsedCommand | null,
  findExpr: FindExpr | null,
  stdin: ByteSource | null,
  builtinSearch: boolean,
): Promise<RedirectResult> {
  const { registry, context, dispatch, namespace, executeFn, signal, follow } = runCtx
  const session = context.session
  // Parse against the shared spec so flags and text operands do not
  // depend on the source mount: raw argv would hand flag tokens ("-c")
  // to the generic as the search pattern. The bound single-mount runner
  // lets the strategy runners execute each operand natively on its
  // owning mount.
  // Registered, not declared: the registry injects --help/--version into
  // every spec, so parsing the declaration here made the same word mean
  // two things by mount count -- `cat --vers=x /ram/a` was
  // `option '--version' doesn't allow an argument` and the two-mount line
  // was `unrecognized option '--vers=x'`.
  const sharedSpec = SPECS[cmdName] ?? cmdMount?.specFor(cmdName) ?? undefined
  const csParsed =
    prepared ??
    parseFlags(
      parts.slice(1),
      sharedSpec !== undefined ? registeredSpec(cmdName, sharedSpec) : null,
      cmdName,
      session.cwd,
    )
  let csFlags = csParsed.flagKwargs
  const csTexts = findExpr !== null ? rawArgv.slice(findExpr.start) : csParsed.texts
  const env = envSnapshot(session)
  const csRefusal = await loopOptionError(
    cmdName,
    csParsed,
    {
      stdin,
      flags: {},
      cwd: PathSpec.fromStrPath(session.cwd),
      env,
      vfs: files,
    } satisfies Context,
    (path) => expandOperand(registry, namespace, session, path),
  )
  if (csRefusal !== null) {
    const [msg, code] = csRefusal
    return failed(cmdStr, code, msg)
  }
  // A path option's value (sort -o, cp -t, csplit -f) routes to its owning
  // mount but is not an input. Parsed operands preserve aliases, order, and
  // repeated path values. find's expression is not the spec's grammar, so
  // its start points are the words classified as paths.
  let csScopes = findExpr !== null ? pathScopes : csParsed.paths
  if (RELAY_COMMANDS.has(cmdName)) {
    // STREAM and FANOUT (and a custom command's reducer) run each operand
    // natively on its mount, which expands the operand's glob. RELAY sees every operand at once (wc's
    // layout, cp's sources), so its glob operands must expand here; an
    // unmatched glob stays the literal word, like bash. One operand at a
    // time, so join's option loop sees each match where its glob was typed.
    const groups: PathSpec[][] = []
    for (const scope of csScopes)
      groups.push(await expandOperand(registry, namespace, session, scope))
    csScopes = groups.flat()
    csFlags = spreadOperands(
      csFlags,
      groups.map((group) => group.map((p) => p.rawPath)),
    )
  }
  const runSingle: RunSingle = (name, ps, ts, fk, opts) =>
    runOnMount(runCtx, name, ps, ts, fk, {
      ...(findExpr !== null ? { find: findExpr } : {}),
      ...opts,
      builtinSearch,
      builtinFlags: COMPOSES_OWN.has(cmdName),
      beforeProgram: csParsed.beforeProgram,
      env,
    })
  // A per-operand native run is single-mount by construction, so a
  // traversal operand holding nested mounts has to fan out inside it,
  // exactly as the same operand would on a line of its own.
  const runOperand = builtinSearch
    ? runSingle
    : runWithFanout(
        runSingle,
        registry,
        session.cwd,
        files,
        view,
        mergeSignals(signal, context.frame.abortSignal),
        dispatch,
        follow,
        findExpr ?? undefined,
        parts,
      )
  // What fails outside every mount's own run (a relay generic outgrowing the
  // workspace's memory) is this command's, in the voice one mount's run gives
  // it, before the output or while it streams.
  const voice = mountVoice(cmdName, pathScopes)
  let csStdout: ByteSource | null
  let csIo: IOResult
  try {
    if (
      cmdName === 'ls' &&
      csScopes.some((path) => readsApart(registry, files, cmdName, path.virtual))
    ) {
      ;[csStdout, csIo] = await runListings(csScopes, csFlags, dispatch, runOperand, files, env)
    } else {
      ;[csStdout, csIo] = await handleCrossMount(
        cmdName,
        csScopes,
        csTexts,
        csFlags,
        dispatch,
        runOperand,
        stdin,
        makeStorageKey(registry),
        files,
        view,
        session.cwd,
        spelledWords(parts.slice(1)),
        aggregateFor(cmdName, operandMounts(registry, cmdName, csScopes)),
        makeCheckUnlink(registry, sessionAccess(session)),
        follow,
        registry.ids,
        mergeSignals(signal, context.frame.abortSignal),
        executeFn === undefined
          ? undefined
          : nestedShell(executeFn, session, mergeSignals(signal, context.frame.abortSignal)),
        builtinSearch
          ? (virtual) => requiresFileScopes(registry, files, cmdName, virtual)
          : undefined,
        runCtx.operandOrigin,
        builtinSearch ? (virtual) => readsApart(registry, files, cmdName, virtual) : undefined,
      )
    }
  } catch (err) {
    if (voice.passes(err)) throw err
    const [printed, stderr, code] = voice.fail(err)
    csStdout = printed
    csIo = new IOResult({ exitCode: code, stderr })
  }
  if (csStdout !== null && !(csStdout instanceof Uint8Array))
    csStdout = framed(csStdout, csIo, voice)
  if (findExpr !== null)
    csStdout = await finishFind(csStdout, csIo, findExpr, runCtx, files, stdin, csScopes)
  // The native sub-runs carry their own mount's scope; the cross-mount
  // command as a whole is bounded by the strictest cap across the
  // operand mounts, regardless of which sub-run merged last.
  const mounts: MountEntry[] = []
  for (const s of producerScopes) {
    // a scope outside any mount contributes nothing here
    const m = registry.tryMountFor(s.virtual)
    if (m !== null) mounts.push(m)
  }
  csIo.producer = {
    command: cmdName,
    prefixes: mounts.map((m) => m.prefix),
    declared: null,
  }
  return [csStdout, csIo, await execNode(cmdStr, csIo, pathScopes)]
}

/** Run a line on the one mount it resolved to. Mirrors Python's `_run_single_mount`. */
async function runSingleMount(
  runCtx: RunOnMountCtx,
  cmdName: string,
  cmdStr: string,
  parts: readonly (string | PathSpec)[],
  rawArgv: readonly string[],
  mount: MountEntry,
  files: Files,
  view: SessionView,
  routingScopes: readonly PathSpec[],
  overridesBuiltinGrammar: boolean,
  prepared: ParsedCommand | null,
  findExpr: FindExpr | null,
  stdin: ByteSource | null,
): Promise<RedirectResult> {
  const { registry, context, dispatch, namespace, signal, follow } = runCtx
  const session = context.session
  const parsedLine =
    prepared ?? parseFlags(parts.slice(1), mount.specFor(cmdName), cmdName, session.cwd)
  const { paths: parsedPaths, texts: textsRaw, flagKwargs } = parsedLine
  const refusal = await loopOptionError(
    cmdName,
    parsedLine,
    {
      stdin,
      flags: {},
      cwd: PathSpec.fromStrPath(session.cwd),
      env: envSnapshot(session),
      vfs: files,
    } satisfies Context,
    (path) => expandOperand(registry, namespace, session, path),
  )
  if (refusal !== null) {
    const [msg, code] = refusal
    return failed(cmdStr, code, msg)
  }
  if (overridesBuiltinGrammar && COMPOSES_OWN.has(cmdName)) {
    // A joint command cannot split off a hidden operand or pass its
    // private options to the builtin. Refuse before calling the mount.
    const reader = readerOf(files)
    let hidden = parsedPaths.filter((path) => !isStdin(path) && !reader.visible(path))
    if (hidden.length > 0 && isSearchCommand(cmdName)) {
      // A private search may take a path where grep takes a pattern.
      // Only words both grammars read as search targets are files here.
      const targets = new Set(operandPaths(cmdName, parts.slice(1), session.cwd))
      hidden = hidden.filter((path) => targets.has(path))
    }
    if (hidden.length > 0) {
      const missing = hidden.map((path) => fsErrorLine(cmdName, path, enoent(path))).join('')
      return failed(cmdStr, cmdName === 'ls' ? 2 : failureExitCode(cmdName), encodeText(missing))
    }
  }
  const texts = findExpr !== null ? rawArgv.slice(findExpr.start) : textsRaw
  // The start points are the path words before the expression; the
  // spec's rest slot would otherwise read an -exec word as one.
  const paths =
    findExpr !== null
      ? findStartPoints(parts.slice(1), findExpr.start, mount.specFor(cmdName), session.cwd)
      : parsedPaths
  const argv = spelledWords(parts.slice(1))
  const fanOut =
    !overridesBuiltinGrammar && shouldFanOut(cmdName, paths, parts, session.cwd, registry, files)
  let stdout: ByteSource | null
  let io: IOResult
  if (fanOut) {
    const builtinSearch = isSearchCommand(cmdName) && parsedLine.builtin
    ;[stdout, io] = await fanOutTraversal(
      cmdName,
      paths,
      texts,
      flagKwargs,
      registry,
      mount,
      session.cwd,
      stdin,
      files,
      view,
      mergeSignals(signal, context.frame.abortSignal),
      dispatch,
      (name, ps, ts, fk, opts) =>
        runOnMount(runCtx, name, ps, ts, fk, {
          ...(findExpr !== null ? { find: findExpr } : {}),
          ...opts,
          argv,
          builtinSearch,
          builtinFlags: parsedLine.builtin && COMPOSES_OWN.has(cmdName),
          beforeProgram: parsedLine.beforeProgram,
        }),
      follow,
      findExpr ?? undefined,
      runCtx.operandOrigin,
    )
  } else {
    ;[stdout, io] = await runOnMount(runCtx, cmdName, paths, texts, flagKwargs, {
      stdin,
      mount,
      resolveHint: routingScopes[0] ?? null,
      argv,
      builtinFlags: parsedLine.builtin && COMPOSES_OWN.has(cmdName),
      beforeProgram: parsedLine.beforeProgram,
      ...(findExpr !== null ? { find: findExpr } : {}),
    })
  }
  if (findExpr !== null)
    stdout = await finishFind(stdout, io, findExpr, runCtx, files, stdin, paths)
  return [stdout, io, await execNode(cmdStr, io, fanOut ? [] : paths)]
}

/**
 * Answer `--help` or `--version`, unless a scanned option's value refuses the
 * line first; a BZIP2_FAMILY program prints it on standard error.
 * Mirrors Python's _standard_answer.
 */
async function standardAnswer(
  cmdName: string,
  cmdStr: string,
  cmdSpec: CommandSpec | null,
  standardOut: Uint8Array,
  parts: readonly (string | PathSpec)[],
  session: SessionState,
): Promise<RedirectResult> {
  const builtinSpec = SPECS[cmdName]
  if (
    STANDARD_AFTER_SCAN.has(cmdName) &&
    isBuiltinGrammar(cmdName, cmdSpec) &&
    builtinSpec !== undefined
  ) {
    const refused = valueRefusal(
      cmdName,
      parseFlags(parts.slice(1), registeredSpec(cmdName, builtinSpec), cmdName, session.cwd)
        .flagKwargs,
    )
    if (refused !== null) {
      return [
        null,
        refused,
        new ExecutionNode({
          command: cmdStr,
          exitCode: refused.exitCode,
          stderr: await materialize(refused.stderr),
        }),
      ]
    }
  }
  if (BZIP2_FAMILY.has(cmdName) && isBuiltinGrammar(cmdName, cmdSpec)) {
    return [
      null,
      new IOResult({ stderr: standardOut }),
      new ExecutionNode({ command: cmdStr, exitCode: 0, stderr: standardOut }),
    ]
  }
  return [standardOut, new IOResult(), new ExecutionNode({ command: cmdStr, exitCode: 0 })]
}

/**
 * The paths that route a line, and the path-valued flags among them.
 *
 * Path-valued flags (e.g. shuf --output=/dst/out) own a mount just like
 * positional operands, so they join routing and mount validation instead of
 * being dropped whenever a positional path is also present. The empty name
 * joins onto the working directory in `virtual` but names no path there, so
 * it routes nowhere: the line runs where its other operands (or the cwd) put
 * it, and that run's op guards refuse it. A line is not cross-mount because
 * one of its words is empty. A prepared program line already holds its
 * positional operands. Mirrors Python's routing_scopes.
 */
function routedScopes(
  cmdName: string,
  cmdMount: MountEntry | null,
  rawArgv: string[],
  parts: readonly (string | PathSpec)[],
  pathScopes: PathSpec[],
  prepared: ParsedCommand | null,
  session: SessionState,
): [PathSpec[], PathSpec[]] {
  if (optionLoopExits(cmdName, cmdMount?.specFor(cmdName) ?? null, rawArgv, session.cwd)) {
    return [[], []]
  }
  const routed = routableScopes(
    cmdName,
    prepared !== null
      ? pathScopes
      : routedOperands(cmdName, rawArgv, session.cwd, parts.slice(1), pathScopes),
  )
  const target = prepared?.flagKwargs.target_directory
  const flagScopes =
    prepared !== null && (cmdName === 'cp' || cmdName === 'mv')
      ? target instanceof PathSpec
        ? [target]
        : []
      : pathFlagScopes(cmdName, rawArgv, session.cwd)
  return [mergeScopes(routed, flagScopes).filter((s) => s.walkError !== 'ENOENT'), flagScopes]
}

/**
 * Refuse a line whose paths span mounts its command cannot. A command with
 * a grammar override runs on its predicted mount. Every path its spec
 * declares, including an option's target, must belong to that mount.
 */
function spanning(
  cmdName: string,
  cmdStr: string,
  registry: MountRegistry,
  routingScopes: PathSpec[],
  privateGrammarMount: MountEntry | null,
  ownSpec: CommandSpec | null,
  parts: readonly (string | PathSpec)[],
  session: SessionState,
  reader: NamespaceReader | null,
): RedirectResult | null {
  let spanScopes = routingScopes
  const mountPrefixes = new Set<string>()
  if (privateGrammarMount !== null) {
    const own = parseFlags(parts.slice(1), ownSpec, cmdName, session.cwd)
    spanScopes = [
      ...own.paths,
      ...Object.values(own.flagKwargs)
        .flatMap((value) => (Array.isArray(value) ? value : [value]))
        .filter(
          (item): item is PathSpec =>
            item instanceof PathSpec && item.virtual !== STDIN_OPERAND.virtual,
        ),
    ]
    if (reader === null || reader.isMount(privateGrammarMount.prefix)) {
      mountPrefixes.add(privateGrammarMount.prefix)
    }
  }
  for (const s of spanScopes) {
    if (reader !== null) {
      const owner = reader.visible(s) ? reader.mountOf(s) : null
      if (owner !== null) mountPrefixes.add(normDir(owner))
    } else {
      const m = registry.shownMountFor(s.virtual, sessionAccess(session))
      if (m !== null) mountPrefixes.add(m.prefix)
    }
  }
  if (mountPrefixes.size <= 1) return null
  const prefixesStr = [...mountPrefixes].sort(compareCodePoints).join(', ')
  const err = encodeText(
    `${cmdName}: paths span multiple mounts (${prefixesStr}), cross-mount not supported\n`,
  )
  const exitCode = failureExitCode(cmdName)
  return [
    null,
    new IOResult({ exitCode, stderr: err }),
    new ExecutionNode({ command: cmdStr, exitCode }),
  ]
}

export async function handleCommand(
  deps: ExecuteNodeDeps,
  executeNode: ExecuteNodeFn,
  command: ResolvedCommand<HandlerTarget>,
  context: EvaluationContext,
  stdin: ByteSource | null = null,
  callStack: CallStack | null = null,
  admission: EntryGate | null = getAdmission(),
): Promise<RedirectResult> {
  const session = context.session
  const { registry, jobTable, namespace, executeFn, signal, sink } = deps
  const { argv, target } = command
  let parts = argv.words
  if (parts.length === 0) {
    return [null, new IOResult(), new ExecutionNode({ command: '', exitCode: 0 })]
  }

  const view = sessionView(session, context.frame.diagnostics)
  const head = argv.name
  let cmdName = head
  const cmdStr = parts.map((p) => (typeof p === 'string' ? p : p.virtual)).join(' ')
  if (target.kind === 'unknown') {
    const shown = session.vars.shell.shown(cmdName)
    const [lead, reason] = missingProgram(shown)
    // With PATH empty or unset bash looks the name up where it is, as the
    // file it would be there, and finds no such file.
    const why =
      currentCaller().execFailure === null && (visibleEnv(session).PATH ?? '') === ''
        ? ENOENT_REASON
        : reason
    return failed(cmdStr, NOT_FOUND_STATUS, encodeText(`${lead}: ${why}\n`))
  }
  if (target.kind === 'worker') {
    const words = parts.map(wordText)
    return target.handler(
      jobTable,
      words,
      session,
      view,
      mergeSignals(signal, context.frame.abortSignal),
      sink,
    )
  }
  if (target.kind === 'function') {
    return runShellFunction(
      deps,
      executeNode,
      cmdName,
      target,
      argv.operands,
      context,
      stdin,
      callStack,
    )
  }

  const dispatch = madeByCommand(deps.dispatch, admission, session, sink ?? null)
  // The command's own files keep no op log: the dispatcher accounts for the line.
  const commandFiles = (follow: FollowOperands | null): Files =>
    new Files(
      dispatch,
      namespace.readers(() => session.visibility),
      null,
      { follow, logOps: false },
    )
  const cliContext = (vfs: Files): CLIContext => {
    const cliSignal = mergeSignals(signal, context.frame.abortSignal)
    return {
      shell: nestedShell(executeFn, session, cliSignal),
      ...(cliSignal !== undefined ? { signal: cliSignal } : {}),
      ids: registry.ids,
      vfs,
      session: view,
      ...(registry.sessionProcesses === undefined
        ? {}
        : { processes: registry.sessionProcesses(session) }),
    }
  }

  // Installed CLIs: dispatch by name, never by operand path. Sits
  // below functions (a user can wrap an installed CLI, bash-style)
  // and above every mount branch (a CLI consults no mount).
  // A CLI that works on files rather than an API (`git`) reaches them
  // through `ctx.vfs`, the session's files made by the command; the
  // rest never look.
  if (target.kind === 'cli') {
    const cliInstall = target.install
    // A leaf that waits on its service keeps running; the caller's abort
    // releases the invocation, as it does for `wait`.
    return abortable(
      handleCli(
        cliInstall,
        parts,
        session,
        stdin,
        {
          ...cliContext(commandFiles(null)),
          entries: registry.runtimeEntries,
          settle: (runtime) => registry.settle(runtime),
        },
        reachesService(cliInstall.cli) ? () => registry.dropCaches(cliInstall.client) : null,
      ),
      mergeSignals(signal, context.frame.abortSignal),
    )
  }

  // A wrapper execs the program it names, past every function and CLI; the
  // session's command trees judge the name it typed.
  if (target.wrapper !== null) {
    const [runs, option] = target.wrapper
    cmdName = runs
    parts = [runs, option, ...parts.slice(1)]
  }
  parts = followedStdin(
    await walkedStdin(parts, stdin, dispatchStat(dispatch), (path) =>
      namespace.sessionLinks(session).follow(path),
    ),
    stdin,
    STDIN_FOLLOWERS.has(cmdName) ? lineFacts(cmdName, parts, session.cwd).follows : Follow.NONE,
  )

  const follow = operandFollow(
    namespace.sessionLinks(session),
    dispatch,
    cmdName,
    parts,
    session.cwd,
  )
  const files = commandFiles(follow)
  const runCtx: RunOnMountCtx = {
    admission,
    ...(signal !== undefined ? { signal } : {}),
    follow,
    ...(command.operandOrigin === undefined ? {} : { operandOrigin: command.operandOrigin }),
    registry,
    context,
    dispatch,
    namespace,
    executeFn,
    ...(sink !== undefined ? { sink } : {}),
    processes: jobTable.processes,
  }

  const runTree = async (
    mount: MountEntry,
    cli: CLI,
    prepared?: LeafCall,
  ): Promise<RedirectResult> => {
    try {
      await mount.ensureReady()
    } catch (err) {
      return failedToMount(cmdName, cmdStr, [], err)
    }
    return handleMountCli(
      mount,
      cli,
      parts,
      session,
      stdin,
      cliContext(files),
      (path) => registry.tryMountFor(path),
      follow,
      prepared,
    )
  }

  // A command tree a mount serves runs by name on that mount, like an
  // installed CLI: its walk, not a spec parse, reads the words, so it sits
  // ahead of the help, cross-mount and flag-parsing branches below, and of
  // the operand a bare ls, du, tree, find or grep implies.
  let treeMount = registry.invocationMount(
    cmdName,
    [],
    session.cwd,
    spelledWords(parts).slice(1),
    sessionAccess(session),
  )
  const tree = treeMount?.cliFor(cmdName) ?? null
  if (treeMount !== null && tree !== null) {
    const discovered = treeMount
    const walked = await walkLeaf(cmdName, tree, parts, session, files)
    if (Array.isArray(walked) && walked[1].exitCode === 0) return walked
    try {
      treeMount = registry.executionMount(
        cmdName,
        [],
        session.cwd,
        spelledWords(parts).slice(1),
        sessionAccess(session),
      )
    } catch (err) {
      if (!(err instanceof MountCommandAmbiguous)) throw err
      const stderr = encodeText(`${err.message}\n`)
      return failed(cmdStr, 1, stderr)
    }
    if (Array.isArray(walked)) return walked
    const selectedTree = treeMount?.cliFor(cmdName) ?? null
    if (treeMount !== null && selectedTree !== null) {
      return runTree(treeMount, selectedTree, treeMount === discovered ? walked : undefined)
    }
  }

  // A mount may register its own command under a builtin's name. The steps
  // below that read the line with the builtin's grammar then skip a line
  // whose operands (or cwd) pick such a mount, as resolveMount picks it, and
  // the line routes by those operands alone. Only a word classified as a path
  // in a path operand slot picks one: not a file an option reads (`grep -f`),
  // a pattern, or a word the cwd's spec left as text.
  const searchGrammar = argv.searchGrammar
  const reader = readerOf(files)
  const searchReader = searchGrammar === null ? null : reader
  const operands = operandPaths(cmdName, parts.slice(1), session.cwd).filter(
    (path) => path.walkError !== 'ENOENT' && (searchReader === null || searchReader.visible(path)),
  )
  // Admission fixes the grammar, but the followed operands choose where
  // a builtin search runs.
  let mixedSearch =
    searchGrammar?.kind === 'mixed-search' ||
    (searchGrammar?.kind === 'local-search' &&
      searchReader !== null &&
      isBuiltinGrammar(cmdName, searchGrammar.spec) &&
      operandsSpanMounts(routableScopes(cmdName, operands), searchReader))
  // These ask every owner for its grammar, so a path the session does not see
  // picks no mount for the others.
  const seen = ['cat', 'ls', 'stat'].includes(cmdName)
    ? operands.filter((path) => reader.visible(path))
    : operands
  const ownMount =
    searchGrammar?.kind === 'local-search'
      ? searchGrammar.mount
      : registry.invocationMount(
          cmdName,
          seen.length > 0 ? seen : operands,
          session.cwd,
          spelledWords(parts).slice(1),
          sessionAccess(session),
        )
  const ownSpec = searchGrammar === null ? (ownMount?.specFor(cmdName) ?? null) : searchGrammar.spec
  let overridesBuiltinGrammar =
    SPECS[cmdName] !== undefined && ownSpec !== null && !isBuiltinGrammar(cmdName, ownSpec)
  let composed: ParsedCommand | null = null
  let hiddenOperand = false
  let implied = parts
  if (cmdName in CWD_DEFAULT_RAW) {
    const operand = defaultCwdOperand(parts, cmdName, registry, session.cwd, stdin)
    if (operand !== null) {
      // Where GNU's implied `.` sits: after the pattern for grep/rg
      // (the first positional is the pattern), right after the command
      // name for find/tree/du/ls (find's expression tokens must stay
      // behind the path).
      implied = isSearchCommand(cmdName) ? [...parts, operand] : [head, operand, ...parts.slice(1)]
    }
  }
  if (
    COMPOSES_OWN.has(cmdName) &&
    implied
      .slice(1)
      .some(
        (word) => word instanceof PathSpec && readsApart(registry, files, cmdName, word.virtual),
      )
  ) {
    const reading = composedReading(cmdName, implied, registry, files, session)
    if (Array.isArray(reading)) return failed(cmdStr, reading[1], reading[0])
    composed = reading
    overridesBuiltinGrammar &&= composed === null
    // Dispatch a hidden operand separately even when all operands
    // belong to one mount. Its handler must only see visible paths.
    hiddenOperand =
      composed?.paths.some(
        (path) => path.walkError === null && !isStdin(path) && !reader.visible(path),
      ) ?? false
  } else if (!overridesBuiltinGrammar && RUNS_EACH.has(cmdName)) {
    const named = operandPaths(cmdName, parts.slice(1), session.cwd)
    hiddenOperand = hidesBeside(registry, reader, cmdName, routableScopes(cmdName, named))
  }
  mixedSearch ||= hiddenOperand && isSearchCommand(cmdName)
  if (!overridesBuiltinGrammar) parts = implied

  const pathScopes: PathSpec[] = []
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i]
    if (p instanceof PathSpec) pathScopes.push(p)
  }
  const rawArgv = parts.slice(1).map((p) => (typeof p === 'string' ? p : p.virtual))

  // --help and --version answer from the package, never from a backend, so
  // they are served before mount permission checks and cross-mount routing:
  // otherwise `rm --version /ro/x` hits the read-only refusal,
  // `cat --version /ram/a /disk/b` parses against the shared spec, which
  // carries no injected --version, and fails as an unknown option, and
  // `mv --help /ram/a /disk/b` reaches the cross-mount relay, which bypasses
  // the registered wrapper that answers help and MOVED THE FILE instead of
  // printing the page.
  const cmdMount = ownMount ?? registry.mountForCommand(cmdName)
  const cmdSpec = searchGrammar === null ? (cmdMount?.specFor(cmdName) ?? null) : searchGrammar.spec
  const standardOut = standardRequest(cmdName, cmdSpec, rawArgv)
  if (standardOut !== null) {
    return standardAnswer(cmdName, cmdStr, cmdSpec, standardOut, parts, session)
  }

  // A followed link can retarget a local search. For a file command
  // spanning mounts, check every owner before a native run or relay
  // can consume the first operand under the wrong grammar.
  let grammarTargets: PathSpec[] = []
  if (
    composed === null &&
    searchGrammar?.kind === 'local-search' &&
    searchGrammar.mount !== null &&
    !mixedSearch &&
    !overridesBuiltinGrammar
  ) {
    grammarTargets = operands.filter((path) => !isStdin(path))
  } else if (
    composed === null &&
    (cmdName === 'cat' || cmdName === 'ls' || cmdName === 'stat') &&
    operands.length > 1
  ) {
    const targets = routableScopes(cmdName, operands)
    if (operandsSpanMounts(targets, reader)) grammarTargets = targets
  }
  for (const target of grammarTargets) {
    if (target.walkError !== null) continue
    const prefix = reader.mountOf(target)
    const owner = prefix === null ? null : registry.tryMountForPrefix(prefix, true)
    if (owner === null || (searchGrammar?.kind === 'local-search' && owner === searchGrammar.mount))
      continue
    const spec = owner.specFor(cmdName)
    if (spec !== null && !isBuiltinGrammar(cmdName, spec)) {
      const error = new IncompatibleSearchGrammar(cmdName, target.rawPath || target.virtual)
      return failed(cmdStr, 2, encodeText(`${error.message}\n`))
    }
  }

  let prepared: ParsedCommand | null = composed
  if (!overridesBuiltinGrammar && (cmdName === 'cp' || cmdName === 'mv') && cmdSpec !== null) {
    // An attached -t has no operand for the shell to follow. Resolve
    // the directory before routing so the transfer uses its mount.
    prepared = parseFlags(parts.slice(1), cmdSpec, cmdName, session.cwd)
    pathScopes.splice(0, pathScopes.length, ...prepared.paths)
    const destination = prepared.flagKwargs.target_directory
    if (namespace.nodes.size > 0 && destination instanceof PathSpec) {
      prepared.flagKwargs.target_directory =
        followPaths(namespace.sessionLinks(session), [destination])[0] ?? destination
    }
  }
  if (!overridesBuiltinGrammar && isSearchCommand(cmdName) && cmdSpec !== null) {
    const candidate = composed ?? parseFlags(parts.slice(1), cmdSpec, cmdName, session.cwd)
    if (
      mixedSearch ||
      shouldFanOut(cmdName, candidate.paths, parts, session.cwd, registry, files)
    ) {
      prepared = candidate
      const refusal = optionError(cmdName, prepared)
      if (refusal !== null) return failed(cmdStr, refusal[1], refusal[0])
      pathScopes.splice(0, pathScopes.length, ...prepared.paths)
      const invalid = valueRefusal(cmdName, prepared.flagKwargs)
      if (invalid !== null) return [null, invalid, await execNode(cmdStr, invalid)]
      try {
        if (cmdName === 'rg') {
          const spec = composed === null ? cmdSpec : specOf(cmdName)
          const listing = rgTypeListing(rgFlags(new FlagView(prepared.flagKwargs, spec)))
          if (listing !== null) return [listing[0], listing[1], await execNode(cmdStr, listing[1])]
        }
        await validateSearchGrammar(cmdName, prepared, registry, files, view, composed !== null)
      } catch (err) {
        if (err instanceof IncompatibleSearchGrammar)
          return failed(cmdStr, 2, encodeText(`${err.message}\n`))
        if (err instanceof UsageError)
          return failed(cmdStr, err.exitCode, encodeText(`${err.message}\n`))
        throw err
      }
    }
  } else if (overridesBuiltinGrammar && searchGrammar?.kind === 'local-search') {
    prepared = parseFlags(parts.slice(1), searchGrammar.spec, cmdName, session.cwd)
  }
  if (!overridesBuiltinGrammar && PROGRAM_FILE_COMMANDS.has(cmdName)) {
    const programSpec = SPECS[cmdName]
    if (programSpec !== undefined) {
      const candidate =
        prepared ??
        parseFlags(parts.slice(1), registeredSpec(cmdName, programSpec), cmdName, session.cwd)
      if (programFiles(cmdName, candidate.flagKwargs).length > 0) {
        const composedSearch = prepared !== null && isSearchCommand(cmdName)
        prepared = candidate
        const refusal = optionError(cmdName, prepared)
        if (refusal !== null) {
          const [msg, code] = refusal
          return failed(cmdStr, code, msg)
        }
        const original: ProgramInput = { flags: prepared.flagKwargs, stdin: null }
        const captureStdin = (data: Uint8Array): void => {
          original.stdin = data
        }
        let program: Awaited<ReturnType<typeof prepareProgram>>
        try {
          program = await prepareProgram(
            cmdName,
            prepared.texts,
            prepared.flagKwargs,
            stdin,
            dispatch,
            prepared.paths,
            composedSearch ? captureStdin : undefined,
          )
        } catch (err) {
          return failedBeforeRun(cmdName, cmdStr, prepared.paths, err)
        }
        const [texts, flags, remaining, error] = program
        if (error !== null) {
          return [
            null,
            error,
            new ExecutionNode({
              command: cmdStr,
              exitCode: error.exitCode,
              stderr: await materialize(error.stderr),
            }),
          ]
        }
        stdin = remaining
        prepared = { ...prepared, texts, flagKwargs: flags, beforeProgram: original }
        pathScopes.splice(0, pathScopes.length, ...prepared.paths)
      }
    }
  }

  const [routingScopes, flagScopes] = overridesBuiltinGrammar
    ? [operands, []]
    : routedScopes(cmdName, cmdMount, rawArgv, parts, pathScopes, prepared, session)

  let findExpr: FindExpr | null = null
  if (!overridesBuiltinGrammar && cmdName === 'find') {
    const found = await boundFind(
      cmdStr,
      parts,
      context,
      registry,
      dispatch,
      namespace,
      executeFn,
      view,
      stdin,
      sink,
    )
    if (Array.isArray(found)) return found
    findExpr = found
  }

  // Path-valued flags count: `cp -t /other/mount/dir src` spans mounts
  // exactly like a positional destination would.
  if (
    !overridesBuiltinGrammar &&
    (hiddenOperand ||
      mixedSearch ||
      (!isSearchCommand(cmdName) &&
        isCrossMount(cmdName, operandMounts(registry, cmdName, routingScopes), flagScopes)))
  ) {
    return runCrossMount(
      runCtx,
      cmdName,
      cmdStr,
      parts,
      rawArgv,
      pathScopes,
      cmdName === 'cp' || cmdName === 'mv' ? routingScopes : pathScopes,
      files,
      view,
      cmdMount,
      prepared,
      findExpr,
      stdin,
      mixedSearch,
    )
  }

  const spanReader = searchReader
  const visibleRouting =
    spanReader === null
      ? routingScopes
      : routingScopes.filter(
          (path) => spanReader.visible(path) && spanReader.mountOf(path) !== null,
        )
  const spans = spanning(
    cmdName,
    cmdStr,
    registry,
    visibleRouting,
    overridesBuiltinGrammar ? ownMount : null,
    ownSpec,
    parts,
    session,
    spanReader,
  )
  if (spans !== null) return spans

  let mount: MountEntry | null
  try {
    if (
      overridesBuiltinGrammar &&
      searchGrammar?.kind === 'local-search' &&
      searchGrammar.mount !== null
    ) {
      mount = searchGrammar.mount
      await mount.ensureReady()
    } else
      mount = await registry.resolveMount(
        cmdName,
        visibleRouting,
        session.cwd,
        rawArgv,
        sessionAccess(session),
      )
  } catch (err) {
    if (err instanceof MountCommandUnsupported || err instanceof MountCommandAmbiguous) {
      const errBytes = encodeText(`${err.message}\n`)
      return failed(cmdStr, failureExitCode(cmdName), errBytes)
    }
    return failedToMount(cmdName, cmdStr, pathScopes, err)
  }
  if (mount === null) {
    const err = encodeText(`${shellVoice()}${cmdName}: command not found`)
    return [
      null,
      new IOResult({ exitCode: NOT_FOUND_STATUS, stderr: err }),
      new ExecutionNode({ command: cmdStr, exitCode: NOT_FOUND_STATUS }),
    ]
  }
  const selectedTree = mount.cliFor(cmdName)
  if (selectedTree !== null) return runTree(mount, selectedTree)
  return runSingleMount(
    runCtx,
    cmdName,
    cmdStr,
    parts,
    rawArgv,
    mount,
    files,
    view,
    visibleRouting,
    overridesBuiltinGrammar,
    prepared,
    findExpr,
    stdin,
  )
}
