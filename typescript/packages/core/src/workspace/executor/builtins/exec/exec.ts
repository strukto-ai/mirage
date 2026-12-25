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

import { shellVoice } from '../../../../shell/voice.ts'
import type { RedirectGuard, RedirectResult } from '../../../../context/session_context.ts'
import {
  callerSignal,
  currentCaller,
  pinHead,
  setProgramInvocation,
} from '../../../../context/session_context.ts'
import {
  enoent,
  fsStrerror,
  isAborting,
  isEisdir,
  isMissingPath,
  strerrorOf,
} from '../../../../errors/fs.ts'
import type { Held } from '../../../../execution/job/waits.ts'
import { SyncModeNotImplementedError } from '../../../../machine/sync/errors.ts'
import { PipeInput, share, SharedInput } from '../../../../io/async_line_iterator.ts'
import { chunks } from '../../../../io/cooperative.ts'
import { PipeClosed } from '../../../../io/errors.ts'
import { asyncChain, discardStreams } from '../../../../io/stream.ts'
import { followedTarget } from '../../../../commands/builtin/utils/paths.ts'
import { resolvePath } from '../../../../utils/path.ts'
import { isBinary, readScriptBytes } from '../script/script.ts'
import type { ByteSource } from '../../../../io/types.ts'
import {
  DirectoryInput,
  IOResult,
  materialize,
  PipeStream,
  UnreadableInput,
} from '../../../../io/types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import {
  Channel,
  type JobConsole,
  JobOutput,
  type OwnedStream,
} from '../../../../shell/console/index.ts'
import {
  CANNOT_EXECUTE_STATUS,
  FD_BOTH,
  FD_CLOSE,
  FD_STDERR,
  FD_STDIN,
  FD_STDOUT,
  NOT_FOUND_STATUS,
  OUTPUT_FDS,
  SIGPIPE_STATUS,
} from '../../../../shell/constants.ts'
import {
  badDescriptorLine,
  deliver,
  type Descriptor,
  FileDescription,
  FileInput,
  Inherited,
  namedDescriptor,
  Recorder,
  redirectOperations,
  unsupportedDescriptor,
} from '../../../../shell/descriptors.ts'
import { ExitSignal } from '../../../../shell/errors.ts'
import { getRedirects } from '../../../../shell/helpers.ts'
import { shellJoin } from '../../../../shell/join.ts'
import {
  NodeType as NT,
  type Redirect,
  RedirectKind,
  type TSNodeLike,
} from '../../../../shell/types.ts'
import { FileType, PathSpec } from '../../../../types.ts'
import { concat } from '../../../../utils/bytes.ts'
import type { ExecuteFn } from '../../../expand/types.ts'
import type { MountRegistry } from '../../../mount/registry.ts'
import type { SessionState } from '../../../session/session.ts'
import { ExecutionNode } from '../../../types.ts'
import {
  createFile,
  type FileWriters,
  openedStat,
  openRead,
  writeDescription,
} from '../../create.ts'
import { programHead, ranFile } from '../../find_action_dispatch.ts'
import { statBy } from '../../../lookup/search.ts'
import type { NamespaceLinks, StatPath } from '../../../../view/types.ts'
import {
  answerClosed,
  land,
  recordStatus,
  statementOutput,
  type StatementRecorder,
  writeErrorLine,
  writerForks,
  type Written,
} from '../../statement.ts'
import { clearTraps } from '../../traps.ts'
import { scanOptions } from '../getopt.ts'
import { toScope } from '../scope.ts'
import { builtinError, builtinUsage } from '../shared.ts'
import type { BuiltinCall } from '../types.ts'
import type { EXEC_STREAM_FIELDS } from './constants.ts'
import {
  CLOSED,
  EXEC_STREAM_UNBOUND,
  OPEN_FOR_READ_WRITE,
  OPEN_FOR_READING,
  OPENS_NO_FILE,
  TO_STDERR,
  TO_STDIN,
  TO_STDOUT,
} from './constants.ts'
import { getLogger } from '../../../../utils/log.ts'

const logger = getLogger('mirage.workspace.executor.builtins.exec.exec')

/**
 * The `exec` builtin without redirects. Bare `exec` is a no-op that
 * succeeds. `exec CMD ...` runs CMD as a program and ends the shell with its
 * status, as bash replaces the shell with it: the rest of the scope (the
 * line at top level, a subshell, a substitution, a nested shell) does not
 * run, and the replaced shell's actions go with it, EXIT included. A head no
 * program answers to (a builtin of the shell's own, a function, nothing) is
 * `exec: NAME: not found`, which ends the shell with 127 and runs its EXIT
 * action, as bash's does; a path that names no file is the loader's `No
 * such file or directory` under the path it resolves to, also 127, and a
 * file PATH finds or a path names without an execute bit ends it with 126,
 * as the loader refuses it, as does a directory, which bash names one (`Is a
 * directory`) (`statPath` searches PATH for CMD as the loader does; null
 * leaves it to the name); bash has let go of the shell's actions by then, so
 * each of these ends it without its EXIT action. A binary file is 126 too, which bash's exec says
 * twice: the loader's `cannot execute binary file` and the file again with
 * the errno it is left with, `Success`, or `Exec format error` under `-c`
 * (`dispatch` reads the file; null runs it unread). `-c` runs CMD with an
 * empty environment; `-a` and
 * `-l` name an argv[0] that mirage's programs do not read, and are refused.
 * The redirect-only form (`exec > file`) never reaches here: it is a
 * redirected statement, handled where redirects are applied.
 *
 * CMD writes where the statement writes (`sink`), as it runs, the way
 * `eval`'s line does: `exec yes | head -n1` ends once head has read its
 * line, and `exec cat big` never holds the file. What it returns instead (a
 * statement with nowhere to write) rides the signal as it is, read by
 * whichever boundary the signal reaches. Mirrors Python.
 */
export async function handleExecCommand(
  args: string[],
  session: SessionState,
  executeFn: ExecuteFn | null = null,
  registry: MountRegistry | null = null,
  stdin: ByteSource | null = null,
  sink: JobConsole | null = null,
  statPath: StatPath | null = null,
  links: NamespaceLinks | null = null,
  dispatch: DispatchFn | null = null,
): Promise<RedirectResult> {
  const scan = scanOptions(args, 'acl')
  const refused = scan.letters.find((f) => f === 'a' || f === 'l')
  if (scan.bad !== null || refused !== undefined) {
    const err =
      scan.bad !== null
        ? concat([
            builtinError('exec', `${scan.bad}: invalid option`),
            encodeText(builtinUsage('exec')),
          ])
        : builtinError('exec', `-${refused ?? ''}: not supported`)
    return [
      null,
      new IOResult({ exitCode: 2, stderr: err }),
      new ExecutionNode({ command: 'exec', exitCode: 2, stderr: err }),
    ]
  }
  const words = scan.operands
  const head = words[0]
  if (head === undefined || executeFn === null || registry === null)
    return [null, new IOResult(), new ExecutionNode({ command: 'exec', exitCode: 0 })]
  const answer = await programHead(head, session, registry, session.cwd, statPath, links, false)
  if (answer.failure === 'Permission denied' && answer.file !== null) {
    const refusedFile = answer.file
    const row = statPath !== null ? await statPath(refusedFile) : null
    const why = row !== null && row.type === FileType.DIRECTORY ? 'Is a directory' : answer.failure
    // bash lets go of the shell's actions once it has a file to run, so the
    // exec it refuses ends the shell without its EXIT action.
    clearTraps(session)
    const denied = new ExitSignal(
      CANNOT_EXECUTE_STATUS,
      concat([
        encodeText(`${shellVoice()}${refusedFile}: ${why}\n`),
        builtinError('exec', `${refusedFile}: cannot execute: ${why}`),
      ]),
    )
    denied.cleared = true
    throw denied
  }
  if (answer.failure !== null) {
    const missing = new ExitSignal(
      NOT_FOUND_STATUS,
      head.includes('/') && answer.file !== null
        ? encodeText(`${shellVoice()}${answer.file}: ${answer.failure}\n`)
        : builtinError('exec', `${head}: not found`),
    )
    if (head.includes('/') && answer.file !== null) {
      clearTraps(session)
      missing.cleared = true
    }
    throw missing
  }
  // The file the loader is handed, by the path it resolves to.
  const loaded = head.includes('/') ? resolvePath(head, session.cwd) : answer.file
  if (loaded !== null && dispatch !== null) {
    let data: Uint8Array = new Uint8Array()
    try {
      data = await readScriptBytes(dispatch, loaded, session.cwd, true)
    } catch (err) {
      if (fsStrerror(err) === null) throw err
      // The run reads it again and answers for a file it cannot.
      logger.debug?.(`exec: ${loaded} reads as ${String(err)}`)
    }
    if (isBinary(data)) {
      clearTraps(session)
      const voice = shellVoice()
      const left = scan.letters.includes('c') ? 'Exec format error' : 'Success'
      const binary = new ExitSignal(
        CANNOT_EXECUTE_STATUS,
        encodeText(
          `${voice}${loaded}: cannot execute binary file: Exec format error\n${voice}${loaded}: ${left}\n`,
        ),
      )
      binary.cleared = true
      throw binary
    }
  }
  // The file bash's search found runs by its path, as bash execs it.
  const ran = answer.file === null ? words : [ranFile(answer.file), ...words.slice(1)]
  const line =
    (scan.letters.includes('c') ? 'env -i ' : '') +
    (answer.shadowed ? 'command ' : '') +
    shellJoin(ran)
  clearTraps(session)
  // CMD replaces a forked shell, so its process is CMD's from here on: a
  // signal that ends CMD ends it.
  const runner = currentCaller().process
  if (runner !== null && runner.record.parent !== null) runner.oneCommand = true
  session.kept = []
  settleHolds(session)
  const run = (): Promise<IOResult> =>
    executeFn(line, {
      sessionId: session.sessionId,
      stdin,
      ...(sink !== null ? { sink } : {}),
    })
  // `-c` empties the environment with Mirage's own `env`, which PATH is not
  // searched for.
  const io = await setProgramInvocation(
    session,
    () => (scan.letters.includes('c') ? pinHead('env', run) : run()),
    `${shellVoice()}exec: ${head}`,
    'not found',
  )
  const replaced = new ExitSignal(io.exitCode, await io.materializeStderr(), io.stdout)
  replaced.replaced = head
  replaced.unrouted = true
  replaced.cleared = true
  throw replaced
}

/** bash's line for a redirect target it could not open. */
function errorLine(label: string, err: unknown): Uint8Array {
  return encodeText(`${shellVoice()}${label}: ${strerrorOf(err)}\n`)
}

/** The shell-attributed refusal of an `exec` redirect line; the line is
 * null once it was written where the line's own stderr redirect pointed,
 * and `out` carries it when that redirect pointed at the terminal's
 * stdout. */
function execFailure(line: Uint8Array | null, out: Uint8Array | null = null): RedirectResult {
  return [
    out,
    new IOResult({ exitCode: 1, stderr: line }),
    new ExecutionNode({ command: 'exec', exitCode: 1, ...(line !== null ? { stderr: line } : {}) }),
  ]
}

/**
 * What a descriptor points at right now, named so a dup can copy it: a
 * path with its append flag, `CLOSED`, or one of the terminal's own
 * streams (`&0`, `&1`, `&2`). The terminal streams are named rather than
 * left as null because a dup copies the *target*, not the role: after
 * `exec 1>&2`, fd 1 is the terminal's stderr whatever fd 2 is later
 * pointed at, and `exec 2>&1` after that puts stderr back on the
 * terminal's stderr, as bash does. Stdin is always the read end, so a
 * stream bound to it (`exec 1>&0`) has nowhere to write, and fd 0 names its
 * own read end unless an `exec` rebound it (`exec 0<&1`), which a later dup
 * from fd 0 copies.
 */
function identity(session: SessionState, fd: number): [string, boolean] {
  if (fd === FD_STDIN) return [session.execStdinIdentity ?? TO_STDIN, false]
  const descriptor = session.descriptors.get(fd)
  if (descriptor !== undefined) return [descriptor.identity, descriptor.append]
  return [fd === FD_STDOUT ? TO_STDOUT : fd === FD_STDERR ? TO_STDERR : CLOSED, false]
}

/**
 * The stream a descriptor of a shell writes, whatever redirects it was copied
 * under (`Inherited.origin`): the shell's own stdout or stderr as it was given
 * them, or another shell's; null for a file or a closed one. Mirrors Python's
 * held_stream.
 */
export function heldStream(session: SessionState, fd: number): Inherited | null {
  const stream = ownStream(session, fd) ?? session.descriptors.get(fd)?.stream ?? null
  return stream?.origin ?? stream
}

/**
 * The shell's own stdout or stderr as it was given them; null for another
 * descriptor, or one a redirect or an `exec` pointed elsewhere. Mirrors
 * Python's _own_stream.
 */
function ownStream(session: SessionState, fd: number): Inherited | null {
  const taken = session.levels.some((level) => level.shadowed.has(fd))
  for (const [channel, own] of OUTPUT_FDS)
    if (own === fd && !taken && session.moved(fd) === null)
      return new Inherited(session.terminal, channel)
  return null
}

/**
 * Let go of each capture the shell holds open as a child once none of its
 * descriptors leads into it any more (`exec 2>/dev/null`, a job's own `> f`):
 * fd 0 too (`exec 0>&1`), and the ones set aside for a redirect (`setAside`).
 */
export function settleHolds(session: SessionState): void {
  if (session.holds.length === 0) return
  const streams = [
    ...session.setAside(),
    ...[...new Set([FD_STDOUT, FD_STDERR, ...session.descriptors.keys()])].map((fd) =>
      heldStream(session, fd),
    ),
  ]
  const held = streams.map((stream) => heldAs(session, stream)).filter((own) => own !== null)
  for (const hold of session.holds) hold.settle(held)
}

/**
 * How the holds a shell shares name a stream it writes; null for no stream, and
 * for its stdout or stderr when it was given a file as that. Mirrors Python's
 * _held_as.
 */
function heldAs(session: SessionState, stream: Inherited | null): Held | null {
  if (stream === null) return null
  const given = session.heldAs.get(stream.owner)?.get(stream.channel)
  if (given !== undefined) return given
  return [stream.owner === session.terminal ? null : stream.owner, stream.channel]
}

/**
 * Have a subshell that takes its shell's place hold what the shell holds: its
 * stdout and stderr are what the shell's are now (`( cmd ) 2>/dev/null &`), and
 * a copy of the shell's own names them still (`( cmd >&3 ) 3>&1 &`).
 */
export function shareHolds(session: SessionState, child: SessionState): void {
  child.holds = session.holds
  const own = new Map<Channel, Held | null>()
  const given = new Map<Channel, Held | null>()
  for (const [channel, fd] of OUTPUT_FDS) {
    own.set(channel, heldAs(session, new Inherited(session.terminal, channel)))
    given.set(channel, heldAs(session, heldStream(session, fd)))
  }
  child.heldAs = new Map([...session.heldAs, [session.terminal, own], [child.terminal, given]])
}

/**
 * Where a child a shell starts (a job, a process substitution), or a redirect
 * it runs, writes: the shell's stdout and stderr as they stood then. A later
 * `exec` moves the shell's own streams, not the child's, which goes on writing
 * the stream it was given (`cmd & exec 2>log` leaves the job's stderr on the
 * terminal), as a forked child keeps its descriptors. What stands as the
 * redirect running the shell left it goes on to that (`JobRoute`). `dispatch`
 * is for a file an `exec` of the shell had moved a stream to. Mirrors Python's
 * ForkRoute.
 */
export class ForkRoute extends JobOutput {
  private readonly under: boolean
  private readonly given = new Map<Channel, Descriptor | null>()

  constructor(
    target: JobConsole,
    private readonly session: SessionState,
    private readonly dispatch: DispatchFn,
  ) {
    super(target)
    this.under = session.levels.length > 0
    for (const [channel, fd] of OUTPUT_FDS) this.given.set(channel, session.rebound(fd))
  }

  /**
   * Write what the child wrote on the stream it was given: with the shell's
   * own output while the shell still has it there, among what its statement
   * writes. Between the shell's lines no program routes its terminal, which
   * is then where its jobs write (`bash -c 'exec > >(cat); echo b'` draining
   * once its last line ended).
   */
  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    const { session } = this
    const fd = OUTPUT_FDS.get(channel)
    const given = this.given.get(channel) ?? null
    if (given?.stream != null) await super.emitTo(given.stream, data)
    else if (given !== null) await writeMoved(this.dispatch, session, given, data)
    else if (
      fd === undefined ||
      this.under ||
      session.closed ||
      !session.lineOpen ||
      session.moved(fd, 0) === null
    )
      await super.emit(channel, data)
    else await super.emitTo(new Inherited(session.terminal, channel), data)
  }

  /** Which of the shell's streams the child's reach, as it was given them. */
  override passes(streams: ReadonlySet<Channel | OwnedStream>): Set<Channel | OwnedStream> {
    const reached = new Set<Channel | OwnedStream>()
    for (const stream of streams) {
      const given = typeof stream === 'string' ? (this.given.get(stream) ?? null) : null
      if (given === null) reached.add(stream)
      else if (given.stream != null) reached.add(given.stream)
    }
    return reached
  }
}

/** A new descriptor on the read end a descriptor holds, as a dup makes
 * one: it shares the offset, so a read through either moves both. Null
 * when the descriptor holds no file's read end. */
function readEnd(
  session: SessionState,
  fd: number,
  stdin: ByteSource | null = null,
): SharedInput | null {
  if (fd === FD_STDIN && stdin !== null) {
    const source = share(stdin)
    if (!(source instanceof SharedInput)) return null
    session.borrowInput(source)
    return source
  }
  if (fd > FD_STDERR) return session.descriptors.get(fd)?.source ?? null
  const held =
    fd === FD_STDIN
      ? session.execStdin
      : fd === FD_STDERR
        ? session.execStderrInput
        : session.execStdoutInput
  return held?.dup() ?? null
}

/**
 * Point a writing stream at an identity. Stdout or stderr back where the
 * shell, or the redirect running it, has it (`asGiven`) is stored as null, the
 * undiverted state every reader of `execStdout`/`execStderr` already knows.
 * `input` is the file's read end, for an `OPEN_FOR_READING` identity, and
 * `stream` the terminal stream it copies.
 */
function bind(
  session: SessionState,
  fd: number,
  id: string,
  append: boolean,
  input: SharedInput | null = null,
  file: FileDescription | null = null,
  stream: Inherited | null = null,
): void {
  const bound: Descriptor = {
    identity: id,
    append,
    source: input,
    file: input instanceof FileInput ? input.description : file,
    stream,
  }
  session.descriptors.set(fd, bound)
  if (fd > FD_STDERR) return
  if (fd === FD_STDIN) {
    session.execStdin = input
    session.execStdinIdentity = id === TO_STDIN ? null : id
    session.execStdinUnreadable =
      input === null && id !== TO_STDIN ? new UnreadableInput(id === CLOSED) : null
  } else if (fd === FD_STDERR) {
    session.execStderr = asGiven(session, fd, bound) ? null : id
    session.execStderrInput = input
  } else {
    session.execStdout = asGiven(session, fd, bound) ? null : id
    session.execStdoutInput = input
  }
}

/**
 * Whether a binding of stdout or stderr is what the innermost running redirect
 * that took it over points it at, or the shell's own terminal where none did
 * (`exec 3>&1 >f; exec >&3`). A closed one never is, as it holds nothing to
 * tell it by. Mirrors Python's _as_given.
 */
function asGiven(session: SessionState, fd: number, bound: Descriptor): boolean {
  for (const { shadowed } of [...session.levels].reverse()) {
    const given = shadowed.get(fd)?.given
    if (given !== undefined)
      return (
        bound.file === given.file &&
        (bound.stream ?? null) === (given.stream ?? null) &&
        bound.source === given.source &&
        bound.identity !== CLOSED &&
        given.identity !== CLOSED
      )
  }
  return (
    bound.stream?.owner === session.terminal &&
    bound.stream.channel === (fd === FD_STDOUT ? Channel.STDOUT : Channel.STDERR)
  )
}

/**
 * Point a forked shell's stdout, or stderr, at the pipe or the capture it was
 * forked onto, in place of what the shell around it had there. Mirrors
 * Python's own_output.
 */
export function ownOutput(session: SessionState, fds: Iterable<1 | 2>): void {
  for (const fd of fds) {
    Object.assign(session, EXEC_STREAM_UNBOUND[fd])
    session.descriptors.delete(fd)
  }
}

/**
 * Write what went to a stream an `exec` moved to a file or away; false when
 * the descriptor takes no write: one bound to stdin (`exec 1>&0`) or to a
 * file's read end (`exec 1<f`), which is bash's `write error: Bad file
 * descriptor`. Mirrors Python's write_moved.
 */
export async function writeMoved(
  dispatch: DispatchFn,
  session: SessionState,
  moved: Descriptor,
  data: ByteSource,
): Promise<boolean> {
  if (moved.file !== null) {
    await writeDescription(dispatch, session, moved.file, data)
    return true
  }
  await discardStreams(data)
  return moved.identity === CLOSED
}

/**
 * Undo a redirect list that failed part-way, the way bash does: it keeps
 * the side effect of opening each earlier target (`exec >f </missing`
 * leaves an empty `f`) but puts every descriptor back where it stood
 * before the line, so an `echo` after it still reaches the terminal. The
 * diagnostic itself goes through the descriptors as they stood at the
 * failure, which is why `exec 2>e </missing` writes it into `e` and
 * `exec 2>&1 </missing` prints it on stdout.
 */
async function rollBack(
  dispatch: DispatchFn,
  session: SessionState,
  saved: Partial<SessionState>,
  err: Uint8Array,
): Promise<RedirectResult> {
  const moved = session.rebound(FD_STDERR)
  Object.assign(session, saved)
  if (moved === null) return execFailure(err)
  if (moved.stream == null) {
    try {
      await writeMoved(dispatch, session, moved, err)
    } catch (error) {
      if (
        error instanceof PipeClosed ||
        isAborting(error) ||
        error instanceof SyncModeNotImplementedError
      )
        throw error
      logger.debug?.(`exec write failed for ${moved.identity}: ${String(error)}`)
    }
  } else if (!(await deliver(null, moved.stream, err, currentCaller().enclosing)))
    return moved.stream.channel === Channel.STDOUT ? execFailure(null, err) : execFailure(err)
  return execFailure(null)
}

/**
 * Point the shell's own streams at files for the rest of the shell. `exec
 * > file` diverts later stdout, `2> file` stderr, `< file` stdin, `>>`
 * appends; `2>&1`/`>&2` copy one target onto the other; `>&-` closes.
 * The output file is opened now, as bash opens it at exec time. Numbered
 * descriptors use the same bindings and share open descriptions when duplicated,
 * and a copy of a terminal stream stays that stream when the shell later
 * rebinds its own (`exec 3>&1; exec >f`).
 */
export async function installExecRedirects(
  dispatch: DispatchFn,
  session: SessionState,
  redirects: Redirect[],
  stdin: ByteSource | null = null,
  expand?: (redirect: Redirect) => Promise<Redirect>,
  // Admits each file target before it opens; a refusal rolls back as a
  // failed open does, its decision kept on the result.
  guard?: RedirectGuard,
  // Resolves a path's links, which name the directory an `exec <` opened.
  follow: ((path: string) => string) | null = null,
): Promise<RedirectResult> {
  const badFd = unsupportedDescriptor(redirects)
  if (badFd !== null) return execFailure(badDescriptorLine(badFd))
  const before = session.openInputs()
  const owned: SharedInput[] = []
  const saved: Pick<SessionState, (typeof EXEC_STREAM_FIELDS)[number] | 'descriptors'> = {
    descriptors: new Map(session.descriptors),
    execStdout: session.execStdout,
    execStdoutInput: session.execStdoutInput,
    execStderr: session.execStderr,
    execStderrInput: session.execStderrInput,
    execStdin: session.execStdin,
    execStdinUnreadable: session.execStdinUnreadable,
    execStdinIdentity: session.execStdinIdentity,
  }
  let err: Uint8Array | RedirectResult | null
  try {
    err = await install(owned, dispatch, session, redirects, stdin, follow, expand, guard)
  } catch (error) {
    Object.assign(session, saved)
    await session.releaseInputs(owned)
    throw error
  }
  if (err === null) {
    await session.releaseInputs([...before, ...owned])
    await session.letGoSubstitutions()
    settleHolds(session)
    return [null, new IOResult(), new ExecutionNode({ command: 'exec', exitCode: 0 })]
  }
  try {
    if (err instanceof Uint8Array) return await rollBack(dispatch, session, saved, err)
    const refused = err[1]
    const rolled = await rollBack(dispatch, session, saved, await materialize(refused.stderr))
    rolled[1].decision = refused.decision
    return rolled
  } finally {
    await session.releaseInputs([...before, ...owned])
  }
}

/** Bind the redirects onto the session's streams, in line order. Returns
 * the diagnostic of the first redirect that fails, with every earlier one
 * still bound, which is the state bash reports from. */
async function install(
  owned: SharedInput[],
  dispatch: DispatchFn,
  session: SessionState,
  redirects: readonly Redirect[],
  stdin: ByteSource | null,
  follow: ((path: string) => string) | null,
  expand?: (redirect: Redirect) => Promise<Redirect>,
  guard?: RedirectGuard,
): Promise<Uint8Array | RedirectResult | null> {
  for (const raw of redirects) {
    const redirect = expand === undefined ? raw : await expand(raw)
    const target = redirect.target
    const named = namedDescriptor(redirect, (fd) => session.descriptors.has(fd))
    if (named !== null && identity(session, named[0]?.target as number)[0] === CLOSED) {
      const label = target instanceof PathSpec ? target.rawPath : String(target)
      return errorLine(label, enoent(label))
    }
    if (
      named === null &&
      guard !== undefined &&
      (typeof target === 'string' || target instanceof PathSpec) &&
      !OPENS_NO_FILE.has(redirect.kind)
    ) {
      const refused = await guard(
        [typeof target === 'string' ? toScope(target) : target],
        stdin,
        raw,
      )
      if (refused !== null) return refused
    }
    for (const operation of named ?? redirectOperations(redirect)) {
      const error = await installDescriptor(owned, dispatch, session, operation, stdin, follow)
      if (error !== null) return error
    }
  }
  return null
}

async function installDescriptor(
  owned: SharedInput[],
  dispatch: DispatchFn,
  session: SessionState,
  redirect: Redirect,
  stdin: ByteSource | null,
  follow: ((path: string) => string) | null,
): Promise<Uint8Array | null> {
  const { fd, target } = redirect
  if (redirect.kind === RedirectKind.UNEXPANDED && target instanceof ExitSignal)
    return target.stderr
  if (redirect.kind === RedirectKind.AMBIGUOUS) {
    const word = target instanceof PathSpec ? target.rawPath : String(target)
    return encodeText(`${word}: ambiguous redirect\n`)
  }
  if (redirect.kind === RedirectKind.HEREDOC || redirect.kind === RedirectKind.HERESTRING) {
    const data = String(target) + (redirect.kind === RedirectKind.HERESTRING ? '\n' : '')
    bind(session, fd, OPEN_FOR_READING, false, new SharedInput(encodeText(data)))
    return null
  }
  if (typeof target === 'number') {
    if (target === fd) return null
    const [id, append] =
      target === FD_CLOSE ? ([CLOSED, false] as const) : identity(session, target)
    if (id === CLOSED && target !== FD_CLOSE) return badDescriptorLine(target)
    const original = session.descriptors.get(target)
    let to = id
    let stream = original?.stream ?? null
    // A forked shell copies its stream as it has it, wherever the shell around
    // it had moved that one.
    if (id === TO_STDOUT || id === TO_STDERR) stream = ownStream(session, target) ?? stream
    if (stream?.owner === session.terminal)
      to = stream.channel === Channel.STDOUT ? TO_STDOUT : TO_STDERR
    bind(session, fd, to, append, readEnd(session, target, stdin), original?.file ?? null, stream)
    return null
  }
  const scope = typeof target === 'string' ? toScope(target) : (target as PathSpec)
  try {
    if (redirect.kind === RedirectKind.STDIN || redirect.kind === RedirectKind.READWRITE) {
      let data: ByteSource
      let endless = false
      let directory = false
      const fstat = openedStat(dispatch, scope, follow)
      try {
        ;[data, endless] = await openRead(dispatch, scope)
      } catch (error) {
        if (redirect.kind !== RedirectKind.READWRITE && isEisdir(error)) {
          data = new DirectoryInput(followedTarget(scope, follow), fstat)
          directory = true
        } else if (redirect.kind !== RedirectKind.READWRITE || !isMissingPath(error)) {
          throw error
        } else {
          data = new Uint8Array()
        }
      }
      if (redirect.kind === RedirectKind.READWRITE) {
        const file = new FileDescription(scope)
        file.opened = true
        file.source = new FileInput(file, data, fstat, followedTarget(scope, follow))
        owned.push(file.source)
        await createFile(dispatch, session, scope, new Uint8Array(), true)
        bind(session, fd, OPEN_FOR_READ_WRITE + scope.virtual, false, file.source)
      } else {
        // The descriptor keeps the pipe; each read takes it anew.
        let reading: ByteSource | PipeInput = data
        if (data instanceof PipeStream) {
          await data.close()
          reading = new PipeInput(data.path, data.end, callerSignal)
        }
        const source = new SharedInput(
          reading,
          null,
          !(endless || directory || data instanceof PipeStream),
          data instanceof PipeStream ? null : fstat,
          null,
          data instanceof PipeStream ? null : followedTarget(scope, follow),
        )
        if (!(data instanceof PipeStream)) owned.push(source)
        bind(session, fd, OPEN_FOR_READING + scope.virtual, false, source)
      }
    } else {
      const pipe = await createFile(dispatch, session, scope, new Uint8Array(), redirect.append)
      const target = pipe ?? scope
      const file = new FileDescription(target, redirect.append, pipe !== null)
      file.opened = true
      for (const claimed of fd === FD_BOTH ? [1, 2] : [fd])
        bind(session, claimed, target.virtual, redirect.append, null, file)
    }
  } catch (error) {
    if (
      error instanceof PipeClosed ||
      isAborting(error) ||
      error instanceof SyncModeNotImplementedError
    )
      throw error
    return errorLine(scope.rawPath, error)
  }
  return null
}

/**
 * Whether a statement sends its own stdout to stderr (`>&2`): what tells
 * a writer's failed write from a lost diagnostic under an unwritable
 * stderr. bash's `echo hi >&2` reports 1 when the write fails, while a
 * program whose diagnostic could not be delivered keeps its own status.
 */
function stdoutToStderr(node: TSNodeLike): boolean {
  if (node.type !== NT.REDIRECTED_STATEMENT) return false
  const [, redirects] = getRedirects(node)
  return redirects.some((r) => r.target === FD_STDERR && (r.fd === FD_STDOUT || r.fd === FD_BOTH))
}

/**
 * The regular file a statement of a shell's own loop writes its stdout to:
 * where `exec` bound the shell's stdout while that binding stands (`exec
 * >g`), as `divertStatement` sends it, else where the loop's sink writes
 * (`Recorder.outputFile`), a streamed redirect's description shared as it is.
 * Mirrors Python's diverted_file.
 */
export function divertedFile(
  session: SessionState,
  sink: JobConsole | null,
): string | FileDescription | null {
  if (session.execStdout !== null) {
    const file = session.descriptors.get(FD_STDOUT)?.file ?? null
    return file?.source !== null || file.pipe ? null : file
  }
  return sink instanceof Recorder ? sink.outputFile : null
}

/**
 * Send what one statement returned where the shell's `exec` bindings point, and
 * answer for what it wrote there as it ran. Called after each statement of a
 * shell's own loop; with no `exec` redirect in force the output passes through.
 * What a stream bound to a file takes is written there (the file was truncated
 * at `exec` time), and is all in place before the next statement runs. One
 * bound to another stream crosses over (`exec 2>&1` puts stderr on stdout), and
 * a closed one is dropped. One bound to stdin fails with bash's `write error:
 * Bad file descriptor`, and a file whose store refused the bytes with the words
 * a redirect onto it has, which is reported on stderr through stderr's own
 * binding and makes the statement's status 1, which `$?` shows. An unwritable
 * stderr fails only a statement that sent its
 * own stdout there (`>&2`); a lost diagnostic leaves the status the command
 * earned. A closed pipe is SIGPIPE for the writer: a program or subshell ends
 * with 141, the shell's own write ends the shell. `recorder` is what the
 * statement wrote into, `written` its output in order, and `command` its
 * recorded line, whose first word names the writer in a write error. Returns
 * what is left for the terminal, in the order it was written. Mirrors Python's
 * divert_statement.
 */
export async function divertStatement(
  recorder: StatementRecorder,
  written: readonly Written[],
  io: IOResult,
  statement: TSNodeLike,
  command: string,
): Promise<readonly Written[]> {
  const { dropped, files, session } = recorder
  if (
    session.execStdout === null &&
    session.execStderr === null &&
    dropped.length === 0 &&
    !files.busy &&
    files.failure === null
  )
    return written
  const earned = io.exitCode
  const rest: Written[] = []
  // Adjacent chunks of one stream and one kind joined, in order.
  const grouped: Written[] = []
  for (const [channel, data, settled] of written) {
    const last = grouped[grouped.length - 1]
    if (last?.[0] === channel && last[2] === settled)
      grouped[grouped.length - 1] = [channel, asyncChain([last[1], data]), settled]
    else grouped.push([channel, data, settled])
  }
  for (const [index, [channel, data, settled]] of grouped.entries()) {
    try {
      await routed(recorder, channel, data, settled, rest)
    } catch (err) {
      if (!(err instanceof PipeClosed)) throw err
      // SIGPIPE keeps what the writer already said on stderr.
      for (const [later, more, fixed] of grouped.slice(index + 1))
        if (later === Channel.STDERR) await routed(recorder, later, more, fixed, rest)
      if (
        channel === Channel.STDOUT &&
        (await answerClosed(io, (said, more) => routed(recorder, said, more, false, rest)))
      )
        break
      if (!writerForks(statement, session, io)) throw new ExitSignal(SIGPIPE_STATUS)
      io.exitCode = SIGPIPE_STATUS
      break
    }
  }
  const say = (line: Uint8Array): Promise<void> =>
    routed(recorder, Channel.STDERR, line, false, rest)
  const failed = await landFiles(files, session, say)
  const refused = new Set(failed)
  for (const [on, name] of dropped.splice(0)) if (name !== CLOSED) refused.add(on)
  if (refused.has(Channel.STDOUT)) {
    io.exitCode = 1
    if (failed.size === 0) await say(writeErrorLine(command))
  } else if (refused.size > 0 && io.exitCode === 0 && stdoutToStderr(statement)) {
    io.exitCode = 1
  }
  if (io.exitCode !== earned) recordStatus(session, io.exitCode)
  return rest
}

/**
 * Commit what a statement wrote to the files a shell's `exec` moved its streams
 * to, and say of one whose store refused the bytes what a redirect onto it
 * says; `say` writes the shell's stderr, left alone when that is what the file
 * takes. Answers the streams that were refused. Mirrors Python's land_files.
 */
export async function landFiles(
  files: FileWriters,
  session: SessionState,
  say: (line: Uint8Array) => Promise<void>,
): Promise<Set<Channel>> {
  await files.finish()
  if (files.failure === null) return new Set()
  const [file, reason] = files.failure
  files.failure = null
  const refused = new Set(
    [...OUTPUT_FDS]
      .filter(([, fd]) => session.moved(fd)?.file === file)
      .map(([channel]) => channel),
  )
  if (!refused.has(Channel.STDERR)) await say(errorLine(file.scope.rawPath, reason))
  return refused.size > 0 ? refused : new Set([Channel.STDOUT])
}

/**
 * Send one run of output where its stream points, adding what reaches the
 * terminal to `rest`. One `settled` stays on its channel. Mirrors Python's
 * _routed.
 */
async function routed(
  recorder: StatementRecorder,
  channel: Channel,
  data: ByteSource,
  settled: boolean,
  rest: Written[],
): Promise<void> {
  const moved = settled ? null : recorder.moved(channel)
  if (moved === null) rest.push([channel, data, true])
  else if (moved.stream != null) {
    if (!(await recorder.send(moved.stream, data))) rest.push([moved.stream.channel, data, true])
  } else if (moved.file !== null) {
    for await (const part of chunks(data)) await recorder.files.write(moved.file, part)
  } else {
    await discardStreams(data)
    recorder.dropped.push([channel, moved.identity])
  }
}

/**
 * Land what jobs wrote into `recorder` once the statement's output was taken,
 * and end the recording (`recordJobs`). What jobs write from the end on waits
 * until what was recorded has landed, so nothing written later overtakes it,
 * and nothing is left in `recorder` unread. Mirrors Python's land_late.
 */
export async function landLate(
  recorder: StatementRecorder,
  leave: (after?: Promise<void>) => void,
  allStdout: (ByteSource | null)[],
  mergedIo: IOResult,
): Promise<IOResult> {
  const early: Written[] = []
  await landFiles(recorder.files, recorder.session, (line) =>
    routed(recorder, Channel.STDERR, line, false, early),
  )
  if (early.length > 0) mergedIo = await land(early, recorder.sink, allStdout, mergedIo)
  const { busy } = recorder
  if (!busy) {
    leave()
    return mergedIo
  }

  let landed = (): void => undefined
  leave(
    new Promise<void>((resolve) => {
      landed = resolve
    }),
  )
  try {
    while (recorder.busy) {
      const rest: Written[] = []
      for (const [channel, data, settled] of await statementOutput(recorder, null, new IOResult()))
        await routed(recorder, channel, data, settled, rest)
      mergedIo = await land(rest, recorder.sink, allStdout, mergedIo)
    }
  } finally {
    landed()
  }
  return mergedIo
}

/**
 * The `exec` arm. The redirect-only form is intercepted where redirects
 * are applied; a bare `exec` here has none, and `exec cmd` runs the
 * command and ends the shell.
 */
export function execBuiltin(call: BuiltinCall): Promise<RedirectResult> {
  return handleExecCommand(
    [...call.argv.args],
    call.context.session,
    call.executeFn,
    call.registry,
    call.stdin,
    call.sink ?? null,
    statBy(call.dispatch),
    call.namespace.sessionLinks(call.context.session),
    call.dispatch,
  )
}
