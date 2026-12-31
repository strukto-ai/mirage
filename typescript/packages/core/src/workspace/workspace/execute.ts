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

import { CommandTimeoutError } from '../../errors/types.ts'
import { lineTimeout } from '../../policy/builtin/output_cap.ts'
import { LineEnded, MemoryExhausted, PipeClosed } from '../../io/errors.ts'
import { runWithMemory } from '../../io/memory.ts'
import { runWithEgress } from '../../io/gateway.ts'
import { runWithNetwork } from '../../io/network.ts'
import type { Runtime } from '../../runtime/base.ts'
import type { LineExecutorMixin } from '../../runtime/mixin.ts'
import { EvaluationContext, childContext } from '../evaluation.ts'
import { ParseScope } from '../../shell/parse/scope.ts'

import { LineHandle } from '../../execution/line/handle.ts'
import { newLineId } from '../../execution/context.ts'
import { LINE_STOP_SIGNAL } from '../../execution/constants.ts'
import type { LineTable } from '../../execution/line/table.ts'
import { type Limit, PathSpec, type Producer, underCeiling } from '../../types.ts'
import { literalTree } from '../../shell/literal.ts'
import {
  FD_STDOUT,
  FORK_FAILED,
  FORK_FAILED_STATUS,
  PPID,
  SHELL_IGNORED_SIGNALS,
  SIGPIPE,
  SIGPIPE_STATUS,
  TIMEOUT_STATUS,
} from '../../shell/constants.ts'
import type { ProcessHandle } from '../../execution/process/handle.ts'
import type { ByteSource } from '../../io/types.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { concat } from '../../stdlib/bytes.ts'
import { activeLost, activeRecords, freshRecorder } from '../../observe/context.ts'
import { type Observer, underLineSpan } from '../../observe/observer.ts'
import type { OpLog, Recorder } from '../../observe/record.ts'
import { Channel } from '../../shell/console/types.ts'
import type { JobConsole } from '../../shell/console/job_console.ts'
import { Capture, JobOutput, type Outside, Terminal } from '../../shell/console/index.ts'
import { joined } from '../../shell/console/terminal.ts'
import { asyncContextIsolatesTasks } from '../../stdlib/contextvars.ts'
import {
  currentCaller,
  expireCaller,
  getCurrentSessionFor,
  bindCaller,
  setDecisionSink,
  setCurrentSession,
  getCurrentEvaluation,
  isProgramInvocation,
  setCurrentEvaluation,
  type InnerLine,
  type LineAbortFrame,
  syntaxHead,
  voiceName,
} from '../../context/session_context.ts'
import { STOP_WAIT_SECONDS } from '../../execution/job/constants.ts'
import { type JobTable, JobWaits } from '../../execution/job/index.ts'
import { syntaxRefusal } from '../../shell/parse/index.ts'
import { DiscardSignal, ExitSignal, ReturnSignal } from '../../shell/errors.ts'
import { formatFsError } from '../../errors/render.ts'
import { isFsError } from '../../errors/fs.ts'
import { runCancellable, sleep } from '../../utils/abort.ts'
import { lineStatusWriter, runAsInner, runWithLineAbort } from '../abort.ts'
import { currentRequest } from '../../io/web/request.ts'
import { judgedControl } from '../code_mode/execution.ts'
import type { Dispatcher } from '../dispatcher/index.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import type { RouteDecision } from '../../runtime/types.ts'
import { wholeLineRuntime } from '../../runtime/table.ts'
import { RouteError } from '../../runtime/routing/errors.ts'
import { type Deny, type HandOff, type Pending, resolveLimit } from '../../policy/index.ts'
import type { RouteContext } from '../../policy/types.ts'
import type { PolicyDecision } from '../../types.ts'
import { NodeType as NT, ProcessSubDirection, type TSNodeLike } from '../../shell/types.ts'
import { getProcessSubDirection, getText, inputSubstitutionRedirect } from '../../shell/helpers.ts'
import { isTerminalCommand } from '../../shell/parse/names.ts'
import { LineHistory } from '../history/line.ts'
import {
  fd0Binding,
  outsideOf,
  recordStatus,
  restoreStatus,
  snapshotStatus,
  statementStdin,
  type StatusSnapshot,
} from '../executor/statement.ts'
import type { ExecuteFn } from '../expand/types.ts'
import { runsOnMachine } from '../lookup/lookup.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { withHandOff, withOpts } from '../executor/deps.ts'
import type { ExecuteNodeDeps } from '../executor/deps.ts'
import { admitLine, lineJudgments, mayPrejudge, prejudgeLine } from '../node/prejudge.ts'
import { speak } from '../node/diagnostics.ts'
import { parseRows, refusedRow } from '../node/program.ts'
import { judgeLine, runCommandTree } from '../node/run_tree.ts'
import type { DriftQueue } from '../snapshot/drift.ts'
import type { SessionManager } from '../session/manager.ts'
import { type SessionState } from '../session/session.ts'
import { type StatusWriter, ExecutionNode } from '../types.ts'
import { failureResult, isControlFlowError, lineRefused } from './failure.ts'
import {
  carried,
  ended,
  isUnwinding,
  LoopSignal,
  takeStderr,
  takeStdout,
} from '../executor/control.ts'
import { startShell } from '../executor/background.ts'
import { finishShell, inheritTraps } from '../executor/traps.ts'
import { expandingAliases } from '../executor/builtins/alias/index.ts'
import { ownOutput } from '../executor/builtins/exec/index.ts'
import type { ResolvedSource } from '../../secrets/types.ts'
import {
  AtOnce,
  type CliReads,
  cliReads,
  fillEnv,
  fillNames,
  guestBound,
  isCurrent,
  lineNodes,
  planningSession,
  stillRun,
} from './fill.ts'
import { isPending } from '../../policy/decisions.ts'
import { getLogger } from '../../utils/log.ts'
import { claimantFor, evaluatedFrom } from '../node/occurrence.ts'
import { runWholeLine } from './line.ts'
import type { WorkspaceMeta } from './meta.ts'
import type { Router } from './routing.ts'
import type { Runtimes } from './runtimes.ts'
import { ExecuteResult, type ExecuteOptions } from './types.ts'
import { commandName, forkForCall, seedSessionUser } from './utils.ts'
import { encodeText, utf8Locale } from '../../shell/bytes.ts'
import { runWithSystemClock } from '../../utils/clock.ts'
import { envExhausted, runWithEnvLimit } from '../session/budget.ts'
import { deciding, envIsReadonly, seedParent, seedShell, visibleEnv } from '../session/state.ts'
import { LINE_NAME } from '../../policy/constants.ts'
import { ABORT_JOIN_MS } from '../../utils/constants.ts'
import { lineHeld } from '../node/verdict.ts'
import { unrefusedNodes } from '../node/unrefused.ts'
import type { Judged } from '../node/judgment.ts'
import type { Walked } from '../node/walk.ts'
import {
  atDeadline,
  runWithDeadline,
  hasAborted,
  makeAbortError,
  mergeSignals,
  abortable,
  SignalStop,
  settledWithin,
  stopSignal,
} from '../../stdlib/asyncio.ts'

const logger = getLogger('mirage.workspace.workspace.execute')

/**
 * Everything `executeLine` needs from the workspace, passed explicitly
 * so the executor stays a module function (mirroring the Python
 * `execute_line` in `workspace/execute.py`, which reaches the same
 * parts through the workspace instance).
 */
export interface ExecuteEnv {
  meta: WorkspaceMeta
  drift: DriftQueue
  statFn(path: string): Promise<unknown>
  namespace: Namespace
  sessions: SessionManager
  registry: MountRegistry
  dispatcher: Dispatcher
  observer: Observer
  records: OpLog
  jobTable: JobTable
  lineTable: LineTable
  runtimes: Runtimes
  router: Router
  secretSources(): Promise<Readonly<Record<string, ResolvedSource>>>
  execute(cmd: string, options: ExecuteOptions): Promise<ExecuteResult>
}

/**
 * The record the line's nested evaluations earned, latest kept. Every
 * nested line re-enters execute through `executeFn`, and a substitution
 * keeps only the inner stdout, so that entry point is the one place its record
 * survives. The typed line reports it when its own tree earned none: the
 * rightmost rule IOResult.merge applies, with the inner line standing
 * left of the command that consumed its output. Mirrors Python's
 * `NestedDecision`.
 */
interface NestedDecision {
  latest: PolicyDecision | null
}

/**
 * What bash warns of while it reads a line's heredocs, each in the session's
 * voice: of the rows before the one a refusal belongs to, when lines run
 * before it, since bash reads that row on as a line of its own, which warns
 * of its own heredocs. Mirrors Python's `_heredoc_warnings`.
 *
 * @param ast the line's root node.
 * @param session the session reading it.
 * @param firstLine the line the input's first row is.
 */
function heredocWarnings(ast: TSNodeLike, session: SessionState, firstLine: number): string {
  return ast.warnings?.(`${voiceName(session)}: `, firstLine, refusedRow(ast)) ?? ''
}

/**
 * What a line showed, for its record: what waits on its terminal for it
 * to take, then what it answers with besides. Mirrors Python's `_shown`.
 */
async function shown(io: IOResult, sink: JobConsole | undefined): Promise<IOResult> {
  if (!(sink instanceof Terminal)) return io
  let out: Uint8Array
  let err: Uint8Array = new Uint8Array()
  if (sink.reader !== null) {
    out = sink.stdoutPrefix
    err = sink.stderrPrefix
  } else {
    const [stdout, stderr] = sink.drain()
    sink.putBack(stdout, stderr)
    out = stdout
    err = stderr
  }
  return new IOResult({
    stdout: concat([out, await io.materializeStdout()]),
    stderr: concat([err, await io.materializeStderr()]),
    exitCode: io.exitCode,
  })
}

/**
 * What a substitution wrote, or the failed allocation bash ends the shell with
 * for a value past its limit. Mirrors Python's `_captured`.
 */
function captured(capture: Capture): [Uint8Array, Uint8Array] {
  const [out, err] = capture.take()
  if (capture.over && capture.limit !== null)
    throw envExhausted(capture.limit + 1, capture.limit, err)
  return [out, err]
}

/**
 * A line answered before its tree runs, a syntax error or a policy deny:
 * `$?` takes its status and the typed line still records, as on every
 * path through Python's `finally`.
 */
async function answerLine(
  env: ExecuteEnv,
  command: string,
  options: ExecuteOptions,
  session: SessionState,
  result: ExecuteResult,
  history: LineHistory | null = null,
): Promise<ExecuteResult> {
  recordStatus(session, result.exitCode)
  if (options.record !== false && command.replaceAll('\n', '') !== '') {
    const io = new IOResult({
      exitCode: result.exitCode,
      stderr: result.stderr,
      decision: result.decision,
    })
    await runCancellable(
      history !== null
        ? history.end(io, [])
        : env.observer.logResult(
            await shown(io, options.sink),
            [],
            session.sessionId,
            options.cwd ?? session.cwd,
            options.lineHandle?.id.value,
          ),
      options.signal,
    )
  }
  return result
}

/**
 * Move a buffered result into the sink, so a caller that gave one reads
 * the whole line there.
 *
 * Most of a line streams as it runs, but several paths answer with bytes
 * in hand and never reach the walk that emits: a whole-line runtime
 * returns its own buffer, and the syntax gate, a policy denial and a
 * failed line all return before or around the tree. Draining here rather
 * than at each of those keeps the contract one rule instead of five, and
 * a path added later cannot forget it. Nothing is emitted twice: a line
 * that did stream returns empty, which is the same fact this reads.
 *
 * @param sink console the caller passed as `ExecuteOptions.sink`.
 * @param result the line's result, buffered or already streamed.
 */
async function drainToSink(sink: JobConsole, result: ExecuteResult): Promise<ExecuteResult> {
  if (result.stdout.byteLength === 0 && result.stderr.byteLength === 0) return result
  try {
    if (result.stdout.byteLength > 0) await sink.emit(Channel.STDOUT, result.stdout)
  } finally {
    // One who stopped reading stdout still hears what the line said.
    if (result.stderr.byteLength > 0) await sink.emit(Channel.STDERR, result.stderr)
  }
  return new ExecuteResult(new Uint8Array(), new Uint8Array(), result.exitCode, result.decision)
}

/**
 * The body of `Workspace.shell`; see its docstring for the argument
 * contract. Runs the line, then honors the sink contract for every path
 * `runLine` can answer on.
 */
export async function executeLine(
  env: ExecuteEnv,
  command: string,
  options: ExecuteOptions,
  argv?: readonly string[],
): Promise<ExecuteResult> {
  const frame: LineFrame = {
    session: null,
    statusBefore: null,
    writer: Symbol('line'),
    caller: options.signal,
    judged: false,
    early: null,
  }
  try {
    let result = await runAsInner(runLine(env, command, options, frame, argv), options.signal)
    // The drain is the last await of the line, and a stalled store would
    // hold `shell` open past an abort; it joins under the same grace as
    // the tree.
    const sink = options.sink
    if (sink !== undefined) {
      result = await runCancellable(drainToSink(sink, result), options.signal)
    }
    if (hasAborted(options.signal)) throw makeAbortError(options.signal)
    const span = frame.lineHandle?.spanContext
    if (span !== undefined)
      return new ExecuteResult(result.stdout, result.stderr, result.exitCode, result.decision, span)
    return result
  } catch (error) {
    if (frame.lineHandle !== undefined) env.observer.abortLine(frame.lineHandle.id.value)
    // Once the caller aborted, the line's answer is the abort whichever
    // await it landed on, tree, record, flush or drain, whether that
    // await settled inside the grace or was left behind, and `$?` is
    // what the line found. One place, after the last of them, so no
    // path can forget it.
    if (!hasAborted(options.signal)) throw error
    // Only the typed line puts `$?` back; a nested evaluation's signal
    // may be a bound the statement set (`timeout`), not the caller's.
    if (options.record !== false && frame.session !== null && frame.statusBefore !== null) {
      restoreStatus(frame.session, frame.statusBefore, frame.writer)
    }
    throw makeAbortError(options.signal)
  }
}

/**
 * What `executeLine` needs from the line to answer an abort: the shell
 * it ran on and the status that shell had before it, filled as soon as
 * the line knows them and before anything stamps; and what it needs to answer
 * for a line its `postExecute` policies judge.
 */
interface LineFrame {
  lineHandle?: LineHandle
  session: SessionState | null
  statusBefore: StatusSnapshot | null
  // Minted per call, never on the session, so two lines on one session
  // each keep their own and neither restores over the other.
  writer: StatusWriter
  // What whoever runs the typed line aborts it by, a nested line's too.
  caller: AbortSignal | undefined
  // Its policies judge it: it writes to the terminal its sink is, answers with
  // what they let through, and leaves that in `early` when something besides
  // its tree ended it (`runJudged`).
  judged: boolean
  early: IOResult | null
}

/**
 * A subshell of `source` as it is now, beside its lines: nothing it changes
 * reaches them but what its jobs write. Mirrors Python's _beside.
 */
function beside(env: ExecuteEnv, source: SessionState): SessionState {
  const session = source.fork()
  session.processId = null
  session.jobTable = env.jobTable.child()
  session.jobOutput = new JobOutput(source.tty.jobs, session.terminal)
  return session
}

/**
 * Order of gates: hydrate stores, drain any queued drift check, resolve
 * the session, parse, syntax gate, policy, then the strategies (whole-line
 * runtime or command tree). Failures fold into the line's result via
 * `failureResult`, except the kinds that are the caller's problem (abort,
 * drift), which propagate.
 */
async function runLine(
  env: ExecuteEnv,
  command: string,
  options: ExecuteOptions,
  frame: LineFrame,
  argv?: readonly string[],
): Promise<ExecuteResult> {
  if (options.signal?.aborted === true) {
    throw makeAbortError(options.signal)
  }
  // Loads nothing the shell observes, so a stalled state store loses to
  // the signal at once rather than holding the caller.
  await abortable(preflight(env), options.signal)
  // Evaluator calls carry their exact session, including ephemeral forks.
  // Ambient re-entry is safe only with task-local storage: the browser
  // fallback's newest frame may belong to an unrelated shell call. A
  // substitution's shell ends with it. A host task still bound to one
  // (started in it, run after it) runs as a process a substitution leaves
  // behind does: in a subshell of the session as it is now, beside the
  // session's lines, and nothing it changes reaches them but what its jobs
  // write, which goes on to the session's terminal through a job output of
  // its own, so a statement of its never takes the session's jobs' output.
  const ambient = asyncContextIsolatesTasks ? getCurrentSessionFor(env.sessions) : null
  const inPlace =
    ambient !== null && (options.sessionId === undefined || options.sessionId === ambient.sessionId)
  let targetSession =
    options.session ??
    (inPlace ? ambient : env.sessions.get(options.sessionId ?? env.sessions.defaultId))
  if (options.session === undefined && inPlace && ambient.vars.shell.closed) {
    targetSession = beside(env, env.sessions.get(ambient.sessionId))
  }
  // A policy deciding reads the session and changes nothing, so a line it
  // runs ends with the copy it ran on.
  if (options.session === undefined && deciding()) targetSession = beside(env, targetSession)
  seedSessionUser(targetSession)
  frame.session = targetSession
  // A typed line writes to its session's terminal, and so do the jobs it
  // starts, as they write; the line answers with whatever reached the
  // terminal while it ran, a job's output from before it first.
  let tty = options.tty ?? (options.session === undefined && !inPlace ? targetSession.tty : null)
  // Whole-invocation policies must approve the result before bytes escape, so
  // a line they judge writes to a terminal alone, within what `max_memory` has
  // left: its session's, or one of its own.
  let onto: JobConsole | undefined
  if (await env.registry.policies.wantsFor('postExecute', targetSession.sessionId)) {
    const { sink, ...rest } = options
    options = rest
    frame.judged = true
    if (tty === null) {
      onto = sink
      tty = new Terminal()
    }
  }
  const lineHandle =
    options.lineHandle ??
    new LineHandle(newLineId(env.registry.ids), targetSession.sessionId, command, undefined, () =>
      env.lineTable.clock.now(),
    )
  await lineHandle.start()
  if (options.record !== false) {
    frame.lineHandle = lineHandle
    if (frame.judged && tty !== null && lineHandle.codeControl !== undefined)
      lineHandle.codeControl = judgedControl(lineHandle.codeControl, tty)
  }
  const lineOptions: ExecuteOptions = {
    ...options,
    lineHandle,
    ...(tty !== null ? { sink: tty } : {}),
  }
  // The workspace's lease is taken first, so the line's pid comes after
  // every one the workspace gave out; another daemon holding it refuses the
  // line with WorkspaceHeldError.
  // A line that starts the session's process is one of the workspace's lines
  // (lineTable), recorded until it ends: with its status, as stopped once a
  // cancel or an abort ended it, or with the error that kept Mirage from
  // running it. One the session runs inside another is part of that one.
  const run = async (): Promise<ExecuteResult> => {
    await env.jobTable.claim()
    if (targetSession.processId !== null) {
      frame.caller = currentCaller().lineAbort?.caller
      return runPreparedLine(env, command, targetSession, lineOptions, frame, argv)
    }
    env.lineTable.start(lineHandle)
    let ended: ExecuteResult
    try {
      ended = await clearProgramInvocation()
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        lineHandle.stop(LINE_STOP_SIGNAL)
        lineHandle.end(128 + LINE_STOP_SIGNAL)
      } else {
        lineHandle.end(null, err instanceof Error ? `${err.name}: ${err.message}` : String(err))
      }
      throw err
    }
    lineHandle.end(ended.exitCode)
    return ended
  }
  // The line as a process the session starts for it, its `$$`.
  const clearProgramInvocation = async (): Promise<ExecuteResult> => {
    const abort = new AbortController()
    const combined =
      lineOptions.signal === undefined
        ? abort.signal
        : AbortSignal.any([lineOptions.signal, abort.signal])
    let result: ExecuteResult | undefined
    let process: ProcessHandle
    try {
      process = env.jobTable.processes.start({
        line: lineHandle.id,
        sessionId: targetSession.sessionId,
        limit: targetSession.processes.max,
        command,
        cwd: PathSpec.fromStrPath(lineOptions.cwd ?? targetSession.cwd),
        cancel: () => {
          // One the host stopped ends as its caller's abort does.
          abort.abort(process.revoked ? undefined : new SignalStop(process))
        },
        started: (line) => {
          targetSession.processId = targetSession.shellPid = line.record.id.pid
          if (!envIsReadonly(targetSession, PPID)) seedParent(targetSession, 0)
          seedShell(targetSession)
        },
        ignores: SHELL_IGNORED_SIGNALS,
        pid: targetSession.shellPid,
        run: async () => {
          result = await setCurrentSession(
            targetSession,
            () =>
              runPreparedLine(
                env,
                command,
                targetSession,
                { ...lineOptions, signal: combined },
                frame,
                argv,
              ),
            { owner: env.sessions },
          )
          return result.exitCode
        },
      })
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EAGAIN') throw error
      recordStatus(targetSession, FORK_FAILED_STATUS)
      return new ExecuteResult(new Uint8Array(), encodeText(FORK_FAILED), FORK_FAILED_STATUS)
    }
    // Every line of a session runs under one pid, its `$$`, as one shell runs
    // them all; the session runs one line at a time. A signal that stops the
    // shell (`kill $$`) ends the line with 128 plus it, its jobs left running.
    try {
      const code = await process.reap(lineOptions.signal ?? null)
      if (result !== undefined) return result
      const io = frame.early ?? new IOResult({ exitCode: code })
      recordStatus(targetSession, io.exitCode)
      return await resultOf(io)
    } finally {
      targetSession.processId = null
    }
  }
  if (tty === null) return run()
  let result: ExecuteResult
  try {
    // What reaches a streaming caller goes under the line's grace, as the
    // sink drain does: a stalled reader releases an aborted caller.
    await runCancellable(tty.attach(options.sink ?? null), options.signal)
    result = await run()
    // It answers with what its policies let through and nothing else: what a
    // job wrote since, or before a line that never ran, waits for the next
    // line they judge.
    if (frame.judged) return result
    const answered = result
    await runCancellable(
      tty
        .emit(Channel.STDOUT, answered.stdout)
        .then(() => tty.emit(Channel.STDERR, answered.stderr)),
      options.signal,
    )
  } catch (error) {
    if (frame.early !== null) await handOn(error, frame.early, onto)
    tty.dropLine()
    throw error
  }
  const [stdout, stderr] = tty.take()
  return new ExecuteResult(stdout, stderr, result.exitCode, result.decision)
}

/** A line's result as `shell` answers it. */
async function resultOf(io: IOResult): Promise<ExecuteResult> {
  return new ExecuteResult(
    await io.materializeStdout(),
    await io.materializeStderr(),
    io.exitCode,
    io.decision,
  )
}

/**
 * Pass on what its policies let through of a line `error` ended and goes on
 * past: to where the line writes (`sink`), or with the signal unwinding out of
 * it when it writes nowhere of its own. A line that was stopped has an aborted
 * line's grace for it, since who reads it may have been stopped too. Mirrors
 * Python's `_hand_on`.
 */
async function handOn(error: unknown, left: IOResult, sink: JobConsole | undefined): Promise<void> {
  if (left.decision !== null) currentCaller().refusals?.(left.decision)
  if (sink === undefined) {
    if (isUnwinding(error)) await carried(error, left.stdout, left)
    return
  }
  // The line a substitution's value was for ends too.
  if (error instanceof MemoryExhausted && sink instanceof Capture) return
  const given = drainToSink(sink, await resultOf(left))
  if (isUnwinding(error)) await given
  else {
    const taken = given.catch((failure: unknown) => {
      logger.debug?.("a stopped line's output was not taken", failure)
    })
    await settledWithin(taken, ABORT_JOIN_MS / 1000)
  }
}

/** End a line bash cannot read, as where it was read says. Mirrors Python's `_unreadable_line`. */
async function unreadableLine(
  env: ExecuteEnv,
  command: string,
  options: ExecuteOptions,
  targetSession: SessionState,
  effectiveSession: SessionState,
  io: IOResult,
  history: LineHistory | null,
): Promise<ExecuteResult> {
  const callStack = options.callStack
  if (effectiveSession.errexitHolds) {
    // Where `set -e` acts, bash prints a refusal's first line alone
    // and ends the shell with 2.
    const message = await materialize(io.stderr)
    const first = message.subarray(0, message.indexOf(10) + 1)
    if (callStack !== undefined) throw new ExitSignal(2, first)
    return await answerLine(
      env,
      command,
      options,
      targetSession,
      new ExecuteResult(new Uint8Array(), first, 2),
      history,
    )
  }
  // A substitution bash cannot parse ends the shell, from `eval` and
  // `source` too: 127, or 1 out of a child.
  if (callStack !== undefined && io.exitCode === 127) {
    const ended = new ExitSignal(127, await materialize(io.stderr), null, 1)
    ended.refused = true
    throw ended
  }
  // An array bash cannot read discards its line: `eval` and `source`
  // return 1, and a child shell ends there.
  if (callStack?.subshell === true && io.exitCode === 1)
    throw new DiscardSignal(await materialize(io.stderr))
  return await answerLine(
    env,
    command,
    options,
    targetSession,
    new ExecuteResult(new Uint8Array(), await materialize(io.stderr), io.exitCode),
    history,
  )
}

/**
 * The entry point the executor's internal evals (`$()`, `source`, `eval`,
 * `xargs`) run a line through. Mirrors Python's `recurse`.
 */
function recurse(
  env: ExecuteEnv,
  options: ExecuteOptions,
  context: EvaluationContext,
  effectiveSession: SessionState,
  routingDecision: RouteDecision<Runtime>,
  nested: NestedDecision,
  parser: ParseScope,
  handed: HandOff,
  deps: () => ExecuteNodeDeps,
): ExecuteFn {
  const executeFn: ExecuteFn = async (cmd, opts) => {
    // The executor's internal evals ($(), eval, source, xargs) are
    // never a typed line: they must not record a history entry or open
    // their own recording context, so their ops flow into this line's
    // recorder (GNU: history is appended by the line reader).
    const innerOpts: ExecuteOptions = {
      record: false,
      sessionId: opts.sessionId,
      session: opts.session ?? opts.context?.session ?? effectiveSession,
      evaluation: opts.context ?? context,
    }
    // The walker already merged its signal into this one (`executeNode`),
    // so a `timeout` bound and a background job's own abort both reach it.
    const innerSignal = opts.signal
    if (innerSignal !== undefined) innerOpts.signal = innerSignal
    if (opts.cliCall !== undefined) innerOpts.cliCall = opts.cliCall
    if (opts.lineHandle !== undefined) innerOpts.lineHandle = opts.lineHandle
    // The agent rides with the execution: an approval a nested line
    // raises is the typed line's agent's, not the workspace default's.
    // Nested lines never re-route: the evaluator's inner lines keep
    // the typed line's decision (runtime argument, policy, or bindings),
    // the narrower one `builtin` hands its target, or the one a
    // preCommand route gave the command running them.
    innerOpts.routingDecision = opts.routingDecision ?? routingDecision
    // Under the hand-off the walker bound, standing at the node whose
    // text this is; outside a walk (no hand-off bound) the inner line
    // is a line of its own.
    if (opts.handed !== undefined) {
      innerOpts.handed =
        opts.node === undefined
          ? { claimed: [], parent: opts.handed, origin: null }
          : evaluatedFrom(opts.node, opts.handed, opts.span)
    }
    // `command NAME` re-runs the inner line and must forward the pipe
    // stdin so `... | command cat` filters the upstream output; the same
    // path carries `echo hi | bash -c 'cat'` into the inner line.
    if (opts.stdin !== undefined && opts.stdin !== null) innerOpts.stdin = opts.stdin
    // A line run in place under a sink (eval, source, a nested shell)
    // writes its statements there as they finish.
    if (opts.sink !== undefined) innerOpts.sink = opts.sink
    if (opts.callStack !== undefined) innerOpts.callStack = opts.callStack
    // A nested shell's jobs are its own: its `jobs` and `wait` see
    // only them, and its caller's never see them.
    const jobs = opts.jobTable ?? options.jobTable
    if (jobs !== undefined) innerOpts.jobTable = jobs
    let innerContext = opts.context ?? context
    let session = opts.session ?? innerContext.session
    if (session !== innerContext.session)
      innerContext = new EvaluationContext(session, innerContext.frame.fork(), innerContext)
    innerOpts.evaluation = innerContext
    const errors = opts.substitution === true ? await speak(innerContext) : null
    if (opts.substitution === true && opts.node?.type === NT.COMMAND_SUBSTITUTION) {
      // A background evaluation can outlive the line that created this entry point.
      const substitutionParser = parser.fork()
      try {
        const substitutionTree = substitutionParser.parse(cmd)
        if (inputSubstitutionRedirect(substitutionTree) !== null) {
          // The file was named in the shell expanding the substitution;
          // the read runs on its child's copy.
          if (opts.records !== undefined) {
            innerContext = childContext(innerContext, opts.records)
          }
          // The file is the substitution's value, never what the line
          // shows: the read writes to its capture alone.
          const capture = new Capture(opts.limit, undefined, null, errors)
          const route = (await env.registry.policies.wantsFor('postExecute', session.sessionId))
            ? env.router.context(
                cmd,
                session,
                await lineJudgments(
                  substitutionTree as unknown as TSNodeLike,
                  session,
                  env.registry,
                  env.namespace,
                  innerOpts.handed ?? handed,
                  (source) => substitutionParser.parse(source) as unknown as TSNodeLike,
                ),
              )
            : null
          const written = route === null ? capture : new Terminal()
          const reading = async (): Promise<[IOResult, ExecutionNode]> => {
            const [, ran, ranNode] = await runCommandTree(
              withOpts(
                {
                  ...deps(),
                  parser: substitutionParser,
                  ...(innerSignal !== undefined ? { signal: innerSignal } : {}),
                  ...(opts.lineHandle !== undefined ? { lineHandle: opts.lineHandle } : {}),
                },
                {
                  handed: innerOpts.handed ?? handed,
                  sink: written,
                  ...(jobs === undefined ? {} : { jobTable: jobs }),
                },
              ),
              substitutionTree,
              innerContext,
              opts.stdin ?? null,
              true,
              null,
              opts.read ?? null,
            )
            return [ran, ranNode]
          }
          let io: IOResult
          try {
            if (route === null) [io] = await reading()
            else {
              const judging = runJudged(
                env,
                reading,
                cmd,
                substitutionTree as unknown as TSNodeLike,
                innerContext,
                route,
                written,
                innerOpts.handed ?? handed,
                innerSignal,
                { early: null },
                true,
              )
              io = await runAsInner(judging, innerSignal)
              await drainToSink(capture, await resultOf(io))
            }
          } catch (err) {
            if (!capture.over) throw err
            io = new IOResult({ exitCode: SIGPIPE_STATUS })
          }
          const [out, said] = captured(capture)
          io.stdout = out.byteLength > 0 ? out : null
          io.stderr = said.byteLength > 0 ? said : null
          recordStatus(session, io.exitCode, true)
          if (io.decision !== null) nested.latest = io.decision
          return io
        }
      } finally {
        substitutionParser.release()
      }
    }
    const substitution = opts.substitution === true
    let outside: Outside | null = null
    if (substitution) {
      outside = outsideOf(session, null)
      innerContext = childContext(innerContext, opts.records ?? null)
      innerContext.frame.substitution = true
      innerContext.frame.inherit(opts.stdin ?? null, innerContext.session)
      session = innerContext.session
      // A `>( )` writes where its shell does; what else runs here writes into
      // a pipe or a capture of its own.
      if (
        opts.node === undefined ||
        getProcessSubDirection(opts.node) !== ProcessSubDirection.OUTPUT
      )
        ownOutput(session, [FD_STDOUT])
      // A backtick's body is read as it runs, so a refusal in it names
      // the substitution, as bash's does; a `$( )` was read with its
      // line.
      session.parseHead = `${voiceName(session)}: command substitution: `
      // A `$( )` or `<( )` body is read again as bash prints it, a
      // backtick's as typed (`rereadLines`).
      session.reread =
        opts.node !== undefined && opts.span === undefined && !getText(opts.node).startsWith('`')
      innerOpts.session = session
      innerOpts.evaluation = innerContext
    }
    const bound = fd0Binding(session)
    let child: ProcessHandle | null = null
    const capture = new Capture(
      opts.limit ?? null,
      () => {
        child?.terminate()
      },
      outside,
      errors,
    )
    const piped = opts.sink?.pipeFor(Channel.STDOUT) ?? null
    const waits = new JobWaits(
      capture.jobs,
      session.jobOutput ?? session.tty.jobs,
      session.jobWaits,
      piped === null ? null : () => piped.readerGone(),
    )
    if (substitution) {
      session.terminalOutput = false
      // bash runs a substitution without `set -e` unless
      // `shopt -s inherit_errexit` (or POSIX mode) passes it on.
      if (session.shopts.inherit_errexit !== true && session.shellOptions.posix !== true)
        session.shellOptions.errexit = false
      // A substitution reads its pipe until every writer has closed
      // it, so what a job it started writes is part of its value,
      // and it ends when its jobs do. They are its own jobs.
      capture.jobs.own = session.terminal
      session.jobOutput = capture.jobs
      session.jobWaits = waits
      const caller = innerOpts.jobTable ?? env.jobTable
      innerOpts.jobTable = caller.child(caller)
      innerOpts.jobTable.forgetEnded(session.sessionId, session.lastBgJobId)
      if (opts.sink !== undefined) await capture.attach(opts.sink)
      innerOpts.sink = capture
    }

    const substitute = async (): Promise<IOResult> => {
      let io: IOResult
      try {
        const res = await env.execute(cmd, innerOpts)
        // The record rides back with the streams: a refusal the inner
        // line earned is the outer line's to report.
        if (res.decision !== null) nested.latest = res.decision
        io = new IOResult({
          exitCode: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          decision: res.decision,
        })
      } catch (err) {
        // A substitution runs on a copy of the caller's frames, and it
        // is a child shell: whatever unwinds out of it ends it, a write
        // into a closed pipe by SIGPIPE.
        if (substitution && err instanceof PipeClosed)
          io = new IOResult({ exitCode: SIGPIPE_STATUS })
        else if (!substitution || !isUnwinding(err)) throw err
        else io = ended(err)
      }
      if (!substitution) return io
      // Its EXIT action runs as the substitution, which a stop ends.
      const { node, handed: outer, lineHandle } = opts
      const signal = innerOpts.signal
      const shellJobs = innerOpts.jobTable
      io = await finishShell(
        (action, o) =>
          executeFn(action, {
            ...o,
            session,
            ...(node !== undefined ? { node } : {}),
            ...(outer !== undefined ? { handed: outer } : {}),
            ...(signal !== undefined ? { signal } : {}),
            ...(lineHandle !== undefined ? { lineHandle } : {}),
            ...(shellJobs !== undefined ? { jobTable: shellJobs } : {}),
          }),
        session,
        io,
        statementStdin(session, opts.stdin ?? null, bound),
        opts.callStack ?? null,
      )
      try {
        await capture.emit(Channel.STDOUT, await io.materializeStdout())
      } catch (err) {
        if (!capture.over) throw err
      }
      await capture.emit(Channel.STDERR, await io.materializeStderr())
      return io
    }

    try {
      if (!substitution) return await substitute()
      // bash forks a substitution: a process of its own, whose
      // `$BASHPID` a signal stops alone (`$(kill -9 $BASHPID)`).
      const abort = new AbortController()
      innerOpts.signal =
        innerOpts.signal === undefined
          ? abort.signal
          : AbortSignal.any([innerOpts.signal, abort.signal])
      const done: IOResult[] = []
      const process = startShell(
        (innerOpts.jobTable ?? env.jobTable).processes,
        session,
        cmd,
        async () => {
          inheritTraps(session)
          const io = await substitute()
          done.push(io)
          return io.exitCode
        },
        session.processId,
        () => {
          abort.abort()
        },
        (forked) => {
          child = forked
          // Its shell reads it, so an INT ends that shell at once.
          forked.waiter = null
          session.processId = forked.record.id.pid
          innerContext.frame.shell = forked
          opts.started?.(forked, session)
        },
      )
      const code = await process.reap(opts.signal ?? null)
      const io = done[0] ?? new IOResult({ exitCode: code })
      await waits.join()
      const [out, err] = captured(capture)
      io.stdout = out.byteLength > 0 ? out : null
      io.stderr = err.byteLength > 0 ? err : null
      return io
    } finally {
      if (substitution) await session.closeInputs()
    }
  }
  return executeFn
}

/**
 * Record a line as it starts. A line bash's reader reads as several commands
 * records each as it reaches it; any other is recorded as it starts, how it
 * ended following it, as is one a postExecute policy sees whole before any of
 * its output escapes. Mirrors Python's _open_history.
 */
async function openHistory(
  env: ExecuteEnv,
  command: string,
  root: TSNodeLike,
  session: SessionState,
  sessionId: string,
  options: ExecuteOptions,
  // Whether it may record as several commands: it came as text rather than as
  // an argv, and no policy judges it whole.
  split: boolean,
  lineSignal: AbortSignal | undefined,
): Promise<LineHistory | null> {
  const history = split
    ? LineHistory.open(
        env.observer,
        command,
        root,
        sessionId,
        session,
        options.lineHandle,
        options.sink,
      )
    : null
  if (history === null) {
    await runCancellable(
      env.observer.logCommand(command, sessionId, session.cwd, options.lineHandle?.id.value),
      lineSignal,
    )
  }
  return history
}

/** Settle what a line's passes and gates claimed, however it ended. Mirrors Python's _settle_grants. */
async function settleGrants(
  env: ExecuteEnv,
  sessionId: string,
  handed: HandOff,
  held: boolean,
  killed?: AbortSignal,
): Promise<void> {
  if (held) env.registry.decisions.release(sessionId, handed)
  // A nested evaluation's claims are the outer line's to keep for the
  // next evaluation from the same node and to spend at its own end.
  else if (handed.parent !== null) env.registry.decisions.handUp(sessionId, handed)
  else await runCancellable(env.registry.decisions.revoke(sessionId, handed), killed)
}

/** Record how a line ended, on its history or as one result. */
function endRecord(
  env: ExecuteEnv,
  io: IOResult,
  history: LineHistory | null,
  session: SessionState,
  sessionId: string,
  options: ExecuteOptions,
): Promise<void> {
  return history !== null
    ? history.end(io, [])
    : env.observer.logResult(io, [], sessionId, session.cwd, options.lineHandle?.id.value)
}

/**
 * Run a line on the session it acquired, after admission is published.
 * Both paths of `runLine`, inside the managed process or not, end here.
 */
async function runPreparedLine(
  env: ExecuteEnv,
  command: string,
  targetSession: SessionState,
  options: ExecuteOptions,
  frame: LineFrame,
  argv?: readonly string[],
): Promise<ExecuteResult> {
  const call = options.cliCall
  if (call) {
    // A queued tool may have been removed while waiting for this session.
    argv = call.argv
    const install = env.registry.tools.registration(argv[0] ?? '')
    if (!install || !('cli' in install) || install.activity !== call.activity)
      return new ExecuteResult(new Uint8Array(), encodeText('tool unavailable\n'), 127)
    const registry = Object.create(env.registry, {
      tools: { value: env.registry.tools.forCall(install) },
    }) as MountRegistry
    env = { ...env, registry }
  }
  if (options.jobTable === undefined && targetSession.jobTable !== null) {
    options = { ...options, jobTable: targetSession.jobTable }
  }
  // A judged line is recorded as its policies left it, nothing else its
  // terminal holds beside it.
  const logged: ExecuteOptions = { ...options }
  if (frame.judged) delete logged.sink
  const stdin = options.stdin ?? null
  frame.statusBefore = snapshotStatus(targetSession)
  // The line runs as its own fork of the session, and everything that
  // judges it runs bound to that fork: admission and the policies it
  // consults (a profile policy reads the mounts as the session it judges
  // for, so a path the session cannot see is one its policy cannot read
  // either), a whole-line runtime, and the tree. Python binds the
  // effective session the same way before it parses.
  const effectiveSession = forkForCall(targetSession, options.cwd, options.env)
  const bound = options.evaluation ?? getCurrentEvaluation()
  const parent = bound?.session === targetSession ? bound : null
  const context =
    parent?.session === effectiveSession
      ? parent
      : new EvaluationContext(effectiveSession, parent?.frame.fork(), parent)
  if (parent === null) {
    context.frame.shell = currentCaller().process
    context.frame.codeControl = options.lineHandle?.codeControl
  }
  // A line read now (`eval`, `source`, a trap action, `$( )`) expands the
  // aliases as they are now, not those of the function running it.
  const outerView = effectiveSession.aliasView
  const borrowed = effectiveSession.borrowed
  effectiveSession.aliasView = null
  // A line run on its caller's evaluation (a CLI's own `ws.shell`) routes
  // itself; the caller's route comes back when it ends.
  const outerRouting = context.frame.routing
  // The `@line` limit the frame carries to the outermost line's deadline
  // and to every job the line starts, each from its own start.
  const outerTimeout = context.frame.lineTimeout
  context.frame.lineTimeout = underCeiling(
    lineTimeout(env.registry.commandLimits, effectiveSession.commandLimits),
    env.registry.ceilings.maxLineSeconds,
  )
  if (parent === null) env.sessions.beginLine(targetSession.sessionId)
  try {
    // The outermost line, recorded or not, runs under its `@line` deadline,
    // which a nested one shares: past it the tree is stopped like an abort
    // and the line answers 124, as Python's asyncio.timeout does. The
    // deadline is in the line's stop, the one object the tree runs on, so a
    // nested line (`eval`) still finds the one signal its line answers to.
    const topLevel = options.record !== false || currentCaller().lineAbort === null
    const lineSeconds = topLevel ? context.frame.lineTimeout : null
    const expiry = lineSeconds !== null && lineSeconds > 0 ? new AbortController() : null
    const lineSignal = mergeSignals(options.signal, context.frame.abortSignal)
    const stop = mergeSignals(lineSignal, expiry?.signal)
    // Its budget runs from here, through the passes that judge the line and
    // read its variables to whichever route runs it.
    const deadline =
      expiry === null || lineSeconds === null || stop === undefined
        ? null
        : { expiry, seconds: lineSeconds, signal: stop, start: performance.now() }
    // The line's signal, the caller's folded with the session's kill
    // channel, rides the async context so the status write can refuse an
    // orphan of this line and no other, and every status the line stamps,
    // a syntax error's or a deny's included, is the line's to put back.
    // Python sets the line writer at the same point.
    return await runWithLineAbort(
      lineSignal,
      [targetSession, effectiveSession],
      frame.writer,
      async () => {
        const parser = new ParseScope()
        const previousAliasExpansion = effectiveSession.aliasExpansion
        effectiveSession.aliasExpansion = null
        const recorded = options.record !== false && command.replaceAll('\n', '') !== ''
        try {
          const aliases = expandingAliases(effectiveSession)
          const extglob = effectiveSession.shopts.extglob ?? false
          const root =
            argv !== undefined
              ? literalTree(argv)
              : command.length < 8192
                ? parser.parse(command, aliases, extglob)
                : await parser.parseLine(command, aliases, extglob, stop)
          if (hasAborted(stop)) throw makeAbortError(stop)
          const history = recorded
            ? await openHistory(
                env,
                command,
                root as unknown as TSNodeLike,
                effectiveSession,
                targetSession.sessionId,
                options,
                argv === undefined && !frame.judged,
                lineSignal,
              )
            : null
          const span =
            recorded && history === null && frame.lineHandle !== undefined
              ? env.observer.lineSpan(frame.lineHandle.id.value)
              : undefined
          if (frame.lineHandle !== undefined) frame.lineHandle.spanContext = span?.spanContext()
          // Syntax gates before policy, mirroring bash: an unparsable line exits 2
          // and the policy is never consulted about it. A refusal on a later
          // line leaves the lines before it to run first (`refusedRow`), as
          // bash reads its input a line at a time.
          // The input's first row is the line its parse starts on, as bash
          // numbers an `eval` on from the line it runs on.
          const firstLine = parseRows(effectiveSession, options.callStack !== undefined)[1] + 1
          const io =
            argv === undefined && refusedRow(root) === null
              ? syntaxRefusal(
                  root,
                  syntaxHead(effectiveSession),
                  firstLine,
                  utf8Locale(visibleEnv(effectiveSession)),
                )
              : null
          if (io !== null) {
            // bash warns of each heredoc the input ended inside as it reads
            // it, before the end of the input refuses the line.
            const warnings = heredocWarnings(
              root as unknown as TSNodeLike,
              effectiveSession,
              firstLine,
            )
            if (warnings !== '')
              io.stderr = concat([encodeText(warnings), await io.materializeStderr()])
            return await unreadableLine(
              env,
              command,
              logged,
              targetSession,
              effectiveSession,
              io,
              history,
            )
          }
          const rootNode = root as unknown as TSNodeLike
          const reparse = (source: string): TSNodeLike =>
            parser.parse(source) as unknown as TSNodeLike
          const nested: NestedDecision = { latest: null }

          // The line's hand-off: the grants its passes and gates claim for its
          // commands, which the gates run on and the line's end spends. A
          // nested evaluation runs on one made under the hand-off of the node
          // that runs it, which the walker binds into the entry point (`withHandOff`),
          // not this line's: a background job's subtree runs on a hand-off of
          // the job's own.
          const handed: HandOff = options.handed ?? { claimed: [], parent: null, origin: null }
          // The line's commands judged once, for placement and the pass that
          // refuses the line alike.
          let judgments: [Walked, Judged[]][] | null = null
          const judged = async (): Promise<[Walked, Judged[]][]> =>
            (judgments ??= await lineJudgments(
              rootNode,
              effectiveSession,
              env.registry,
              env.namespace,
              handed,
              reparse,
              stop,
            ))
          // Placement waits on admission, judged with the line's decision sink
          // bound, so an op a policy script makes while the line is judged is
          // inside the line, never a question of its own.
          const held = (): Promise<boolean> =>
            setDecisionSink(
              (decision: PolicyDecision) => {
                nested.latest = decision
              },
              async () =>
                lineHeld(
                  await judged(),
                  env.registry,
                  handed,
                  mergeSignals(options.signal, context.frame.abortSignal),
                ),
            )
          // A line placement refuses ends here, so what admission claimed
          // for it is swept as the line's end sweeps it.
          const sweep = async (): Promise<void> => {
            await settleGrants(env, effectiveSession.sessionId, handed, false)
          }
          let placed: RouteDecision<Runtime> | Deny | Pending
          try {
            // Judged as the session the line runs in, a call's cwd and env
            // included, as Python binds it before placement; without task
            // isolation the binding would reach other tasks.
            const decide = (): ReturnType<typeof env.router.decide> =>
              env.router.decide(
                command,
                options,
                effectiveSession,
                judged,
                held,
                claimantFor(rootNode, handed),
                mergeSignals(options.signal, context.frame.abortSignal),
              )
            placed = await abortable(
              underLineSpan(span, () =>
                asyncContextIsolatesTasks ? setCurrentEvaluation(context, decide) : decide(),
              ),
              options.signal,
            )
          } catch (err) {
            await sweep()
            // Invalid routing stays the caller's error; anything else a
            // policy raised fails the line, as Python folds it. A refused
            // route still ends the line's entry, as Python's does.
            if (err instanceof RouteError) {
              if (recorded) {
                const failed = failureResult(err, command)
                await endRecord(
                  env,
                  new IOResult({ exitCode: failed.exitCode, stderr: failed.stderr }),
                  history,
                  effectiveSession,
                  targetSession.sessionId,
                  options,
                )
              }
              throw err
            }
            if (isControlFlowError(err)) throw err
            const failed = failureResult(err, command)
            return await answerLine(
              env,
              command,
              logged,
              targetSession,
              new ExecuteResult(new Uint8Array(), failed.stderr, failed.exitCode),
              history,
            )
          }
          if ('kind' in placed) {
            // A question on the line as a whole holds it for its retry
            // like one on a command.
            if (placed.kind === 'pending') {
              env.registry.decisions.release(effectiveSession.sessionId, handed)
            } else {
              await sweep()
            }
            return await answerLine(
              env,
              command,
              logged,
              targetSession,
              lineRefused(placed, command),
              history,
            )
          }
          const routingDecision = placed
          // The walker reads it off the frame, which a child evaluation
          // forks with it: nested lines never re-route.
          context.frame.routing = routingDecision
          context.frame.runsOnMachine = (words, session, routing) =>
            runsOnMachine(env.registry, words, session, routing)

          const dispatch: DispatchFn = env.dispatcher.forSession(effectiveSession).dispatch

          const executeFn = recurse(
            env,
            options,
            context,
            effectiveSession,
            routingDecision,
            nested,
            parser,
            handed,
            () => lineDeps,
          )

          const lineDeps: ExecuteNodeDeps = {
            dispatch,
            registry: env.registry,
            namespace: env.namespace,
            jobTable: options.jobTable ?? env.jobTable,
            executeFn,
            lineHandle:
              options.lineHandle ??
              new LineHandle(newLineId(env.registry.ids), targetSession.sessionId, command),
            // Alias expansion rewrites the head word and reads the result as a
            // fresh line, whose parse the line's scope holds.
            parser,
            ...(options.signal !== undefined ? { signal: options.signal } : {}),
          }
          const deps = withHandOff(
            options.sink !== undefined ? { ...lineDeps, sink: options.sink } : lineDeps,
            handed,
          )
          const parsed = (): Promise<ExecuteResult> =>
            runParsedLine(
              env,
              command,
              options,
              rootNode,
              deps,
              routingDecision,
              targetSession,
              context,
              stdin,
              (line) => parser.parse(line),
              nested,
              handed,
              judged,
              () => judgments !== null,
              deadline,
              topLevel,
              frame,
              history,
            )
          // A path that answered before recording how the line ended (a
          // refused or failed preflight), or was stopped there, ends it here,
          // as Python's finally ends every line; one already ended is left as
          // it is.
          const end = async (io: IOResult): Promise<void> => {
            if (!recorded) return
            await runCancellable(
              endRecord(env, io, history, effectiveSession, targetSession.sessionId, options),
              lineSignal,
            )
          }
          let answered: ExecuteResult
          try {
            // The root program reaches each command of a line recorded a
            // command at a time through the caller.
            answered = await setCurrentEvaluation(
              context,
              () =>
                history === null
                  ? underLineSpan(span, parsed)
                  : bindCaller({ ...currentCaller(), history }, parsed),
              env.sessions,
            )
          } catch (err) {
            if (recorded && hasAborted(lineSignal)) {
              const stopped = new IOResult(failureResult(makeAbortError(lineSignal), command))
              // The store's own error is left out: it can quote a signed address.
              await end(stopped).catch(() => {
                logger.debug?.('the end of a stopped line was not recorded')
              })
            }
            throw err
          }
          await end(
            new IOResult({
              stdout: answered.stdout,
              stderr: answered.stderr,
              exitCode: answered.exitCode,
            }),
          )
          return answered
        } finally {
          effectiveSession.aliasExpansion = previousAliasExpansion
          parser.release()
        }
      },
      deadline?.signal,
      frame.caller,
    )
  } finally {
    effectiveSession.aliasView = outerView
    if (outerRouting === undefined) delete context.frame.routing
    else context.frame.routing = outerRouting
    context.frame.lineTimeout = outerTimeout
    if (options.record !== false) {
      // A copy of the line's input that outlives it is the session's.
      effectiveSession.borrowed = borrowed
      // Every read of the line has ended, so what a read kept of the
      // aliases it changed goes with it.
      effectiveSession.aliasMarks.clear()
      effectiveSession.expandAliasesMarks.clear()
    }
    // Durable session fields (cwd, env, grants) flush at the end of
    // every line, success or failure, mirroring Python's finally. It joins
    // under the grace like the tree: a stalled store finishes in the
    // background instead of holding an aborted caller.
    await runCancellable(
      env.sessions.endLine(targetSession.sessionId, parent === null),
      options.signal,
    )
  }
}

/** The state a line runs against, loaded before it is parsed. */
async function preflight(env: ExecuteEnv): Promise<void> {
  await env.namespace.ensureLoaded()
  await env.meta.ensure()
  await env.sessions.ensureLoaded()
  if (env.drift.pending) {
    await env.drift.drain(env.registry, (p) => env.statFn(p))
  }
}

/**
 * What one plan of a line found: the nodes it read, the installed CLIs they run,
 * by name, and the managed names to fetch. Mirrors Python's `_Plan`.
 */
interface Plan {
  readonly nodes: TSNodeLike[]
  readonly installs: CliReads['installs']
  readonly names: ReadonlySet<string>
}

/**
 * Filled only after the applicable line-tier admission (a refused
 * line must never reach a secret store) and before expansion or the
 * runtime's env snapshot reads the vars. The prejudge pass leaves
 * single-command lines to the per-command gate, so the tree branch
 * asks the same text-tier question itself, over the same walked set
 * the names came from: a node already denied on its literal words
 * never reaches a source, and a rule that asks is answered before the
 * fetch, with the approval left for the gate to spend. A deny only
 * the value gate can see still follows the fetch, because expansion
 * is what consumes the values. A SecretsError folds like any failed
 * line: the line exits 1 and never runs. Mirrors Python's
 * `_fill_managed`.
 */
async function fillManaged(
  env: ExecuteEnv,
  targetSession: SessionState,
  effectiveSession: SessionState,
  decision: RouteDecision<Runtime>,
  handed: HandOff,
  reparse: (line: string) => TSNodeLike,
  killed: AbortSignal | undefined,
  rootNode: TSNodeLike,
  wholeLine: boolean,
): Promise<ExecuteResult | null> {
  const budget = new YieldBudget(killed)
  const asProgram = isProgramInvocation(effectiveSession)
  // Plan for `given`, or for all that the line walks to. The walk carries stored
  // function bodies and alias expansions too, so a body invoked by bare name
  // still fills what it reads. A whole-line program may read any name, so it is
  // not walked.
  const plan = async (given?: TSNodeLike[], turns = budget): Promise<Plan> => {
    const session = planningSession(effectiveSession)
    const tools = env.registry.tools.revision
    try {
      if (wholeLine) {
        const names = await fillNames(session, [rootNode], true, new Set(), turns)
        return { nodes: [rootNode], installs: new Map(), names }
      }
      const nodes = given ?? (await lineNodes(rootNode, session, turns))
      const guest = await guestBound(nodes, decision, turns)
      const clis = await cliReads(nodes, session, env.registry, asProgram, turns)
      const names = await fillNames(session, nodes, guest, clis.names, turns)
      const current = tools === env.registry.tools.revision && isCurrent(session, effectiveSession)
      // The host changed what the plan read, at one of its turns. The new plan takes
      // none, but its awaits let the host's microtasks run, so it is checked too.
      if (!current) return await plan(given, new AtOnce())
      return { nodes, installs: clis.installs, names }
    } finally {
      session.vars.shell.close()
    }
  }
  try {
    let planned = await plan()
    // A fetch starts only right after a policy pass that refused no node of the
    // plan. A new plan follows either way, of the whole line: the host can replace
    // a CLI or a function while the pass or the fetch waits, and a fetched value can
    // name another managed variable (the arithmetic chase recurses through values).
    // After a refusal it is of the nodes left: a question that nobody answered would
    // be asked again. A replaced CLI is judged again, but not twice in a row: a host
    // that replaces one in every pass would hold the line forever. So each second
    // pass drops a node or fetches a pending name, and the loop ends.
    let refused = false
    let replaced = false
    while (planned.names.size > 0) {
      const { nodes, installs, names } = planned
      const served = wholeLine
        ? nodes
        : await unrefusedNodes(
            nodes,
            effectiveSession,
            env.registry,
            env.namespace,
            handed,
            reparse,
            budget,
            asProgram,
            killed,
          )
      if (served.length === 0) return null
      const held = stillRun(installs, effectiveSession, env.registry, asProgram)
      if (served.length < nodes.length) {
        refused = true
      } else if (held || replaced) {
        // Built here, not above the plan: the declarations are read
        // only once an admitted node actually wants a value, so a line
        // the per-command gate refuses never reaches a bootstrap
        // source either. An unknown source name already fails at
        // construction; what is left for this to discover is an
        // unreadable dotenv or a config the source refuses, which is
        // the same treatment an unreachable store gets. Memoized, so
        // the loop's later passes cost one await.
        // Both run under the workspace's network, as the line does. The
        // plan's own turns do not: in a browser a rule in force there
        // would hold for every other workspace's requests too.
        await runWithNetwork(env.registry.network, async () => {
          const sources = await abortable(env.secretSources(), killed)
          await fillEnv(effectiveSession, names, sources, killed)
        })
      }
      replaced = !held
      planned = await plan(refused ? served : undefined)
    }
    return null
  } catch (err) {
    // What stopped a killed line's plan is its caller's reason, no failure.
    if (hasAborted(killed)) throw makeAbortError(killed)
    if (isControlFlowError(err)) throw err
    const failed = failureResult(err)
    recordStatus(targetSession, failed.exitCode)
    return new ExecuteResult(new Uint8Array(), failed.stderr, failed.exitCode)
  }
}

/**
 * The top-level line's deadline: the controller its timer aborts, its seconds,
 * the line's signal with it folded in and when its budget began.
 */
interface LineDeadline {
  expiry: AbortController
  seconds: number
  signal: AbortSignal
  start: number
}

/**
 * How long a stopped line gets to end before it is left behind, in
 * milliseconds. A `kill` names a signal, and what the line started gets the
 * stop bound to answer it, as Python joins the cancelled line whole; so do the
 * policies judging it and the lines it ran (`judged`), unless nobody waits for
 * it any more. Mirrors Python's `join_grace`.
 */
function joinGrace(killed: AbortSignal | undefined, judged: boolean): number {
  const { lineAbort, process } = currentCaller()
  const waited = judged && !hasAborted(lineAbort?.caller)
  return waited || (process?.signal ?? stopSignal(killed)) !== null
    ? STOP_WAIT_SECONDS * 1000
    : ABORT_JOIN_MS
}

/**
 * Wait until the lines stopped with the one of `frame` have ended, each once
 * its own policies have judged it: the stop bound at the longest, and not at
 * all when nobody waits for that line any more. `done` ends the wait.
 */
async function innerEnded(frame: LineAbortFrame, done?: AbortSignal): Promise<void> {
  const inner = [...frame.inner].filter((one) => hasAborted(one.signal))
  if (inner.length === 0) return
  const ended = Promise.all(inner.map((one) => one.ended))
  await settledWithin(abortable(ended, mergeSignals(frame.caller, done)), STOP_WAIT_SECONDS)
}

/**
 * How long the tree of a stopped line gets: `joinGrace`, or for one its
 * policies judge, whose `frame` this is, until the lines stopped with it have
 * ended, then an aborted line's grace. `done` ends the wait.
 */
function treeGrace(
  killed: AbortSignal | undefined,
  frame: LineAbortFrame | null,
  done: AbortSignal,
): number | Promise<void> {
  const grace = joinGrace(killed, false)
  if (frame === null || grace > ABORT_JOIN_MS) return grace
  return innerEnded(frame, done).then(() => sleep(ABORT_JOIN_MS, done))
}

/**
 * Run a line's tree, or the policies judging what it printed, under the
 * workspace's clock and limits and what is left of the line's deadline: every
 * object a line builds must fit in what the workspace's max_memory has left, a
 * nested line's too, every connection it opens must clear the workspace's
 * network, and it reads the workspace's system clock. `killed` is what aborts
 * it, and `judged` whether it is the tree of a line its policies judge. Mirrors
 * Python's `_run_limited`.
 */
async function runLimited<T>(
  env: ExecuteEnv,
  session: SessionState,
  work: () => Promise<T>,
  killed: AbortSignal | undefined,
  deadline: LineDeadline | null,
  judged = false,
): Promise<T> {
  const frame = judged ? currentCaller().lineAbort : null
  // atDeadline, as `timeout` arms its own: a deadline past one timer's
  // reach is waited out in turns. What the passes before the run spent
  // is gone from it, and a budget they spent whole stops the run before
  // it starts, as a timer would only after a tree that never waits.
  const left =
    deadline === null ? 0 : deadline.seconds - (performance.now() - deadline.start) / 1000
  if (deadline !== null && left <= 0) deadline.expiry.abort()
  const expire = (): void => {
    expireCaller()
    deadline?.expiry.abort()
  }
  const timed = deadline !== null && left > 0
  const disarm = timed ? atDeadline(left, expire) : undefined
  try {
    const limited = (): Promise<T> =>
      runWithEgress(
        env.registry.networkOf(session.network),
        env.registry.policies,
        () =>
          runWithMemory(
            env.registry.memory,
            () =>
              runWithSystemClock(env.registry.systemClock, () =>
                runWithEnvLimit(env.registry.maxEnv, work),
              ),
            env.registry.bodyLimit,
          ),
        session.sessionId,
      )
    const running = Promise.resolve(timed ? runWithDeadline(left, expire, limited) : limited())
    // A pipeline that fails is over before the lines its stages run have ended,
    // which would say what they wrote once this one has been judged.
    const whole =
      frame === null
        ? running
        : running.catch(async (error: unknown) => {
            await innerEnded(frame)
            throw error
          })
    // The one cancellation seam, the twin of Python's run_cancellable: a
    // responsive tree unwinds at its checkpoints and reports its own error; a
    // leaf blocked past the grace is left behind and the caller is released
    // here. Leaf checks below this point exist to stop side effects and free
    // producers, not to release the caller.
    const result = await runCancellable(
      whole,
      mergeSignals(killed, deadline?.expiry.signal),
      (done) => treeGrace(killed, frame, done),
    )
    if (hasAborted(killed)) throw makeAbortError(killed)
    return result
  } catch (error) {
    if (deadline !== null && !hasAborted(killed) && deadline.expiry.signal.aborted)
      throw new CommandTimeoutError(LINE_NAME, deadline.seconds)
    throw error
  } finally {
    disarm?.()
  }
}

/**
 * The signal that stopped the shell a line runs in (`process`), or the nearest
 * one above it that was stopped; null when none of them was sent one. Mirrors
 * Python's `_killed_by`.
 */
function killedBy(env: ExecuteEnv, process: ProcessHandle | null): number | null {
  if (process === null) return null
  const { id, ancestors } = process.record
  const live = new Map(
    env.jobTable.processes.live().map((one) => [one.record.id.pid, one.stoppedBy] as const),
  )
  for (const pid of [id.pid, ...[...ancestors].reverse()]) {
    const signal = live.get(pid)
    if (signal != null) return signal
  }
  return null
}

/**
 * How a line ended that `error` ended before its tree did, as the policies
 * judging it are told: its status, what it says about it and what it had yet
 * to write. Null for a line nobody waits for any more (its caller aborted it,
 * the host stopped it) or whose error is its caller's. `killed` is what aborts
 * the line, and `nested` whether another line runs it, which says that the
 * memory left ended both. Mirrors Python's `_stopped`.
 */
async function stopped(
  env: ExecuteEnv,
  error: unknown,
  killed: AbortSignal | undefined,
  nested: boolean,
): Promise<IOResult | null> {
  const { lineAbort, process } = currentCaller()
  if (hasAborted(lineAbort?.caller) || process?.revoked === true) return null
  if (hasAborted(killed)) {
    // A signal stopped its shell or one above, or a deadline passed.
    const signal = killedBy(env, process)
    return new IOResult({ exitCode: signal === null ? TIMEOUT_STATUS : 128 + signal })
  }
  if (isControlFlowError(error)) return null
  if (isUnwinding(error)) {
    return new IOResult({
      stdout: await takeStdout(error),
      stderr: await takeStderr(error),
      exitCode: error instanceof LoopSignal ? error.io.exitCode : error.exitCode,
    })
  }
  if (error instanceof MemoryExhausted && nested) return new IOResult({ exitCode: 1 })
  return new IOResult(failureResult(error))
}

/**
 * What a stopped line's output is put down to: its one command, on the mounts
 * its paths name. Null for a line of several, since only its end tells which of
 * them ran last. Mirrors Python's `_only_command`.
 */
function onlyCommand(env: ExecuteEnv, route: RouteContext): Producer | null {
  const [one, ...others] = route.commands
  if (one === undefined || others.length > 0) return null
  const mounts = one.paths.map((path) => env.registry.tryMountFor(path.virtual))
  const prefixes = new Set(mounts.flatMap((mount) => (mount === null ? [] : [mount.prefix])))
  return { command: one.command, prefixes: [...prefixes], declared: null }
}

/**
 * Run the policies judging a line that was stopped apart from what stopped it:
 * under no abort of the line's and as no process, since what a policy reads or
 * runs would answer to them. Mirrors Python's `_run_apart`.
 */
function runApart<T>(context: EvaluationContext, work: () => Promise<T>): Promise<T> {
  const bound = currentCaller()
  const apart = new EvaluationContext(context.session, context.frame.fork(), context)
  apart.frame.abortSignal = null
  // Without task isolation a call answers to the one signal every live line of
  // its session shares, so what a policy does needs a line beside the stopped
  // one, on a copy of its session: no status is written on that.
  const lineAbort =
    asyncContextIsolatesTasks || bound.lineAbort === null
      ? null
      : {
          signal: bound.lineAbort.caller,
          sessions: [context.session.fork()],
          writer: Symbol('line'),
          inner: new Set<InnerLine>(),
        }
  return bindCaller({ ...bound, evaluation: apart, lineAbort, process: null }, work)
}

/**
 * Run a line and answer with what its `postExecute` policies let through,
 * however it ends. Mirrors Python's `_run_judged`.
 *
 * They are asked once, on all that reached the line's terminal and the status
 * it ended with. Something besides its tree may end a line: a signal to its
 * shell, its deadline, the memory left, an `exit` out of `eval`. It is judged
 * as any other, its policies having its `@line` limit once more to answer in,
 * and goes on ending the way it did, its judged answer in `frame.early`.
 * Policies that fail or answer too late refuse it. A line its caller aborted
 * returns nothing, so nobody is asked.
 *
 * @param run the line's tree, or the runtime that takes it whole.
 * @param route what `preExecute` saw of the line.
 * @param terminal where it writes, which nothing reads.
 * @param handed its grants.
 * @param killed what aborts it.
 * @param frame takes its judged answer when it throws.
 * @param nested whether another line runs it.
 * @param deadline its `@line` deadline, null for a nested line's.
 * @param limit what bounds its output besides them.
 */
async function runJudged(
  env: ExecuteEnv,
  run: () => Promise<[IOResult, ExecutionNode | null]>,
  command: string,
  root: TSNodeLike,
  context: EvaluationContext,
  route: RouteContext,
  terminal: Terminal,
  handed: HandOff,
  killed: AbortSignal | undefined,
  frame: Pick<LineFrame, 'early'>,
  nested: boolean,
  deadline: LineDeadline | null = null,
  limit: Limit | null = null,
): Promise<IOResult> {
  const session = context.session
  const caller = currentCaller().lineAbort?.caller
  let io: IOResult
  let node: ExecutionNode | null = null
  let cause: { error: unknown } | null = null
  try {
    ;[io, node] = await run()
  } catch (error) {
    const left = await stopped(env, error, killed, nested)
    if (left === null) throw error
    io = left
    io.producer = onlyCommand(env, route)
    cause = { error }
  }
  const selects =
    terminal === session.tty &&
    session.terminalOutput &&
    !terminal.hasJobStdout &&
    isTerminalCommand(root)
  const [out, err] = terminal.drain()
  io.stdout = joined([out, await io.materializeStdout()])
  const said = joined([err, await io.materializeStderr()])
  io.stderr = said
  const judge = async (signal: AbortSignal | undefined): Promise<IOResult> => {
    const judged = await judgeLine(
      env.registry,
      route,
      io,
      node ?? new ExecutionNode({ command, stderr: said, exitCode: io.exitCode }),
      claimantFor(root, handed),
      signal,
      limit,
      selects,
      deadline?.seconds ?? null,
      deadline?.start,
    )
    return judged instanceof IOResult ? judged : new IOResult(lineRefused(judged, command))
  }
  let answer: IOResult
  try {
    if (cause === null) {
      return await runLimited(env, session, () => judge(killed), killed, deadline)
    }
    const seconds = context.frame.lineTimeout
    const expiry = new AbortController()
    const again =
      seconds === null || seconds <= 0
        ? null
        : { expiry, seconds, signal: expiry.signal, start: performance.now() }
    answer = await runCancellable(
      runApart(context, () => runLimited(env, session, () => judge(caller), caller, again)),
      nested ? killed : undefined,
      () => joinGrace(caller, true),
    )
  } catch (error) {
    if (isControlFlowError(error)) throw cause === null ? error : cause.error
    answer = new IOResult(failureResult(error))
    cause ??= { error }
  }
  if (
    answer.decision !== null &&
    (cause.error instanceof ExitSignal || cause.error instanceof ReturnSignal)
  ) {
    // What a refused line leaves is the refusal's status.
    cause.error.exitCode = answer.exitCode
    if (cause.error instanceof ExitSignal) cause.error.containedCode = answer.exitCode
  }
  frame.early = answer
  throw cause.error
}

/** Run a line a runtime takes whole, once it is admitted. Mirrors Python's `_run_on_line_runtime`. */
async function runOnLineRuntime(
  env: ExecuteEnv,
  command: string,
  options: ExecuteOptions,
  rootNode: TSNodeLike,
  stdin: ByteSource | null,
  context: EvaluationContext,
  targetSession: SessionState,
  lineRuntime: Runtime & LineExecutorMixin,
  decision: RouteDecision<Runtime>,
  handed: HandOff,
  killed: AbortSignal | undefined,
  history: LineHistory | null,
  judged: () => Promise<[Walked, Judged[]][]>,
  nested: NestedDecision,
  deadline: LineDeadline | null,
  topLevel: boolean,
  frame: LineFrame,
  reparse: (line: string) => TSNodeLike,
  inLine: <T>(fn: () => Promise<T>) => Promise<T>,
  fill: (wholeLine: boolean) => Promise<ExecuteResult | null>,
  hold: (decision: PolicyDecision | null) => void,
): Promise<ExecuteResult> {
  const effectiveSession = context.session
  const isLine = options.record !== false
  const sink = frame.judged ? undefined : options.sink
  // A whole line is a command like any other: the same visibility and
  // admission gate as the tree, per parsed command, before the
  // runtime sees a byte of it. No gate follows, so the pass claims on
  // the hand-off and the sweep below spends what it claimed, or keeps
  // it for the retry of a line held on a question.
  const refused = await admitLine(
    rootNode,
    context.session,
    env.registry,
    env.namespace,
    reparse,
    killed,
    handed,
    (one) => env.router.offLine(one, decision),
  )
  if (refused !== null) {
    hold(refused.decision)
    recordStatus(targetSession, refused.exitCode)
    if (isLine) {
      const io = new IOResult({
        exitCode: refused.exitCode,
        stderr: refused.stderr,
        decision: refused.decision,
      })
      await runCancellable(
        history !== null
          ? history.end(io, [])
          : env.observer.logResult(
              await shown(io, sink),
              [],
              targetSession.sessionId,
              effectiveSession.cwd,
              options.lineHandle?.id.value,
            ),
        killed,
      )
    }
    return new ExecuteResult(new Uint8Array(), refused.stderr, refused.exitCode, refused.decision)
  }
  if (env.sessions.hasManagedEnv) {
    // admitLine above already ran the real gate.
    const filled = await fill(true)
    if (filled !== null) return filled
  }
  const limit = effectiveSession.terminalOutput
    ? resolveLimit(
        commandName(command),
        env.registry.allMounts(),
        null,
        null,
        env.registry.commandLimits,
        effectiveSession.commandLimits,
      )
    : null
  const route = frame.judged ? env.router.context(command, effectiveSession, await judged()) : null
  const runWhole = (): Promise<IOResult> =>
    runWithEgress(
      env.registry.networkOf(effectiveSession.network),
      env.registry.policies,
      () =>
        runWithMemory(
          env.registry.memory,
          () =>
            runWithSystemClock(env.registry.systemClock, () =>
              runWholeLine(
                lineRuntime,
                command,
                rootNode,
                stdin,
                effectiveSession,
                env.registry,
                killed,
                route === null ? limit : null,
                route,
                options.sink,
                deadline?.seconds ?? null,
                deadline?.start,
              ),
            ),
          env.registry.bodyLimit,
        ),
      effectiveSession.sessionId,
    )
  const terminal = options.sink
  const runLine =
    route === null || !(terminal instanceof Terminal)
      ? runWhole
      : (): Promise<IOResult> =>
          runJudged(
            env,
            async () => [await abortable(runWhole(), killed), null],
            command,
            rootNode,
            context,
            route,
            terminal,
            handed,
            killed,
            frame,
            !topLevel,
            deadline,
            limit,
          )
  // The runtime's file calls are the line's, recorded as a tree's are,
  // and handed over however the run ends: a call it finished before it
  // failed or was aborted still happened.
  const recording = freshRecorder(env.records, env.registry.recordClock)
  const lineRecords = recording.records
  // Joined like the tree's record: a stalled store releases the caller,
  // a fast one records before history is read.
  const logLine = async (io: IOResult): Promise<void> => {
    await runCancellable(
      history !== null
        ? history.end(io, lineRecords)
        : env.observer.logResult(
            await shown(io, sink),
            lineRecords,
            targetSession.sessionId,
            effectiveSession.cwd,
            options.lineHandle?.id.value,
          ),
      killed,
    )
  }
  // A line a runtime runs whole is one command to it, recorded as typed.
  if (isLine && history !== null) await runCancellable(history.typed(), killed)
  let result: IOResult
  try {
    const running = inLine(() =>
      underLineSpan(history?.span, () =>
        isLine ? bindCaller({ ...currentCaller(), recording }, runLine) : runLine(),
      ),
    )
    result = await (route === null ? abortable(running, killed) : running)
  } catch (error) {
    const aborted = killed?.aborted === true
    if (frame.early === null || aborted) {
      env.records.add(lineRecords)
      if (isLine) {
        const stop = hasAborted(frame.caller) ? frame.caller : killed
        const failed = failureResult(aborted ? makeAbortError(stop) : error, command)
        await logLine(frame.early ?? new IOResult(failed))
      }
      throw error
    }
    result = frame.early
  }
  env.records.add(lineRecords)
  result.decision ??= nested.latest
  hold(result.decision)
  recordStatus(targetSession, result.exitCode)
  if (isLine) await logLine(result)
  return resultOf(result)
}

async function runParsedLine(
  env: ExecuteEnv,
  command: string,
  options: ExecuteOptions,
  rootNode: TSNodeLike,
  deps: ExecuteNodeDeps,
  decision: RouteDecision<Runtime>,
  targetSession: SessionState,
  context: EvaluationContext,
  stdin: ByteSource | null,
  reparse: (line: string) => TSNodeLike,
  nested: NestedDecision,
  handed: HandOff,
  judged: () => Promise<[Walked, Judged[]][]>,
  // Whether placement already judged the line's commands.
  judgedYet: () => boolean,
  // Null for a nested line, or one whose deadline is lifted.
  deadline: LineDeadline | null,
  // Whether this is the outermost line, which a nested one's memory refusal
  // ends.
  topLevel: boolean,
  frame: LineFrame,
  // The line's history when bash's reader reads it as several commands.
  history: LineHistory | null = null,
): Promise<ExecuteResult> {
  const effectiveSession = context.session
  const firstLine = parseRows(effectiveSession, options.callStack !== undefined)[1] + 1
  const cacheFacts = env.dispatcher.captureCacheFacts()
  // An op a policy refuses inside a command prints the command's own GNU
  // line, so the dispatcher notes the record here, for the line to carry on its
  // result.
  const note = (decision: PolicyDecision): void => {
    nested.latest = decision
  }
  // The line's own layer of the caller: its sink, and the call its
  // session writes are. A session write on the line is a call of the
  // line's: its nod stands until the line ends, so a retry of a line held
  // on a later question (`x=1 cmd`, `export a=1; export b=2`) finds it.
  // Without task isolation a live call is in reach of every task, so each
  // write stays a call of its own there.
  const inLine = <T>(fn: () => Promise<T>): Promise<T> =>
    bindCaller(
      {
        ...currentCaller(),
        refusals: note,
        ...(asyncContextIsolatesTasks
          ? { call: [env.registry.decisions, handed, effectiveSession.sessionId] as const }
          : {}),
      },
      fn,
    )
  // The line-reader decision (GNU: history is appended where the typed
  // line is read, never inside the evaluator). Internal evaluations run
  // with record:false: no new recording scope, so their ops land in the
  // caller's recorder, and no command entry is logged for them.
  const isLine = options.record !== false
  // A nested line collects no records of its own, so it keeps versions
  // against the records added to the enclosing line's since it began, its
  // reads left out.
  const nestedStart = isLine ? 0 : (activeRecords()?.length ?? 0)
  // The session's kill channel folded in, as the dispatcher folds it
  // for the tree: a question put to a host has to answer to both, and
  // both admission passes below can put one.
  const killed = mergeSignals(deps.signal, context.frame.abortSignal)
  const lineRuntime = wholeLineRuntime(decision.bindings)
  const fill = (wholeLine: boolean): Promise<ExecuteResult | null> =>
    fillManaged(
      env,
      targetSession,
      effectiveSession,
      decision,
      handed,
      reparse,
      killed,
      rootNode,
      wholeLine,
    )
  const statusBefore = snapshotStatus(targetSession)
  let held = false
  let warnings = ''
  let recording: Recorder | null = null
  let execResult: [ByteSource | null, IOResult, ExecutionNode]
  let executionFailure: { error: unknown } | undefined
  try {
    if (lineRuntime?.runLine !== undefined) {
      return await runOnLineRuntime(
        env,
        command,
        options,
        rootNode,
        stdin,
        context,
        targetSession,
        lineRuntime,
        decision,
        handed,
        killed,
        history,
        judged,
        nested,
        deadline,
        topLevel,
        frame,
        reparse,
        inLine,
        fill,
        (decision) => {
          held = isPending(decision)
        },
      )
    }
    // The line is the unit a rule judges, so every command in it is
    // judged before any of it runs. Nothing here replaces the per-command
    // gate below, which still binds each command's own entry gate; this
    // only stops a line a rule refuses from running half-way. The grants
    // the passes claim for the gates ride the hand-off, swept in the
    // finally however the line ends: the sweep has to cover everything
    // from the preflight on, since a fetch that fails or a kill between it
    // and the run leaves a claimed grant just as unspent as a skipped gate
    // does.
    const prejudged =
      judgedYet() ||
      mayPrejudge(rootNode, effectiveSession, env.registry, env.namespace, handed, reparse)
        ? await prejudgeLine(
            rootNode,
            effectiveSession,
            env.registry,
            env.namespace,
            handed,
            reparse,
            killed,
            await judged(),
          )
        : null
    if (prejudged !== null) {
      // A question left waiting holds the line for its retry, which has
      // to find the grants standing, so they are released rather than
      // spent; any other refusal ends the line.
      held = isPending(prejudged.decision)
      recordStatus(targetSession, prejudged.exitCode)
      return new ExecuteResult(
        new Uint8Array(),
        prejudged.stderr,
        prejudged.exitCode,
        prejudged.decision,
      )
    }
    if (env.sessions.hasManagedEnv) {
      const filled = await fill(false)
      if (filled !== null) return filled
    }
    // bash warns of a heredoc as it reads it, before the line's commands
    // run and write where the line writes.
    warnings = heredocWarnings(rootNode, effectiveSession, firstLine)
    if (warnings !== '' && options.sink !== undefined) {
      await options.sink.emit(Channel.STDERR, encodeText(warnings))
      warnings = ''
    }
    // A parse the tree is still running on outlives a caller it released.
    const runTree = async (): Promise<[ByteSource | null, IOResult, ExecutionNode]> => {
      const release = deps.parser instanceof ParseScope ? deps.parser.retain() : undefined
      try {
        const ran = await runCommandTree(
          deadline === null ? deps : { ...deps, signal: deadline.signal },
          rootNode,
          context,
          stdin,
          false,
          options.callStack ?? null,
        )
        // On an edge runtime nothing outlives the request that started it, so
        // a top-level line waits for the substitutions its request started
        // once its last command has run, while they can still finish.
        const request = currentRequest()
        if (topLevel && request !== null) await deps.jobTable.joinRequest(request)
        return ran
      } finally {
        release?.()
      }
    }
    const runBody = async (): Promise<[ByteSource | null, IOResult, ExecutionNode]> => {
      const tree = (): Promise<[ByteSource | null, IOResult, ExecutionNode]> =>
        runLimited(env, context.session, runTree, killed, deadline, frame.judged)
      try {
        if (!frame.judged || !(options.sink instanceof Terminal)) return await tree()
        const io = await runJudged(
          env,
          async () => {
            const [, ran, node] = await tree()
            return [ran, node]
          },
          command,
          rootNode,
          context,
          env.router.context(command, context.session, await judged()),
          options.sink,
          handed,
          killed,
          frame,
          !topLevel,
          deadline,
        )
        return [io.stdout, io, new ExecutionNode({ command, exitCode: io.exitCode })]
      } catch (error) {
        // A line run in its caller's frame unwinds into the caller, a write
        // into a closed pipe too: SIGPIPE ends the caller's process.
        if (options.callStack !== undefined && (isUnwinding(error) || error instanceof PipeClosed))
          throw error
        if (error instanceof MemoryExhausted && !topLevel) throw error
        // Return through the recording scope so completed op records survive
        // a throw. Once the caller aborted, the line's answer is the abort,
        // whatever a leaf threw while unwinding.
        const aborted = killed?.aborted === true
        const process = currentCaller().process
        if (
          !aborted &&
          error instanceof PipeClosed &&
          !(error instanceof LineEnded) &&
          process !== null &&
          process.record.id.pid === effectiveSession.processId
        )
          // The shell's own write met a closed pipe: SIGPIPE ends it, and the
          // process it is.
          process.programSignaled(SIGPIPE)
        const stop = hasAborted(frame.caller) ? frame.caller : killed
        executionFailure = { error: aborted ? makeAbortError(stop) : error }
        const failed = failureResult(executionFailure.error)
        const io = frame.early ?? new IOResult(failed)
        return [io.stdout, io, new ExecutionNode({ command, ...failed })]
      }
    }
    try {
      recording = isLine ? freshRecorder(env.records, env.registry.recordClock) : null
      execResult = await inLine(() =>
        recording === null ? runBody() : bindCaller({ ...currentCaller(), recording }, runBody),
      )
      // A record a nested line earned is the line's to report when its
      // own tree earned none (see NestedDecision). A question a gate left
      // waiting holds the line exactly as one the pass left waiting
      // does: the retry has to find the grants the pass claimed for the
      // other commands standing, or it asks for them again, and the
      // answer to this one would be taken by the first spelling the pass
      // reads.
      const treeIo = execResult[1]
      treeIo.decision ??= nested.latest
      held = isPending(treeIo.decision)
    } catch (err) {
      // Abort (cancellation) and content drift are control-flow signals
      // that must propagate, mirroring the Python workspace. Any other
      // execution failure (timeout, usage error, an unsupported shell
      // construct) is surfaced as a failed command rather than crashing
      // the caller.
      if (
        isControlFlowError(err) ||
        (options.callStack !== undefined && (isUnwinding(err) || err instanceof PipeClosed))
      )
        throw err
      // A shell object that does not fit in the workspace's max_memory ends
      // the line, as its deadline does, from a nested one too.
      if (err instanceof MemoryExhausted && !topLevel) throw err
      const failed = failureResult(err)
      recordStatus(targetSession, failed.exitCode)
      return new ExecuteResult(new Uint8Array(), failed.stderr, failed.exitCode)
    }
  } finally {
    if (frame.early !== null) held = isPending((frame.early.decision ??= nested.latest))
    await settleGrants(env, effectiveSession.sessionId, handed, held, killed)
  }
  const [materialized, io] = execResult
  const opRecords = recording?.records ?? []
  const callerError =
    executionFailure !== undefined &&
    (isControlFlowError(executionFailure.error) || killed?.aborted === true)
  let stdoutBytes: Uint8Array
  // The program loop stamped each statement; the line as a whole is a
  // wrapper around them, like a group.
  // A rejected invocation records its outcome without changing shell status.
  if (warnings !== '') io.stderr = concat([encodeText(warnings), await io.materializeStderr()])
  if (!callerError) recordStatus(targetSession, io.exitCode, true)
  try {
    if (executionFailure === undefined) {
      const applied = isLine ? opRecords : activeRecords()?.slice(nestedStart)
      const lost = recording?.lost ?? activeLost()
      // The line's own end keeps the versions its nested lines saw.
      if (applied !== undefined) {
        await abortable(env.dispatcher.keepVersions(applied, cacheFacts, lost, !isLine), killed)
      }
    }
    stdoutBytes =
      materialized === null || materialized instanceof Uint8Array
        ? await materialize(materialized)
        : await abortable(materialize(materialized), killed)
  } catch (err) {
    if (killed?.aborted === true) {
      // The command finished; the abort landed on the cache fill or the drain.
      // An aborted invocation is the caller's outcome, not the shell's.
      if (isLine) restoreStatus(targetSession, statusBefore, lineStatusWriter(targetSession))
      executionFailure = { error: makeAbortError(killed) }
      io.exitCode = failureResult(executionFailure.error).exitCode
      stdoutBytes = new Uint8Array()
    } else {
      // Lazy reads can fail while draining (e.g. head/tail that open the
      // stream mid-pipeline, or a backend size guard thrown on the first
      // pull); surface that as a failed command, not a crash. The command
      // name is the first token of the pipeline's failing stage; for a bare
      // command it is simply the command.
      const cmdName = commandName(command) || command
      io.exitCode = 1
      io.stderr = isFsError(err) ? formatFsError(cmdName, err) : failureResult(err).stderr
      recordStatus(targetSession, 1)
      stdoutBytes = new Uint8Array()
    }
  }
  const stderrBytes = await materialize(io.stderr)

  // One rule on every path: an op that happened is always accounted, in
  // byte accounting (which feeds snapshot fingerprints/drift) and as
  // observer op events. The command event's exit_code says whether the
  // line that emitted them succeeded. Internal evals (record:false) have
  // an empty opRecords here: their ops were accounted by the line above.
  env.records.add(opRecords)
  // bash adds a line to history only when it is non-empty
  // (anything before its newline): a blank line is skipped, while a
  // whitespace-only or comment-only line is kept.
  if (isLine && command.replaceAll('\n', '') !== '') {
    io.stdout = stdoutBytes
    io.stderr = stderrBytes
    // Joined, not raced: a fast store still records the line before the
    // caller reads history, and a stalled one releases the caller.
    await runCancellable(
      history !== null
        ? history.end(io, opRecords)
        : env.observer.logResult(
            await shown(io, frame.judged ? undefined : options.sink),
            opRecords,
            targetSession.sessionId,
            effectiveSession.cwd,
            options.lineHandle?.id.value,
          ),
      killed,
    )
  }
  // The line finished and the abort landed on the record: the answer is
  // still the abort, as it is for one that lands on the drain.
  if (executionFailure === undefined && killed?.aborted === true) {
    executionFailure = { error: makeAbortError(killed) }
  }

  if (executionFailure !== undefined && (callerError || killed?.aborted === true)) {
    // Statements before the abort may have stamped; an aborted
    // invocation is the caller's outcome, not the shell's. Only the
    // typed line's, though: a nested evaluation runs under whatever
    // signal the statement that launched it supplied, and `timeout`
    // supplies one of its own to stop the inner run at the deadline.
    // Restoring there would put the shell back to what the *inner*
    // line found, over the 124 the `timeout` statement just stamped,
    // which is how `timeout 0.2 sleep 5; echo $?` printed 0.
    if (isLine && killed?.aborted === true)
      restoreStatus(targetSession, statusBefore, lineStatusWriter(targetSession))
    throw executionFailure.error
  }
  return new ExecuteResult(stdoutBytes, stderrBytes, io.exitCode, io.decision)
}
