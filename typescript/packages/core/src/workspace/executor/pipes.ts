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

import type { RedirectResult } from '../../context/session_context.ts'
import { currentCaller, setCurrentEvaluation, whilePaused } from '../../context/session_context.ts'
import { share } from '../../io/async_line_iterator.ts'
import { LineEnded, PipeClosed } from '../../io/errors.ts'
import { CAPACITY } from '../../io/pipe.ts'
import { asyncChain, closeQuietly, discardIo, discardStreams } from '../../io/stream.ts'
import type { ByteSource } from '../../io/types.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { letRunFirst } from '../../io/yield_budget.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import type { ProcessHandle } from '../../execution/process/handle.ts'
import { isAborting } from '../../errors/fs.ts'
import { CallStack } from '../../shell/call_stack.ts'
import { type JobConsole, JobOutput } from '../../shell/console/index.ts'
import { PipeConsole } from '../../shell/console/pipe.ts'
import { Channel } from '../../shell/console/types.ts'
import {
  FD_STDERR,
  FD_STDIN,
  FD_STDOUT,
  OUTPUT_FDS,
  SIGPIPE,
  SIGPIPE_STATUS,
} from '../../shell/constants.ts'
import { ExitSignal, ReturnSignal } from '../../shell/errors.ts'
import { getRedirects, isBackgrounded } from '../../shell/helpers.ts'
import { type JobTable, JobWaits } from '../../execution/job/index.ts'
import { connectionRunsRight, pipelineStageForks, simpleCommand } from '../../shell/node_kind.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { NodeType as NT } from '../../shell/types.ts'
import { abortable, makeAbortError, mergeSignals } from '../../utils/abort.ts'
import { asyncContextIsolatesTasks } from '../../utils/async_context.ts'
import { concat } from '../../utils/bytes.ts'
import { childContext, type EvaluationContext } from '../evaluation.ts'
import type { ExecuteFn } from '../expand/types.ts'
import type { ExecuteNodeDeps } from './deps.ts'
import type { PipeWriter } from '../frame.ts'
import type { SessionState } from '../session/session.ts'
import { ExecutionNode } from '../types.ts'
import { recordedLaunch } from '../node/program.ts'
import {
  divertStatement,
  divertedFile,
  landFiles,
  landLate,
  ownOutput,
} from './builtins/exec/index.ts'
import type { ExecuteNodeFn } from './command/types.ts'
import { carried, ended, isUnwinding, LoopSignal, takeStderr, takeStdout } from './control.ts'
import { PipeRecorder } from './redirect.ts'
import {
  handleBackground,
  oneProgram,
  programText,
  programWords,
  pump,
  reportReaped,
  runProgram,
  startShell,
} from './background.ts'
import {
  answerClosed,
  asWritten,
  carryStatus,
  errexitActs,
  fd0Binding,
  finishStatement,
  ignoringErrexit,
  land,
  nestedShell,
  outsideOf,
  recording,
  recordJobs,
  recordStatus,
  statementOutput,
  StatementRecorder,
  statementStdin,
  writerForks,
} from './statement.ts'
import {
  endShell,
  errTrapArmed,
  inheritTraps,
  runErrTrap,
  runExitTrap,
  runSignalTraps,
  startJobTraps,
} from './traps.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.executor.pipes')

/**
 * Whether a stage is one shell bash runs as the stage itself: a subshell, or
 * a nested shell it execs (`nestedShell`), which a signal to the stage then
 * ends with it. Mirrors Python's _shell_stage.
 */
function shellStage(cmd: TSNodeLike, session: SessionState): boolean {
  return cmd.type === NT.SUBSHELL || nestedShell(cmd, session)
}

/**
 * Pass the last stage's output on to the shell's own fd. What the stage wrote
 * before that fd's reader left is lost with it, as a kernel pipe's unread
 * bytes are, and the relay ends there: the stage meets the closed pipe at its
 * next write (`PipeConsole`), never its shell. Mirrors Python's `_relay`.
 *
 * @param sink where the pipeline writes.
 * @param last the last stage's output.
 */
async function relay(sink: JobConsole, last: ByteSource | null): Promise<null> {
  try {
    await pump(sink, Channel.STDOUT, last)
  } catch (error) {
    if (!(error instanceof PipeClosed) || error instanceof LineEnded) throw error
    logger.debug?.('pipeline: its reader left before taking its output')
  }
  return null
}

/**
 * The writer of the pipe each stage reads, by its program's words, each
 * linked to the writer of the pipe that program reads in turn
 * (`PipeWriter.upstream`), so the stage after a middle one places it as its
 * own run does; the first stage keeps the one it was handed. Mirrors
 * Python's `_stage_writers`.
 *
 * @param commands the stages.
 * @param inputs the input each stage reads.
 * @param first the writer of the pipe the first stage reads, if any.
 * @param session the shell running the pipeline.
 * @param named the stages run as processes, whose programs' words are known.
 */
function stageWriters(
  commands: readonly TSNodeLike[],
  inputs: readonly (ByteSource | null)[],
  first: PipeWriter | null,
  session: SessionState,
  named: boolean,
): (PipeWriter | null)[] {
  const writers: (PipeWriter | null)[] = [first]
  for (let i = 1; i < commands.length; i++) {
    const before = commands[i - 1]
    const words = before === undefined || !named ? null : programWords(before, session)
    const stream = inputs[i] ?? null
    writers.push(
      words === null || words.length === 0 || stream === null
        ? null
        : {
            pipe: stream,
            words,
            cwd: session.cwd,
            placed: false,
            machine: null,
            pinned: false,
            upstream: writers[i - 1] ?? null,
          },
    )
  }
  return writers
}

/**
 * Run the one statement a shell was forked for, a pipeline stage or a job,
 * sending what it writes where the shell's own `exec` moves it (`{ exec >f;
 * echo a; } | cat`), as a subshell's loop does. `run` runs the statement,
 * given where it writes, and `sink` is where the shell writes. Mirrors
 * Python's forked_statement.
 */
export async function forkedStatement(
  run: (console: JobConsole) => Promise<RedirectResult>,
  session: SessionState,
  dispatch: DispatchFn,
  sink: JobConsole,
): Promise<RedirectResult> {
  session.lineOpen = true
  const forward = new Map([...OUTPUT_FDS.keys()].map((channel) => [channel, channel]))
  const recorder = new PipeRecorder(dispatch, session, new Map(), forward, sink, true)
  recorder.own = session.terminal
  const landed = (): Promise<Set<Channel>> =>
    landFiles(recorder.files, session, (line) => recorder.emit(Channel.STDERR, line))
  return recording(recorder, recorder.files, async () => {
    try {
      const [stdout, io, ran] = await run(recorder)
      await pump(recorder, Channel.STDOUT, stdout, io)
      await pump(recorder, Channel.STDERR, io.stderr)
      io.stderr = null
      if ((await landed()).has(Channel.STDOUT)) io.exitCode = 1
      return [null, io, ran]
    } catch (error) {
      if (!isUnwinding(error)) throw error
      await pump(recorder, Channel.STDOUT, await takeStdout(error))
      await pump(recorder, Channel.STDERR, await takeStderr(error))
      await landed()
      throw error
    } finally {
      await recorder.files.keep()
    }
  })
}

/**
 * Run a pipeline, each stage a child shell, a process of `jobTable`'s with a
 * job list of its own. What a stage writes to a stream from outside the
 * pipeline (`3>&1` around it) goes past its pipe.
 */
export async function handlePipe(
  executeNode: ExecuteNodeFn,
  commands: readonly TSNodeLike[],
  stderrFlags: readonly boolean[],
  context: EvaluationContext,
  dispatch: DispatchFn,
  stdin: ByteSource | null = null,
  callStack: CallStack | null = null,
  signal?: AbortSignal,
  jobTable?: JobTable,
  // Each stage is a child shell, which runs its own EXIT action through
  // this when it ends.
  executeFn: ExecuteFn | null = null,
  bufferBytes = CAPACITY,
  // Where the statement's output goes as it arrives; the last stage
  // streams into it instead of being collected first.
  sink?: JobConsole,
): Promise<RedirectResult> {
  const session = context.session
  const processes = jobTable?.processes
  // Reassociated pipelines can enter here without executeNode resetting
  // the parent. An exemption belongs to the preceding statement only;
  // the caller applies this pipeline's own negation after it finishes.
  session.errexitImmune = false
  const outside = outsideOf(session, sink ?? null)
  const pipes = commands.map(
    (_, i) =>
      new PipeConsole(
        stderrFlags[i] === true,
        bufferBytes,
        whilePaused,
        sink,
        i === commands.length - 1,
        outside,
      ),
  )
  const ios: IOResult[] = commands.map(() => new IOResult())
  // A stage the top shell forks for a simple command is that command's
  // shell; one a child shell forks is a child of a child.
  const forked = callStack?.subshell === true
  const childNodes: ExecutionNode[] = commands.map(() => new ExecutionNode())
  const abort = new AbortController()
  const parentSignal = mergeSignals(signal, context.frame.abortSignal)
  const onAbort = (): void => {
    abort.abort(parentSignal?.reason)
    for (const pipe of pipes) pipe.closeReader()
    // The shell's own fd 0 outlives the line, as bash's does.
    if (stdin !== session.execStdin) void discardStreams(stdin)
  }
  parentSignal?.addEventListener('abort', onAbort, { once: true })
  if (parentSignal?.aborted === true) onAbort()

  const inputs: (ByteSource | null)[] = [stdin, ...pipes.slice(0, -1).map((pipe) => pipe.stream())]
  const substitutions = context.substitutionPipes()
  for (const [i, pipe] of pipes.entries()) pipe.reads(inputs[i] ?? null, substitutions)
  const writers = stageWriters(
    commands,
    inputs,
    context.frame.pipeWriterOf(stdin),
    session,
    processes !== undefined,
  )
  let failed = false
  const tasks: Promise<void>[] = []
  const stages: (ProcessHandle | null)[] = commands.map(() => null)
  // The `break` or `continue` the last stage, run in this shell, unwound
  // with: it goes on past the pipeline once the other stages end, with what
  // they wrote, as bash waits for them; a `return` or `exit` there leaves at
  // once.
  const unwinding: LoopSignal[] = []
  const launch = (cmd: TSNodeLike, i: number): Promise<void> => {
    // Each segment is a child shell: bash forks one per stage, which a signal
    // stops on its own, its status 128 plus it, and which hands a QUIT to the
    // program it runs right now (`runProgram`).
    const backgroundPipeline = currentCaller().process?.pipeline === true
    const inParent = !pipelineStageForks(i === commands.length - 1, {
      lastpipe: session.shopts.lastpipe === true,
      monitor: session.shellOptions.monitor === true,
      backgroundPipeline,
    })
    const childEvaluation = inParent ? context : childContext(context, null, i === 0 ? stdin : null)
    const stopped = new AbortController()
    const stops = mergeSignals(abort.signal, stopped.signal) ?? abort.signal
    const child = childEvaluation.session
    if (!inParent) {
      inheritTraps(child)
      startJobTraps(child, backgroundPipeline && !simpleCommand(cmd))
      child.terminalOutput = session.terminalOutput && i === commands.length - 1
      const whole = cmd.type === NT.REDIRECTED_STATEMENT ? getRedirects(cmd)[0] : cmd
      childEvaluation.frame.ending = whole?.id ?? null
      if (i < commands.length - 1)
        ownOutput(child, stderrFlags[i] === true ? [FD_STDOUT, FD_STDERR] : [FD_STDOUT])
      childEvaluation.frame.abortSignal = mergeSignals(context.frame.abortSignal, stops) ?? stops
    }
    // A forked stage's `wait`, `kill` and `disown` know only the jobs it starts
    // itself. One that is a single command still lists its shell's in `jobs`
    // until that command runs (`dropsJobs`).
    let jobs: { jobTable?: JobTable } = {}
    if (!inParent && jobTable !== undefined) {
      const simple = simpleCommand(cmd)
      const own = jobTable.child(simple ? jobTable : null)
      if (simple) childEvaluation.frame.stageJobs = own
      jobs = { jobTable: own }
    }
    const runLine: ExecuteFn | null =
      executeFn === null ? null : (line, opts) => executeFn(line, { ...jobs, ...opts })
    const output = pipes[i]
    if (output === undefined) throw new Error('Missing pipeline segment')
    const upstream = pipes[i - 1]
    const input = inputs[i] ?? null
    const fedBy = childEvaluation.frame.stdinWriter
    if (i > 0) {
      childEvaluation.frame.stdin = input
      childEvaluation.frame.stdinWriter = writers[i] ?? null
    }
    const run = async (): Promise<void> => {
      let io = new IOResult()
      let childExec = new ExecutionNode({ command: cmd.text })
      const stageStack = inParent
        ? callStack
        : (callStack ?? new CallStack()).fork(true, simpleCommand(cmd) ? null : true)
      // A job a stage before the last starts writes into the pipe, and
      // the reader sees end of input only once the job has closed it, or
      // goes first.
      const waits =
        i < commands.length - 1
          ? new JobWaits(
              new JobOutput(output, child.terminal),
              session.jobOutput ?? session.tty.jobs,
              session.jobWaits,
              new Set(
                stderrFlags[i] === true ? [Channel.STDOUT, Channel.STDERR] : [Channel.STDOUT],
              ),
              () => output.readerGone(),
            )
          : null
      if (waits !== null) {
        child.jobOutput = waits.output
        child.jobWaits = waits
      }
      // bash dups the pipe onto its own fd 0 for the stage it runs itself and
      // puts fd 0 back after, so an `exec <` there ends with the stage; the
      // input it replaced stays open till then.
      const fd0 = {
        execStdin: session.execStdin,
        execStdinUnreadable: session.execStdinUnreadable,
        execStdinIdentity: session.execStdinIdentity,
      }
      const descriptor = session.descriptors.get(FD_STDIN)
      const borrowed = session.borrowed
      if (inParent && session.execStdin !== null)
        session.borrowed = [...borrowed, session.execStdin]
      // A stage that is a shell shares its input with its EXIT action.
      const stageInput = oneProgram(cmd, child) ? input : share(input)
      try {
        const statement = async (): Promise<RedirectResult> => {
          const running = (sink: JobConsole): Promise<RedirectResult> =>
            executeNode(cmd, childEvaluation, stageInput, stageStack, {
              sink,
              signal: stops,
              ...jobs,
            })
          if (!inParent) return forkedStatement(running, child, dispatch, output)
          const [out, ran, node] = await running(output)
          await pump(output, Channel.STDOUT, out, ran)
          return [null, ran, node]
        }
        const [stdout, result, execution] = inParent
          ? await statement()
          : await endShell(
              runLine,
              child,
              stageInput,
              stageStack,
              () => runProgram(cmd, childEvaluation, statement),
              output,
            )
        io = result
        childExec = execution
        await pump(output, Channel.STDOUT, stdout, io)
        await pump(output, Channel.STDERR, io.stderr)
        await waits?.join()
      } catch (error) {
        if (error instanceof PipeClosed) {
          // The stage the shell runs itself (`lastpipe`) writes as the shell,
          // which the closed pipe ends with it; a program it runs dies alone.
          if (inParent && !writerForks(cmd, child, io)) throw error
          io.exitCode = SIGPIPE_STATUS
        } else if (isUnwinding(error) && inParent) {
          if (!(error instanceof LoopSignal)) {
            const stderr = await output.snapshot(Channel.STDERR)
            throw await carried(error, null, new IOResult({ stderr }))
          }
          unwinding.push(error)
        } else if (isUnwinding(error)) {
          // A stage is a subshell: whatever unwinds ends it there, a simple
          // command the top shell forked as that shell would.
          const unwound = ended(error, simpleCommand(cmd) && !forked)
          io.exitCode = unwound.exitCode
          await pump(output, Channel.STDOUT, unwound.stdout)
          await pump(output, Channel.STDERR, unwound.stderr)
          await waits?.join()
        } else {
          // One a signal stopped closes its pipe as a killed child does: the
          // reader sees the end, not the stop.
          const killed = stopped.signal.aborted && isAborting(error)
          if (!killed) for (const pipe of pipes) pipe.quiet()
          output.end(killed ? undefined : error)
          throw error
        }
      } finally {
        upstream?.release()
        if (input !== null && !(input instanceof Uint8Array)) await closeQuietly(input)
        output.end()
        io.stderr = await output.snapshot(Channel.STDERR)
        ios[i] = io
        childNodes[i] = childExec
        if (failed) await discardIo(io)
        if (inParent) {
          childEvaluation.frame.stdinWriter = fedBy
          const left = session.openInputs()
          Object.assign(session, fd0)
          if (descriptor === undefined) session.descriptors.delete(FD_STDIN)
          else session.descriptors.set(FD_STDIN, descriptor)
          session.borrowed = borrowed
          await session.releaseInputs(left)
        } else await child.closeInputs()
      }
      await upstream?.settled()
    }
    const isolated = () =>
      asyncContextIsolatesTasks ? setCurrentEvaluation(childEvaluation, run) : run()
    if (inParent || processes === undefined) return isolated()
    const process = startShell(
      processes,
      session,
      programText(cmd, session) ?? cmd.text,
      async () => {
        await isolated()
        return ios[i]?.exitCode ?? 0
      },
      session.processId,
      () => {
        stopped.abort()
      },
      undefined,
      oneProgram(cmd, session),
      i === 0 ? null : (stages[i - 1]?.record.id.pid ?? null),
    )
    child.processId = process.record.id.pid
    stages[i] = process
    childEvaluation.frame.shell = shellStage(cmd, session) ? null : process
    return process.reap(parentSignal ?? null).then((code) => {
      const io = ios[i]
      if (io !== undefined) io.exitCode = code
    })
  }
  let lastStdout: ByteSource | null = null
  // What a stage writes without waiting, a process has written by the time its
  // reader can leave.
  letRunFirst()
  try {
    // A stage the session cannot fork ends the pipeline: the stages
    // already started are aborted below, as bash kills the pipeline.
    commands.forEach((cmd, i) => {
      tasks.push(launch(cmd, i))
    })
    const job = currentCaller().process
    if (job?.pipeline === true) job.setStages(stages.filter((stage) => stage !== null))
    const completed = Promise.all(tasks)
    // Attach the rejection handler before reading the last segment: an
    // upstream failure must settle the pipeline even if nobody reads it.
    const last = pipes[pipes.length - 1]?.stream() ?? null
    const reading = sink === undefined ? materialize(last) : relay(sink, last)
    const result = await abortable(Promise.all([reading, completed]), parentSignal)
    if (parentSignal?.aborted === true) throw makeAbortError(parentSignal)
    lastStdout = result[0]
  } catch (error) {
    failed = true
    throw error
  } finally {
    parentSignal?.removeEventListener('abort', onAbort)
    // Completed segments may leave cache streams for background drains.
    // Python only cancels unfinished tasks here; aborting a successful
    // pipeline would also cancel those streams after ownership passed on.
    if (failed) abort.abort()
    for (const pipe of pipes) pipe.closeReader()
    const settled = Promise.allSettled(tasks)
    if (!failed) await settled
    if (failed) {
      for (const io of ios) await discardIo(io)
      // The shell's own fd 0 outlives the line, as bash's does: the next
      // line reads on from it.
      await discardStreams(lastStdout, stdin === session.execStdin ? null : stdin)
    }
  }
  const [unwound] = unwinding
  if (unwound !== undefined) {
    const stderr = concat(await Promise.all(ios.map((io) => materialize(io.stderr))))
    throw await carried(unwound, lastStdout, new IOResult({ stderr }))
  }

  const lastIo = ios[ios.length - 1] ?? new IOResult()
  // Parked for the boundary that closes this statement to claim as
  // `${PIPESTATUS[@]}`: the raw per-segment statuses, before pipefail
  // rewrites the pipeline's own.
  session.pipeStatusPending = ios.map((io) => io.exitCode)
  const waited: [ProcessHandle, number, TSNodeLike][] = []
  commands.forEach((cmd, i) => {
    const stage = stages[i]
    if (stage !== null && stage !== undefined) waited.push([stage, ios[i]?.exitCode ?? 0, cmd])
  })
  // A background pipeline is the job, which its shell reports itself.
  if (waited.length > 0 && currentCaller().process?.pipeline !== true) reportReaped(context, waited)
  if (session.shellOptions.pipefail === true) {
    let rightmostFailure = 0
    for (let k = ios.length - 1; k >= 0; k--) {
      const code = ios[k]?.exitCode ?? 0
      if (code !== 0) {
        rightmostFailure = code
        break
      }
    }
    if (rightmostFailure !== 0) lastIo.exitCode = rightmostFailure
  }
  const mergedStderrParts: Uint8Array[] = []

  for (let i = 0; i < ios.length; i++) {
    const io = ios[i]
    const child = childNodes[i]
    if (io === undefined || child === undefined) continue
    child.exitCode = io.exitCode
    const stderrBytes = await materialize(io.stderr)
    if (stderrBytes.byteLength > 0) mergedStderrParts.push(stderrBytes)
  }

  if (mergedStderrParts.length > 0) {
    lastIo.stderr = concat(mergedStderrParts)
  }

  const execNode = new ExecutionNode({
    op: '|',
    exitCode: lastIo.exitCode,
    children: childNodes,
  })
  return [lastStdout, lastIo, execNode]
}

/**
 * Handle `&&` and `||`. The left command runs where `set -e` is ignored.
 * The right one is the list's own: the ERR action is armed as it starts
 * and answers its failure, which the statement holding the list then does
 * not. `sink` is where each side writes as it ends, which a signal's action
 * between them writes to as well. Mirrors Python's handle_connection.
 */
export async function handleConnection(
  executeNode: ExecuteNodeFn,
  left: TSNodeLike,
  op: string | null,
  right: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null = null,
  callStack: CallStack | null = null,
  executeFn: ExecuteFn | null = null,
  sink: JobConsole | null = null,
): Promise<RedirectResult> {
  const session = context.session
  const bound = fd0Binding(session)
  const [ranLeft, ranLeftIo, leftExec] = await runProgram(left, context, async () => {
    const [out, io, ran] = await ignoringErrexit(session, () =>
      executeNode(left, context, stdin, callStack),
    )
    return [await finishStatement(out, io, session, left), io, ran]
  })
  // A trapped signal the left command took is answered before the right one
  // runs, as bash answers one after each command.
  let caught: (ByteSource | null)[] = [ranLeft]
  let leftIo = ranLeftIo
  let leftRan = ranLeft
  try {
    const written = await runSignalTraps(
      executeFn,
      session,
      statementStdin(session, stdin, bound),
      callStack,
      sink,
    )
    if (written.length > 0 && sink !== null) {
      // What the left command wrote goes ahead of what the actions write, a
      // nested shell's returned rather than streamed.
      await pump(sink, Channel.STDOUT, leftRan)
      await pump(sink, Channel.STDERR, leftIo.stderr)
      leftRan = null
      leftIo.stderr = null
      caught = [null]
    }
    leftIo = await land(written, sink, caught, leftIo)
  } catch (err) {
    if (isUnwinding(err)) throw await carried(err, leftRan, leftIo)
    throw err
  }
  const leftBytes = caught.length > 1 ? asyncChain(caught) : leftRan
  const children = [leftExec]
  if (!connectionRunsRight(op, leftIo.exitCode)) {
    if (op === NT.AND) session.errexitImmune = true
    carryStatus(session)
    return [leftBytes, leftIo, new ExecutionNode({ op, exitCode: leftIo.exitCode, children })]
  }
  let rightBytes: ByteSource | null
  let rightIo: IOResult
  let rightExec: ExecutionNode
  const armed = errTrapArmed(session)
  try {
    // The right command closes here, so its ERR action reads its status and
    // `${PIPESTATUS[@]}`; the list's boundary claims them again once the
    // action is done.
    ;[rightBytes, rightIo, rightExec] = await runProgram(right, context, async () => {
      const [out, io, ran] = await executeNode(
        right,
        context,
        statementStdin(session, stdin, bound),
        callStack,
      )
      return [await finishStatement(out, io, session, right), io, ran]
    })
  } catch (err) {
    if (isUnwinding(err)) throw await carried(err, leftBytes, leftIo)
    throw err
  }
  children.push(rightExec)
  let merged = await leftIo.merge(rightIo)
  const outputs: (ByteSource | null)[] = [leftBytes, rightBytes]
  try {
    merged = await land(
      await runErrTrap(
        executeFn,
        right,
        rightIo.exitCode,
        session,
        armed,
        statementStdin(session, stdin, bound),
        callStack,
        rightExec,
      ),
      null,
      outputs,
      merged,
    )
  } catch (err) {
    if (isUnwinding(err)) throw await carried(err, asyncChain(outputs), merged)
    throw err
  }
  carryStatus(session)
  const combined = asyncChain(outputs)
  return [
    combined,
    merged,
    new ExecutionNode({ op: op ?? ';', exitCode: merged.exitCode, children }),
  ]
}

/**
 * End a subshell on an `exit` (or `${var:?}`), or the `return` of a
 * function it runs in, that left a statement or the ERR action answering
 * one: a subshell is its own shell, and the signal's status is the
 * subshell's. `recorder` holds what the statement wrote before it left.
 * Mirrors Python's _subshell_ended.
 */
async function subshellEnded(
  err: ExitSignal | ReturnSignal,
  recorder: StatementRecorder,
  statement: TSNodeLike,
  allStdout: (ByteSource | null)[],
  mergedIo: IOResult,
): Promise<[IOResult, ExecutionNode]> {
  // What the exit wrote, its diagnostic included, goes out before the EXIT
  // action writes.
  mergedIo = await land(
    await divertStatement(
      recorder,
      await statementOutput(recorder, err.stdout, new IOResult({ stderr: err.stderr })),
      new IOResult(),
      statement,
      '',
    ),
    recorder.sink,
    allStdout,
    mergedIo,
  )
  const status = ended(err).exitCode
  mergedIo = await mergedIo.merge(new IOResult({ exitCode: status }))
  mergedIo.exitCode = status
  recordStatus(recorder.session, status)
  return [mergedIo, new ExecutionNode({ command: '()', exitCode: status, stderr: err.stderr })]
}

/**
 * Run a subshell's body in the child shell its caller made.
 *
 * `body` is ALL subshell children, including the `&` tokens that mark
 * background statements (named-only lists would run `a & b`
 * synchronously and never set `$!`). Background jobs live in the
 * subshell's private `deps.jobTable` (bash forks: the parent's table never
 * sees them), and `executeNode` is bound to that same table so
 * `wait`/`kill`/`jobs` inside the body resolve against it. `deps.dispatch`
 * lets the subshell honor an `exec` redirect the way the program loop does;
 * the subshell is a child shell, so the redirect it installs is discarded
 * when the body ends. `deps.handed` is the line's hand-off, for a background
 * job to borrow, and the registry's `decisions` hold it. `deps.sink`
 * takes each statement's output as it finishes; the body is a shell of its
 * own, which routes what it wrote to its terminal through a copy, so a
 * program nested in it (`$( )`, `eval`) leaves that to it. `deps.executeFn`
 * runs the subshell's own EXIT action as it ends, bound to its private job table.
 */
export async function handleSubshell(
  deps: ExecuteNodeDeps,
  executeNode: ExecuteNodeFn,
  body: readonly TSNodeLike[],
  context: EvaluationContext,
  stdin: ByteSource | null = null,
  callStack: CallStack | null = null,
): Promise<RedirectResult> {
  const session = context.session
  const { dispatch, jobTable, executeFn } = deps
  const decisions = deps.registry.decisions
  const handed = deps.handed ?? null
  const sink = deps.sink ?? null
  inheritTraps(session)
  session.jobOutput = new JobOutput(session.jobOutput ?? session.tty.jobs, session.terminal)
  session.lineOpen = true
  // A child shell: `shift` or `set --` in it leaves the caller's
  // parameters alone, and it runs in none of the caller's loops.
  callStack = (callStack ?? new CallStack()).fork(false, true)
  const runAction: ExecuteFn = (action, opts) => executeFn(action, { ...opts, session })
  const allStdout: (ByteSource | null)[] = []
  let mergedIo = new IOResult()
  let lastExec = new ExecutionNode({ command: '()', exitCode: 0 })
  let died = false
  const bound = fd0Binding(session)
  let i = 0
  while (i < body.length) {
    const child = body[i]
    if (child?.isNamed !== true || child.type === NT.COMMENT) {
      i += 1
      continue
    }
    // `set -n` needs no arm here: `executeNode` refuses every node
    // while the option is on, so this loop simply runs a tail of
    // no-ops. The child owns the option, so it cannot leak to the parent.
    const isBg = isBackgrounded(child)
    const armed = errTrapArmed(session)
    if (isBg) {
      const [launched, landed] = await recordedLaunch(
        new StatementRecorder(session, sink, session.terminal, dispatch),
        allStdout,
        mergedIo,
        () =>
          handleBackground(
            executeNode,
            child,
            null,
            context,
            jobTable,
            dispatch,
            stdin,
            callStack,
            handed,
            decisions,
          ),
      )
      mergedIo = landed
      if (launched instanceof ExitSignal) {
        // A job the subshell cannot fork ends the subshell only, its
        // status the subshell's.
        mergedIo = await mergedIo.merge(
          new IOResult({ exitCode: launched.containedCode, stderr: launched.stderr }),
        )
        mergedIo.exitCode = launched.containedCode
        recordStatus(session, launched.containedCode)
        lastExec = new ExecutionNode({
          command: '()',
          exitCode: launched.containedCode,
          stderr: launched.stderr,
        })
        break
      }
      const [bgStdout, bgIo, bgExec] = launched
      if (bgStdout !== null) allStdout.push(bgStdout)
      mergedIo = await mergedIo.merge(bgIo)
      // Seed $? for later body commands (mirrors program loop).
      recordStatus(session, bgIo.exitCode)
      lastExec = bgExec
      i += 2
      continue
    }
    i += 1
    const recorder = new StatementRecorder(session, sink, session.terminal, dispatch)
    recorder.outputFile = divertedFile(session, sink)
    const leave = recordJobs(session, recorder)
    let io: IOResult
    try {
      const childStdin = statementStdin(session, stdin, bound)
      let stdout: ByteSource | null
      ;[stdout, io, lastExec] = await runProgram(child, context, async () => {
        const [out, ranIo, ran] = await recording(recorder, recorder.files, () =>
          executeNode(child, context, childStdin, callStack, { sink: recorder }),
        )
        return [await finishStatement(out, ranIo, session, child, ran), ranIo, ran]
      })
      const written = await divertStatement(
        recorder,
        await statementOutput(recorder, stdout, io),
        io,
        child,
        lastExec.command ?? '',
      )
      try {
        mergedIo = await land(written, sink, allStdout, mergedIo)
      } catch (err) {
        // A closed pipe ends a forked writer alone, with 141, unless it answers
        // itself (`tee -p`); the subshell's own write ends it below.
        if (!(err instanceof PipeClosed)) throw err
        if (
          sink === null ||
          !(await answerClosed(io, (channel, data) => sink.emit(channel, data)))
        ) {
          if (!writerForks(child, session, io)) throw err
          io.exitCode = SIGPIPE_STATUS
        }
        recordStatus(session, io.exitCode)
      }
      mergedIo = await mergedIo.merge(io)
      mergedIo = await land(
        await runErrTrap(
          runAction,
          child,
          io.exitCode,
          session,
          armed,
          statementStdin(session, stdin, bound),
          callStack,
          lastExec,
        ),
        sink,
        allStdout,
        mergedIo,
      )
      mergedIo = await landLate(recorder, leave, allStdout, mergedIo)
      mergedIo = await land(
        await runSignalTraps(
          runAction,
          session,
          statementStdin(session, stdin, bound),
          callStack,
          sink,
        ),
        sink,
        allStdout,
        mergedIo,
      )
    } catch (err) {
      // The subshell's own write met a closed pipe: SIGPIPE ends it.
      const sig = err instanceof PipeClosed ? new ExitSignal(SIGPIPE_STATUS) : err
      if (!(sig instanceof ExitSignal || sig instanceof ReturnSignal)) {
        await recorder.close()
        throw err
      }
      died = err instanceof PipeClosed
      ;[mergedIo, lastExec] = await subshellEnded(sig, recorder, child, allStdout, mergedIo)
      // A closed pipe takes nothing more; anything else drains what jobs
      // wrote meanwhile.
      if (!(err instanceof PipeClosed))
        mergedIo = await landLate(recorder, leave, allStdout, mergedIo)
      break
    } finally {
      leave()
      await recorder.files.keep()
    }
    if (errexitActs(child, io.exitCode, session)) break
  }
  // The EXIT action writes as the subshell's statements do, as it runs.
  const cleanup = await runExitTrap(
    runAction,
    session,
    mergedIo.exitCode,
    statementStdin(session, stdin, bound),
    callStack,
    sink,
  )
  await session.endSubstitutions()
  if (cleanup !== null) {
    mergedIo = await land(
      asWritten(await cleanup.materializeStdout(), await cleanup.materializeStderr()),
      sink,
      allStdout,
      mergedIo,
    )
    mergedIo.exitCode = cleanup.exitCode
    lastExec = new ExecutionNode({ command: '()', exitCode: cleanup.exitCode })
  }
  const process = currentCaller().process
  // Its process died of it, once its EXIT action ran.
  if (died && process !== null && process.record.id.pid === session.processId)
    process.programSignaled(SIGPIPE)
  const parts = allStdout.filter((part): part is ByteSource => part !== null)
  if (parts.length === 1 && parts[0] !== undefined) {
    return [parts[0], mergedIo, lastExec]
  }
  const combined = parts.length > 0 ? asyncChain(parts) : null
  return [combined, mergedIo, lastExec]
}
