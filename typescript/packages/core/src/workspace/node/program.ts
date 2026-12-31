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

import { PipeClosed } from '../../io/errors.ts'
import { currentCaller, bindCaller } from '../../context/session_context.ts'
import { isFsError } from '../../errors/fs.ts'
import { CommandTimeoutError } from '../../errors/types.ts'
import { asyncChain } from '../../io/stream.ts'
import { activeRecords } from '../../observe/context.ts'
import { underLineSpan } from '../../observe/observer.ts'
import { type ByteSource, IOResult, materialize } from '../../io/types.ts'
import { encodeText } from '../../shell/bytes.ts'
import type { CallStack } from '../../shell/call_stack.ts'
import { Channel, type JobConsole, type StreamOwner } from '../../shell/console/index.ts'
import { SIGPIPE_STATUS } from '../../shell/constants.ts'
import { DiscardSignal, ExitSignal } from '../../shell/errors.ts'
import { getText, isBackgrounded, sameLine, sourceRow } from '../../shell/helpers.ts'
import { pipelineTransparent } from '../../shell/node_kind.ts'
import { PARSED_WORDS } from '../../shell/parse/constants.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { NodeType as NT } from '../../shell/types.ts'
import { concat } from '../../stdlib/bytes.ts'
import type { EvaluationContext } from '../evaluation.ts'
import { expandingAliases } from '../executor/builtins/alias/alias.ts'
import { divertStatement, divertedFile, landLate } from '../executor/builtins/exec/index.ts'
import type { ExecuteNodeFn } from '../executor/command/types.ts'
import type { ExecuteNodeDeps } from '../executor/deps.ts'
import { carried, isUnwinding, LoopSignal, quickLine, type Unwinding } from '../executor/control.ts'
import { handleBackground, runProgram as runForked } from '../executor/background.ts'
import {
  asWritten,
  errexitActs,
  failedRead,
  fd0Binding,
  land,
  recording,
  recordJobs,
  recordStatus,
  statementOutput,
  StatementRecorder,
  statementStdin,
} from '../executor/statement.ts'
import { errTrapArmed, runErrTrap, runExitTrap, runSignalTraps } from '../executor/traps.ts'
import type { ExecuteFn } from '../expand/types.ts'
import type { LineHistory } from '../history/line.ts'
import type { SessionState } from '../session/session.ts'
import { ExecutionNode } from '../types.ts'
import { commandsHeld } from './admission.ts'
import { isControlFlowError } from '../workspace/failure.ts'
import { getLogger } from '../../utils/log.ts'
import type { RedirectResult } from '../../context/types.ts'
import { compareCodePoints } from '../../stdlib/str.ts'

const logger = getLogger('mirage.workspace.node.program')

/**
 * Launch a job as the statement it is: what jobs write meanwhile, the job
 * itself as it runs first (`handleBackground`) included, goes into a recorder
 * of the launch's own and lands among what the shell's statements write, as
 * any statement's does (`recordJobs`), behind what they wrote before it. A
 * closed pipe ends the job that wrote to it, so the shell goes on. A shell that
 * cannot fork the job gives the signal that ends it in place of the launch's
 * result. `recorder` is the launch's.
 */
export async function recordedLaunch(
  recorder: StatementRecorder,
  allStdout: (ByteSource | null)[],
  mergedIo: IOResult,
  launch: () => Promise<RedirectResult>,
): Promise<[RedirectResult | ExitSignal, IOResult]> {
  recorder.outputFile = divertedFile(recorder.session, recorder.sink)
  const leave = recordJobs(recorder.session, recorder)
  try {
    const launched = await launch().catch((err: unknown) => {
      if (err instanceof ExitSignal) return err
      throw err
    })
    let landed = mergedIo
    try {
      landed = await landLate(recorder, leave, allStdout, mergedIo)
    } catch (err) {
      if (!(err instanceof PipeClosed)) throw err
      logger.debug?.('job: its output found a closed pipe')
      await recorder.close()
    }
    return [launched, landed]
  } finally {
    leave()
    await recorder.files.keep()
  }
}

/** Run one statement of a program to the end of its output. */
async function statement(
  recurse: ExecuteNodeFn,
  child: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  recorder: StatementRecorder,
): Promise<RedirectResult> {
  return drained(
    await recording(recorder, recorder.files, () =>
      recurse(child, context, stdin, callStack, { sink: recorder }),
    ),
  )
}

/**
 * A statement's output read to its end. Lazy reads can fail on the first pull
 * (e.g. a backend size guard), which is the command's failure, not a crash.
 */
async function drained([source, io, ran]: RedirectResult): Promise<RedirectResult> {
  try {
    return [await materialize(source), io, ran]
  } catch (err) {
    if (isControlFlowError(err) || err instanceof CommandTimeoutError) throw err
    if (isFsError(err)) await failedRead(io, err, ran)
    else {
      io.stderr = concat([
        await materialize(io.stderr),
        encodeText(`${err instanceof Error ? err.message : String(err)}\n`),
      ])
      io.exitCode = 1
    }
    ran.exitCode = io.exitCode
    return [null, io, ran]
  }
}

/**
 * Runs a line's statements on the session's shell (`handleLine`): the
 * statements, what they read and where they write.
 */
export type LineWalk = (
  statements: readonly TSNodeLike[],
  stdin: ByteSource | null,
  sink: JobConsole,
) => Promise<[ByteSource | null, IOResult, ExecutionNode, number | null]>

/**
 * Execute program node (root / semicolon-separated).
 *
 * `deps.dispatch` is the dispatcher, threaded so an active `exec` redirect
 * can send each statement's output to its file. `deps.handed` and the
 * registry's `decisions` are the line's hand-off and what holds it, for a
 * background job to borrow. `deps.sink` takes each statement's output as it
 * finishes, in the order it was written, instead of the result. The outermost program of a
 * session's line routes what a statement wrote to the session's terminal
 * through a copy (`exec 3>&1`); a nested one (`eval`, `source`) leaves that
 * to it. An `inline` program runs on its caller's frames (`eval`, `source`,
 * an alias, `$( )`), so an `exit`, `return`, `break` or `continue` goes on
 * into the caller, after what the program wrote; any other program is a
 * shell of its own and ends there, running its EXIT action through
 * `deps.executeFn`. Either resumes at its next line after an error that
 * discards one, unless it runs in a child shell. `set -n` stops the loop at
 * the next statement, so a later `set +n` never runs. `set -v` echoes each
 * input line once, as the first statement on it runs, from the line after
 * the last one echoed, comments and blank lines included, so `set -v; echo
 * a` echoes nothing. An ERROR node, the rest of a line the parser refused,
 * is skipped. A line whose statements the session's shell runs every one of
 * itself runs there through `walk`, as one statement, the loop running on
 * from any statement the shell hands back.
 */
export async function executeProgram(
  deps: ExecuteNodeDeps,
  recurse: ExecuteNodeFn,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  inline = false,
  walk: LineWalk | null = null,
): Promise<RedirectResult> {
  const session = context.session
  // Every program loop is one parse, which is the unit bash's alias rule
  // counts in: an alias defined on this parse and row is not expanded by
  // a use on the same parse and row. Restored on the way out so a nested
  // parse (`eval`, `source`, `bash -c`) does not leave its id behind.
  session.parseSeq += 1
  const outerParse: [number, number, number, SessionState['lineRows'], TSNodeLike | null] = [
    session.parseCurrent,
    session.parseRow,
    session.lineRow,
    session.lineRows,
    session.lineNode,
  ]
  session.parseCurrent = session.parseSeq
  const [start, lineStart] = parseRows(session, inline)
  session.parseFrom = null
  session.parseRow = start
  session.lineRow = lineStart
  session.lineRows = session.reread ? rereadLines(node) : null
  session.reread = false
  const root = !session.lineOpen
  session.lineOpen = true
  try {
    return await runProgram(
      deps,
      recurse,
      node,
      context,
      stdin,
      callStack,
      root ? session.terminal : null,
      inline,
      walk,
    )
  } finally {
    ;[session.parseCurrent, session.parseRow, session.lineRow, session.lineRows, session.lineNode] =
      outerParse
    if (root) {
      session.lineOpen = false
      session.errexitExiting = false
    }
  }
}

async function runProgram(
  deps: ExecuteNodeDeps,
  recurse: ExecuteNodeFn,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  own: StreamOwner | null = null,
  inline = false,
  walk: LineWalk | null = null,
): Promise<RedirectResult> {
  const session = context.session
  const { dispatch, jobTable } = deps
  const handed = deps.handed ?? null
  const decisions = deps.registry.decisions
  const sink = deps.sink ?? null
  const children = node.children
  const allStdout: (ByteSource | null)[] = []
  let mergedIo = new IOResult()
  let lastExec = new ExecutionNode({ command: '', exitCode: 0 })
  const ran: ExecutionNode[] = []
  // The text starts at the first statement's row, after the blank rows an
  // input read again keeps before it.
  const firstRow = node.startPosition?.row ?? 0
  const sourceLines = [...Array<string>(firstRow).fill(''), ...getText(node).split('\n')]
  let echoedRow = firstRow - 1
  const bound = fd0Binding(session)
  // bash reads its input a line at a time: lines before one it refuses
  // run first, and a line after a change to what it parses with (an alias
  // of a reserved word, `extglob`) is read with it.
  const reader = (node.parent ?? null) === null ? deps.executeFn : null
  const refused = reader !== null ? refusedRow(node) : null
  const parsed = reader !== null ? parseState(session) : null
  // A typed line bash's reader reads as several commands is recorded a
  // command at a time, as its root reaches each.
  const history = currentCaller().history
  const reading = history?.reads(node) === true ? history : null
  // Traps run after the statement that triggered them.
  const executeFn: ExecuteFn =
    reading === null
      ? deps.executeFn
      : (command, opts) => underLineSpan(reading.span, () => deps.executeFn(command, opts))
  let lastRow = -1

  let i = 0
  const statements =
    walk !== null && refused === null && reading === null
      ? children.filter((child) => child.isNamed === true && child.type !== NT.COMMENT)
      : []
  // A signal that arrived waits for the next statement to end, so the line
  // runs statement by statement while one waits.
  const first = statements[0]
  if (
    walk !== null &&
    first !== undefined &&
    session.pendingSignals.size === 0 &&
    session.fatalSignal === null &&
    quickLine(session, statements) &&
    !(await commandsHeld(session, deps.registry, context.frame.routing))
  ) {
    let ended = first
    const recorder = new StatementRecorder(session, sink, own, dispatch)
    recorder.outputFile = divertedFile(session, sink)
    const leave = recordJobs(session, recorder)
    try {
      const [stdout, io, walked, rest] = await recording(recorder, recorder.files, () =>
        walk(statements, statementStdin(session, stdin, bound), recorder),
      )
      if (rest !== 0) {
        ended = (rest === null ? statements[statements.length - 1] : statements[rest - 1]) ?? first
        echoedRow = lastRow = ended.endPosition?.row ?? lastRow
        const next = rest === null ? undefined : statements[rest]
        i = next === undefined ? children.length : children.indexOf(next)
        lastExec = walked
        ran.push(walked)
        if (rest === null) recordStatus(session, io.exitCode, true)
        const written = await divertStatement(
          recorder,
          await statementOutput(recorder, stdout, io),
          io,
          first,
          '',
        )
        mergedIo = await land(written, sink, allStdout, mergedIo)
        mergedIo = await mergedIo.merge(io)
      }
      mergedIo = await landLate(recorder, leave, allStdout, mergedIo)
      if (rest !== 0) {
        mergedIo = await land(
          await runSignalTraps(
            executeFn,
            session,
            statementStdin(session, stdin, bound),
            callStack,
            sink,
          ),
          sink,
          allStdout,
          mergedIo,
        )
      }
    } catch (err) {
      if (!isUnwinding(err)) throw err
      mergedIo = await land(
        await divertStatement(
          recorder,
          await statementOutput(recorder, null, new IOResult()),
          new IOResult(),
          ended,
          '',
        ),
        sink,
        allStdout,
        mergedIo,
      )
      mergedIo = await landLate(recorder, leave, allStdout, mergedIo)
      let resumes: boolean
      ;[resumes, mergedIo, lastExec] = await unwound(
        err,
        ended,
        context,
        statementStdin(session, stdin, bound),
        callStack,
        recorder,
        inline,
        executeFn,
        allStdout,
        mergedIo,
      )
      ran.push(lastExec)
      i = resumes ? nextLine(node, children, children.indexOf(ended)) : children.length
    } finally {
      leave()
      await recorder.files.keep()
    }
  }
  while (i < children.length) {
    const child = children[i]
    if (child === undefined) break
    const startRow = child.startPosition?.row ?? 0
    const endRow = child.endPosition?.row ?? startRow
    const reread =
      reader !== null &&
      child.isNamed === true &&
      child.type !== NT.COMMENT &&
      ((refused !== null && endRow >= refused) ||
        (parsed !== null && lastRow >= 0 && startRow > lastRow && parseState(session) !== parsed))
    if (
      !reread &&
      (child.isNamed !== true || child.type === NT.COMMENT || child.type === NT.ERROR)
    ) {
      i += 1
      continue
    }
    if (session.shellOptions.noexec === true) break
    if (reading !== null) await reading.reach(child, session, activeRecords() ?? [])
    if (!reread && startRow > echoedRow) {
      const first = echoedRow + 1
      const last = child.endPosition?.row ?? startRow
      if (session.shellOptions.verbose === true && last >= first) {
        const text = sourceLines.slice(first, last + 1).join('\n')
        mergedIo = await land(
          [[Channel.STDERR, encodeText(`${text}\n`), false]],
          sink,
          allStdout,
          mergedIo,
        )
      }
      echoedRow = last
    }

    lastRow = endRow
    if (!reread && isBackgrounded(child)) {
      const [launched, landed] = await recordedLaunch(
        new StatementRecorder(session, sink, own, dispatch),
        allStdout,
        mergedIo,
        () =>
          underLineSpan(reading?.span, () =>
            handleBackground(
              recurse,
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
          ),
      )
      mergedIo = landed
      if (launched instanceof ExitSignal) {
        // A job the shell cannot fork ends the line, as a failed fork(2)
        // ends bash's.
        mergedIo = await mergedIo.merge(
          new IOResult({ exitCode: launched.exitCode, stderr: launched.stderr }),
        )
        mergedIo.exitCode = launched.exitCode
        recordStatus(session, launched.exitCode)
        lastExec = new ExecutionNode({
          command: child.text,
          exitCode: launched.exitCode,
          stderr: launched.stderr,
        })
        ran.push(lastExec)
        break
      }
      const [bgStdout, bgIo, bgExec] = launched
      lastExec = bgExec
      ran.push(lastExec)
      // Launching a job is itself a statement: bash sets $? to 0
      // (the launch status), so `false; cmd & echo $?` prints 0.
      recordStatus(session, bgIo.exitCode)
      if (bgStdout !== null) allStdout.push(bgStdout)
      mergedIo = await mergedIo.merge(bgIo)
      i += 2
      continue
    }

    const at = i
    i += 1
    const armed = errTrapArmed(session)
    const recorder = new StatementRecorder(session, sink, own, dispatch)
    recorder.outputFile = divertedFile(session, sink)
    const leave = recordJobs(session, recorder)
    let io: IOResult
    try {
      // `exec < file` feeds the shell's stdin: a later `read` or `while
      // read` sees it, and each statement reads on from where the one
      // before it stopped.
      const childStdin = statementStdin(session, stdin, bound)
      let stdout: ByteSource | null
      ;[stdout, io, lastExec] = reread
        ? await drained(
            await recording(recorder, recorder.files, () =>
              readOn(reader, node, child, session, childStdin, recorder, callStack, reading),
            ),
          )
        : await underLineSpan(reading?.span, () =>
            runForked(
              child,
              context,
              () => statement(recurse, child, context, childStdin, callStack, recorder),
              jobTable,
            ),
          )
      ran.push(lastExec)
      // What was read again stamped its own statuses.
      recordStatus(session, io.exitCode, reread || pipelineTransparent(child))
      // An `exec` redirect sends the shell's own output to a file: every
      // statement after the `exec` diverts here, so nothing bubbles to the
      // terminal and stderr lands in its own target.
      const written = await divertStatement(
        recorder,
        await statementOutput(recorder, stdout, io),
        io,
        child,
        lastExec.command ?? '',
      )
      mergedIo = await land(written, sink, allStdout, mergedIo)
      mergedIo = await mergedIo.merge(io)
      mergedIo = await land(
        await runErrTrap(
          executeFn,
          child,
          io.exitCode,
          session,
          armed && !reread,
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
          executeFn,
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
      if (!isUnwinding(err)) throw err
      // What it wrote before it left; the ERR action answering it left
      // after that was landed.
      mergedIo = await land(
        await divertStatement(
          recorder,
          await statementOutput(recorder, null, new IOResult()),
          new IOResult(),
          child,
          '',
        ),
        sink,
        allStdout,
        mergedIo,
      )
      mergedIo = await landLate(recorder, leave, allStdout, mergedIo)
      let resumes: boolean
      ;[resumes, mergedIo, lastExec] = await unwound(
        err,
        child,
        context,
        statementStdin(session, stdin, bound),
        callStack,
        recorder,
        inline,
        executeFn,
        allStdout,
        mergedIo,
      )
      ran.push(lastExec)
      if (resumes && !reread) {
        i = nextLine(node, children, at)
        continue
      }
      break
    } finally {
      leave()
      await recorder.files.keep()
    }
    if (errexitActs(child, io.exitCode, session)) {
      if (!inline) {
        mergedIo = await exitShell(
          executeFn,
          context,
          io.exitCode,
          statementStdin(session, stdin, bound),
          callStack,
          sink,
          allStdout,
          mergedIo,
        )
      }
      break
    }
    if (reread) break
  }
  if (reading !== null && i >= children.length) reading.read()

  // Statements run in turn are one `;` node, so the line's tree keeps every
  // command's result; what a caller reads of the program's own node (its
  // operands, whether it was refused or never opened) stays the last
  // statement's.
  if (ran.length > 1) {
    lastExec = new ExecutionNode({
      op: ';',
      exitCode: mergedIo.exitCode,
      children: ran,
      paths: lastExec.paths,
      refused: lastExec.refused,
      unopened: lastExec.unopened,
    })
  }
  const parts = allStdout.filter((part): part is ByteSource => part !== null)
  if (parts.length === 1 && parts[0] !== undefined) {
    return [parts[0], mergedIo, lastExec]
  }
  const combined = parts.length > 0 ? asyncChain(parts) : null
  return [combined, mergedIo, lastExec]
}

/**
 * The first statement after `children[i]` on a later line, where a
 * discarded line resumes. The parse has joined continued lines and folded
 * each heredoc body into its statement, so a newline between two statements
 * is a line break. Mirrors Python's _next_line.
 */
function nextLine(node: TSNodeLike, children: readonly TSNodeLike[], i: number): number {
  for (let j = i + 1; ; j++) {
    const before = children[j - 1]
    const after = children[j]
    if (before === undefined || after === undefined || !sameLine(node, before, after)) return j
  }
}

/**
 * Settle a signal that unwound out of a statement, or out of the ERR action
 * that answered it. bash's DISCARD resumes the loop at the next line with
 * `$?` at 1. An inline program carries anything else on into
 * its caller, after what it wrote; any other program ends its shell there:
 * `exit`, or an error bash treats as one. `recorder` is where the statement
 * wrote. Mirrors Python's _unwound.
 */
async function unwound(
  err: Unwinding,
  child: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  recorder: StatementRecorder,
  inline: boolean,
  executeFn: ExecuteFn | null,
  allStdout: (ByteSource | null)[],
  mergedIo: IOResult,
): Promise<[boolean, IOResult, ExecutionNode]> {
  const session = context.session
  const { sink } = recorder
  if (
    err instanceof DiscardSignal &&
    callStack?.subshell !== true &&
    session.shellOptions.errexit !== true
  ) {
    mergedIo = await land(
      await divertStatement(recorder, asWritten(err.stdout, err.stderr), new IOResult(), child, ''),
      sink,
      allStdout,
      mergedIo,
    )
    mergedIo.exitCode = err.exitCode
    recordStatus(session, err.exitCode)
    return [
      true,
      mergedIo,
      new ExecutionNode({ command: getText(child), exitCode: err.exitCode, stderr: err.stderr }),
    ]
  }
  if (err instanceof DiscardSignal) {
    // A line loop a child shell runs ends it on a discard with the
    // discard's own status: `( eval ': ${R:=x}' )` and `$( : ${R:=x} )`
    // end with 1, where the `( )` around a bare `: ${R:=x}` ends with 2.
    err.containedCode = err.exitCode
  }
  if (inline) {
    const parts = allStdout.filter((part): part is ByteSource => part !== null)
    throw await carried(err, parts.length > 0 ? asyncChain(parts) : null, mergedIo)
  }
  const looped = err instanceof LoopSignal
  const code = looped ? err.io.exitCode : err.exitCode
  const stderr = looped ? await materialize(err.io.stderr) : err.stderr
  // What the exit wrote, a trap action's output and exit's own
  // diagnostic, goes out before the EXIT action writes. A write of it that
  // meets a closed pipe ends the shell with SIGPIPE, which runs the EXIT
  // action before it dies of it.
  try {
    mergedIo = await land(
      await divertStatement(recorder, asWritten(err.stdout, stderr), new IOResult(), child, ''),
      sink,
      allStdout,
      mergedIo,
    )
  } catch (landing) {
    if (!(landing instanceof PipeClosed)) throw landing
    await exitShell(executeFn, context, SIGPIPE_STATUS, stdin, callStack, sink, allStdout, mergedIo)
    throw landing
  }
  mergedIo = await mergedIo.merge(new IOResult({ exitCode: code }))
  mergedIo = await exitShell(executeFn, context, code, stdin, callStack, sink, allStdout, mergedIo)
  recordStatus(session, mergedIo.exitCode)
  return [false, mergedIo, new ExecutionNode({ command: 'exit', exitCode: mergedIo.exitCode })]
}

/**
 * End this shell with `code`, running its EXIT action after what it wrote
 * (`allStdout`, extended in place), writing where `sink` takes the shell's
 * output as it runs, and return its result with the status the shell ends
 * with.
 */
async function exitShell(
  executeFn: ExecuteFn | null,
  context: EvaluationContext,
  code: number,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  sink: JobConsole | null,
  allStdout: (ByteSource | null)[],
  mergedIo: IOResult,
): Promise<IOResult> {
  const session = context.session
  session.shellExited = true
  const cleanup = await runExitTrap(executeFn, session, code, stdin, callStack, sink)
  if (cleanup === null) {
    mergedIo.exitCode = code
    return mergedIo
  }
  allStdout.push(cleanup.stdout)
  const merged = await mergedIo.merge(new IOResult({ stderr: cleanup.stderr }))
  merged.exitCode = cleanup.exitCode
  return merged
}

/**
 * Where the parse about to run starts: its row in the text that spelled it
 * (`parseRow`) and the same row as `$LINENO` counts it (`lineRow`). A sourced
 * file and the rest of an input read again start where `parseFrom` says; a
 * nested parse (`eval`, a backtick) numbers on from the row the running
 * command ends on, as bash's reader stands there, and a `$( )` or `<( )` body
 * from the running command's own line; any other at 0. Mirrors Python's
 * parse_rows.
 */
export function parseRows(session: SessionState, inline: boolean): [number, number] {
  if (session.parseFrom !== null) return [session.parseFrom, session.parseFrom]
  const running = session.lineNode
  if (!inline || running === null) return [0, 0]
  const ends = sourceRow(running, true)
  if (session.reread) return [session.parseRow + ends, session.lineNumber - 1]
  return [session.parseRow + ends, session.lineRow + session.countedLine(running, true)]
}

/**
 * The line a `$( )` or `<( )` body numbers each of its nodes by, and the line
 * each ends on, by id, on from the command running it: bash reads the body
 * again as it prints it (`ShellTree.rereadLines`). Mirrors Python's
 * reread_lines.
 */
export function rereadLines(node: TSNodeLike): ReadonlyMap<number, readonly [number, number]> {
  return node.rereadLines?.() ?? new Map()
}

/**
 * The row of the first line a parsed input's refusal belongs to, when lines
 * bash reads and runs come before it: bash reads its input a line at a
 * time, so those run first and the rest is read again from that row
 * (`readOn`). Null when the input is refused from its first line, or not
 * at all. Mirrors Python's refused_row.
 */
export function refusedRow(node: TSNodeLike): number | null {
  if (node.error === null) return null
  const statements = node.children.filter((c) => c.isNamed === true && c.type !== NT.COMMENT)
  const last = statements[statements.length - 1]
  if (last?.type !== NT.ERROR) return null
  const refused = last.startPosition?.row ?? 0
  const first = statements.find((c) => (c.endPosition?.row ?? 0) >= refused)
  const row = first?.startPosition?.row ?? refused
  if (!statements.some((c) => (c.endPosition?.row ?? 0) < row)) return null
  return row
}

/**
 * What a later line's parse depends on: the aliases expanding now of the
 * words the parser reads as syntax, and `extglob`. Any other alias expands
 * as its command runs. Mirrors Python's _parse_state.
 */
function parseState(session: SessionState): string {
  const names = [...expandingAliases(session)].filter((name) => PARSED_WORDS.has(name))
  return JSON.stringify([names.sort(compareCodePoints), session.shopts.extglob ?? false])
}

/**
 * Read the input again from `child` on, as bash reads its next line: with
 * the aliases as they are now, and refused there if bash refuses it. The
 * rows before it stay as blank lines, so its diagnostics and `$LINENO`
 * keep their numbers. Mirrors Python's _read_on.
 */
async function readOn(
  executeFn: ExecuteFn,
  node: TSNodeLike,
  child: TSNodeLike,
  session: SessionState,
  stdin: ByteSource | null,
  sink: JobConsole | null,
  callStack: CallStack | null,
  reading: LineHistory | null,
): Promise<[ByteSource | null, IOResult, ExecutionNode]> {
  const original = node.sourceText ?? node.text
  const at = node.offsets?.[child.startIndex ?? 0] ?? child.startIndex ?? 0
  const rest = original.slice(at)
  const rows = original.slice(0, at).split('\n').length - 1
  const run = async (): Promise<IOResult> => {
    session.parseFrom = session.parseRow
    try {
      return await executeFn('\n'.repeat(rows) + rest, {
        sessionId: session.sessionId,
        stdin,
        ...(sink === null ? {} : { sink }),
        ...(callStack === null ? {} : { callStack }),
      })
    } finally {
      session.parseFrom = null
    }
  }
  // The root the rest is read as takes the line's history over through
  // this call alone, never a job's root that runs meanwhile.
  const io =
    reading === null
      ? await run()
      : await bindCaller({ ...currentCaller(), history: reading.readOn(at - rows) }, run)
  return [io.stdout, io, new ExecutionNode({ command: rest, exitCode: io.exitCode })]
}
