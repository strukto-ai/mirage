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

import { strtodDouble } from '../../../../commands/builtin/utils/strtod.ts'
import { boundedDecimal } from '../../../../commands/builtin/utils/strtol.ts'
import { quoteText } from '../../../../commands/quote.ts'
import { renderHelp } from '../../../../commands/spec/help.ts'
import { parseShellOptions, SHELL_SPECS } from '../../../../commands/spec/shell.ts'
import { versionLine } from '../../../../commands/spec/standard.ts'
import { SYNOPSES } from '../../../../commands/spec/synopsis.ts'
import {
  ambiguousOptionError,
  missingValueError,
  unexpectedValueError,
  unknownOptionError,
  usageHint,
} from '../../../../commands/spec/usage.ts'
import type { RedirectResult } from '../../../../context/types.ts'
import { currentCaller, setProgramInvocation } from '../../../../context/session_context.ts'
import { ensureStream, OutputStream, yieldBytes } from '../../../../io/stream.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { IOResult, materialize, OutputState } from '../../../../io/types.ts'
import type { ProcessHandle } from '../../../../execution/process/handle.ts'
import { endsLine } from '../../../../shell/helpers.ts'
import { ProcessTable } from '../../../../execution/process/table.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { Channel, type JobConsole } from '../../../../shell/console/index.ts'
import { PipeConsole } from '../../../../shell/console/pipe.ts'
import { PIPE_CAPACITY } from '../../../../io/constants.ts'
import {
  CANNOT_EXECUTE_STATUS,
  CONTINUE_SIGNALS,
  NOT_FOUND_STATUS,
  SHELL_IGNORED_SIGNALS,
  SIGCHLD,
  SIGCONT,
  SIGKILL,
  SIGNALS,
  SIGPIPE_STATUS,
  SIGRTMAX,
  SIGRTMIN,
  SIGSTOP,
  STOP_SIGNALS,
  TIMEOUT_STATUS,
} from '../../../../shell/constants.ts'
import { STOP_WAIT_SECONDS } from '../../../../execution/job/constants.ts'
import { shellJoin } from '../../../../shell/join.ts'
import { signalReport } from '../../../../shell/signals.ts'
import { NodeType as NT, type TSNodeLike } from '../../../../shell/types.ts'
import { shellVoice } from '../../../../shell/voice.ts'
import { runCancellable } from '../../../../utils/abort.ts'
import { PathSpec } from '../../../../types.ts'
import { concat } from '../../../../stdlib/bytes.ts'
import { childContext, type EvaluationContext } from '../../../evaluation.ts'
import { execs, shellProgram } from '../../../lookup/lookup.ts'
import { execFailure, statBy } from '../../../lookup/search.ts'
import type { NamespaceLinks, StatPath } from '../../../../view/types.ts'
import type { MountRegistry } from '../../../mount/registry.ts'
import type { SessionState } from '../../../session/session.ts'
import { ExecutionNode } from '../../../types.ts'
import { programText } from '../../background.ts'
import { outsideOf, redirectedBody, reportedCommand } from '../../statement.ts'
import { brokenPipe } from '../../broken_pipe.ts'
import { ignoredSignals, ownAction } from '../../traps.ts'
import type { BuiltinCall } from '../types.ts'
import type { ExecuteFn } from '../../../expand/types.ts'
import { FORK_FAILED, SELF_KILLING_SIGNALS, SIGNAL_ALIASES, TIMEOUT_NAMES } from './constants.ts'
import { getLogger } from '../../../../utils/log.ts'
import { STRTOD, INT_MAX } from '../../../../commands/builtin/utils/constants.ts'
import { ENOENT_REASON } from '../../../../context/constants.ts'
import { abortable, atDeadline, SignalStop } from '../../../../stdlib/asyncio.ts'

const logger = getLogger('mirage.workspace.executor.builtins.timeout.timeout')

const UNIT_SECONDS: Readonly<Record<string, number>> = Object.freeze({
  '': 1,
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
})

const TIMED_OUT: unique symbol = Symbol('timed-out')

function refuse(stderr: Uint8Array, exitCode = 125): RedirectResult {
  return [
    null,
    new IOResult({ exitCode, stderr }),
    new ExecutionNode({ command: 'timeout', exitCode }),
  ]
}

function usageError(message: string): RedirectResult {
  // GNU timeout reserves 125 for its own failures; 124 means the
  // command was killed at the deadline.
  return refuse(encodeText(`timeout: ${message}\n${usageHint('timeout')}\n`))
}

/**
 * What leads GNU's report of a command timeout cannot run, before the reason.
 * Mirrors Python's `timeout_failure`.
 */
export function timeoutFailure(name: string): string {
  return `timeout: failed to run command '${quoteText(name)}'`
}

/** GNU's report of a command timeout finds nothing to run for. */
export function timeoutMissing(name: string): string {
  return `${timeoutFailure(name)}: No such file or directory\n`
}

/**
 * A timeout DURATION in seconds: a C float plus an optional s/m/h/d.
 *
 * GNU timeout 9.7 takes the longest C-locale floating-point number at the
 * front of the word, leading whitespace, an exponent, a hex float and inf
 * included; at most one suffix letter may follow, and a negative or NaN
 * interval is refused.
 */
export function durationSeconds(raw: string): number | null {
  const match = STRTOD.exec(raw)
  if (match === null) return null
  const multiplier = UNIT_SECONDS[raw.slice(match[0].length)]
  if (multiplier === undefined) return null
  const value = strtodDouble(match)
  if (!(value >= 0)) return null
  return (value === 0 ? 0 : value) * multiplier
}

// The offset after RTMIN or RTMAX: C blanks, then an optional sign, then
// decimal digits and nothing more (`RTMIN 2`, `RTMAX-01`; not `RTMIN+ 2`).
const RT_OFFSET = /^[ \t\n\v\f\r]*([+-]?)([0-9]+)$/

function decimal(digits: string): number | null {
  if (!/^[0-9]+$/.test(digits)) return null
  const value = boundedDecimal(digits, INT_MAX + 1n)
  return value === null ? null : Number(value)
}

/**
 * The signal a bare number names, as GNU timeout 9.7 reads one: 0 to 64
 * name themselves; 128 to 192 are a `$?` of 128 plus the signal, and from
 * 256 on only the low byte counts, which must then be 0 to 64 (`265` is
 * KILL, `384` nothing). Mirrors Python's _status_signal.
 */
function statusSignal(value: number): number | null {
  if (value <= SIGRTMAX) return value
  if (value < 256) return value >= 128 && value <= 128 + SIGRTMAX ? value - 128 : null
  const low = value % 256
  return low <= SIGRTMAX ? low : null
}

function realtime(name: string): number | null {
  for (const [base, start] of [
    ['RTMIN', SIGRTMIN],
    ['RTMAX', SIGRTMAX],
  ] as const) {
    if (!name.startsWith(base)) continue
    const rest = name.slice(base.length)
    if (rest === '') return start
    const match = RT_OFFSET.exec(rest)
    const offset = match === null ? null : decimal(match[2] ?? '')
    if (match === null || offset === null) return null
    const value = match[1] === '-' ? start - offset : start + offset
    return value >= SIGRTMIN && value <= SIGRTMAX ? value : null
  }
  return null
}

/**
 * The signal a `-s` value names, null if it names none. Measured on GNU
 * timeout 9.7: a number (decimal digits only, no sign or blank) may carry a
 * shell's 128 or 256 offset, as `$?` does; a name is read in any case, with
 * or without `SIG`, and `SIG` before digits takes only 0 to 64. `RTMIN+n`
 * and `RTMAX-n` stay inside the realtime range. Mirrors Python's
 * parse_signal.
 */
export function parseSignal(operand: string): number | null {
  for (let i = 0; i < operand.length; i += 1) if (operand.charCodeAt(i) > 0x7f) return null
  if (/^[0-9]+$/.test(operand)) {
    const value = decimal(operand)
    return value === null ? null : statusSignal(value)
  }
  const upper = operand.toUpperCase()
  const name = upper.startsWith('SIG') ? upper.slice(3) : upper
  if (/^[0-9]+$/.test(name)) {
    const value = decimal(name)
    return value !== null && value <= SIGRTMAX ? value : null
  }
  const alias = SIGNAL_ALIASES.get(name)
  if (alias !== undefined) return alias
  for (const [number, known] of SIGNALS) if (known === name) return number
  return realtime(name)
}

/**
 * A signal's name as `timeout -v` prints it, or its number. The realtime
 * range is named from RTMIN up to its middle (RTMIN+15 is 49) and from RTMAX
 * above it (50 is RTMAX-14), as GNU 9.7 and bash do. Mirrors Python's
 * signal_name.
 */
export function signalName(number: number): string {
  const named = TIMEOUT_NAMES.get(number) ?? SIGNALS.get(number)
  if (named !== undefined) return named
  if (number < SIGRTMIN || number > SIGRTMAX) return String(number)
  if (number === SIGRTMIN) return 'RTMIN'
  if (number === SIGRTMAX) return 'RTMAX'
  if (number - SIGRTMIN <= Math.floor((SIGRTMAX - SIGRTMIN) / 2)) {
    return `RTMIN+${String(number - SIGRTMIN)}`
  }
  return `RTMAX-${String(SIGRTMAX - number)}`
}

// Run the inner line and drain its output under the same deadline. The line
// writes into `sink` as it runs, a program as it prints and a list
// statement by statement, so a run the deadline cuts short keeps what it had
// printed, as GNU's leaves it on the terminal. A lazy stdout it still
// returns drains inside the deadline too.
async function executeDrained(
  executeFn: ExecuteFn,
  inner: string,
  context: EvaluationContext,
  stdin: ByteSource | null,
  sink: JobConsole,
  held: IOResult[],
  signal: AbortSignal,
): Promise<IOResult> {
  const io = await executeFn(inner, {
    sessionId: context.session.sessionId,
    context,
    signal,
    sink,
    ...(stdin !== null ? { stdin } : {}),
  })
  held.push(io)
  if (io.stdout !== null) {
    for await (const chunk of ensureStream(io.stdout)) await sink.emit(Channel.STDOUT, chunk)
  }
  const stderr = concat([await sink.snapshot(Channel.STDERR), await io.materializeStderr()])
  io.stderr = stderr.byteLength > 0 ? stderr : null
  return io
}

// `reached` runs at the deadline itself: a guest that holds the event loop
// (QuickJS) meets it there, where nothing waiting on the race can run.
async function raceDeadline<T>(
  run: Promise<T>,
  seconds: number,
  reached: () => void,
  held: () => Promise<void> | null,
): Promise<T | typeof TIMED_OUT> {
  let over = false
  let cancel = (): void => undefined
  const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
    const fire = (): void => {
      if (over) return
      resolve(TIMED_OUT)
      reached()
    }
    // A stopped timeout takes its alarm once it goes on.
    cancel = atDeadline(seconds, () => {
      const stopped = held()
      if (stopped === null) fire()
      else void stopped.then(fire)
    })
  })
  try {
    return await Promise.race([run, deadline])
  } finally {
    over = true
    cancel()
  }
}

interface Supervision {
  signal: number
  killAfter: number
  foreground: boolean
  // The command ignores the signal (a shell's QUIT), which stops only the
  // program it runs right now: timeout waits for it as for one it goes on.
  ignored: boolean
  // The command is a program that got the signal as sent, on a machine or
  // acting on signals itself.
  onMachine: () => boolean
  // The signal left the command going: a shell that runs as it traps or
  // ignores it (`bash -c 'trap ... TERM; ...'`).
  goesOn: () => boolean
  // The signal that ended the command, null while it runs or once it exited.
  killedBy: () => number | null
  // What a `kill -STOP` of timeout itself holds it until, null while none does.
  held: () => Promise<void> | null
  // Whether its job is timeout alone, which a stop of itself holds.
  ownsJob: () => boolean
  // bash's report of timeout dying of a signal.
  killed: (number: number) => string
  // The command's line is one its `postExecute` policies judge: what they let
  // through reaches the pipe once it has ended, and nothing before.
  judged: boolean
  preserve: boolean
  verbose: boolean
  name: string
}

/**
 * Run `timeout [OPTION] DURATION COMMAND [ARG...]` (GNU timeout).
 *
 * The inner line is built with shellJoin so already-expanded words survive
 * re-parsing as one token each (GNU timeout execs the command without a
 * shell). The command reads timeout's stdin and runs as a process of its
 * own, a child of the caller's, so the jobs it starts are its children. At
 * the deadline the command gets -s's signal (TERM by default), and a process
 * here is a promise, so the signal's default action decides: one that
 * terminates aborts the run, and 124 reports it, or the status a shell would
 * show with --preserve-status; one that is ignored (0, CHLD, CONT, URG,
 * WINCH) lets the run carry on, and -k's KILL ends it later with 137; a stop
 * halts it until that KILL. timeout signals its own process group unless
 * --foreground, so the jobs the command started get the signal too, and it
 * dies of what it cannot ignore (KILL, 32, 33), stops itself on STOP, and
 * never wakes after CHLD; each ends as GNU's does. -v says each signal on
 * stderr. The deadline aborts the inner run, not just
 * the wait for it: a promise cannot be cancelled, so the signal is what
 * stops a `tail -f` from polling on after 124 was already returned. The
 * command's stdout goes out as it writes it, as GNU's command writes to
 * timeout's own stdout, and its stderr goes to `statement` (where the
 * statement writes) as it writes it, once the stdout it wrote before has been
 * handed on, so the two keep their order where they meet (`2>&1`); the
 * status, the rest of stderr and node settle once that stream ends.
 * `statPath` searches PATH for the command as execvp does; null asks the
 * name.
 */
export async function handleTimeout(
  executeFn: ExecuteFn,
  args: readonly string[],
  context: EvaluationContext,
  stdin: ByteSource | null = null,
  registry: MountRegistry | null = null,
  lineSignal?: AbortSignal,
  processes: ProcessTable = new ProcessTable(),
  links: NamespaceLinks | null = null,
  statPath: StatPath | null = null,
  statement?: JobConsole,
): Promise<RedirectResult> {
  const session = context.session
  const parse = parseShellOptions(SHELL_SPECS.timeout, args)
  let signal = 15
  let killAfter = 0
  for (const [name, value] of parse.given) {
    if (name === 'help') {
      const text = renderHelp('timeout', SHELL_SPECS.timeout, [], undefined, SYNOPSES.timeout)
      return [
        yieldBytes(encodeText(text)),
        new IOResult(),
        new ExecutionNode({ command: 'timeout', exitCode: 0 }),
      ]
    }
    if (name === 'version') {
      return [
        yieldBytes(encodeText(versionLine('timeout'))),
        new IOResult(),
        new ExecutionNode({ command: 'timeout', exitCode: 0 }),
      ]
    }
    if (name === 'k' && typeof value === 'string') {
      const after = durationSeconds(value)
      if (after === null) return usageError(`invalid time interval '${quoteText(value)}'`)
      killAfter = after < Infinity ? after : 0
    }
    if (name === 's' && typeof value === 'string') {
      const number = parseSignal(value)
      if (number === null) return usageError(`'${quoteText(value)}': invalid signal`)
      signal = number
    }
  }
  if (parse.invalid !== null) {
    const [stderr, code] =
      parse.candidates.length > 0
        ? ambiguousOptionError('timeout', parse.invalid, parse.candidates)
        : unknownOptionError('timeout', parse.invalid)
    return refuse(stderr, code)
  }
  if (parse.unexpectedValue !== null) {
    return refuse(...unexpectedValueError('timeout', parse.unexpectedValue))
  }
  if (parse.needsValue !== null) return refuse(...missingValueError('timeout', parse.needsValue))
  const [raw, ...command] = parse.operands
  if (raw === undefined || command.length === 0) {
    return refuse(encodeText(`${usageHint('timeout')}\n`))
  }
  const seconds = durationSeconds(raw)
  if (seconds === null) return usageError(`invalid time interval '${quoteText(raw)}'`)
  const name = command[0] ?? ''
  const failure =
    registry === null
      ? null
      : statPath !== null
        ? await execFailure(name, session, registry, statPath, links)
        : execs(name, session, registry)
          ? null
          : ENOENT_REASON
  if (failure === ENOENT_REASON) return refuse(encodeText(timeoutMissing(name)), NOT_FOUND_STATUS)
  if (failure !== null) {
    return refuse(encodeText(`${timeoutFailure(name)}: ${failure}\n`), CANNOT_EXECUTE_STATUS)
  }

  const nested = shellProgram(name, session, registry, links)
  const judged =
    registry !== null && (await registry.policies.wantsFor('postExecute', session.sessionId))
  const sink = new PipeConsole(
    PIPE_CAPACITY,
    null,
    statement,
    statement !== undefined,
    outsideOf(session, statement ?? null),
  )
  // The inner result lands here as soon as it exists.
  const held: IOResult[] = []
  const abort = new AbortController()
  const inner = shellJoin(command)
  const child = childContext(context)
  const syntax = session.lineNode
  const foreground = parse.flags.f === true
  let ran: IOResult | undefined
  let process: ProcessHandle
  try {
    process = processes.start({
      sessionId: session.sessionId,
      command: inner,
      cwd: PathSpec.fromStrPath(session.cwd),
      parent: session.processId,
      cancel: () => {
        abort.abort(new SignalStop(process.signal ?? SIGKILL))
      },
      limit: session.processes.max,
      started: (forked) => {
        child.session.processId = forked.record.id.pid
        // timeout execs its command, so a nested shell runs as this
        // process, and answers the signals it gets (`trap ... TERM`).
        child.frame.shell = nested ? null : forked
      },
      ignores: new Set([...SHELL_IGNORED_SIGNALS, ...ignoredSignals(session)]),
      programIgnores: ignoredSignals(session),
      ownGroup: !foreground,
      oneCommand: true,
      traits: currentCaller().traits,
      run: async () => {
        // timeout execs its command, so a builtin that is also a program
        // answers as the program.
        try {
          ran = await setProgramInvocation(
            child.session,
            () => executeDrained(executeFn, inner, child, stdin, sink, held, abort.signal),
            timeoutFailure(name),
          )
        } finally {
          await child.session.closeInputs()
        }
        return ran.exitCode
      },
    })
  } catch (error) {
    if ((error as { code?: unknown }).code === 'EAGAIN') return refuse(encodeText(FORK_FAILED))
    throw error
  }
  const run = process.task.then(() => {
    if (ran === undefined) throw new Error('timeout: the command completed without a result')
    return ran
  })
  // The run may be abandoned and reject later; without a handler that
  // becomes an unhandled rejection and can crash the process.
  run.catch(() => undefined)
  // What `kill` does to the command, or to its process group unless
  // --foreground, so what the command started gets it too. That group then
  // gets CONT, so one that was stopped takes the signal.
  const send = async (number: number): Promise<void> => {
    if (foreground) {
      await processes.signal(process, number, true)
      return
    }
    const group = process.record.group
    await processes.signalGroup(group, number)
    if (number === SIGSTOP) {
      const job = ownJob(processes, process, syntax, session)
      if (job !== null) processes.pause(job)
    } else if (number !== SIGKILL && number !== SIGCONT) await processes.signalGroup(group, SIGCONT)
  }
  const watch = supervise(run, abort.signal, send, sink, held, seconds, lineSignal, {
    signal,
    killAfter,
    foreground,
    ignored: process.ignores.has(signal),
    onMachine: () => process.record.program || process.takesSignals,
    goesOn: () => process.signal === null,
    killedBy: () => process.endedBy,
    held: () => {
      const job = ownJob(processes, process, syntax, session)
      return job?.paused === true ? job.resumed() : null
    },
    ownsJob: () => ownJob(processes, process, syntax, session) !== null,
    killed: (number) => killedReport(context, syntax, process, number, foreground),
    judged,
    preserve: parse.flags.p === true,
    verbose: parse.flags.v === true,
    name,
  }).finally(() => {
    abort.abort()
    processes.resume(process)
    sink.end()
  })
  const io = new IOResult()
  const state = new OutputState()
  io.output = state
  const node = new ExecutionNode({ command: 'timeout', exitCode: 0 })
  // A reader that stops early, or never starts, closes the pipe and lets the
  // run go, which ends as its next write to the closed pipe would end it:
  // 141, or under an ignored PIPE the program's own write error
  // (`brokenPipe`), as `runOutput` ends a run its reader left. The line ran
  // under the command's prefix assignments, which end once it has unwound,
  // or its grace to unwind has passed. Mirrors Python's close.
  // A watch that settled keeps its answer, and a command that had already
  // ended keeps its own: the one it returned (`ran`), or the watch's once a
  // signal ended it (`bash -c 'kill $$'`), given as soon as the watch has
  // read what the command printed.
  let settled = false
  void watch.then(
    () => {
      settled = true
    },
    () => undefined,
  )
  const close = async (): Promise<void> => {
    const answered = settled
    const own = ran
    const killed = own === undefined ? process.endedBy : null
    // What the command says from here on stays on the console, for the
    // answer to keep or replace.
    sink.quiet()
    sink.closeReader()
    abort.abort()
    const ended = await runCancellable(watch, abort.signal, STOP_WAIT_SECONDS * 1000).catch(
      (err: unknown) => {
        logger.debug?.(`timeout: the run ended: ${String(err)}`)
        return null
      },
    )
    if (answered || killed !== null) {
      if (killed !== null) io.exitCode = node.exitCode = 128 + killed
      if (ended !== null) {
        const [, result] = ended
        io.exitCode = node.exitCode = result.exitCode
        io.stderr = result.stderr
      }
    } else if (own !== undefined) {
      io.exitCode = node.exitCode = own.exitCode
      io.stderr = own.stderr
    } else {
      const [said, status] = brokenPipe(command, session) ?? [new Uint8Array(), SIGPIPE_STATUS]
      io.exitCode = node.exitCode = status
      io.stderr = said.byteLength > 0 ? said : null
    }
    state.finish()
  }
  return [new OutputStream(streamed(sink, watch, io, node), close), io, node]
}

/**
 * bash's report of timeout dying of the signal it sent its own group, which
 * --foreground does not. Empty where the shell would not tell it here: in a
 * substitution, under the command's own redirect, or for a line's last
 * command, which bash runs in its own place. Mirrors Python's _killed_report.
 */
function killedReport(
  context: EvaluationContext,
  node: TSNodeLike | null,
  process: ProcessHandle,
  number: number,
  foreground: boolean,
): string {
  if (
    foreground ||
    node === null ||
    context.frame.substitution ||
    redirectedBody(node) ||
    endsLine(node)
  )
    return ''
  return signalReport(
    shellVoice(),
    [[process.record.id.pid, 128 + number, number, reportedCommand(node)]],
    true,
    ownAction(context.session, number),
  )
}

// A job that is timeout alone is the process timeout is, which shows the
// statement as its job started it (`programText`).
function ownJob(
  processes: ProcessTable,
  process: ProcessHandle,
  syntax: TSNodeLike | null,
  session: SessionState,
): ProcessHandle | null {
  const { parent, sessionId } = process.record
  const job = parent === null ? null : processes.target(parent, sessionId)
  if (job?.background !== true || syntax === null) return null
  const above = syntax.parent
  const whole = above?.type === NT.REDIRECTED_STATEMENT ? above : syntax
  return job.record.command === (programText(whole, session) ?? whole.text) ? job : null
}

/**
 * The inner line's stdout as it writes it; once it ends, timeout's status
 * and stderr settle on `io` and `node`.
 */
async function* streamed(
  sink: PipeConsole,
  watch: Promise<RedirectResult>,
  io: IOResult,
  node: ExecutionNode,
): AsyncGenerator<Uint8Array, void, undefined> {
  yield* sink.stream()
  const [, result] = await watch
  io.exitCode = node.exitCode = result.exitCode
  io.stderr = result.stderr
}

/**
 * Wait for the run, and at the deadline do what the signal does: `send`
 * signals the command, and `aborted` fires once the run was told to stop.
 */
async function supervise(
  run: Promise<IOResult>,
  aborted: AbortSignal,
  send: (signal: number) => Promise<void>,
  sink: PipeConsole,
  held: IOResult[],
  seconds: number,
  lineSignal: AbortSignal | undefined,
  how: Supervision,
): Promise<RedirectResult> {
  const { signal, killAfter, foreground } = how
  const stops = STOP_SIGNALS.has(signal) && (foreground || signal === SIGSTOP)
  const carriesOn =
    (signal === SIGCHLD && !foreground) ||
    CONTINUE_SIGNALS.has(signal) ||
    STOP_SIGNALS.has(signal) ||
    how.ignored
  // -k's KILL, armed at the deadline itself for a run the signal leaves
  // going, which may hold the event loop past it.
  const kill: { at: Promise<typeof TIMED_OUT> | null; cancel: () => void } = {
    at: null,
    cancel: () => undefined,
  }
  let sent: Promise<void> = Promise.resolve()
  let settled = false
  const reached = (): void => {
    // A foreground command Mirage runs itself stops at a terminal stop as at
    // STOP; an asynchronous one ignores those.
    sent = send(stops && !how.onMachine() ? SIGSTOP : signal)
    if (killAfter === 0) return
    kill.at = new Promise((resolve) => {
      const fire = (): void => {
        if (settled) return
        resolve(TIMED_OUT)
        void send(SIGKILL)
      }
      // A timeout that stopped itself sends it once it goes on.
      kill.cancel = atDeadline(killAfter, () => {
        const stopped = how.held()
        if (stopped === null) fire()
        else void stopped.then(fire)
      })
    })
  }
  // What the stopped run printed up to the stop has gone out. What it
  // still does as it ends (a guest landing what it wrote) is done before
  // timeout answers, as Python joins the cancelled run, but what it prints
  // on stdout then is lost, so the pipe ends at the stop and drops it: a JS
  // run goes on past its abort, where a cancelled Python task stops at its
  // next await.
  // Its stderr is read after the join, since a runtime hands over what its
  // guest wrote there as the run ends. One that will not end is let go
  // after a stop's grace.
  const stop = async (said: readonly string[], exitCode: number): Promise<RedirectResult> => {
    if (!how.judged) sink.mute()
    try {
      await runCancellable(run, aborted, STOP_WAIT_SECONDS * 1000)
    } catch (err) {
      logger.debug?.(`timeout: the stopped run ended: ${String(err)}`)
    }
    return await ended(sink, held, said, exitCode)
  }
  // The status of a run that ended after the deadline: its own under
  // --preserve-status; otherwise a native program the command is may still
  // have died of a signal, whose KILL stands as one Mirage sent.
  const finished = (late: IOResult): number => {
    if (how.preserve) return late.exitCode
    const killed = how.killedBy()
    return killed === null ? TIMEOUT_STATUS : signalledStatus(killed, false)
  }
  try {
    let result: IOResult | typeof TIMED_OUT
    try {
      result =
        seconds > 0 && seconds < Infinity
          ? await raceDeadline(run, seconds, reached, how.held)
          : await run
    } catch (err) {
      // A signal from elsewhere ended the command, a nested shell that runs
      // as it included (`bash -c 'kill $$'`).
      const killed = how.killedBy()
      if (killed === null) throw err
      return await ended(sink, held, [], 128 + killed)
    }
    if (result !== TIMED_OUT) {
      return [
        await sink.snapshot(Channel.STDOUT),
        result,
        new ExecutionNode({ command: 'timeout', exitCode: result.exitCode }),
      ]
    }
    const said: string[] = []
    const say = (number: number): void => {
      if (how.verbose) {
        said.push(
          `timeout: sending signal ${signalName(number)} to command '${quoteText(how.name)}'\n`,
        )
      }
    }
    say(signal)
    if (!foreground && signal === SIGSTOP) {
      await sent
      // timeout stopped itself: a job goes on at CONT, what it stopped with
      // it too.
      if (!how.ownsJob()) await abortable(new Promise<never>(() => undefined), lineSignal)
      await abortable(how.held() ?? Promise.resolve(), lineSignal)
      await send(SIGCONT)
    } else if (!foreground && signal === SIGCHLD) {
      // timeout never wakes: only -k's KILL ends the wait.
      if (kill.at === null) await abortable(new Promise<never>(() => undefined), lineSignal)
      await kill.at
      say(SIGKILL)
      said.push(how.killed(SIGKILL))
      return await stop(said, 137)
    }
    if (carriesOn) {
      let late: IOResult | typeof TIMED_OUT
      try {
        late = kill.at === null ? await run : await Promise.race([run, kill.at])
      } catch (err) {
        const killed = how.killedBy()
        if (killed === null) throw err
        return await ended(sink, held, said, signalledStatus(killed, how.preserve))
      }
      if (late === TIMED_OUT) {
        say(SIGKILL)
        said.push(how.killed(SIGKILL))
        return await stop(said, 137)
      }
      return await ended(sink, held, said, finished(late), true)
    }
    // A program on a machine got the signal as sent and may outlive it, as
    // a shell that traps or ignores it does: only -k's KILL then ends the
    // wait.
    await sent
    const onMachine = how.onMachine() || how.goesOn()
    let late: IOResult | typeof TIMED_OUT | null = null
    if (kill.at !== null || onMachine) {
      const ending = run.then(
        (result) => result,
        () => null,
      )
      late = await (kill.at === null ? ending : Promise.race([ending, kill.at]))
      if (late === TIMED_OUT) {
        say(SIGKILL)
        said.push(how.killed(SIGKILL))
        return await stop(said, 137)
      }
    }
    if (SELF_KILLING_SIGNALS.has(signal) && (!foreground || signal === SIGKILL)) {
      said.push(how.killed(signal))
      return await stop(said, 128 + signal)
    }
    if (onMachine && late !== null) return await ended(sink, held, said, finished(late), true)
    return await stop(said, signalledStatus(how.killedBy() ?? signal, how.preserve))
  } finally {
    settled = true
    kill.cancel()
  }
}

/**
 * timeout's status once a signal ended the command after the deadline: 128
 * plus KILL whatever --preserve-status says, as GNU's is, 128 plus the signal
 * that ended it under --preserve-status, and 124 otherwise; a stop that named
 * no signal is KILL's. Mirrors Python's `_signalled_status`.
 */
function signalledStatus(ended: number | null, preserve: boolean): number {
  const signal = ended ?? SIGKILL
  return preserve || signal === SIGKILL ? 128 + signal : TIMEOUT_STATUS
}

/**
 * What a run the deadline reached leaves behind.
 *
 * What the command printed before it ended is its output, as GNU leaves it
 * on the terminal; only the run past that is lost. That goes for stderr
 * too: a `tail -F missing` has already said it cannot open the file by the
 * time the deadline kills it. timeout's own -v lines follow it. A run that
 * ended on its own has its whole stderr, so that is read in full.
 */
async function ended(
  sink: JobConsole,
  held: readonly IOResult[],
  said: readonly string[],
  exitCode: number,
  finished = false,
): Promise<RedirectResult> {
  const source = held[0]?.stderr ?? null
  const head = finished
    ? await materialize(source)
    : source instanceof Uint8Array
      ? source
      : new Uint8Array()
  const tail = encodeText(said.join(''))
  // A run that ended on its own holds what it wrote into the console too.
  const early = finished ? new Uint8Array() : await sink.snapshot(Channel.STDERR)
  const stderr = concat([early, head, tail])
  const partial = await sink.snapshot(Channel.STDOUT)
  return [
    partial.byteLength > 0 ? partial : null,
    new IOResult({ exitCode, stderr: stderr.byteLength > 0 ? stderr : null }),
    new ExecutionNode({ command: 'timeout', exitCode }),
  ]
}

/** The `timeout` arm. */
export async function timeoutBuiltin(call: BuiltinCall): Promise<RedirectResult> {
  return handleTimeout(
    call.executeFn,
    [...call.argv.args],
    call.context,
    call.stdin,
    call.registry,
    call.signal,
    call.jobTable?.processes,
    call.namespace.sessionLinks(call.context.session),
    statBy(call.dispatch),
    call.sink,
  )
}
