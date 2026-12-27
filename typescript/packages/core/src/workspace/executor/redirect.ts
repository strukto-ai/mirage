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

import { shellVoice } from '../../shell/voice.ts'
import type { Caller, RedirectResult } from '../../context/session_context.ts'
import {
  currentCaller,
  runLanding,
  bindCaller,
  setRedirectPaths,
  type RedirectGuard,
} from '../../context/session_context.ts'
import {
  enoent,
  isAborting,
  isEisdir,
  isFsError,
  isMissingPath,
  strerrorOf,
} from '../../errors/fs.ts'
import { posixPhrase } from '../../errors/posix.ts'
import type { BytePipe } from '../../io/pipe.ts'
import { share, SharedInput } from '../../io/async_line_iterator.ts'
import { chunks as byteChunks } from '../../io/cooperative.ts'
import { MemoryExhausted, PipeClosed } from '../../io/errors.ts'
import { spooledPair } from '../../io/spool.ts'
import { asyncChain, discardStreams } from '../../io/stream.ts'
import type { ByteSource } from '../../io/types.ts'
import {
  DeviceInput,
  DirectoryInput,
  IOResult,
  materialize,
  PipeStream,
  UnreadableInput,
} from '../../io/types.ts'
import type { MachineName } from '../../execution/types.ts'
import { SyncModeNotImplementedError } from '../../machine/sync/errors.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { encodeText } from '../../shell/bytes.ts'
import type { CallStack } from '../../shell/call_stack.ts'
import type { JobConsole } from '../../shell/console/index.ts'
import {
  Channel,
  JobOutput,
  type OwnedStream,
  type StreamOwner,
} from '../../shell/console/index.ts'
import {
  FD_BOTH,
  FD_CLOSE,
  FD_STDERR,
  FD_STDIN,
  FD_STDOUT,
  OUTPUT_FDS,
  OUTPUT_ONLY_BUILTINS,
  SIGPIPE,
  SIGPIPE_STATUS,
} from '../../shell/constants.ts'
import {
  badDescriptorLine,
  deliver,
  descriptorOf,
  FileDescription,
  FileInput,
  Inherited,
  namedDescriptor,
  openedStats,
  Recorder,
  redirectOperations,
  unsupportedDescriptor,
  type Descriptor,
  type Level,
  type Shadowed,
} from '../../shell/descriptors.ts'
import { ExitSignal, ReturnSignal } from '../../shell/errors.ts'
import { getText, literalWord } from '../../shell/helpers.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { NodeType as NT, RedirectKind, type Redirect } from '../../shell/types.ts'
import { FileStat, FileType, PathSpec } from '../../types.ts'
import { followedTarget } from '../../commands/builtin/utils/paths.ts'
import { endsAtDot, ownerPrefix } from '../../utils/path.ts'
import type { EvaluationContext } from '../evaluation.ts'
import type { ExecuteFn } from '../expand/types.ts'
import { DEV_PREFIX } from '../mount/registry.ts'
import type { SessionState } from '../session/session.ts'
import { tildeHomes } from '../session/shell_dirs.ts'
import { ExecutionNode } from '../types.ts'
import {
  CLOSED as EXEC_CLOSED,
  EXEC_STREAM_UNBOUND,
  TO_STDERR as EXEC_TO_STDERR,
  TO_STDIN as EXEC_TO_STDIN,
  TO_STDOUT as EXEC_TO_STDOUT,
  OPEN_FOR_READ_WRITE,
  OPEN_FOR_READING,
} from './builtins/exec/constants.ts'
import { ForkRoute, heldStream, settleHolds } from './builtins/exec/index.ts'
import { toScope } from './builtins/scope.ts'
import type { ExecuteNodeFn } from './command/types.ts'
import { carried, isUnwinding, takeStderr, takeStdout, type Unwinding } from './control.ts'
import { createFile, FileWriters, openedStat, openRead, writeDescription } from './create.ts'
import { drained, pump } from './background.ts'
import { brokenPipe } from './broken_pipe.ts'
import { answerClosed, fd0Binding, statementStdin, writeErrorLine } from './statement.ts'
import { ignoredSignals, runExitTrap } from './traps.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.executor.redirect')

// What these return streams into a redirect's file as it is read; a file one
// reads or writes meanwhile (awk's `print > f`, sed's `w f`, tee's operands)
// first takes what streamed (`FileWriters.hold`). What any other command
// returns is replayed once it ends.
const STREAM_OUTPUT_BUILTINS = new Set([
  'cat',
  'head',
  'tail',
  'wc',
  'grep',
  'rg',
  'cut',
  'tr',
  'uniq',
  'nl',
  'paste',
  'comm',
  'join',
  'base64',
  'base32',
  'expand',
  'unexpand',
  'fold',
  'fmt',
  'od',
  'hexdump',
  'hd',
  'strings',
  'rev',
  'tac',
  'ls',
  'dir',
  'vdir',
  'find',
  'du',
  'stat',
  'readlink',
  'realpath',
  'curl',
  'wget',
  'seq',
  'jq',
  'sort',
  'shuf',
  'xxd',
  'diff',
  'cmp',
  'column',
  'numfmt',
  'tree',
  'file',
  'iconv',
  'zcat',
  'md5sum',
  'b2sum',
  'sha1sum',
  'sha224sum',
  'sha256sum',
  'sha384sum',
  'sha512sum',
  'cksum',
  'sum',
  'awk',
  'sed',
  'tee',
])

/** The commands that are nothing but words to expand, which expand before their redirects apply. */
const EXPANDS_FIRST: ReadonlySet<string> = new Set([
  NT.DECLARATION_COMMAND,
  NT.VARIABLE_ASSIGNMENT,
  NT.VARIABLE_ASSIGNMENTS,
])

/**
 * Send FIFO writes immediately; preserve ordinary redirect recording. While
 * `live`, terminal output goes out as it is written, through a copied
 * descriptor too, so it keeps the command's order and a command cut short has
 * shown what it wrote. A write into a pipe whose reader has gone throws
 * `PipeClosed`. A channel `streamTo` binds goes into its file as it is written
 * (`FileWriters`), and so does one an `exec` of the shell moved to a file, or
 * one that copies a descriptor the shell had open on one (`held`). Mirrors
 * Python's PipeRecorder.
 */
export class PipeRecorder extends Recorder {
  readonly bound = new Map<Channel, FileDescription>()
  // A channel that copies a descriptor the shell had open on a file.
  readonly held = new Map<Channel, FileDescription>()
  readonly files: FileWriters
  // How many redirects the shell runs the command under, this one the last,
  // where an `exec` had stdout and stderr as it began, and the shell's
  // descriptors as the redirect found them.
  depth = 0
  began: ReadonlyMap<number, Descriptor | null> = new Map()
  before: ReadonlyMap<number, Descriptor> = new Map()
  claimed: ReadonlySet<Channel> = new Set()
  // The terminal of a shell forked for what is recorded, whose streams are
  // the ones it was given.
  own: StreamOwner | null = null
  route: JobRoute | null = null
  // What is written to a `shut` stdout goes nowhere, and `unwritten` is set for
  // the command to be told of.
  shut = false
  unwritten = false

  /** `session` is the shell, whose `exec` may move a channel. */
  constructor(
    private readonly dispatch: DispatchFn,
    readonly session: SessionState,
    private readonly streams: Map<Channel, PathSpec>,
    private readonly forward: Map<Channel, Channel | Inherited>,
    private readonly sink: JobConsole | null,
    private readonly live: boolean,
  ) {
    super()
    this.files = new FileWriters(dispatch, session)
  }

  streamTo(file: FileDescription, channel: Channel = Channel.STDOUT): void {
    this.bound.set(channel, file)
    this.files.open(file)
  }

  /**
   * Commit what each channel wrote to its file; what comes after is recorded,
   * for the level's end to write. A bound channel whose write failed stays
   * bound, so the rest of its bytes go nowhere. Mirrors Python's finish_writer.
   */
  async finishWriter(): Promise<void> {
    await this.files.finish()
    this.held.clear()
    for (const [channel, file] of this.bound)
      if (!this.files.holds(file)) this.bound.delete(channel)
  }

  /**
   * The sink's own channel a write on `channel` goes through to untouched
   * (`forward`); null for a channel that goes into a file, a copied stream or
   * the level's own record, or where an `exec` moved it. Mirrors Python's
   * _through.
   */
  private through(channel: Channel): Channel | null {
    const to = this.forward.get(channel)
    return this.moved(channel) ||
      to === undefined ||
      to instanceof Inherited ||
      this.bound.has(channel) ||
      this.claimed.has(channel) ||
      this.streams.has(channel)
      ? null
      : to
  }

  /**
   * The pipe reading what the level writes on `channel` when it goes `through`,
   * which a writer drains to keep pace with its reader as it does with no
   * redirect at all (`cmd 2>/dev/null | head`). Mirrors Python's pipe_for.
   */
  override pipeFor(channel: Channel): BytePipe | null {
    const to = this.through(channel)
    return to === null ? null : (this.sink?.pipeFor(to) ?? null)
  }

  override unread(channel: Channel): boolean {
    const to = this.through(channel)
    return to !== null && this.sink?.unread(to) === true
  }

  private moved(channel: Channel): boolean {
    const fd = OUTPUT_FDS.get(channel)
    return fd !== undefined && this.session.moved(fd, this.depth) !== (this.began.get(fd) ?? null)
  }

  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    // An `exec` the command runs moves a channel until the command ends
    // (`{ exec >g; echo B; } > f`), or for the shell when the redirect does
    // not hold the channel (`{ exec 2>&1; cmd; } > f`).
    const fd = OUTPUT_FDS.get(channel)
    if (fd === undefined || !this.moved(channel)) await this.emitLevel(channel, data)
    else if (!(await this.emitMoved(this.session.moved(fd, this.depth), channel, data)))
      this.refused ||= channel === Channel.STDOUT
  }

  /**
   * Write where an `exec` of the shell has a channel; false when the descriptor
   * takes no write. `moved` is null for where the shell was given it. Mirrors
   * Python's _emit_moved.
   */
  private async emitMoved(
    moved: Descriptor | null,
    channel: Channel,
    data: Uint8Array,
  ): Promise<boolean> {
    if (moved === null) await this.emitTo(new Inherited(this.session.terminal, channel), data)
    else if (moved.stream != null) await this.emitTo(moved.stream, data)
    else if (moved.file !== null) await this.files.write(moved.file, data)
    else return moved.identity === EXEC_CLOSED
    return true
  }

  /**
   * Write bytes through the level's own descriptors, as a write through the
   * description it opened does whatever `exec` did. A write that waited while
   * `finishWriter` committed the file goes back through the job route: the
   * level may have taken what it recorded for the last time, and nothing
   * would read it here.
   */
  async emitLevel(channel: Channel, data: Uint8Array): Promise<void> {
    if (this.shut && channel === Channel.STDOUT) {
      if (data.byteLength > 0) {
        this.unwritten = true
        this.files.endedShell ||= this.session.errexitHolds
      }
      return
    }
    const file = this.bound.get(channel)
    if (file !== undefined) {
      if (await this.files.stream(file, data)) return
      if (this.route !== null) {
        await this.route.emit(channel, data)
        return
      }
    }
    const held = this.held.get(channel)
    if (held !== undefined) {
      await this.files.write(held, data)
      return
    }
    const scope = this.streams.get(channel)
    if (scope === undefined) {
      const to = this.forward.get(channel)
      if (this.sink === null || to === undefined) await super.emit(channel, data)
      else if (to instanceof Inherited) await this.emitTo(to, data)
      else await this.emitGiven(this.sink, to, data)
    } else if (data.byteLength > 0) {
      await this.dispatch('append', scope, [data])
    }
  }

  /**
   * Write on the stdout or stderr the level was given, which a copy it made
   * goes on naming once an `exec` it runs moves the shell's own (`{ exec >f;
   * echo a >&2; } 2>&1`). `sink` is where the level writes. Mirrors Python's
   * _emit_given.
   */
  private async emitGiven(sink: JobConsole, channel: Channel, data: Uint8Array): Promise<void> {
    const fd = OUTPUT_FDS.get(channel)
    if (fd === undefined || !this.moved(channel)) await sink.emit(channel, data)
    else await this.emitMoved(this.before.get(fd) ?? null, channel, data)
  }

  override async emitTo(stream: OwnedStream, data: Uint8Array): Promise<void> {
    if (this.live && this.sink !== null && stream instanceof Inherited) {
      if (stream.owner === this.owner) {
        await this.emitGiven(this.sink, stream.channel, data)
        return
      }
      if (stream.owner === this.own) {
        await this.sink.emit(stream.channel, data)
        return
      }
      if (await deliver(this.sink, stream, data, currentCaller().enclosing)) return
    }
    await super.emitTo(stream, data)
  }
}

const TO_STDOUT = Symbol('stdout')
const TO_STDERR = Symbol('stderr')
// Where `>&-` points a descriptor: bytes written there are dropped, and a
// command whose stdout was closed reports the write failure the way GNU
// echo does.
const CLOSED = Symbol('closed')
type Fd = typeof TO_STDOUT | typeof TO_STDERR | typeof CLOSED
type FdDest = Fd | FileDescription | Inherited

/**
 * Where a background job started under a redirect writes.
 *
 * Into the redirected command's recorder while the command runs, so it
 * goes through the descriptors with what the command writes; after that
 * straight through them, to the file the redirect opened or the stream it
 * pointed at, as bash's job keeps the descriptors it was started with.
 */
export class JobRoute extends JobOutput {
  /** Who the level's own stdout and stderr belong to, for a copy of them (`3>&1`). */
  readonly owner: StreamOwner

  constructor(
    recorder: Recorder,
    readonly outputs: ReadonlyMap<number, FdDest>,
    outer: JobConsole,
    readonly dispatch: DispatchFn,
    readonly session: SessionState,
  ) {
    super(outer)
    this.owner = recorder.owner
  }

  /** Route what a job wrote. */
  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    // The job holds the level's own descriptors, whatever `exec` its shell
    // runs later (`{ cmd & exec >g; } >f` leaves the job writing `f`).
    if (this.recorder instanceof PipeRecorder) await this.recorder.emitLevel(channel, data)
    else if (this.recorder !== null) await this.recorder.emit(channel, data)
    else await this.write(channel, data)
  }

  /** Route what a job wrote to a stream a level owns. */
  override async emitTo(stream: OwnedStream, data: Uint8Array): Promise<void> {
    if (this.recorder !== null) await this.recorder.emitTo(stream, data)
    else await this.write(stream instanceof Inherited ? stream : stream.channel, data)
  }

  /** Which of the level's own writes, or the streams above it, a job's streams reach. */
  override passes(streams: ReadonlySet<Channel | OwnedStream>): Set<Channel | OwnedStream> {
    const reached = new Set<Channel | OwnedStream>()
    for (const stream of streams) {
      const dest =
        stream instanceof Inherited
          ? stream
          : typeof stream === 'string'
            ? this.outputs.get(stream === Channel.STDOUT ? 1 : 2)
            : undefined
      if (dest === TO_STDOUT) reached.add(Channel.STDOUT)
      else if (dest === TO_STDERR) reached.add(Channel.STDERR)
      else if (dest instanceof Inherited)
        reached.add(dest.owner === this.owner ? dest.channel : dest)
    }
    return reached
  }

  /**
   * Send on, in order, what jobs wrote while the redirect wrote its
   * command's output, then let them write straight through. The command
   * wrote first. A held write that fails is the job's, which has moved
   * on, so it never stops the line that released it.
   */
  async release(): Promise<void> {
    try {
      let held = this.recorder
      while (held instanceof Recorder && held.busy) {
        this.recorder = new Recorder()
        for (const [key, source] of await held.take()) {
          try {
            for await (const data of byteChunks(source)) await this.write(key, data)
          } catch (error) {
            if (!isFsError(error)) throw error
            logger.debug?.(`held job write failed: ${String(error)}`)
          }
        }
        held = this.recorder
      }
    } finally {
      this.recorder = null
    }
  }

  private async write(key: Channel | Inherited, data: Uint8Array): Promise<void> {
    if (key instanceof Inherited) {
      if (key.owner === this.owner) await this.target.emit(key.channel, data)
      else await this.target.emitTo(key, data)
      return
    }
    const dest = this.outputs.get(key === Channel.STDOUT ? 1 : 2)
    if (dest === TO_STDOUT) await this.target.emit(Channel.STDOUT, data)
    else if (dest === TO_STDERR) await this.target.emit(Channel.STDERR, data)
    else if (dest instanceof Inherited) await this.target.emitTo(dest, data)
    else if (dest instanceof FileDescription)
      await writeDescription(this.dispatch, this.session, dest, data)
  }
}

const UNREADABLE: unique symbol = Symbol('unreadable')
type Input = ByteSource | null | typeof UNREADABLE

/**
 * Keep in its files what a cancelled command wrote, as a program a signal
 * ends leaves its writes in them: the stream going to one is committed,
 * and the output held for one is written. What was bound for the terminal
 * goes nowhere, since the command's line or job has ended. Mirrors
 * Python's `_keep_output`.
 */
async function keepOutput(
  recorder: PipeRecorder,
  outputs: Map<number, FdDest>,
  dispatch: DispatchFn,
  session: SessionState,
): Promise<void> {
  await recorder.finishWriter()
  for (const [key, data] of await recorder.take()) {
    const dest = key instanceof Inherited ? undefined : outputs.get(key === Channel.STDOUT ? 1 : 2)
    if (!(dest instanceof FileDescription)) {
      await discardStreams(data)
      continue
    }
    try {
      await writeDescription(dispatch, session, dest, data, false, true)
    } catch (error) {
      if (!isFsError(error)) throw error
      logger.debug?.(`kept output not written: ${String(error)}`)
    }
  }
}

/** Ordered descriptor bindings for one command, restored after execution.
 * Each target expands, is admitted, and opens before the next target expands.
 * Earlier opens affect later globs and substitutions; a failure stops the
 * remaining redirects. The last target of an output-only builtin, a `>` one,
 * is opened by the write of its output instead (`outputOnly`), so a store
 * that replaces whole objects takes one write and never shows the file
 * emptied. Descriptors share file descriptions and offsets. A
 * stream the statement redirects is its own while it runs, in the lines it
 * runs too (`eval`, `exec CMD`, `bash -c`): an earlier `exec >` binding of it
 * waits until the statement ends. What the command wrote on its way out goes
 * where it writes, and only adjacent writes to one file combine, as distinct
 * descriptions may reach it through aliases. A job it started writes after
 * its output, or straight through once it raised. When the program an `exec`
 * ran cannot write its output, that failure's status is the shell's.
 */
export async function handleRedirect(
  executeNode: ExecuteNodeFn,
  dispatch: DispatchFn,
  command: TSNodeLike | null,
  redirects: readonly Redirect[],
  context: EvaluationContext,
  stdin: ByteSource | null = null,
  callStack: CallStack | null = null,
  captureInput = false,
  sink?: JobConsole,
  expand?: (redirect: Redirect) => Promise<Redirect>,
  guard?: RedirectGuard,
  name = '',
  args: readonly string[] = [],
  // Whether bash forks to run the command, so a closed pipe ends it alone.
  forked = false,
  // Resolves a path's links, to tell whether two targets are one file.
  follow: ((path: string) => string) | null = null,
  // Admits each resolved target of a statement no command owns, by the
  // target alone. It does not judge the statement's input, so the input
  // is not classified for it as it is for `guard`.
  gate?: RedirectGuard,
  // Runs the EXIT action of a shell that ends with the command, which its
  // redirects still hold.
  executeFn: ExecuteFn | null = null,
): Promise<RedirectResult> {
  const owned: SharedInput[] = []
  try {
    return await runRedirects(
      owned,
      executeNode,
      dispatch,
      command,
      redirects,
      context,
      stdin,
      callStack,
      captureInput,
      sink,
      expand,
      guard,
      name,
      args,
      forked,
      follow,
      gate,
      executeFn,
    )
  } finally {
    await context.session.releaseInputs(owned)
    await context.session.letGoSubstitutions()
  }
}

/**
 * The descriptors a command starts from, before its redirections: what each
 * reads, where each writes, and the closed ones. Mirrors Python's
 * `_open_descriptors`.
 */
function openDescriptors(
  context: EvaluationContext,
  stdin: ByteSource | null,
): [Map<number, Input>, Map<number, FdDest>, Set<number>] {
  const session = context.session
  const inputs = new Map<number, Input>([
    [0, share(stdin)],
    [1, UNREADABLE],
    [2, UNREADABLE],
  ])
  const outputs = new Map<number, FdDest>([
    [0, CLOSED],
    [1, TO_STDOUT],
    [2, TO_STDERR],
  ])
  const inputDest = stdinDest(context)
  if (typeof inputDest === 'string') {
    const file = new FileDescription(ensureScope(inputDest), true)
    file.opened = true
    outputs.set(0, file)
  } else outputs.set(0, inputDest)
  const bound = session.descriptors.get(FD_STDIN)
  if (bound?.file != null) outputs.set(0, bound.file)
  else if (bound?.stream != null) outputs.set(0, bound.stream)
  if (stdin instanceof FileInput) outputs.set(0, stdin.description)
  if (session.execStdin instanceof FileInput) outputs.set(0, session.execStdin.description)
  for (const [fd, binding, source] of [
    [1, session.execStdout, session.execStdoutInput],
    [2, session.execStderr, session.execStderrInput],
  ] as const) {
    if (binding?.startsWith(OPEN_FOR_READING)) inputs.set(fd, source)
    else if (binding === EXEC_TO_STDIN) inputs.set(fd, inputs.get(0) ?? null)
  }
  const closed = persistentlyClosed(context)
  for (const [fd, descriptor] of session.descriptors) {
    if (fd <= 2) continue
    inputs.set(fd, descriptor.source ?? UNREADABLE)
    outputs.set(fd, descriptorOutput(descriptor))
    if (descriptor.identity === EXEC_CLOSED) closed.add(fd)
  }
  return [inputs, outputs, closed]
}

/**
 * The recorder a command's output goes through, bound to its files. Mirrors
 * Python's `_output_recorder`.
 *
 * @param session the session, whose `exec` bindings an enclosing join holds
 *   under.
 */
function outputRecorder(
  dispatch: DispatchFn,
  outputs: Map<number, FdDest>,
  files: readonly FileDescription[],
  deferred: FileDescription | null,
  sink: JobConsole | undefined,
  command: TSNodeLike | null,
  follow: ((path: string) => string) | null,
  session: SessionState,
): PipeRecorder {
  const streams = new Map<Channel, PathSpec>()
  const forward = new Map<Channel, Channel | Inherited>()
  for (const [fd, channel] of [
    [1, Channel.STDOUT],
    [2, Channel.STDERR],
  ] as const) {
    const target = outputs.get(fd)
    if (target === TO_STDOUT) forward.set(channel, Channel.STDOUT)
    else if (target === TO_STDERR) forward.set(channel, Channel.STDERR)
    else if (target instanceof Inherited) forward.set(channel, target)
    else if (target instanceof FileDescription && target.pipe) streams.set(channel, target.scope)
  }
  // Held for a deferred open: bash never runs a command whose open fails.
  const live = deferred === null
  const recorder = new PipeRecorder(
    dispatch,
    session,
    streams,
    live ? forward : new Map<Channel, Channel | Inherited>(),
    sink ?? null,
    live,
  )
  // The level's stderr goes where its stdout goes: one description for both
  // (`2>&1`, `&>f`), or the enclosing level's join where the level leaves
  // both where they were.
  const out = outputs.get(1)
  const err = outputs.get(2)
  recorder.shut = out === CLOSED
  recorder.joinsErrors =
    out !== CLOSED &&
    (err === out ||
      (out === TO_STDOUT &&
        err === TO_STDERR &&
        sink?.joined(session.execStdout, session.execStderr) === true))
  for (const file of files) {
    if (file.source !== null) continue
    for (const [fd, channel] of [
      [1, Channel.STDOUT],
      [2, Channel.STDERR],
    ] as const) {
      if (outputs.get(fd) === file) {
        file.emit = (data) => recorder.emitLevel(channel, data)
        break
      }
    }
  }
  // What the command writes as it runs (a group's, a loop's, a function's
  // statements) goes into its files as it is written; an op that reaches one
  // first commits what went in (`hold`). A stderr that opened stdout's file
  // again (`> f 2> f`) keeps both waiting, so each write lands at its own
  // description's offset.
  const twice =
    out instanceof FileDescription &&
    err instanceof FileDescription &&
    err !== out &&
    oneFile(err.scope, out.scope, follow)
  for (const [channel, dest] of [
    [Channel.STDOUT, out],
    [Channel.STDERR, err],
  ] as const) {
    if (!(dest instanceof FileDescription) || !files.includes(dest)) continue
    if (dest.source !== null || dest.pipe) continue
    const landed = followedTarget(dest.scope, follow)
    const streamed = command !== null && dest.opened && !twice
    if (channel === Channel.STDOUT) recorder.outputFile = streamed ? dest : landed
    if (streamed) {
      dest.landed = PathSpec.fromStrPath(landed)
      recorder.streamTo(dest, channel)
    }
  }
  if (live) {
    for (const [channel, fd] of OUTPUT_FDS) {
      const held = outputs.get(fd)
      if (held instanceof FileDescription && !held.pipe && !files.includes(held))
        recorder.held.set(channel, held)
    }
    recorder.outputFile ??= recorder.held.get(Channel.STDOUT) ?? null
  }
  return recorder
}

/**
 * The machine whose program produced a command's output, bound as the
 * running command's machine while the output lands in its files: a command
 * Mirage handed to a machine (`cat /srv/a/x > /tmp/x`) lands its output
 * there, as a program's does, and never on another machine
 * (`refuseCrossing`). Null where Mirage produced the output, or that
 * machine is bound already. Mirrors Python's `_producing_machine`.
 *
 * @param io the command's result.
 */
function producingMachine(io: IOResult): MachineName | null {
  const machine = io.producer?.machine ?? null
  const bound = currentCaller().machine
  if (machine === null || (bound !== null && String(bound) === String(machine))) return null
  return machine
}

/**
 * Settle how the command's output reaches its files as it drains. Mirrors
 * Python's `_before_drain`.
 */
async function beforeDrain(
  recorder: PipeRecorder,
  result: RedirectResult,
  outputs: Map<number, FdDest>,
  files: readonly FileDescription[],
  name: string,
): Promise<void> {
  const refused = result[2].refused
  const errs = outputs.get(2)
  const target = outputs.get(1)
  const [stdout, , ran] = result
  // A command reading the file it writes (`cat f >> f`, `grep -r x
  // d > d/f`) would read its own output back.
  if (refused) await recorder.finishWriter()
  else if (
    target instanceof FileDescription &&
    stdout !== null &&
    !(stdout instanceof Uint8Array && stdout.byteLength === 0) &&
    !(
      (STREAM_OUTPUT_BUILTINS.has(name) || result[1].producer?.native === true) &&
      ownerPrefix(
        ran.paths.map((p) => p.virtual),
        target.scope.virtual,
      ) === null
    )
  )
    await recorder.finishWriter()
  // A program's stderr goes into its own file as it is written too.
  if (
    !refused &&
    result[1].producer?.native === true &&
    recorder.chunks.length === 0 &&
    errs instanceof FileDescription &&
    errs !== target &&
    files.includes(errs) &&
    errs.source === null &&
    !errs.pipe
  )
    recorder.streamTo(errs, Channel.STDERR)
}

/**
 * Hand a command's routed output to its console, or keep it. Resolves to the
 * stdout the caller still has to take. Mirrors Python's `_deliver_routed`.
 */
async function deliverRouted(
  routed: readonly [Channel | Inherited, ByteSource][],
  sink: JobConsole | undefined,
  io: IOResult,
): Promise<ByteSource | null> {
  let stdout: ByteSource | null = null
  io.stderr = null
  const kept: [Channel, ByteSource][] = []
  for (const [key, data] of routed) {
    if (key instanceof Inherited) {
      if (!(await deliver(sink ?? null, key, data, currentCaller().enclosing)))
        kept.push([key.channel, data])
    } else if (sink !== undefined) {
      for await (const part of byteChunks(data)) await sink.emit(key, part)
    } else kept.push([key, data])
  }
  if (sink !== undefined) {
    for (const [channel, data] of kept)
      for await (const part of byteChunks(data)) await sink.emit(channel, part)
  } else {
    ;[stdout, io.stderr] = await spooledPair(
      asyncChain(kept.filter(([c]) => c === Channel.STDOUT).map(([, d]) => d)),
      asyncChain(kept.filter(([c]) => c !== Channel.STDOUT).map(([, d]) => d)),
    )
  }
  return stdout
}

/** A redirect list as its operators have opened it so far. Mirrors Python's _Opened. */
class Opened {
  readonly files: FileDescription[] = []
  readonly targets: PathSpec[] = []
  readonly readPaths = new Map<number, string>()
  readonly piped = new Set<number>()
  deferred: FileDescription | null = null
  openingStderr: FdDest | undefined = TO_STDERR
  completeOutput: FileDescription | null = null

  constructor(
    readonly dispatch: DispatchFn,
    readonly session: SessionState,
    readonly sink: JobConsole | undefined,
    readonly stdin: ByteSource | null,
    readonly inputs: Map<number, Input>,
    readonly outputs: Map<number, FdDest>,
    readonly closed: Set<number>,
  ) {}

  /** Whether a descriptor is open here. */
  holds(fd: number): boolean {
    return this.outputs.has(fd) && !this.closed.has(fd)
  }

  /** Forget what a descriptor had closed or was reading. */
  reopen(fd: number): void {
    this.closed.delete(fd)
    this.readPaths.delete(fd)
  }

  /** Send a refusal where stderr points by now. */
  async failed(
    result: RedirectResult,
    failedFile: FileDescription | null = null,
  ): Promise<RedirectResult> {
    let [stdout] = result
    const [, io, node] = result
    const data = await io.materializeStderr()
    const target =
      failedFile !== null && failedFile === this.deferred && !failedFile.opened
        ? this.openingStderr
        : this.outputs.get(2)
    if (target === TO_STDERR) return result
    io.stderr = null
    if (target === TO_STDOUT) stdout = data
    else {
      try {
        if (target instanceof FileDescription) {
          if (target.scope.virtual !== failedFile?.scope.virtual)
            await writeDescription(this.dispatch, this.session, target, data)
        } else if (
          target instanceof Inherited &&
          !(await deliver(this.sink ?? null, target, data, currentCaller().enclosing))
        ) {
          if (target.channel === Channel.STDOUT) stdout = data
          else io.stderr = data
        }
      } catch (error) {
        if (
          error instanceof PipeClosed ||
          isAborting(error) ||
          error instanceof SyncModeNotImplementedError
        )
          throw error
        logger.debug?.(`redirect error reporting failed: ${String(error)}`)
      }
    }
    return [stdout, io, node]
  }
}

/** What a target that expanded to nothing usable says, else null. Mirrors Python's _unusable. */
function unusable(r: Redirect): RedirectResult | null {
  if (r.kind === RedirectKind.AMBIGUOUS) {
    const word = r.target instanceof PathSpec ? r.target.rawPath : String(r.target)
    return shellFailure(encodeText(`${shellVoice()}${word}: ambiguous redirect\n`))
  }
  if (r.kind === RedirectKind.UNEXPANDED && r.target instanceof ExitSignal) {
    return shellFailure(r.target.stderr, r.target.exitCode)
  }
  return null
}

/** Apply `N>&M` or `N>&-`; the descriptor that refuses it, else null. Mirrors Python's _duplicate. */
function duplicate(opened: Opened, r: Redirect, target: number): number | null {
  const { inputs, outputs, closed, readPaths } = opened
  if (target === FD_CLOSE) {
    closed.add(r.fd)
    readPaths.delete(r.fd)
    inputs.set(r.fd, UNREADABLE)
    outputs.set(r.fd, CLOSED)
  } else if (target !== r.fd) {
    if (closed.has(target) || !outputs.has(target)) return target
    let source = inputs.get(target) ?? null
    if (source !== UNREADABLE) {
      source = share(source ?? new Uint8Array())
      inputs.set(target, source)
    }
    inputs.set(r.fd, source)
    outputs.set(r.fd, outputs.get(target) ?? CLOSED)
    const path = readPaths.get(target)
    if (path !== undefined) readPaths.set(r.fd, path)
    else readPaths.delete(r.fd)
    closed.delete(r.fd)
  }
  return null
}

/** Point a descriptor at a here-document or here-string. Mirrors Python's _here_input. */
function hereInput(opened: Opened, r: Redirect): void {
  opened.reopen(r.fd)
  opened.outputs.set(r.fd, CLOSED)
  const data = r.target
  if (typeof data === 'string') {
    let text = data
    if (r.kind === RedirectKind.HERESTRING) {
      if (text.length >= 2 && text.at(0) === text.at(-1) && ['"', "'"].includes(text.charAt(0)))
        text = text.slice(1, -1)
      text += '\n'
    }
    opened.inputs.set(r.fd, r.fd === 0 ? encodeText(text) : new SharedInput(encodeText(text)))
  } else opened.inputs.set(r.fd, data as ByteSource)
}

/** Open `<` or `<>`; the refusal, else null. Mirrors Python's _open_input. */
async function openInput(
  opened: Opened,
  r: Redirect,
  scope: PathSpec,
  owned: SharedInput[],
  // Resolves a path's links, which name the directory a `<` opened.
  follow: ((path: string) => string) | null = null,
): Promise<RedirectResult | null> {
  const { dispatch, session, inputs, outputs } = opened
  let source: ByteSource
  let endless = false
  let directory = false
  try {
    ;[source, endless] = await openRead(dispatch, scope)
  } catch (error) {
    if (r.kind === RedirectKind.READWRITE && isMissingPath(error)) source = new Uint8Array()
    else if (r.kind !== RedirectKind.READWRITE && isEisdir(error)) {
      source = new DirectoryInput(
        followedTarget(scope, follow),
        openedStat(dispatch, scope, follow),
      )
      directory = true
    } else {
      if (isAborting(error)) throw error
      return opened.failed(redirectFailure(scope, error))
    }
  }
  const data = source
  opened.reopen(r.fd)
  outputs.set(r.fd, CLOSED)
  if (r.kind === RedirectKind.READWRITE) {
    const file = new FileDescription(scope, true)
    file.opened = true
    file.source = new FileInput(
      file,
      data,
      openedStat(dispatch, scope, follow),
      followedTarget(scope, follow),
    )
    owned.push(file.source)
    try {
      await createFile(dispatch, session, scope, new Uint8Array(), true)
    } catch (error) {
      if (error instanceof PipeClosed || isAborting(error)) throw error
      return opened.failed(redirectFailure(scope, error))
    }
    opened.files.push(file)
    inputs.set(r.fd, file.source)
    outputs.set(r.fd, file)
    return null
  }
  opened.readPaths.set(r.fd, scope.virtual)
  if (directory) {
    // A directory reaches the command as itself, as a device does, so one
    // that asks learns what is attached; each read of it fails.
    inputs.set(r.fd, data)
    return null
  }
  if (endless || data instanceof PipeStream) opened.piped.add(r.fd)
  const seekable = !(endless || data instanceof PipeStream)
  const landed = data instanceof PipeStream ? null : followedTarget(scope, follow)
  const fstat = data instanceof PipeStream ? null : openedStat(dispatch, scope, follow)
  const reading = new SharedInput(data, null, seekable, fstat, null, landed)
  if (!(data instanceof PipeStream)) owned.push(reading)
  if (
    fstat !== null &&
    !(await reading.lines.peek()) &&
    (await statType(dispatch, scope)) === FileType.CHAR_DEVICE
  ) {
    await reading.discard()
    inputs.set(r.fd, DeviceInput.opened(fstat, landed))
    return null
  }
  inputs.set(r.fd, reading)
  return null
}

/** Open `>` or `>>`; the refusal, else null. Mirrors Python's _open_output. */
async function openOutput(
  opened: Opened,
  r: Redirect,
  scope: PathSpec,
  last: boolean,
  command: TSNodeLike | null,
  guard: RedirectGuard | undefined,
): Promise<RedirectResult | null> {
  const { dispatch, session, inputs, outputs, targets } = opened
  let file: FileDescription
  if (
    last &&
    !r.append &&
    !scope.virtual.startsWith(DEV_PREFIX) &&
    opened.piped.size === 0 &&
    !opened.files.some((f) => f.pipe)
  ) {
    file = opened.deferred = new FileDescription(scope)
    opened.openingStderr = outputs.get(2)
  } else {
    let pipe: PathSpec | null
    try {
      const open = () => createFile(dispatch, session, scope, new Uint8Array(), r.append)
      pipe =
        command !== null && guard !== undefined
          ? await setRedirectPaths(command, targets, open)
          : await open()
    } catch (error) {
      if (error instanceof PipeClosed || isAborting(error)) throw error
      return opened.failed(redirectFailure(scope, error))
    }
    file = new FileDescription(pipe ?? scope, r.append || pipe !== null, pipe !== null)
    file.opened = true
  }
  if (!r.append) {
    const emptied = new SharedInput(new Uint8Array())
    for (const [fd, path] of opened.readPaths) if (path === scope.virtual) inputs.set(fd, emptied)
  }
  if (last) opened.completeOutput = file
  opened.files.push(file)
  for (const fd of r.fd === FD_BOTH ? [1, 2] : [r.fd]) {
    opened.reopen(fd)
    inputs.set(fd, UNREADABLE)
    outputs.set(fd, file)
  }
  return null
}

/**
 * Tell of the write into a file that failed, once, where the redirect points
 * stderr; whether one failed since the last call. Mirrors Python's
 * _tell_failure.
 */
async function tellFailure(opened: Opened, recorder: PipeRecorder): Promise<boolean> {
  if (recorder.files.failure === null) return false
  const [failed, failure] = recorder.files.failure
  recorder.files.failure = null
  const [out, error] = await opened.failed(redirectFailure(failed.scope, failure), failed)
  // It comes as stdout where stderr is a copy of that (`2>&1 >f`).
  for (const message of [await materialize(out), await error.materializeStderr()])
    if (message.byteLength > 0) await recorder.emit(Channel.STDERR, message)
  return true
}

/**
 * Write what the command said to the files its operators opened and route
 * the rest; the stdout left for the caller and what still unwinds. Mirrors
 * Python's _land_output.
 */
async function landOutput(
  opened: Opened,
  recorder: PipeRecorder,
  route: JobRoute,
  io: IOResult,
  redirects: readonly Redirect[],
  command: TSNodeLike | null,
  refused: boolean,
  given: Unwinding | null,
  forked: boolean,
): Promise<readonly [ByteSource | null, Unwinding | null]> {
  const { dispatch, session, outputs, targets } = opened
  let unwound = given
  let stdout: ByteSource | null = null
  route.recorder = new Recorder()
  if (await tellFailure(opened, recorder)) io.exitCode = 1

  let chunks: [Channel | Inherited, ByteSource][] = []
  try {
    chunks = await recorder.take()
    if (refused) {
      outputs.clear()
      outputs.set(0, CLOSED)
      outputs.set(1, TO_STDOUT)
      outputs.set(2, TO_STDERR)
      for (const r of redirects)
        if (typeof r.target === 'number') outputs.set(r.fd, outputs.get(r.target) ?? CLOSED)
    }
    if (recorder.unwritten && command !== null) {
      chunks.push([Channel.STDERR, closedWriteLine(command, unwound)])
      io.exitCode = 1
    }
    const dest = (key: Channel | Inherited): FdDest | undefined => {
      if (!(key instanceof Inherited)) return outputs.get(key === Channel.STDOUT ? 1 : 2)
      if (key.owner !== recorder.owner) return key
      return key.channel === Channel.STDOUT ? TO_STDOUT : TO_STDERR
    }
    const routed: [Channel | Inherited, ByteSource][] = []
    const writeFiles = async () => {
      const write = async (
        file: FileDescription,
        data: ByteSource,
        replace = false,
      ): Promise<boolean> => {
        try {
          await writeDescription(dispatch, session, file, data, replace)
        } catch (error) {
          // The deferred open reached a pipe (a link to one): its closed
          // reader is the writer's SIGPIPE, as an open would be.
          if (error instanceof PipeClosed && file === opened.deferred) {
            if (forked) io.exitCode = SIGPIPE_STATUS
            else unwound ??= new ExitSignal(SIGPIPE_STATUS)
            return false
          }
          if (error instanceof PipeClosed || isAborting(error)) throw error
          const [out, refusal] = await opened.failed(redirectFailure(file.scope, error), file)
          if (out !== null) routed.push([Channel.STDOUT, await materialize(out)])
          const diagnostic = await materialize(refusal.stderr)
          if (diagnostic.byteLength > 0) routed.push([Channel.STDERR, diagnostic])
          io.exitCode = 1
          return false
        }
        return true
      }
      if (
        opened.deferred !== null &&
        !(
          chunks.length > 0 &&
          !refused &&
          chunks.every(([key]) => dest(key) === opened.deferred)
        ) &&
        !(await write(opened.deferred, new Uint8Array()))
      ) {
        await discardStreams(...chunks.map(([, data]) => data))
        chunks.length = 0
      }
      const pending = chunks.values()
      let chunk = pending.next()
      while (!chunk.done) {
        const [key, data] = chunk.value
        const target = dest(key)
        chunk = pending.next()
        if (target instanceof FileDescription) {
          const parts = [data]
          while (!chunk.done && dest(chunk.value[0]) === target) {
            parts.push(chunk.value[1])
            chunk = pending.next()
          }
          await write(
            target,
            parts.length === 1 && parts[0] !== undefined ? parts[0] : asyncChain(parts),
            !refused && target === opened.completeOutput && parts.length === chunks.length,
          )
        } else if (target === TO_STDOUT) routed.push([Channel.STDOUT, data])
        else if (target === TO_STDERR) routed.push([Channel.STDERR, data])
        else if (target instanceof Inherited) routed.push([target, data])
        else await discardStreams(data)
      }
    }
    if (command === null) await writeFiles()
    else await setRedirectPaths(command, targets, writeFiles)
    stdout = await deliverRouted(routed, opened.sink, io)
  } catch (error) {
    await discardStreams(...chunks.map(([, data]) => data))
    throw error
  } finally {
    await route.release()
  }
  return [stdout, unwound]
}

/**
 * Write out the file of a redirect-only substitution, `$(<file)`.
 *
 * As in bash, a directory gives nothing and no message. A store that stops
 * answering keeps what came before, and is reported as one that does not open
 * is, where bash says nothing of a disk that fails. Mirrors Python's
 * `_capture_file`.
 *
 * @param recorder what takes the substitution's output.
 * @param source the file, open.
 * @param redirect the redirect that names it.
 */
async function captureFile(
  recorder: PipeRecorder,
  source: Input,
  redirect: Redirect,
): Promise<IOResult> {
  if (source === UNREADABLE) return new IOResult()
  try {
    await pump(recorder, Channel.STDOUT, source)
  } catch (error) {
    if (isEisdir(error)) return new IOResult()
    if (error instanceof PipeClosed || error instanceof MemoryExhausted || isAborting(error)) {
      throw error
    }
    await recorder.emit(Channel.STDERR, redirectErrorLine(ensureScope(redirect.target), error))
    return new IOResult({ exitCode: 1 })
  }
  return new IOResult()
}

async function runRedirects(
  owned: SharedInput[],
  executeNode: ExecuteNodeFn,
  dispatch: DispatchFn,
  command: TSNodeLike | null,
  redirects: readonly Redirect[],
  context: EvaluationContext,
  stdin: ByteSource | null = null,
  callStack: CallStack | null = null,
  captureInput = false,
  sink?: JobConsole,
  expand?: (redirect: Redirect) => Promise<Redirect>,
  guard?: RedirectGuard,
  name = '',
  args: readonly string[] = [],
  // Whether bash forks to run the command, so a closed pipe ends it alone.
  forked = false,
  follow: ((path: string) => string) | null = null,
  gate?: RedirectGuard,
  executeFn: ExecuteFn | null = null,
): Promise<RedirectResult> {
  const session = context.session
  const badFd = unsupportedDescriptor(redirects)
  if (badFd !== null) return shellFailure(badDescriptorLine(badFd))
  const captured = captureInput ? redirects[0] : undefined
  const [inputs, outputs, closed] = openDescriptors(context, stdin)
  const opened = new Opened(dispatch, session, sink, stdin, inputs, outputs, closed)
  const { files, targets } = opened
  const expanded: Redirect[] = []
  let namesStdin = false
  const admissionStdin =
    guard === undefined ? stdin : await redirectStdin(dispatch, redirects, context, stdin)
  for (const raw of redirects) {
    const r = expand === undefined ? raw : await expand(raw)
    const named = namedDescriptor(r, (fd) => opened.holds(fd))
    if (named !== null && !opened.holds(named[0]?.target as number)) {
      return opened.failed(unnamed(r.target))
    }
    if (named !== null) {
      expanded.push(...named)
      for (const operation of named) {
        const bad = duplicate(opened, operation, operation.target as number)
        if (bad !== null) return opened.failed(shellFailure(badDescriptorLine(bad)))
      }
      continue
    }
    // `N>&N` moves nothing, so an `exec` under it outlasts it.
    if (r.target !== r.fd) expanded.push(...redirectOperations(r))
    else if (r.fd === FD_STDIN) namesStdin = true
    const refused = unusable(r)
    if (refused !== null) return opened.failed(refused)
    if (typeof r.target === 'number') {
      for (const operation of redirectOperations(r)) {
        const bad = duplicate(opened, operation, operation.target as number)
        if (bad !== null) return opened.failed(shellFailure(badDescriptorLine(bad)))
      }
      continue
    }
    if (r.kind === RedirectKind.HEREDOC || r.kind === RedirectKind.HERESTRING) {
      hereInput(opened, r)
      continue
    }
    const scope = ensureScope(r.target)
    targets.push(scope)
    for (const admits of [guard, gate]) {
      if (admits === undefined) continue
      const denied = await admits(targets, admissionStdin, raw)
      if (denied !== null) return denied
    }
    const refusal = await openRefusal(dispatch, context, [r])
    if (refusal !== null) return opened.failed(refusal)
    const failure =
      r.kind === RedirectKind.STDIN || r.kind === RedirectKind.READWRITE
        ? await openInput(opened, r, scope, owned, follow)
        : await openOutput(
            opened,
            r,
            scope,
            expanded.length === redirects.length && outputOnly(name, args),
            command,
            guard ?? gate,
          )
    if (failure !== null) return failure
  }
  redirects = expanded
  const recorder = outputRecorder(
    dispatch,
    outputs,
    files,
    opened.deferred,
    sink,
    command,
    follow,
    session,
  )
  const streamed: Caller['streamed'] = [...currentCaller().streamed, recorder.files]
  const reading: Caller['reading'] = [...currentCaller().reading, ...openedStats(inputs.values())]
  let unwound: Unwinding | null = null
  let cancelled: Error | null = null
  let produced: MachineName | null = null
  let refused = false
  let io = new IOResult()
  const saved = session.descriptors
  const claimed = new Set(redirects.flatMap((r) => (r.fd === FD_BOTH ? [1, 2] : [r.fd])))
  // What the claimed descriptors pointed at stays open under the redirect,
  // unless the shell ends with the command (a job's own) or the command is a
  // shell of its own, which applies it to itself.
  const ends = command !== null && context.frame.ending === command.id
  const ending = ends || command?.type === NT.SUBSHELL
  const moved = new Map([...OUTPUT_FDS.values()].map((fd) => [fd, session.moved(fd)]))
  const own = new Map(
    [...OUTPUT_FDS].map(([channel, fd]) => [
      channel,
      new Inherited(recorder.owner, channel, heldStream(session, fd)),
    ]),
  )
  const level: Level = {
    shadowed: new Map<number, Shadowed>(
      [...claimed].map((fd) => [
        fd,
        {
          held: ending ? null : heldStream(session, fd),
          moved: moved.get(fd) ?? null,
          given: describe(outputs.get(fd) ?? CLOSED, inputs.get(fd) ?? null, own),
          kept: ends ? undefined : saved.get(fd),
        },
      ]),
    ),
    began: new Map([...moved].map(([fd, to]) => [fd, claimed.has(fd) ? null : to])),
    before: saved,
  }
  const jobOutput = session.jobOutput
  const route = new JobRoute(
    recorder,
    outputs,
    new ForkRoute(jobOutput ?? session.tty.jobs, session, dispatch),
    dispatch,
    session,
  )
  recorder.began = level.began
  recorder.before = saved
  recorder.claimed = new Set(
    [...claimed].flatMap((fd) => (fd === 1 ? [Channel.STDOUT] : fd === 2 ? [Channel.STDERR] : [])),
  )
  if (claimed.has(FD_STDIN) && stdin instanceof SharedInput) session.borrowInput(stdin)
  session.descriptors = new Map([
    ...saved,
    ...[...outputs]
      .filter(([fd]) => fd > 2)
      .map(([fd, output]) => [fd, describe(output, inputs.get(fd) ?? null, own)] as const),
    ...[...level.shadowed].map(([fd, shadow]) => [fd, shadow.given] as const),
  ])
  const terminalOutput = session.terminalOutput
  session.terminalOutput = terminalOutput && outputs.get(1) === TO_STDOUT
  recorder.route = route
  const leave = route.record(recorder)
  // An assignment expands before its redirects apply, so a job its
  // substitution starts writes around them.
  if (command === null || !EXPANDS_FIRST.has(command.type)) session.jobOutput = route
  const unbound = {
    ...(claimed.has(0) ? EXEC_STREAM_UNBOUND[0] : {}),
    ...(claimed.has(1) ? EXEC_STREAM_UNBOUND[1] : {}),
    ...(claimed.has(2) ? EXEC_STREAM_UNBOUND[2] : {}),
  }
  const held = Object.fromEntries(
    Object.keys(unbound).map((field) => [field, session[field as keyof typeof unbound]]),
  )
  const borrowed = session.borrowed
  const inherited = context.frame.inherited
  // A program is given the input its line names (`<&3`).
  if (namesStdin || claimed.has(FD_STDIN)) context.frame.inherited = null
  if (claimed.has(FD_STDIN)) {
    // The input it replaced stays open till the redirect ends.
    session.borrowed = [
      ...borrowed,
      ...[session.execStdin, stdin].filter((source) => source instanceof SharedInput),
    ]
  }
  Object.assign(session, unbound)
  recorder.execStreams = [session.execStdout, session.execStderr]
  const depth = session.levels.length
  session.levels.push(level)
  recorder.depth = depth + 1
  settleHolds(session)
  const given = inputs.get(FD_STDIN) ?? null
  let reads = given === UNREADABLE ? new UnreadableInput(closed.has(FD_STDIN)) : given
  // A command the ending shell runs itself may leave it an EXIT action, which
  // reads on where the command stopped.
  const acts = ends && !forked
  if (acts) reads = share(reads)
  const fd0 = fd0Binding(session)
  const under = { enclosing: recorder, reading, streamed }
  // Tell of a write that failed since the last call: one into a file, once
  // committed, or onto a closed stdout. A message that meets a closed pipe ends
  // the shell by SIGPIPE, once its EXIT action ran, unless the shell ignores
  // that; one lost any other way is told of to no one. Whether `set -e` ended
  // the shell there, null when no write failed.
  const writeFailed = async (): Promise<boolean | null> => {
    const writers = recorder.files
    await writers.settle()
    const unwritten = recorder.unwritten
    recorder.unwritten = false
    if (writers.failure === null && !unwritten) return null
    const ended = writers.endedShell
    try {
      await tellFailure(opened, recorder)
      if (unwritten && command !== null)
        await recorder.emit(Channel.STDERR, closedWriteLine(command, unwound))
      await writers.settle()
    } catch (error) {
      if (!(error instanceof PipeClosed)) throw error
      if (!ignoredSignals(session).has(SIGPIPE)) {
        session.fatalSignal = SIGPIPE
        session.statusBeforeSignal = 1
      }
    }
    writers.failure = null
    writers.endedShell = false
    // A `set +e` that came after it never ran, for the EXIT action.
    if (ended) session.shellOptions.errexit = true
    return ended
  }
  const exitAction = async (status: number): Promise<number> => {
    const fatal = session.fatalSignal
    const cleanup = await bindCaller({ ...currentCaller(), ...under }, () =>
      runExitTrap(
        executeFn,
        session,
        status,
        statementStdin(session, reads, fd0),
        callStack,
        recorder,
      ),
    )
    if (cleanup === null) return fatal === null ? status : 128 + fatal
    await pump(recorder, Channel.STDOUT, cleanup.stdout)
    await pump(recorder, Channel.STDERR, cleanup.stderr)
    // A write of its own that fails leaves the status, unless `set -e` ends the
    // shell there, or telling of it does.
    const ended = await writeFailed()
    if (session.fatalSignal !== null) {
      session.fatalSignal = null
      return SIGPIPE_STATUS
    }
    return ended === true && fatal === null ? 1 : cleanup.exitCode
  }
  try {
    if (command === null) {
      if (captured !== undefined) io = await captureFile(recorder, given, captured)
    } else {
      let result: Awaited<ReturnType<typeof executeNode>> | undefined
      try {
        result = await bindCaller({ ...currentCaller(), ...under }, () =>
          setRedirectPaths(command, targets, () =>
            executeNode(command, context, reads, callStack, { sink: recorder }),
          ),
        )
        const ran = result
        refused = ran[2].refused
        produced = producingMachine(ran[1])
        await bindCaller(
          { ...currentCaller(), streamed, ...(produced && { machine: produced }) },
          () =>
            setRedirectPaths(command, targets, async () => {
              await beforeDrain(recorder, ran, outputs, files, name)
              const [, execIo] = await drained(recorder, ...ran)
              io = execIo
              if (acts) {
                if ((await writeFailed()) !== null) io.exitCode = 1
                io.exitCode = await exitAction(io.exitCode)
              }
              await recorder.finishWriter()
            }),
        )
      } catch (error) {
        if (!(error instanceof PipeClosed)) throw error
        // SIGPIPE ends a forked writer alone; a builtin's write, in a
        // function or a group too, is the shell's, which dies, unless the
        // shell ignores PIPE: then the write fails, and the command says so
        // on its own stderr, a builtin as the shell with 1, a program in its
        // own words with its own status (`brokenPipe`). A writer that
        // answers the closed pipe itself (`tee -p`, xargs, whose commands are
        // the ones that die) ends with its own answer.
        const broken = name === '' ? null : brokenPipe([name, ...args], session, forked)
        if (
          result !== undefined &&
          (await answerClosed(result[1], (channel, data) => recorder.emit(channel, data)))
        ) {
          io = result[1]
          await pump(recorder, Channel.STDERR, io.stderr)
          io.stderr = null
        } else if (broken !== null) {
          const [stderr, status] = broken
          try {
            if (stderr.byteLength > 0) await recorder.emit(Channel.STDERR, stderr)
          } catch (failed) {
            if (!(failed instanceof PipeClosed)) throw failed
            logger.debug?.(`${name}: its stderr is the closed pipe`)
          }
          io = new IOResult({ exitCode: status })
        } else if (forked) {
          io = new IOResult({ exitCode: SIGPIPE_STATUS })
        } else {
          throw new ExitSignal(SIGPIPE_STATUS)
        }
        await recorder.finishWriter()
      }
    }
  } catch (error) {
    if (isAborting(error)) {
      cancelled = error as Error
    } else if (!isUnwinding(error)) {
      await recorder.close()
      throw error
    } else {
      unwound = error
      await pump(recorder, Channel.STDOUT, await takeStdout(error))
      const own =
        error instanceof ExitSignal && error.expanding !== null && error.expanding === command?.id
      if (!own) {
        const diagnostic = await takeStderr(error)
        if (diagnostic.byteLength > 0) await recorder.emit(Channel.STDERR, diagnostic)
      }
      if (acts && (await writeFailed()) !== null) io.exitCode = 1
      if (acts && error instanceof ExitSignal) {
        const status = await exitAction(error.containedCode)
        if (status !== error.containedCode) error.exitCode = error.containedCode = status
      } else if (acts && error instanceof ReturnSignal) {
        error.exitCode = await exitAction(error.exitCode)
      }
      await recorder.finishWriter()
    }
  } finally {
    if (cancelled === null) await recorder.files.abort()
    Object.assign(session, held)
    if (claimed.has(FD_STDIN)) session.borrowed = borrowed
    context.frame.inherited = inherited
    session.levels.length = depth
    leave()
    session.jobOutput = jobOutput
    for (const file of files) file.emit = null
    session.terminalOutput = terminalOutput
    for (const fd of claimed) {
      // An exec can replace a temporary descriptor with a new reader.
      const source = session.descriptors.get(fd)?.source
      const given = inputs.get(FD_STDIN)
      if (
        source != null &&
        source !== inputs.get(fd) &&
        !(given instanceof SharedInput && source.lines === given.lines)
      )
        owned.push(source)
      const original = saved.get(fd)
      if (original !== undefined) session.descriptors.set(fd, original)
      else session.descriptors.delete(fd)
    }
  }
  if (cancelled !== null) {
    try {
      const kept = produced
      await bindCaller({ ...currentCaller(), ...(kept && { machine: kept }) }, () =>
        runLanding(() => keepOutput(recorder, outputs, dispatch, session)),
      )
    } catch (error) {
      logger.debug?.(`kept output not written: ${String(error)}`)
    }
    throw cancelled
  }
  const landing = io
  produced = producingMachine(landing)
  const [stdout, landed] = await bindCaller(
    { ...currentCaller(), ...(produced && { machine: produced }) },
    () =>
      landOutput(opened, recorder, route, landing, redirects, command, refused, unwound, forked),
  )
  unwound = landed
  if (unwound !== null) {
    if (unwound instanceof ExitSignal && unwound.replaced !== null && io.exitCode !== 0) {
      unwound.exitCode = io.exitCode
      unwound.containedCode = io.exitCode
    }
    throw await carried(unwound, stdout, new IOResult({ stderr: io.stderr }))
  }
  return [stdout, io, new ExecutionNode({ command: 'redirect', exitCode: io.exitCode, refused })]
}

/** Whether two targets name one file, through links too. */
function oneFile(
  first: PathSpec,
  second: PathSpec,
  follow: ((path: string) => string) | null,
): boolean {
  return (
    first.virtual === second.virtual ||
    followedTarget(first, follow) === followedTarget(second, follow)
  )
}

function outputOnly(name: string, args: readonly string[]): boolean {
  if (!OUTPUT_ONLY_BUILTINS.has(name)) return false
  return name !== 'printf' || args.length === 0 || !(args[0] ?? '').startsWith('-')
}

function descriptorOutput(descriptor: Descriptor): FdDest {
  if (descriptor.stream != null) return descriptor.stream
  if (descriptor.file !== null) return descriptor.file
  if (descriptor.identity === EXEC_TO_STDOUT) return TO_STDOUT
  if (descriptor.identity === EXEC_TO_STDERR) return TO_STDERR
  if (descriptor.identity.startsWith('/')) {
    const file = new FileDescription(ensureScope(descriptor.identity), true)
    file.opened = true
    return file
  }
  return CLOSED
}

/**
 * The binding a descriptor holds for the command a level runs. `own` is the
 * level's own stdout and stderr, which a copy of one (`3>&1`) names, so it
 * keeps reaching that stream when the command rebinds its own (`>f`). Mirrors
 * Python's _describe.
 */
function describe(output: FdDest, source: Input, own: ReadonlyMap<Channel, Inherited>): Descriptor {
  const input = source instanceof SharedInput ? source : null
  const stream =
    output instanceof Inherited
      ? output
      : output === TO_STDOUT
        ? own.get(Channel.STDOUT)
        : output === TO_STDERR
          ? own.get(Channel.STDERR)
          : undefined
  if (stream !== undefined)
    return {
      identity: stream.channel === Channel.STDOUT ? EXEC_TO_STDOUT : EXEC_TO_STDERR,
      append: false,
      source: null,
      file: null,
      stream,
    }
  if (output instanceof FileDescription)
    return {
      identity: (source instanceof FileInput ? OPEN_FOR_READ_WRITE : '') + output.scope.virtual,
      append: output.append,
      source: input,
      file: output,
    }
  return {
    identity: input !== null ? OPEN_FOR_READING : EXEC_CLOSED,
    append: false,
    source: input,
    file: null,
  }
}

/**
 * GNU stderr line for a redirect target that could not be opened.
 *
 * GNU bash 5.2.37 answers both `cat < missing` and `echo x > /nosuchdir/f`
 * with `bash: line 1: <target>: No such file or directory` and exit 1: the
 * error belongs to the shell, not the command, and the rest of the line keeps
 * running (`;` continues, `&&` short-circuits, `||` runs).
 *
 * The label is the target's own spelling, never the error's message: backends
 * raise write failures with prose in the message (`parent directory does not
 * exist: /nodir`), which is not the path.
 */
function redirectErrorLine(scope: PathSpec, err: unknown): Uint8Array {
  return encodeText(`${shellVoice()}${scope.rawPath}: ${strerrorOf(err)}\n`)
}

/**
 * GNU's line for a write onto a closed stdout, in the name of what wrote:
 * the command, or the program an `exec` in it replaced the shell with.
 */
function closedWriteLine(command: TSNodeLike, unwound: Unwinding | null = null): Uint8Array {
  if (unwound instanceof ExitSignal && unwound.replaced !== null)
    return writeErrorLine(unwound.replaced, true)
  return writeErrorLine(getText(command))
}

/** Shell-attributed IOResult for a redirect target that cannot be opened. */
function redirectFailure(scope: PathSpec, err: unknown): RedirectResult {
  if (err instanceof SyncModeNotImplementedError) throw err
  const [stdout, io, node] = shellFailure(redirectErrorLine(scope, err))
  node.unopened = true
  return [stdout, io, node]
}

/**
 * The failure of a redirect onto the path of a descriptor the command has
 * closed (`0<&- </dev/fd/0`): bash opens the path, which names nothing then,
 * where `0<&0` copies a closed descriptor onto itself. Mirrors Python's
 * `_unnamed`.
 *
 * @param target the descriptor's path.
 */
function unnamed(target: unknown): RedirectResult {
  const scope = ensureScope(target)
  return redirectFailure(scope, enoent(scope))
}

/**
 * Shell-attributed IOResult that replaces the command's whole run.
 *
 * bash never runs the command and stops processing redirects at the first
 * failure, so this replaces the whole result. Returning an IOResult rather
 * than rethrowing is what keeps the rest of the line alive.
 */
function shellFailure(line: Uint8Array, status = 1): RedirectResult {
  const io = new IOResult({ exitCode: status, stderr: line })
  return [null, io, new ExecutionNode({ command: 'redirect', exitCode: status })]
}

/** Classify input without expanding or reading targets; unknown bindings retain cwd scope. */
export async function redirectStdin(
  dispatch: DispatchFn,
  redirects: readonly Redirect[],
  context: EvaluationContext,
  stdin: ByteSource | null,
): Promise<ByteSource | null> {
  const session = context.session
  const sources = new Map<number, ByteSource | null>(
    [...session.descriptors].map(([fd, d]) => [fd, d.source]),
  )
  sources.set(0, stdin)
  for (const r of redirects) {
    if (typeof r.target === 'number') sources.set(r.fd, sources.get(r.target) ?? new DeviceInput())
    else if (
      r.kind === RedirectKind.HEREDOC ||
      r.kind === RedirectKind.HERESTRING ||
      r.kind === RedirectKind.READWRITE
    )
      sources.set(r.fd, new Uint8Array())
    else if (r.kind === RedirectKind.STDIN) {
      const target =
        r.targetNode == null
          ? r.target
          : literalWord(r.targetNode as TSNodeLike, tildeHomes(session))
      if (target === null) {
        sources.set(r.fd, new DeviceInput())
        continue
      }
      const scope = PathSpec.fromStrPath(target as string | PathSpec, undefined, session.cwd)
      if (descriptorOf(scope.virtual, noneOpen) === FD_STDIN) {
        sources.set(r.fd, stdin)
        continue
      }
      const kind = await statType(dispatch, scope)
      sources.set(
        r.fd,
        kind === FileType.CHAR_DEVICE
          ? new DeviceInput()
          : kind === FileType.DIRECTORY
            ? new DirectoryInput()
            : new Uint8Array(),
      )
    } else sources.set(r.fd, new DeviceInput())
  }
  return sources.get(FD_STDIN) ?? null
}

/** What a redirect target is, null when nothing answers there. Mirrors Python's _stat_type. */
async function statType(dispatch: DispatchFn, scope: PathSpec): Promise<FileType | null> {
  let stat: unknown
  try {
    ;[stat] = await dispatch('stat', scope)
  } catch (err) {
    if (isAborting(err) || err instanceof SyncModeNotImplementedError) throw err
    logger.debug?.(`redirect probe found nothing at ${scope.rawPath}: ${String(err)}`)
    return null
  }
  return stat instanceof FileStat ? stat.type : null
}

/**
 * Refuse the whole statement when one of its opens cannot happen.
 *
 * Returned *instead of* running the command, because that is what bash
 * does: it opens every redirect before it forks, so a refusal means the
 * command never runs. `set -C; touch marker > existing` leaves no marker
 * behind. Deciding this after the fact only matched the file contents,
 * and on `rm f > f` it did not even do that — the command deleted its
 * own target first, so the probe found nothing there and let the line
 * succeed.
 *
 * Two opens refuse. A target typed with a trailing slash is one whatever
 * is there: open(2) with O_CREAT answers `missing/` and `reg/` alike with
 * EISDIR before looking anything up, so bash prints `missing/: Is a
 * directory` and creates nothing, where writing the normalized name would
 * have left a regular file called `missing`. That test is on the spelling
 * alone and costs no round trip, which is a deliberate divergence for a
 * slashed target under a parent that is itself absent: bash reports the
 * parent first (ENOENT), this reads `Is a directory` too. The other is
 * `set -C`, described next.
 *
 * `set -C` refuses a truncating open onto a regular file that already
 * exists — an empty one counts, since the test is existence and not size —
 * while `>>` is always allowed and `>|` overrides for that one redirect
 * without clearing the option. A directory reached under the option is
 * refused too, in GNU's own wording for that case rather than the noclobber
 * one; a device or a pipe (`/dev/null`, a process substitution) opens as any
 * write does, as bash's noclobber open lets it.
 * bash stops at the first target it cannot open, so the scan reports one
 * line and stops.
 *
 * Targets are stat'd through the op dispatcher rather than a backend, so
 * a redirect that lands on another mount is answered by the mount that
 * owns it.
 */
async function openRefusal(
  dispatch: DispatchFn,
  context: EvaluationContext,
  redirects: readonly Redirect[],
): Promise<RedirectResult | null> {
  const session = context.session
  const noclobber = session.shellOptions.noclobber === true
  for (const r of redirects) {
    if (
      r.kind === RedirectKind.STDIN ||
      r.kind === RedirectKind.READWRITE ||
      r.kind === RedirectKind.HEREDOC ||
      r.kind === RedirectKind.HERESTRING ||
      typeof r.target === 'number'
    ) {
      continue
    }
    const scope = ensureScope(r.target)
    // Behind a dot (`x/./`) the open's own walk answers instead.
    if (scope.rawPath.endsWith('/') && !endsAtDot(scope.rawPath)) {
      return shellFailure(encodeText(`${shellVoice()}${scope.rawPath}: Is a directory\n`))
    }
    let exists = false
    let isDir = false
    if (noclobber) {
      let stat: unknown
      try {
        ;[stat] = await dispatch('stat', scope)
      } catch (err) {
        if (isAborting(err)) throw err
        if (!isFsError(err)) return redirectFailure(scope, err)
        stat = null
      }
      exists =
        stat instanceof FileStat &&
        (stat.type === FileType.FILE || stat.type === FileType.DIRECTORY)
      isDir = stat instanceof FileStat && stat.type === FileType.DIRECTORY
    }
    if (noclobber && exists && !r.append && !r.clobber) {
      const detail = isDir ? posixPhrase('EISDIR') : 'cannot overwrite existing file'
      return shellFailure(encodeText(`${shellVoice()}${scope.rawPath}: ${detail}\n`))
    }
  }
  return null
}

/** The descriptors an `exec` closed for the shell, which a line's dup
 * from refuses before the command runs. */
function persistentlyClosed(context: EvaluationContext): Set<number> {
  const session = context.session
  const closed = new Set<number>()
  if (session.execStdinIdentity === EXEC_CLOSED) closed.add(FD_STDIN)
  if (session.execStdout === EXEC_CLOSED) closed.add(FD_STDOUT)
  if (session.execStderr === EXEC_CLOSED) closed.add(FD_STDERR)
  return closed
}

/**
 * Where a write through fd 0 lands, read off the shell's bindings. Its
 * own read end, a closed descriptor and a file's read end take no write
 * (`echo x >&0` is bash's `write error: Bad file descriptor` with stdin a
 * pipe); a terminal stream dup'd onto it (`exec 0<&1`) writes where that
 * stream goes; a file opened for writing (`exec 0>f`) is the file.
 */
function stdinDest(context: EvaluationContext): Fd | string {
  const session = context.session
  const id = session.execStdinIdentity
  if (id === null || id === EXEC_CLOSED || id.startsWith(OPEN_FOR_READING)) return CLOSED
  if (id === EXEC_TO_STDOUT) return TO_STDOUT
  if (id === EXEC_TO_STDERR) return TO_STDERR
  return id
}

function ensureScope(target: unknown): PathSpec {
  if (target instanceof PathSpec) return target
  if (typeof target === 'string') return toScope(target)
  return toScope(String(target))
}

/**
 * No descriptor past the standard three is open: what the admission pass,
 * which opens none, asks of `/dev/fd/N`. Mirrors Python's `_none_open`.
 */
function noneOpen(_fd: number): boolean {
  return false
}
