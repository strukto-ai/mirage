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

import type * as z from 'zod'
import { UsageError } from '../../../../commands/errors.ts'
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
import { setProgramInvocation } from '../../../../context/session_context.ts'
import {
  enoent,
  fsStrerror,
  isMissingPath,
  isReadFailure,
  isUnopened,
} from '../../../../errors/fs.ts'
import { ProcessTable } from '../../../../execution/process/table.ts'
import { chunks } from '../../../../io/cooperative.ts'
import { runFirst } from '../../../../io/yield_budget.ts'
import { PipeClosed } from '../../../../io/errors.ts'
import { OutputStream, SharedStdin, yieldBytes } from '../../../../io/stream.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { DeviceInput, IOResult, OutputState } from '../../../../io/types.ts'
import { StreamRefusal } from '../../../../rs/errors.ts'
import { openStream } from '../../../../rs/stream.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { byteView, decodeText, encodeText } from '../../../../shell/bytes.ts'
import { Relay } from '../../../../commands/builtin/general/interpreter.ts'
import type { BytePipe } from '../../../../io/pipe.ts'
import { JobConsole } from '../../../../shell/console/job_console.ts'
import { PipeConsole } from '../../../../shell/console/pipe.ts'
import { Channel, type OwnedStream } from '../../../../shell/console/types.ts'
import {
  CANNOT_EXECUTE_STATUS,
  NOT_FOUND_STATUS,
  SIGPIPE,
  SIGPIPE_STATUS,
} from '../../../../shell/constants.ts'
import { shellJoin } from '../../../../shell/join.ts'
import { asyncContextIsolatesTasks } from '../../../../stdlib/contextvars.ts'
import { concat } from '../../../../stdlib/bytes.ts'
import { shellQuote } from '../../../../utils/quote.ts'
import { FileStat, PathSpec } from '../../../../types.ts'
import type { EvaluationContext } from '../../../evaluation.ts'
import { execs, shellProgram } from '../../../lookup/lookup.ts'
import { execFailure, executable, statBy } from '../../../lookup/search.ts'
import type { MountRegistry } from '../../../mount/registry.ts'
import { VarAttr } from '../../../../shell/variable.ts'
import type { SessionState } from '../../../session/session.ts'
import { ExecutionNode } from '../../../types.ts'
import type { NamespaceLinks } from '../../../../view/types.ts'
import { pump } from '../../background.ts'
import { brokenPipe } from '../../broken_pipe.ts'
import { forkCommand } from '../../fork.ts'
import { outsideOf } from '../../statement.ts'
import { ignoredSignals } from '../../traps.ts'
import { readScriptBytes } from '../script/script.ts'
import { EXEC_BYTES, STANDARD_WIDTH, UNUSED_BYTES } from '../constants.ts'
import { absPath, environmentBytes } from '../shared.ts'
import type { BuiltinCall } from '../types.ts'
import type { ExecuteFn } from '../../../expand/types.ts'
import { getLogger } from '../../../../utils/log.ts'
import { PIPE_CAPACITY } from '../../../../io/constants.ts'
import { ENOENT_REASON } from '../../../../context/constants.ts'
import type { RedirectResult } from '../../../../context/types.ts'
import { mergeSignals } from '../../../../stdlib/asyncio.ts'

const logger = getLogger('mirage.workspace.executor.builtins.xargs.xargs')

// The smallest argument space POSIX allows, which --show-limits reports;
// -P takes at most a C int.
const POSIX_FLOOR = 4096
const MOST_JOBS = 2147483647

const INTEGER = /^[ \t\n\v\f\r]*[+-]?[0-9]+$/
const LETTER_ESCAPES: ReadonlyMap<number, number> = new Map([
  [0x61, 0x07],
  [0x62, 0x08],
  [0x66, 0x0c],
  [0x6e, 0x0a],
  [0x72, 0x0d],
  [0x74, 0x09],
  [0x76, 0x0b],
  [0x5c, 0x5c],
])
const HEX_DIGITS = /^[0-9a-fA-F]*/
const OCTAL_DIGITS = /^[0-7]*/

const FLAG_MORE = 0x01
const FLAG_DONE = 0x02
const TAG_BATCH = 0x01
const TAG_WARNING = 0x02
const TAG_FAILURE = 0x03
const MAX_COUNT = Number.MAX_SAFE_INTEGER
const EMPTY_CHUNK = new Uint8Array(0)
const DECODER = new TextDecoder()

const NO_TTY = 'xargs: failed to open /dev/tty for reading: No such device or address\n'
const CANNOT_FORK = 'xargs: cannot fork: Resource temporarily unavailable\n'
const SIGNALED_STATUS = 125
const CROWDED = 'xargs: environment is too large for exec\n'
// What a previous -I, -L or -n is called when a later one cancels it.
const CANCELLED: Readonly<Record<Grouping, string>> = Object.freeze({
  template: '--replace',
  lines: '--max-lines',
  group: '--max-args',
})

type Grouping = 'template' | 'lines' | 'group'
type XargsEvent = string | Uint8Array[]

function refusal(stderr: string | Uint8Array, code = 1): RedirectResult {
  const data = typeof stderr === 'string' ? encodeText(stderr) : stderr
  return [
    null,
    new IOResult({ stderr: data, exitCode: code }),
    new ExecutionNode({ command: 'xargs', exitCode: code }),
  ]
}

function answer(option: string, notes: string): RedirectResult {
  // --help and --version answer where they stand, after the warnings of
  // the options before them.
  const text =
    option === 'help'
      ? renderHelp('xargs', SHELL_SPECS.xargs, [], undefined, SYNOPSES.xargs)
      : versionLine('xargs')
  return [
    yieldBytes(encodeText(text)),
    new IOResult(notes === '' ? {} : { stderr: encodeText(notes) }),
    new ExecutionNode({ command: 'xargs', exitCode: 0 }),
  ]
}

function conflict(option: string, previous: string): string {
  return `xargs: warning: options ${previous} and ${option} are mutually exclusive, ignoring previous ${previous} value\n`
}

/**
 * Read a count option as GNU does: blanks may lead, nothing may trail. A
 * null ceiling has no bound, so GNU 4.10 runs `-n 99999999999999999999`.
 */
function wholeNumber(
  raw: string,
  letter: string,
  floor: number,
  ceiling: number | null = null,
): number {
  const hint = usageHint('xargs')
  if (!INTEGER.test(raw)) {
    throw new UsageError(`xargs: invalid number "${raw}" for -${letter} option\n${hint}\n`, 1)
  }
  const value = Number(raw.trim())
  if (value < floor) {
    throw new UsageError(
      `xargs: value ${raw} for -${letter} option should be >= ${String(floor)}\n${hint}\n`,
      1,
    )
  }
  if (ceiling !== null && value > ceiling) {
    throw new UsageError(
      `xargs: value ${raw} for -${letter} option should be <= ${String(ceiling)}\n${hint}\n`,
      1,
    )
  }
  return value
}

/**
 * The byte -d names: one character, or a backslash escape.
 *
 * A letter escape ignores what follows it (GNU 4.10 takes `\nX` as
 * newline); a numeric one (`\x41`, `\101`) reads every digit of its base, so
 * `\x411` is out of range and `\x41z` has a tail.
 */
function separator(spec: string): number {
  const raw = encodeText(spec)
  if (raw.length === 1) return raw[0] ?? 0
  if (raw[0] !== 0x5c) {
    throw new UsageError(
      `xargs: Invalid input delimiter specification ${spec}: the delimiter must be either a single character or an escape sequence starting with \\.\n`,
      1,
    )
  }
  const lead = raw[1] ?? 0
  const letter = LETTER_ESCAPES.get(lead)
  if (letter !== undefined) return letter
  let digits: RegExp
  let body: string
  let top: [string, number]
  if (lead === 0x78) {
    digits = HEX_DIGITS
    body = decodeText(raw.subarray(2))
    top = ['ff', 16]
  } else if (lead >= 0x30 && lead <= 0x39) {
    digits = OCTAL_DIGITS
    body = decodeText(raw.subarray(1))
    top = ['377', 8]
  } else {
    throw new UsageError(
      `xargs: Invalid escape sequence ${spec} in input delimiter specification.\n`,
      1,
    )
  }
  const width = (digits.exec(body)?.[0] ?? '').length
  const value = width > 0 ? parseInt(body.slice(0, width), top[1]) : 0
  if (value > 0xff) {
    throw new UsageError(
      `xargs: Invalid escape sequence ${spec} in input delimiter specification; character values must not exceed ${top[0]}.\n`,
      1,
    )
  }
  if (width < body.length) {
    throw new UsageError(
      `xargs: Invalid escape sequence ${spec} in input delimiter specification; trailing characters ${body.slice(width)} not recognised.\n`,
      1,
    )
  }
  return value
}

function limitsReport(environment: number, room: number, width: number): string {
  return (
    `Your environment variables take up ${String(environment)} bytes\n` +
    `POSIX upper limit on argument length (this system): ${String(room)}\n` +
    `POSIX smallest allowable upper limit on argument length (all systems): ${String(POSIX_FLOOR)}\n` +
    `Maximum length of command we could actually use: ${String(room - environment)}\n` +
    `Size of command buffer we are actually using: ${String(width)}\n` +
    `Maximum parallelism (--max-procs must be no greater): ${String(MOST_JOBS)}\n`
  )
}

function ttyAbort(name: Uint8Array): string {
  // GNU 4.10 without a terminal: the child cannot reopen /dev/tty and dies
  // of SIGABRT, which xargs reports as 125.
  return (
    "xargs: '/dev/tty': No such device or address\n" +
    "xargs: xargs.c:1648: wait_for_proc_all: Assertion `getpid () == parent' failed.\n" +
    `xargs: ${decodeText(name)}: terminated by signal 6\n`
  )
}

/**
 * What the options asked for, in the order they were given.
 *
 * -I (`template`), -L/-l (`lines`) and -n (`group`) exclude one another: the
 * last one given holds, with a warning for the one it cancels, except that
 * `-n 1` after -I is ignored silently. `room` is what -s may reach once the
 * environment is counted; `crowded` says the environment alone leaves none.
 */
class Plan {
  notes = ''
  width = 0
  separator: number | null = null
  endWord: string | null = null
  template: string | null = null
  lines = 0
  group = 0
  jobs = 1
  source = '-'
  slotVar: string | null = null
  readonly flags = new Set<string>()

  constructor(
    readonly room: number,
    readonly crowded: boolean,
  ) {}

  active(): Grouping | null {
    if (this.template !== null) return 'template'
    if (this.lines > 0) return 'lines'
    return this.group > 0 ? 'group' : null
  }

  warnOver(option: string, ...kinds: Grouping[]): void {
    const held = this.active()
    if (held !== null && kinds.includes(held)) this.notes += conflict(option, CANCELLED[held])
  }

  take(name: string, value: string | null): void {
    if (name === '0') {
      this.separator = 0
    } else if (name === 'd' && value !== null) {
      this.separator = separator(value)
    } else if (name === 'E' || name === 'e') {
      this.endWord = value === null || value === '' ? null : value
    } else if (['t', 'p', 'x', 'o', 'r', 'show-limits'].includes(name)) {
      this.flags.add(name)
    } else if (name === 'a' && value !== null) {
      this.source = value
    } else if (name === 'process-slot-var' && value !== null) {
      this.takeSlotVar(value)
    } else if (name === 's' && value !== null) {
      this.takeWidth(value)
    } else if (name === 'I' || name === 'i') {
      this.warnOver('--replace/-I/-i', 'group', 'lines')
      this.template = value ?? '{}'
      this.lines = 0
      this.group = 0
    } else if (name === 'L' || name === 'l') {
      const count = wholeNumber(value ?? '1', name, 1)
      this.warnOver(name === 'L' ? '-L' : '--max-lines/-l', 'group', 'template')
      this.template = null
      this.lines = count
      this.group = 0
    } else if (name === 'n' && value !== null) {
      this.takeGroup(wholeNumber(value, 'n', 1))
    } else if (name === 'P' && value !== null) {
      this.jobs = wholeNumber(value, 'P', 0, MOST_JOBS)
    }
  }

  takeGroup(count: number): void {
    // GNU reads `-I {} -n1` as plain -I.
    if (this.active() === 'template' && count === 1) return
    this.warnOver('--max-args/-n', 'lines', 'template')
    this.template = null
    this.lines = 0
    this.group = count
  }

  takeWidth(value: string): void {
    if (this.crowded) throw new UsageError(CROWDED, 1)
    if (!INTEGER.test(value)) {
      throw new UsageError(
        `xargs: invalid number "${value}" for -s option\n${usageHint('xargs')}\n`,
        1,
      )
    }
    let width = Number(value.trim())
    if (width < 1) {
      this.notes += `xargs: value ${value} for -s option should be >= 1\n`
      width = 1
    } else if (width > this.room) {
      this.notes += `xargs: value ${value} for -s option should be <= ${String(this.room)}\n`
      width = this.room
    }
    this.width = width
  }

  takeSlotVar(value: string): void {
    if (value.includes('=')) {
      throw new UsageError(
        "xargs: option --process-slot-var may not be set to a value which includes `='\n",
        1,
      )
    }
    if (value === '') {
      throw new UsageError('xargs: failed to unset environment variable : Invalid argument\n', 1)
    }
    this.slotVar = value
  }
}

/** Normalize host options into the `mirage-rs` `xargs` stream config. Mirrors Python's `_stream_config`. */
function streamConfig(
  plan: Plan,
  base: readonly Uint8Array[],
  room: number,
): Record<string, z.util.JSONType> {
  return {
    base: base.map((word) => byteView(word)),
    width: plan.width,
    group: Math.min(plan.group, MAX_COUNT),
    lines: Math.min(plan.lines, MAX_COUNT),
    strict: plan.flags.has('x'),
    no_run_if_empty: plan.flags.has('r'),
    // GNU 4.10 tries at most room / 8 - 2 words in one line (with -s
    // 2095097 and 300000 empty -0 items it tries 261885, then halves
    // what exec refuses; that retry is not modelled).
    most_words: Math.max(0, Math.floor(room / 8) - 2),
    template: plan.template !== null ? byteView(plan.template) : null,
    separator: plan.separator,
    end_word: plan.separator === null && plan.endWord !== null ? byteView(plan.endWord) : null,
  }
}

/** Decode one binary frame emitted by the `mirage-rs` `xargs` stream. Mirrors Python's `_decode_frame`. */
function decodeFrame(
  raw: Uint8Array,
  prefix: readonly Uint8Array[],
): [number, (XargsEvent | [string, number])[]] {
  if (raw.byteLength === 0) return [0, []]
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  const flags = raw[0] ?? 0
  let at = 1
  const events: (XargsEvent | [string, number])[] = []
  while (at < raw.byteLength) {
    const tag = raw[at] ?? 0
    at += 1
    if (tag === TAG_BATCH) {
      const argc = view.getUint32(at, true)
      at += 4
      const words = [...prefix]
      for (let index = 0; index < argc; index += 1) {
        const length = view.getUint32(at, true)
        at += 4
        words.push(raw.subarray(at, at + length))
        at += length
      }
      events.push(words)
    } else if (tag === TAG_WARNING) {
      const length = view.getUint32(at, true)
      at += 4
      events.push(DECODER.decode(raw.subarray(at, at + length)))
      at += length
    } else if (tag === TAG_FAILURE) {
      const status = raw[at] ?? 1
      at += 1
      const length = view.getUint32(at, true)
      at += 4
      events.push([DECODER.decode(raw.subarray(at, at + length)), status])
      at += length
    } else {
      throw new Error(`xargs: unexpected stream tag ${String(tag)}`)
    }
  }
  return [flags, events]
}

/** Host-side refusal for -p and -o, which need a controlling terminal. Mirrors Python's `_prompt_failure`. */
function promptFailure(plan: Plan, line: readonly Uint8Array[]): [string, number] | null {
  if (plan.flags.has('p')) {
    // GNU shows the line it would prompt for, then cannot read the answer.
    return [trace(line).slice(0, -1) + NO_TTY, 1]
  }
  if (plan.flags.has('o')) {
    const shown = plan.flags.has('t') ? trace(line) : ''
    return [shown + ttyAbort(line[0] ?? EMPTY_CHUNK), SIGNALED_STATUS]
  }
  return null
}

function trace(line: readonly Uint8Array[]): string {
  return `${line.map((word) => shellQuote(decodeText(word))).join(' ')}\n`
}

/** GNU's report of a command xargs finds nothing to run for. */
export function xargsMissing(name: string): string {
  return `xargs: ${name}: No such file or directory\n`
}

/**
 * Whether a command came back as one xargs could not run at all: a machine
 * reports a program it has no file for in the words xargs handed the run
 * for that command (`xargs: NAME: No such file or directory`) and 127,
 * which stops xargs with GNU's 127 as an exec failure does. A program that
 * ran and exited 127 counts as a failed command, a nested xargs reporting
 * its own command included. Mirrors Python's `_not_run`.
 *
 * @param name the command word xargs ran.
 * @param status the command's status.
 * @param said what it wrote on stderr.
 */
function notRun(name: string, status: number, said: Uint8Array): boolean {
  return status === NOT_FOUND_STATUS && decodeText(said) === xargsMissing(name)
}

/**
 * What xargs says, and the status it stops with, when it cannot exec its
 * command: 127 for nothing to run, 126 for a path the loader does not run (a
 * directory, a pipe, a file without an execute bit), a file PATH finds
 * without one, or a path exec refuses (`./file/child` is not a directory),
 * as GNU's exec answers; null when the command runs. Mirrors Python's
 * _unrunnable.
 */
async function unrunnable(
  name: string,
  session: EvaluationContext['session'],
  registry: MountRegistry,
  dispatch: DispatchFn | null,
  links: NamespaceLinks | null,
): Promise<[string, number] | null> {
  if (!name.includes('/') || dispatch === null) {
    const failure =
      dispatch !== null
        ? await execFailure(name, session, registry, statBy(dispatch), links)
        : execs(name, session, registry)
          ? null
          : ENOENT_REASON
    if (failure === null) return null
    if (failure !== ENOENT_REASON) return [`xargs: ${name}: ${failure}\n`, CANNOT_EXECUTE_STATUS]
    return [xargsMissing(name), NOT_FOUND_STATUS]
  }
  let row: unknown
  try {
    ;[row] = await dispatch('stat', PathSpec.fromStrPath(absPath(name, session.cwd)))
  } catch (err) {
    if (isMissingPath(err)) return [xargsMissing(name), NOT_FOUND_STATUS]
    const said = fsStrerror(err)
    if (said === null) throw err
    return [`xargs: ${name}: ${said}\n`, CANNOT_EXECUTE_STATUS]
  }
  if (row instanceof FileStat && !executable(row)) {
    return [`xargs: ${name}: Permission denied\n`, CANNOT_EXECUTE_STATUS]
  }
  return null
}

/**
 * A command's stdout and stderr, which are xargs's own, as a forked child's
 * are: what it writes goes out among what the other commands write, in the
 * order they write it. The start of its stderr is kept, as much as `notRun`
 * reads (`room` bytes), and `refused` marks a write to its stderr that a closed
 * pipe refused. Mirrors Python's `_ChildConsole`.
 */
class ChildConsole extends JobConsole {
  said: Uint8Array = new Uint8Array()
  refused = false

  constructor(
    private readonly out: PipeConsole,
    private readonly room: number,
  ) {
    super()
  }

  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    if (channel !== Channel.STDOUT && this.said.byteLength < this.room) {
      this.said = concat([this.said, data.subarray(0, this.room - this.said.byteLength)])
    }
    try {
      await this.out.emit(channel, data)
    } catch (error) {
      if (error instanceof PipeClosed) this.refused ||= channel !== Channel.STDOUT
      throw error
    }
  }

  override async emitTo(stream: OwnedStream, data: Uint8Array): Promise<void> {
    await this.out.emitTo(stream, data)
  }

  override pipeFor(channel: Channel): BytePipe | null {
    return this.out.pipeFor(channel)
  }

  get closedReader(): boolean {
    return this.out.closedReader
  }
}

/**
 * Run one command into xargs's own stdout; one cut short before answering
 * died of SIGPIPE.
 *
 * A command whose write meets the pipe after xargs's reader left dies of
 * SIGPIPE, as GNU's child does; where the shell ignores SIGPIPE (`trap ''
 * PIPE`) its write fails instead, and it says so and ends as that program
 * does (`brokenPipe`). A program that dies of it as the command's own process
 * says so on that process (`forkCommand`); a status of 141 is no more than a
 * status. A write to its stderr that a closed pipe refuses (`2> >(...)` whose
 * reader left) kills it the same way, where the shell does not ignore SIGPIPE:
 * one it made as it ran ended it with 141, and one it handed back with its
 * result would have; what it wrote to stdout still goes on. Answers the
 * command's status and whether it died of SIGPIPE.
 */
async function drainChild(
  child: Promise<IOResult>,
  console: ChildConsole,
  words: readonly string[],
  session: SessionState,
): Promise<[number, boolean]> {
  let io: IOResult | undefined
  let broke = false
  let handedBack = false
  try {
    io = await child
    try {
      await pump(console, Channel.STDERR, io.stderr)
    } catch (error) {
      if (!(error instanceof PipeClosed)) throw error
      handedBack = true
    }
    await pump(console, Channel.STDOUT, io.stdout)
  } catch (error) {
    if (!(error instanceof PipeClosed)) throw error
    broke = true
  }
  const status = io === undefined ? SIGPIPE_STATUS : io.exitCode
  if (
    console.refused &&
    (handedBack || status === SIGPIPE_STATUS) &&
    !ignoredSignals(session).has(SIGPIPE)
  )
    return [SIGPIPE_STATUS, true]
  if (!(broke && console.closedReader)) return [status, false]
  const broken = brokenPipe(words, session)
  if (broken !== null) {
    const [said, code] = broken
    try {
      await console.emit(Channel.STDERR, said)
    } catch (error) {
      if (!(error instanceof PipeClosed)) throw error
      // Its stderr is the closed pipe too (`2>&1`): that write fails as well,
      // and the program ends as it would.
      logger.debug?.(`xargs: ${words[0] ?? ''}'s stderr refused ${decodeText(said)}`)
    }
    return [code, false]
  }
  return [SIGPIPE_STATUS, true]
}

/**
 * Run the builder's command lines as they arrive, at most `procs` at a time,
 * as GNU's xargs runs them.
 *
 * Each command writes to xargs's own stdout and stderr (`out`), as a forked
 * child does, so what the commands write goes out in the order they write
 * it, and xargs's own lines go out among it as it says them: a message from
 * the reader as the input is read, which goes on while a command runs, and a
 * trace just before its command starts. Each command is tried before the next
 * is taken in: one nobody provides stops xargs with GNU's 127, and one the
 * loader refuses with 126, before it runs. A command that ended is seen, as
 * GNU reaps it, while xargs waits for a free slot, after it traced the next
 * command and before it tries it, and once the input is done: one that exited
 * 255 stops xargs with 124 and one a signal ended with 125, each after GNU's
 * diagnostic. The commands already running finish, each said if it too exits
 * 255 or dies of a signal: a signal's 125 outranks 255's 124, which outranks
 * a command xargs could not run. Each command is a process xargs forks, a
 * child of xargs's own, which its program then is (a nested shell's `$$`),
 * on a fork of the session, so one cannot see another's variables; its slot
 * is free once xargs has seen it end. A command starts once the reader has
 * taken what the ones before it wrote, so one started after the reader left
 * writes into the closed pipe, and once those still running have had their
 * turn, so commands that end at once end in the order they started. Where the
 * async context cannot keep
 * concurrent forks apart (a browser without AsyncLocalStorage) the lines run
 * one at a time. An input that fails ends the reading: the commands it
 * started end first, and its error goes on after them. Answers the status
 * xargs stopped with, null when it ran to the end, and whether a command
 * failed. Mirrors Python's `_run_lines`.
 */
async function runLines(
  executeFn: ExecuteFn,
  events: (signal: AbortSignal) => AsyncGenerator<XargsEvent>,
  context: EvaluationContext,
  procs: number,
  out: PipeConsole,
  opts: {
    trace?: boolean
    slotVar?: string | null
    registry?: MountRegistry | null
    /** Stats a command named by a path. */
    dispatch?: DispatchFn | null
    stdin?: ByteSource | null
    /** The workspace's processes, which each command joins; absent starts a table of its own. */
    processes?: ProcessTable | null
    /** The session's links, which PATH's entries and a path-spelled command word are followed through. */
    links?: NamespaceLinks | null
    /** The stop of the run xargs is in, which ends it with its commands. */
    signal?: AbortSignal | undefined
  },
): Promise<[number | null, boolean]> {
  const session = context.session
  const slotVar = opts.slotVar ?? null
  const registry = opts.registry ?? null
  const table = opts.processes ?? new ProcessTable()
  const stdin = opts.stdin == null ? new DeviceInput() : new SharedStdin(opts.stdin)
  const controller = new AbortController()
  const signal =
    mergeSignals(mergeSignals(opts.signal, context.frame.abortSignal), controller.signal) ??
    controller.signal
  let stop = null as number | null
  // Read through a call: a command that ended may stop the run during an
  // await.
  const stopped = (): boolean => stop !== null
  let failed = false
  const taken = new Set<number>()
  type Ran = Promise<[number, number | null]>
  const running = new Map<Ran, [string, number, ChildConsole]>()
  const ended: Ran[] = []
  let wake = null as (() => void) | null
  // Set once a command raises, so what it raised goes on at once, even while
  // xargs waits for input. Each wait listens on its own, so one input read
  // after another leaves nothing behind.
  let crashed = false as boolean
  let crash = null as (() => void) | null
  // A write a closed pipe refuses kills xargs with SIGPIPE, as it kills GNU's;
  // where its shell ignores the signal the write fails and xargs goes on.
  const say = async (text: string): Promise<void> => {
    try {
      await out.emit(Channel.STDERR, encodeText(text))
    } catch (error) {
      if (!(error instanceof PipeClosed) || !ignoredSignals(session).has(SIGPIPE)) throw error
      logger.debug?.(`xargs: its stderr refused ${JSON.stringify(text)}`)
    }
  }
  // The command's status and the signal that ended it, null for one that
  // exited.
  const run = async (words: string[], slot: number, console: ChildConsole): Ran => {
    const line = shellJoin(words)
    // xargs execs its command, so a builtin that is also a program answers
    // as the program, and one it cannot run is reported in xargs's words.
    const failure = `xargs: ${words[0] ?? ''}`
    let broke = false as boolean
    const command = async (
      evaluation: EvaluationContext,
      stopped: AbortSignal,
    ): Promise<number> => {
      const child = evaluation.session
      if (slotVar !== null) {
        child.vars.set(slotVar, { value: String(slot), attrs: new Set([VarAttr.Export]) })
      }
      let status = 0
      await setProgramInvocation(
        child,
        async () => {
          ;[status, broke] = await drainChild(
            executeFn(line, {
              sessionId: child.sessionId,
              context: evaluation,
              session: child,
              stdin,
              signal: stopped,
              sink: console,
            }),
            console,
            words,
            child,
          )
        },
        failure,
      )
      return status
    }
    try {
      const [status, signaled] = await forkCommand(
        context,
        table,
        line,
        command,
        shellProgram(words[0] ?? '', session, registry, opts.links ?? null),
        signal,
      )
      return [status, signaled === null && broke ? SIGPIPE : signaled]
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EAGAIN') throw error
      await say(CANNOT_FORK)
      stop ??= 1
      return [1, null]
    }
  }
  // Each command that ended since xargs last looked, in the order they ended.
  const reap = async (): Promise<void> => {
    for (let finished = ended.shift(); finished !== undefined; finished = ended.shift()) {
      const entry = running.get(finished)
      running.delete(finished)
      if (entry === undefined) continue
      const [name, slot, console] = entry
      taken.delete(slot)
      const [status, signaled] = await finished
      failed ||= status !== 0
      if (stop === null && notRun(name, status, console.said)) stop = NOT_FOUND_STATUS
      if (signaled !== null || status === 255) {
        // Said once the reader has taken what came before it and the commands
        // still running have had their turn, as GNU's says it once its command
        // is gone.
        await out.drain()
        await runFirst()
      }
      if (signaled !== null) {
        await say(`xargs: ${name}: terminated by signal ${String(signaled)}\n`)
        stop = SIGNALED_STATUS
      } else if (status === 255) {
        await say(`xargs: ${name}: exited with status 255; aborting\n`)
        if (stop !== SIGNALED_STATUS) stop = 124
      }
    }
  }
  const oneEnds = async (): Promise<void> => {
    while (ended.length === 0) {
      await new Promise<void>((resolve) => {
        wake = resolve
      })
      wake = null
    }
    await reap()
  }
  const width = procs !== 1 && asyncContextIsolatesTasks ? procs : 1
  const source = events(signal)
  let failure = null as { error: unknown } | null
  try {
    for (;;) {
      let next: IteratorResult<XargsEvent> | undefined
      try {
        next = crashed
          ? undefined
          : await Promise.race([
              source.next(),
              new Promise<undefined>((resolve) => {
                crash = () => {
                  resolve(undefined)
                }
              }),
            ])
      } catch (error) {
        failure = { error }
        break
      } finally {
        crash = null
      }
      if (next === undefined) {
        // A command raised while xargs waited for input: its error goes on
        // now, not once more input comes.
        await reap()
        break
      }
      if (next.done === true) break
      const event = next.value
      if (typeof event === 'string') {
        await say(event)
        continue
      }
      while (width > 0 && running.size >= width && !stopped()) await oneEnds()
      if (stopped()) break
      const words = event.map(decodeText)
      const name = words[0] ?? ''
      if (opts.trace === true) await say(trace(event))
      await reap()
      if (stopped()) break
      const refused =
        registry !== null
          ? await unrunnable(name, session, registry, opts.dispatch ?? null, opts.links ?? null)
          : null
      if (refused !== null) {
        const [said, code] = refused
        stop = code
        await say(said)
        break
      }
      // The reader takes what the commands wrote before this one starts, as
      // a reader waiting on the pipe takes it before a forked command gets to
      // write, and the commands still running get their turn first, as they
      // run while xargs forks.
      await out.drain()
      await runFirst()
      let slot = 0
      while (taken.has(slot)) slot += 1
      taken.add(slot)
      const console = new ChildConsole(out, encodeText(xargsMissing(name)).byteLength + 1)
      const finished = run(words, slot, console)
      running.set(finished, [name, slot, console])
      const settle = (): void => {
        ended.push(finished)
        wake?.()
      }
      finished.then(settle, () => {
        settle()
        crashed = true
        crash?.()
      })
    }
    while (running.size > 0) await oneEnds()
  } catch (error) {
    controller.abort()
    for (const outcome of await Promise.allSettled(running.keys())) {
      if (outcome.status === 'fulfilled' || outcome.reason instanceof PipeClosed) continue
      const reason = outcome.reason as unknown
      if (!(reason instanceof DOMException && reason.name === 'AbortError'))
        logger.debug?.(
          `xargs command raised at teardown: ${reason instanceof Error ? reason.message : String(reason)}`,
        )
    }
    throw error
  } finally {
    await source.return(undefined)
    controller.abort()
  }
  if (failure !== null) throw failure.error
  return [stop, failed]
}

/**
 * Run a command with words read from stdin (GNU xargs).
 *
 * The words are appended to the initial arguments, or with -I each input
 * line takes the place of the string in them. Options act in the order
 * given: -I, -L and -n cancel each other with GNU's warning, and --help or
 * --version answers where it stands. The spec declares every option GNU's
 * table has, so an abbreviated long option resolves exactly as GNU's does.
 *
 * The limits are GNU's on a Linux system with an 8 MiB stack: the
 * environment counts against ARG_MAX (2 MiB) as GNU measures it, and a
 * command line holds 128 KiB unless -s says otherwise. There is no
 * terminal, so -p and -o fail the way GNU does without one.
 *
 * GNU xargs execs the command directly, so every input word must reach it
 * as exactly one argv token. The inner line is built with shellJoin: a
 * plain join would be re-parsed by the shell, splitting words with
 * whitespace and executing $(...) found in input.
 */
export async function handleXargs(
  executeFn: ExecuteFn,
  args: readonly string[],
  context: EvaluationContext,
  stdin: ByteSource | null,
  options: {
    /** The op dispatcher, which reads -a's file. */
    dispatch?: DispatchFn | null
    /** Where command names are looked up; absent runs every name. */
    registry?: MountRegistry | null
    /** The workspace's processes, which each command joins; absent starts a table of its own. */
    processes?: ProcessTable | null
    /** The session's links, which PATH's entries and a path-spelled command word are followed through. */
    links?: NamespaceLinks | null
    /**
     * Where the statement writes: what xargs and its commands say on stderr
     * goes there as they say it, as onto GNU's own fd 2; absent keeps it on
     * the result, among the output.
     */
    statement?: JobConsole | null
    /** The stop of the run xargs is in, which ends it with its commands. */
    signal?: AbortSignal | undefined
  } = {},
): Promise<RedirectResult> {
  const session = context.session
  const statement = options.statement ?? null
  const parse = parseShellOptions(SHELL_SPECS.xargs, args)
  const environment = environmentBytes(session)
  const room = EXEC_BYTES - environment - UNUSED_BYTES
  const plan = new Plan(room, UNUSED_BYTES + environment >= EXEC_BYTES)
  plan.width = Math.min(STANDARD_WIDTH, room)
  try {
    for (const [name, value] of parse.given) {
      if (name === 'help' || name === 'version') return answer(name, plan.notes)
      plan.take(name, typeof value === 'string' ? value : null)
    }
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    return refusal(plan.notes + error.message, error.exitCode)
  }
  const notes = encodeText(plan.notes)
  if (parse.invalid !== null) {
    const [stderr, code] =
      parse.candidates.length > 0
        ? ambiguousOptionError('xargs', parse.invalid, parse.candidates)
        : unknownOptionError('xargs', parse.invalid)
    return refusal(concat([notes, stderr]), code)
  }
  if (parse.unexpectedValue !== null) {
    const [stderr, code] = unexpectedValueError('xargs', parse.unexpectedValue)
    return refusal(concat([notes, stderr]), code)
  }
  if (parse.needsValue !== null) {
    const [stderr, code] = missingValueError('xargs', parse.needsValue)
    return refusal(concat([notes, stderr]), code)
  }
  if (plan.endWord !== null && plan.separator !== null) {
    plan.notes += 'xargs: warning: the -E option has no effect if -0 or -d is used.\n\n'
  }
  if (plan.crowded) return refusal(plan.notes + CROWDED)

  let data: ByteSource
  let childStdin: ByteSource | null = null
  if (plan.source === '-') {
    data = stdin ?? new Uint8Array()
  } else {
    try {
      if (options.dispatch === undefined || options.dispatch === null) {
        throw enoent(plan.source)
      }
      data = await readScriptBytes(options.dispatch, plan.source, session.cwd)
    } catch (err) {
      const strerror = fsStrerror(err)
      if (strerror === null) throw err
      if (!isReadFailure(err)) {
        return refusal(
          `${plan.notes}xargs: Cannot open input file '${quoteText(plan.source)}': ${strerror}\n`,
        )
      }
      // The file opened and its read failed (a directory), which GNU xargs
      // takes for the end of its input.
      logger.debug?.(`xargs: -a input ends at ${String(err)}`)
      data = new Uint8Array()
    }
    childStdin = stdin
  }
  if (plan.flags.has('show-limits')) plan.notes += limitsReport(environment, room, plan.width)

  const command = parse.operands.length > 0 ? parse.operands : ['echo']
  const base = command.map((word) => encodeText(word))
  const prefix = plan.template !== null ? [base[0] ?? EMPTY_CHUNK] : base
  let streamFailure = null as [string, number] | null
  const unclosed: unknown[] = []
  async function* events(signal: AbortSignal): AsyncGenerator<XargsEvent> {
    // With a statement to write to, its notes are said there first, as xargs
    // says them before it reads.
    if (plan.notes !== '' && statement !== null) yield plan.notes
    let stream
    try {
      stream = await openStream('xargs', streamConfig(plan, base, room))
    } catch (error) {
      if (!(error instanceof StreamRefusal)) throw error
      streamFailure = [`${error.message}\n`, error.status]
      yield streamFailure[0]
      return
    }
    const source = chunks(data, signal)
    let halted = false
    try {
      while (!halted) {
        let part: IteratorResult<Uint8Array>
        try {
          part = await source.next()
        } catch (err) {
          if (!isReadFailure(err)) throw err
          // Standard input whose read fails (a directory) ends there, and GNU
          // says so only on its way out.
          logger.debug?.(`xargs: standard input ends at ${String(err)}`)
          unclosed.push(err)
          part = { done: true, value: undefined }
        }
        // Each command goes to the runner as soon as it is built, before the
        // rest of the chunk is read.
        let finishing: boolean
        let raw: Uint8Array
        if (part.done === true) {
          finishing = true
          raw = stream.finish()
        } else {
          if (part.value.byteLength === 0) continue
          finishing = false
          raw = stream.feedWindow(part.value)
        }
        for (;;) {
          const [flags, items] = decodeFrame(raw, prefix)
          for (const item of items) {
            if (typeof item === 'string') {
              yield item
            } else if (typeof item[0] === 'string') {
              streamFailure ??= item as [string, number]
              halted = true
            } else {
              const batch = item as Uint8Array[]
              const prompted = promptFailure(plan, batch)
              if (prompted !== null) {
                streamFailure = prompted
                halted = true
                break
              }
              yield batch
            }
          }
          if ((flags & FLAG_DONE) !== 0) halted = true
          if (halted || (flags & FLAG_MORE) === 0) break
          raw = finishing ? stream.finish() : stream.feed(EMPTY_CHUNK)
        }
        if (finishing) break
      }
    } finally {
      try {
        stream.close()
      } finally {
        await source.return?.(undefined)
      }
    }
    // The error that ended the input is said as the reader meets it, while
    // the commands built before it may still run.
    if (streamFailure !== null) yield streamFailure[0]
  }
  // xargs itself writes nothing to its stdout: once its reader leaves, the
  // commands it runs are the ones a write kills, and xargs ends with what it
  // makes of that (`output`).
  const merged = new IOResult({
    ...(plan.notes === '' || statement !== null ? {} : { stderr: encodeText(plan.notes) }),
    closedStdout: { stderr: new Uint8Array(), exitCode: null },
  })
  const state = new OutputState()
  merged.output = state
  const node = new ExecutionNode({ command: 'xargs' })
  const outside = outsideOf(context.session, statement)
  const said = (data: Uint8Array): Promise<void> => {
    merged.addStderr(data)
    return Promise.resolve()
  }
  async function* output(): AsyncGenerator<Uint8Array> {
    // xargs's own stdout, which every command writes to as a forked child
    // does; what they and xargs say goes to its stderr once the output written
    // before it has been handed on, so the two keep the order they were
    // written in (`2>&1`), and with a statement to write to, goes there as it
    // is said.
    const out = new PipeConsole(
      PIPE_CAPACITY,
      null,
      statement ?? new Relay(said, said),
      true,
      outside,
    )
    const drive = (async (): Promise<[number | null, boolean]> => {
      try {
        return await runLines(executeFn, events, context, plan.jobs, out, {
          trace: plan.flags.has('t'),
          slotVar: plan.slotVar,
          registry: options.registry ?? null,
          dispatch: options.dispatch ?? null,
          links: options.links ?? null,
          stdin: childStdin,
          processes: options.processes ?? null,
          signal: options.signal,
        })
      } catch (error) {
        out.end(error)
        throw error
      } finally {
        out.end()
      }
    })()
    // Awaited below unless the output failed with its error already.
    drive.catch(() => undefined)
    const source = out.stream()
    let ended = false
    let failure = false
    try {
      for (let next = await source.next(); next.done !== true; next = await source.next()) {
        yield next.value
      }
      ended = true
    } catch (error) {
      // xargs's own write that a closed pipe refused is answered below.
      if (!(error instanceof PipeClosed)) {
        failure = true
        throw error
      }
    } finally {
      await source.return(undefined)
      if (!failure) {
        // Once the reader leaves, xargs goes on as GNU's does: what it runs
        // writes into the closed pipe and dies of it (or, with SIGPIPE
        // ignored, fails its write), which stops xargs with 125 (or 123).
        if (!ended) out.closeReader()
        const ran = await drive.catch((error: unknown) => {
          if (error instanceof PipeClosed) return null
          throw error
        })
        if (ran === null) {
          // Its own write onto a stderr whose reader left (`2>&1` into a
          // pipe) killed xargs with SIGPIPE, as it kills GNU's.
          merged.exitCode = SIGPIPE_STATUS
        } else {
          const [stop, failed] = ran
          if (stop !== null) merged.exitCode = stop
          else if (streamFailure !== null) {
            // A command that failed outranks xargs's own error: GNU 4.10 exits
            // 123 on `X1 'c` when X1 fails.
            merged.exitCode = failed ? 123 : streamFailure[1]
          } else merged.exitCode = failed ? 123 : 0
          // A standard input that failed to read fails its close as GNU
          // exits, after all else, and exits 1; GNU leaves the 123 of a
          // command that failed as it is. Only a descriptor never open
          // (`<&-`) has a reason of its own: the close itself fails.
          if (unclosed.length > 0 && merged.exitCode !== 123) {
            const reason = isUnopened(unclosed[0]) ? `: ${String(fsStrerror(unclosed[0]))}` : ''
            merged.addStderr(encodeText(`xargs: error closing file${reason}\n`))
            merged.exitCode = 1
          }
        }
        node.exitCode = merged.exitCode
      }
    }
  }
  // The commands run as the output is read, under xargs's prefix
  // assignments (`PATH=/opt/bin xargs tool`), which end as this settles:
  // once the reader is done, stops early or never starts.
  const close = (): Promise<void> => {
    state.finish()
    return Promise.resolve()
  }
  return [new OutputStream(output(), close), merged, node]
}

/** The `xargs` arm. */
export async function xargsBuiltin(call: BuiltinCall): Promise<RedirectResult> {
  return handleXargs(call.executeFn, [...call.argv.args], call.context, call.stdin, {
    dispatch: call.dispatch,
    registry: call.registry,
    processes: call.jobTable?.processes ?? null,
    links: call.namespace.sessionLinks(call.context.session),
    statement: call.sink ?? null,
    signal: call.signal,
  })
}
