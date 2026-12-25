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

import { currentCaller, bindCaller } from '../../context/session_context.ts'
import { spooledPair } from '../../io/spool.ts'
import { chunks } from '../../io/cooperative.ts'
import { asyncChain, discardStreams } from '../../io/stream.ts'
import type { ExecutionFrame } from '../frame.ts'
import { readFailExitCode } from '../../commands/spec/usage.ts'
import type { SharedInput } from '../../io/async_line_iterator.ts'
import {
  type ByteSource,
  type IOResult,
  materialize,
  type UnreadableInput,
} from '../../io/types.ts'
import { PipeClosed } from '../../io/errors.ts'
import type { BytePipe } from '../../io/pipe.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { formatFsError } from '../../errors/render.ts'
import type { ExecutionNode, StatusWriter } from '../types.ts'
import { applyBarrier, BarrierPolicy } from '../../shell/barrier.ts'
import {
  beyond,
  deliver,
  type Descriptor,
  type FileDescription,
  Inherited,
  Moved,
  Recorder,
} from '../../shell/descriptors.ts'
import {
  Channel,
  type JobConsole,
  type Outside,
  type OwnedStream,
  type StreamOwner,
} from '../../shell/console/index.ts'
import { interleaved } from '../../shell/console/utils.ts'
import { concat } from '../../utils/bytes.ts'
import { pipelineTransparent } from '../../shell/node_kind.ts'
import { getNegatedCommand, getParts, getRedirects } from '../../shell/helpers.ts'
import { literalText } from '../../shell/parse/names.ts'
import { commandText } from '../../shell/printer.ts'
import { encodeText } from '../../shell/bytes.ts'
import { shellVoice } from '../../shell/voice.ts'
import { BASH_BUILTINS } from '../lookup/constants.ts'
import { ERREXIT_EXEMPT_TYPES, NESTED_SHELLS, OUTPUT_FDS } from '../../shell/constants.ts'
import { NodeType as NT, type TSNodeLike } from '../../shell/types.ts'
import type { SessionState } from '../session/session.ts'
import { abortedLine, lineStatusWriter } from '../abort.ts'
import { makeAbortError } from '../../utils/abort.ts'
import { isControlFlowError } from '../workspace/failure.ts'

/**
 * Run a test, the left of `&&`/`||` or a negated command where bash ignores
 * `set -e`: nothing it runs exits for a failure, a function body or a
 * subshell included. Mirrors Python's ignoring_errexit.
 */
export async function ignoringErrexit<T>(session: SessionState, fn: () => Promise<T>): Promise<T> {
  const saved = session.errexitIgnored
  session.errexitIgnored = true
  try {
    return await fn()
  } finally {
    session.errexitIgnored = saved
  }
}

/** Whether `set -e` ends the shell after this statement, marking the shell
 * as ending when it does. */
export function errexitActs(node: TSNodeLike, status: number, session: SessionState): boolean {
  const acts =
    status !== 0 &&
    session.shellOptions.errexit === true &&
    !ERREXIT_EXEMPT_TYPES.has(node.type) &&
    !session.errexitImmune &&
    !session.errexitIgnored
  if (acts) session.errexitExiting = true
  return acts
}

/**
 * Record a finished statement's exit status: `$?` and `${PIPESTATUS[@]}`
 * together.
 *
 * The one function every status write goes through, so the two can never
 * disagree. `handlePipe` parks its per-segment statuses on the session,
 * and the boundary that closes the pipeline claims them here; a boundary
 * with nothing parked stamps its own one-element status, which is what a
 * simple command, a function call or a subshell leaves in bash. A
 * *transparent* statement (a group, a loop, a negation, a redirected
 * pipeline: see `pipelineTransparent`) claims what was parked but never
 * overwrites, because bash reports the last pipeline that ran *inside* it
 * (`{ false | true; }` keeps `1 0`).
 */
export function recordStatus(session: SessionState, code: number, transparent = false): void {
  // A statement that settles after the caller was released is an orphan.
  // Its status is nobody's `$?`, and the throw ends the loop that would
  // otherwise run the next statement on a shell nobody is waiting on.
  const lineAbort = abortedLine(session)
  if (lineAbort !== undefined) throw makeAbortError(lineAbort)
  // Whose status this is, so an aborted line puts back only what it
  // overwrote and never a concurrent line's finished result.
  session.statusWriter = lineStatusWriter(session)
  session.lastExitCode = code
  const pending = session.pipeStatusPending
  session.pipeStatusPending = null
  if (pending !== null) session.pipeStatus = pending
  else if (!transparent) session.pipeStatus = [code]
}

/**
 * The status a line found, taken before its first statement runs and
 * put back if the caller aborts the line.
 *
 * An aborted invocation is the caller's outcome, not the shell's, so it
 * must leave `$?` where it was. But the abort lands on one await inside
 * the line, and every statement before that await has already stamped
 * through `recordStatus`. The status write refuses a statement that
 * settles after the caller was released; this is for the ones that
 * landed before it, and only a copy taken before the line can undo them.
 *
 * The three fields travel together because they are one shell fact:
 * `$?`, `${PIPESTATUS[@]}`, and the per-segment statuses a pipeline
 * parked for its boundary to claim. Restoring one without the others
 * would leave a state no bash line produces.
 */
export interface StatusSnapshot {
  lastExitCode: number
  pipeStatus: readonly number[]
  pipeStatusPending: readonly number[] | null
}

/** Capture `$?` and `${PIPESTATUS[@]}` before a line runs. */
export function snapshotStatus(session: SessionState): StatusSnapshot {
  return {
    lastExitCode: session.lastExitCode,
    pipeStatus: session.pipeStatus,
    pipeStatusPending: session.pipeStatusPending,
  }
}

/**
 * Put back the status a line found, for a line the caller aborted.
 * Statements inside the line may already have stamped their own status
 * before the abort landed, and an aborted invocation is the caller's
 * outcome, not the shell's.
 *
 * Only what this line overwrote, though. Two `execute()` calls can
 * share a session, and a snapshot taken before a concurrent line
 * finished is older than that line's result: putting it back would
 * resurrect a value the shell had already moved past. So the restore
 * happens only while the last stamp is still this line's. When nobody
 * has stamped since the snapshot the status already equals it and
 * declining is the same thing; when someone else did, declining is the
 * point.
 */
export function restoreStatus(
  session: SessionState,
  snapshot: StatusSnapshot,
  writer: StatusWriter | null,
): void {
  if (session.statusWriter !== writer) return
  session.lastExitCode = snapshot.lastExitCode
  session.pipeStatus = snapshot.pipeStatus
  session.pipeStatusPending = snapshot.pipeStatusPending
}

/**
 * Park the status just recorded again, for the boundary that closes the
 * enclosing statement to claim rather than stamp over. A conditional
 * list that short-circuits has closed its left pipeline and runs
 * nothing else, and bash reports the list as that pipeline:
 * `true | false && true` keeps `0 1`. The list is not a pipeline of its
 * own, so without this its boundary would stamp the aggregate `1`.
 */
export function carryStatus(session: SessionState): void {
  session.pipeStatusPending = session.pipeStatus
}

/**
 * Whether bash forks to run a command: a subshell or a program, whose
 * redirects expand in the child and whose closed pipe ends it alone; a
 * builtin, a function or a compound command runs in the shell itself.
 * `command -v` is the builtin, `command X` masks functions. The expanded
 * `words` decide once there are any; before, a name only an expansion spells
 * (`$cmd`) counts as a program. Mirrors Python's forks.
 */
export function forks(
  command: TSNodeLike | null,
  session: SessionState,
  words: readonly string[] | null = null,
): boolean {
  if (command?.type !== NT.COMMAND) return command?.type === NT.SUBSHELL
  const found = invoked(command, words)
  if (found === null) return false
  const [name, functions] = found
  return (
    name === null ||
    (!BASH_BUILTINS.has(name) && !(functions && session.functions[name] !== undefined))
  )
}

/**
 * The word a command runs once `command` and its options are read off, and
 * whether a function may answer it (`command X` masks functions); null for
 * `command -v`, which is the builtin, and for no word left to run. Words past
 * that one are never spelled. Mirrors Python's _invoked.
 */
function invoked(
  command: TSNodeLike,
  words: readonly string[] | null,
): [string | null, boolean] | null {
  const spelledWords: Iterator<string | null> =
    words !== null
      ? words[Symbol.iterator]()
      : (function* () {
          for (const part of getParts(command)) {
            if (part.type !== NT.VARIABLE_ASSIGNMENT) yield spelled(part)
          }
        })()
  let functions = true
  let head = spelledWords.next()
  while (head.done !== true && head.value === 'command') {
    functions = false
    head = spelledWords.next()
    while (head.done !== true && (head.value ?? '').startsWith('-')) {
      const option = head.value ?? ''
      head = spelledWords.next()
      if (option === '--') break
      if (option.includes('v') || option.includes('V')) return null
    }
  }
  return head.done === true ? null : [head.value, functions]
}

/**
 * Whether a statement runs a nested shell (`sh -c`), which bash execs in
 * place of a shell that forked to run it alone, so a signal to that shell
 * ends it. Mirrors Python's nested_shell.
 */
export function nestedShell(node: TSNodeLike, session: SessionState): boolean {
  const command = node.type === NT.REDIRECTED_STATEMENT ? getRedirects(node)[0] : node
  if (command?.type !== NT.COMMAND) return false
  const found = invoked(command, null)
  if (found === null) return false
  const [name, functions] = found
  return (
    name !== null &&
    NESTED_SHELLS.has(name) &&
    !(functions && session.functions[name] !== undefined)
  )
}

/**
 * Whether a node is what a redirected statement runs under its redirects: a
 * fork's redirects are its own, so the report of how it ended goes around
 * them (`( kill -9 $BASHPID ) 2>/dev/null`). Mirrors Python's
 * redirected_body.
 */
export function redirectedBody(node: TSNodeLike): boolean {
  const parent = node.parent ?? null
  if (parent?.type !== NT.REDIRECTED_STATEMENT) return false
  const body = parent.childForFieldName?.('body') ?? null
  return body?.id !== undefined && body.id === node.id
}

/**
 * How bash's report names a command its shell forked: as its printer
 * renders it, with the redirects of the statement the command is the body
 * of. Mirrors Python's reported_command.
 */
export function reportedCommand(node: TSNodeLike): string {
  const parent = node.parent ?? null
  return commandText(parent !== null && redirectedBody(node) ? parent : node)
}

/** A word's text when it is literal, null when an expansion spells it. */
function spelled(word: TSNodeLike): string | null {
  const inner =
    word.type === NT.COMMAND_NAME && word.namedChildren[0] !== undefined
      ? word.namedChildren[0]
      : word
  return literalText(inner)
}

/**
 * Whether what a statement wrote came from a child bash forks for it, so a
 * closed pipe ends that writer alone: a program, a subshell or a pipeline,
 * redirected or negated too. A command is judged by the producer its output
 * names, what its head ran as (`$cmd`). Mirrors Python's writer_forks.
 */
export function writerForks(
  statement: TSNodeLike | null,
  session: SessionState,
  io: IOResult,
): boolean {
  if (statement === null) return false
  if (statement.type === NT.REDIRECTED_STATEMENT)
    return writerForks(getRedirects(statement)[0], session, io)
  if (statement.type === NT.NEGATED_COMMAND)
    return writerForks(getNegatedCommand(statement), session, io)
  if (statement.type === NT.PIPELINE) return true
  const producer = io.producer?.command ?? null
  return forks(statement, session, producer === null ? null : [producer])
}

/**
 * Deliver a writer's own answer to its stdout's reader going away (`tee -p`)
 * in place of SIGPIPE, if it has one. Mirrors Python's answer_closed.
 */
export async function answerClosed(
  io: IOResult,
  emit: (channel: Channel, data: Uint8Array) => Promise<unknown>,
): Promise<boolean> {
  const closed = io.closedStdout
  if (closed === null) return false
  if (closed.stderr.byteLength > 0) await emit(Channel.STDERR, closed.stderr)
  if (closed.exitCode !== null) io.exitCode = closed.exitCode
  return true
}

/**
 * Finalize a completed statement and seed $? for the next one.
 *
 * Every statement boundary must do the same dance: apply a VALUE
 * barrier so lazily finalized exit codes (grep's) are
 * concrete, then record the status the next statement's $? expands
 * to. Statement-list loops (program, subshell, brace group, if/loop/
 * case bodies, function bodies, && / || / ; lists) call this instead
 * of hand-rolling the triple, so a new construct cannot forget it. The
 * node, when the caller has it, decides whether the statement stamps
 * `PIPESTATUS` itself; without one it stamps.
 */
export async function finishStatement(
  stdout: ByteSource | null,
  io: IOResult,
  session: SessionState,
  node: TSNodeLike | null = null,
  execNode: ExecutionNode | null = null,
): Promise<ByteSource | null> {
  // The barrier is the first pull of a lazy stream, so a read that fails
  // there (`cat` on a closed stdin, a size guard) is the statement's
  // failure, in the command's own words, rather than an exception that
  // escapes the body and kills the line; the program loop drains the
  // same way.
  let result: ByteSource | null
  try {
    result = await applyBarrier(stdout, io, BarrierPolicy.VALUE)
  } catch (err) {
    await failedRead(io, err, execNode)
    result = null
  }
  recordStatus(session, io.exitCode, node !== null && pipelineTransparent(node))
  return result
}

/**
 * A read the statement's output stream failed, as its own failure: `cat: -:
 * Bad file descriptor` on its stderr and status. Anything but a filesystem
 * error is rethrown. Mirrors Python's failed_read.
 */
export async function failedRead(
  io: IOResult,
  err: unknown,
  execNode: ExecutionNode | null,
): Promise<void> {
  if (isControlFlowError(err)) throw err
  if (!(err instanceof Error) || typeof (err as { code?: unknown }).code !== 'string') throw err
  const cmdName = execNode?.command?.split(' ')[0] ?? ''
  io.stderr = concat([
    await materialize(io.stderr),
    formatFsError(cmdName, err, execNode?.paths ?? []),
  ])
  io.exitCode = readFailExitCode(cmdName, err)
}

/**
 * What the shell's fd 0 is bound to: the descriptor `exec <` opened, and
 * the input an `exec` that left it unreadable gives (`exec <&-`). A construct takes
 * this as it starts, so `statementStdin` can tell an `exec` made inside
 * it from one made before it.
 */
export function fd0Binding(
  session: SessionState,
): readonly [SharedInput | null, UnreadableInput | null] {
  return [session.execStdin, session.execStdinUnreadable]
}

/**
 * The stdin one statement of a construct reads.
 *
 * bash's fd 0 is one descriptor, so an `exec <` replaces whatever a
 * construct was handed: `printf z | { exec < f; read a; }` reads `f`.
 * Every statement-list loop asks this before each statement. The
 * construct's own stdin stands while fd 0 is still what it was when the
 * construct started (`bound`); a construct handed none reads fd 0, the
 * descriptor `exec <` opened or EBADF after `exec <&-`.
 */
export function statementStdin(
  session: SessionState,
  stdin: ByteSource | null,
  bound: readonly [SharedInput | null, UnreadableInput | null],
): ByteSource | null {
  if (
    stdin !== null &&
    session.execStdin === bound[0] &&
    session.execStdinUnreadable === bound[1]
  ) {
    return stdin
  }
  if (session.execStdinUnreadable !== null) return session.execStdinUnreadable
  return session.execStdin ?? stdin
}

/**
 * Exit status of an assignment-only statement.
 *
 * Bash: an assignment statement exits 0 unless expanding it ran
 * command substitutions, in which case the status of the last
 * substitution performed becomes the statement's own.
 */
export function assignmentStatus(frame: ExecutionFrame, seqBefore: number): number {
  if (frame.cmdsubSeq !== seqBefore) return frame.cmdsubStatus
  return 0
}

/**
 * One piece of what a statement wrote, in order: its channel, as an `exec`
 * had moved it when it did (`Moved`), its bytes, and whether it is settled on
 * the channel, wherever an `exec` moves that one. Mirrors Python's Written.
 */
export type Written = readonly [Channel | Moved, ByteSource, boolean]

/**
 * What one statement of a shell writes, sent on as it is written. What an
 * `exec` of the shell moved to a file waits with the descriptor it was written
 * on, in order, for `divertStatement` to write once the statement ends; a write
 * another descriptor of that file, or a program loop inside the statement
 * (`eval`), makes meanwhile waits in its place among them. Everything else goes
 * to `sink` at once, or waits too when there is none. `own` is the shell's
 * terminal, null for a nested program of the same shell, whose own loop settles
 * what goes there. Mirrors Python's StatementRecorder.
 */
export class StatementRecorder extends Recorder {
  private readonly enclosing = currentCaller().enclosing
  private readonly depth: number
  private readonly taken = new Set<FileDescription>()

  constructor(
    readonly session: SessionState,
    readonly sink: JobConsole | null,
    readonly own: StreamOwner | null,
    readonly dispatch: DispatchFn,
  ) {
    super()
    this.depth = session.levels.length
  }

  /**
   * Where the shell's own `exec` has the channel now (`SessionState.moved`),
   * beneath the redirects the statement runs. Mirrors Python's moved.
   */
  moved(channel: Channel): Descriptor | null {
    const fd = OUTPUT_FDS.get(channel)
    return fd === undefined ? null : this.session.moved(fd, this.depth)
  }

  override pipeFor(channel: Channel): BytePipe | null {
    return this.moved(channel) === null ? (this.sink?.pipeFor(channel) ?? null) : null
  }

  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    const moved = this.moved(channel)
    if (moved === null) await this.settle(channel, data)
    else if (moved.stream != null) await this.emitTo(moved.stream, data)
    else await this.wait(channel, moved, data)
  }

  override async emitTo(stream: OwnedStream, data: Uint8Array): Promise<void> {
    if (this.sink === null || !(stream instanceof Inherited)) await super.emitTo(stream, data)
    else if (!(await this.send(stream, data))) await this.sink.emit(stream.channel, data)
  }

  /**
   * Send bytes on to a stream of a shell or a level around this one; false
   * when the stream is this shell's own, or there is nothing around it.
   * Mirrors Python's send.
   */
  async send(stream: Inherited, data: ByteSource): Promise<boolean> {
    return stream.owner !== this.own && (await deliver(this.sink, stream, data, this.enclosing))
  }

  private async settle(channel: Channel, data: Uint8Array): Promise<void> {
    if (this.sink === null) await this.record(channel, data)
    else await this.sink.emit(channel, data)
  }

  private async wait(channel: Channel, moved: Descriptor, data: Uint8Array): Promise<void> {
    const last = this.chunks.at(-1)?.[0]
    const key =
      last instanceof Moved && last.channel === channel && last.descriptor === moved
        ? last
        : new Moved(this.session.terminal, channel, moved)
    if (moved.file !== null && moved.file.emit === null) {
      moved.file.emit = (more) => this.wait(channel, moved, more)
      this.taken.add(moved.file)
    }
    await this.record(key, data)
  }

  /** Have the files an `exec` opened written straight again. Mirrors Python's let_go. */
  letGo(): void {
    for (const file of this.taken) file.emit = null
    this.taken.clear()
  }

  override take(): Promise<[Channel | Inherited, ByteSource][]> {
    this.letGo()
    return super.take()
  }

  override async close(): Promise<void> {
    this.letGo()
    await super.close()
  }
}

/**
 * Output written as it is, stdout then stderr, none of it through a copy of
 * the terminal. Mirrors Python's as_written.
 */
export function asWritten(stdout: ByteSource | null, stderr: Uint8Array | null): Written[] {
  const written: Written[] = []
  if (stdout !== null && !(stdout instanceof Uint8Array && stdout.byteLength === 0))
    written.push([Channel.STDOUT, stdout, false])
  if (stderr !== null && stderr.byteLength > 0) written.push([Channel.STDERR, stderr, false])
  return written
}

/**
 * What is around a pipe or a capture a shell starts a child on: the child
 * writes to the shell's terminal, and to the streams the shell's descriptors
 * copied, past it, and holds open the ones set aside for a redirect. `sink`
 * is where the shell writes. Mirrors Python's outside_of.
 */
export function outsideOf(session: SessionState, sink: JobConsole | null): Outside | null {
  const above = beyond(sink, currentCaller().enclosing)
  if (above === null) return null
  const owners = new Set([session.terminal])
  const streams = [...session.descriptors.values()].map(({ stream }) => stream ?? null)
  for (const held of [...streams, ...session.setAside()])
    for (let stream = held; stream !== null; stream = stream.origin) owners.add(stream.owner)
  return { console: above, owners }
}

/**
 * Run a statement into `recorder`: what it writes to an enclosing level's
 * stream lands among what it writes. Mirrors Python's recording.
 */
export async function recording<T>(recorder: Recorder, run: () => Promise<T>): Promise<T> {
  return bindCaller({ ...currentCaller(), enclosing: recorder }, run)
}

/**
 * Send what the jobs this shell started write into `recorder`, among what its
 * statement writes, until the returned call ends it. The recording lasts past
 * the statement, until `landLate` has landed what was recorded, so a job
 * writing in between cannot reach the shell's own output ahead of the
 * statement. Ended with `after`, what jobs write next waits for it. Mirrors
 * Python's record_jobs.
 */
export function recordJobs(
  session: SessionState,
  recorder: Recorder,
): (after?: Promise<void>) => void {
  const jobs = session.jobOutput ?? session.tty.jobs
  const leave = jobs.record(recorder)
  return (after) => {
    leave()
    if (after !== undefined) jobs.holdUntil(after)
  }
}

/**
 * What a statement wrote that stays with the shell running it, taken off
 * `recorder`. Bytes written to the shell's terminal through a copy (`exec
 * 3>&1`) stay, settled there; bytes written to an enclosing level's stream go
 * on there. What the statement returned rather than wrote comes last, its
 * stderr taken off `io`. Mirrors Python's statement_output.
 */
export async function statementOutput(
  recorder: StatementRecorder,
  stdout: ByteSource | null,
  io: IOResult,
): Promise<Written[]> {
  const written: Written[] = []
  for (const [key, data] of await recorder.take()) {
    if (key instanceof Moved) written.push([key, data, false])
    else if (!(key instanceof Inherited)) written.push([key, data, true])
    else if (!(await recorder.send(key, data))) written.push([key.channel, data, true])
  }
  let returned: [Channel | Inherited, ByteSource | null][]
  try {
    if (stdout === null || stdout instanceof Uint8Array) {
      const [out, err] = await spooledPair(stdout, io.stderr)
      returned = [
        [Channel.STDOUT, out],
        [Channel.STDERR, err],
      ]
    } else {
      const order = new Recorder()
      try {
        for await (const [channel, chunk] of interleaved(stdout, io))
          await order.emit(channel, chunk)
      } catch (error) {
        await order.close()
        throw error
      }
      returned = [...(await order.take()), [Channel.STDERR, await materialize(io.stderr)]]
    }
  } catch (error) {
    await discardStreams(...written.map(([, data]) => data))
    throw error
  }
  io.stderr = null
  for (const [channel, data] of returned) {
    if (data === null || channel instanceof Inherited) continue
    if (data instanceof Uint8Array && data.byteLength === 0) continue
    written.push([channel, data, false])
  }
  return written
}

/**
 * Bash's line for a write its descriptor refused, in the name of what wrote,
 * its command's first word: a builtin speaks in the shell's voice (`bash: line
 * 1: echo: write error: ...`), a program in its own, and so does a program
 * `exec` ran (`program`), whatever its name. Mirrors Python's write_error_line.
 */
export function writeErrorLine(command: string, program = false): Uint8Array {
  const first = command.trim().split(/\s+/)[0] ?? ''
  const name = first === '' ? 'bash' : first
  const voice = BASH_BUILTINS.has(name) && !program ? shellVoice() : ''
  return encodeText(`${voice}${name}: write error: Bad file descriptor\n`)
}

/**
 * Put a statement's output where its shell's goes: the sink, in order, or the
 * stdout and stderr the shell returns. The result keeps its status. Mirrors
 * Python's land.
 */
export async function land(
  written: readonly Written[],
  sink: JobConsole | null,
  allStdout: (ByteSource | null)[],
  mergedIo: IOResult,
): Promise<IOResult> {
  const pieces = written.map(
    ([key, data]) => [key instanceof Moved ? key.channel : key, data] as const,
  )
  if (sink !== null) {
    for (const [index, [channel, data]] of pieces.entries()) {
      try {
        for await (const part of chunks(data)) await sink.emit(channel, part)
      } catch (err) {
        if (!(err instanceof PipeClosed)) throw err
        // SIGPIPE keeps what the writer already said on stderr.
        for (const [later, more] of pieces.slice(index + 1)) {
          if (later !== Channel.STDERR) await discardStreams(more)
          else for await (const part of chunks(more)) await sink.emit(later, part)
        }
        throw err
      }
    }
    return mergedIo
  }
  for (const item of pieces.filter(([c]) => c === Channel.STDOUT).map(([, d]) => d))
    allStdout.push(item)
  const errors = pieces.filter(([c]) => c === Channel.STDERR).map(([, d]) => d)
  if (errors.length > 0) mergedIo.stderr = asyncChain([mergedIo.stderr, ...errors])
  return mergedIo
}
