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
import { SyncModeNotImplementedError } from '../../../../machine/sync/errors.ts'
import { PipeInput, share, SharedInput } from '../../../../io/async_line_iterator.ts'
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
  SIGPIPE_STATUS,
} from '../../../../shell/constants.ts'
import {
  badDescriptorLine,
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
import { createFile, openedStat, openRead, writeDescription } from '../../create.ts'
import { programHead, ranFile } from '../../find_action_dispatch.ts'
import { statBy } from '../../../lookup/search.ts'
import type { NamespaceLinks, StatPath } from '../../../../view/types.ts'
import {
  answerClosed,
  recordStatus,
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
  if (fd > FD_STDERR) {
    const descriptor = session.descriptors.get(fd)
    return descriptor === undefined ? [CLOSED, false] : [descriptor.identity, descriptor.append]
  }
  if (fd === FD_STDIN) return [session.execStdinIdentity ?? TO_STDIN, false]
  if (fd === FD_STDERR) return [session.execStderr ?? TO_STDERR, session.execStderrAppend]
  return [session.execStdout ?? TO_STDOUT, session.execStdoutAppend]
}

/**
 * What a writing descriptor of a shell points at, named as a dup copies it
 * (`identity`): `&1` or `&2` for the terminal's own streams, a path, or
 * `CLOSED`. Mirrors Python's descriptor_name.
 */
export function descriptorName(session: SessionState, fd: number): string {
  return identity(session, fd)[0]
}

/**
 * Let go of each capture the shell holds open as a child once none of its
 * descriptors leads into it any more (`exec 2>/dev/null`): fd 0 too (`exec
 * 0>&1`), and the ones a running redirect shadows. Mirrors Python's
 * _settle_holds.
 */
function settleHolds(session: SessionState): void {
  if (session.holds.length === 0) return
  const named = new Set<string>(session.shadowed)
  for (const fd of new Set([FD_STDIN, FD_STDOUT, FD_STDERR, ...session.descriptors.keys()]))
    named.add(descriptorName(session, fd))
  for (const hold of session.holds) hold.settle(named)
}

/**
 * Whether every level on the way from `at` passes `channel` on as it is, so
 * no redirect between a child and its shell's terminal routes it. Mirrors
 * Python's _passed.
 */
function passed(at: JobConsole, channel: Channel): boolean {
  let left = new Set<Channel | OwnedStream>([channel])
  let level: JobConsole = at
  while (level instanceof JobOutput) {
    left = level.passes(left)
    level = level.target
  }
  return left.size === 1 && left.has(channel)
}

/**
 * Where a child a shell starts (a job, a process substitution) writes: the
 * shell's stdout and stderr as they stood then. A later `exec` moves the
 * shell's own streams, not the child's, which goes on writing the terminal
 * stream it was given (`cmd & exec 2>log` leaves the job's stderr on the
 * terminal), as a forked child keeps its descriptors. A channel a redirect
 * on the way routes (`JobRoute`) is left to it. Mirrors Python's ForkRoute.
 */
export class ForkRoute extends JobOutput {
  private readonly given = new Map<Channel, string>()

  constructor(
    target: JobConsole,
    private readonly session: SessionState,
  ) {
    super(target)
    for (const [fd, channel] of [
      [FD_STDOUT, Channel.STDOUT],
      [FD_STDERR, Channel.STDERR],
    ] as const)
      if (passed(target, channel)) this.given.set(channel, descriptorName(session, fd))
  }

  /**
   * The terminal stream the child was given on `channel` once the shell has
   * pointed its own elsewhere; null while it has not, once it has ended, or
   * when the child was given no terminal stream there. Between the shell's
   * lines no program routes its terminal, which is then where its jobs write
   * (`bash -c 'exec > >(cat); echo b'` draining once its last line ended).
   */
  private moved(channel: Channel): Inherited | null {
    const name = this.given.get(channel)
    const fd = channel === Channel.STDOUT ? FD_STDOUT : FD_STDERR
    if (
      name === undefined ||
      this.session.closed ||
      !this.session.lineOpen ||
      descriptorName(this.session, fd) === name
    )
      return null
    if (name === TO_STDOUT) return new Inherited(this.session.terminal, Channel.STDOUT)
    if (name === TO_STDERR) return new Inherited(this.session.terminal, Channel.STDERR)
    return null
  }

  /** Write what the child wrote on the stream it was given. */
  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    const stream = this.moved(channel)
    if (stream === null) await super.emit(channel, data)
    else await super.emitTo(stream, data)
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
    // Whoever handed this input over closes it, not this copy.
    session.borrowed = [...session.borrowed, source]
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

/** Point a writing stream at an identity. A stream on its own terminal
 * end is stored as null, the undiverted state every reader of
 * `execStdout`/`execStderr` already knows. `input` is the file's read
 * end, for an `OPEN_FOR_READING` identity. */
function bind(
  session: SessionState,
  fd: number,
  id: string,
  append: boolean,
  input: SharedInput | null = null,
  file: FileDescription | null = null,
  stream: Inherited | null = null,
): void {
  session.descriptors.set(fd, {
    identity: id,
    append,
    source: input,
    file: input instanceof FileInput ? input.description : file,
    stream,
  })
  if (fd > FD_STDERR) return
  if (fd === FD_STDIN) {
    session.execStdin = input
    session.execStdinIdentity = id === TO_STDIN ? null : id
    session.execStdinUnreadable =
      input === null && id !== TO_STDIN ? new UnreadableInput(id === CLOSED) : null
  } else if (fd === FD_STDERR) {
    session.execStderr = id === TO_STDERR ? null : id
    session.execStderrAppend = append
    session.execStderrInput = input
  } else {
    session.execStdout = id === TO_STDOUT ? null : id
    session.execStdoutAppend = append
    session.execStdoutInput = input
  }
}

/**
 * Deliver one stream's bytes where its binding points: to the terminal's
 * stdout, to the terminal's stderr, into a file, or nowhere. Returns the
 * bytes for each terminal stream and whether the write failed: a stream
 * bound to stdin (`exec 1>&0`) or to a file's read end (`exec 1<f`) cannot
 * be written, which is bash's `write error: Bad file descriptor`.
 */
async function route(
  dispatch: DispatchFn,
  session: SessionState,
  binding: string | null,
  data: ByteSource,
  own: string,
): Promise<[ByteSource | null, ByteSource | null, boolean]> {
  const target = binding ?? own
  const descriptor = session.descriptors.get(own === TO_STDOUT ? 1 : 2)
  if (descriptor?.file != null && descriptor.identity === target) {
    await writeDescription(dispatch, session, descriptor.file, data)
    return [null, null, false]
  }
  if (target.startsWith(OPEN_FOR_READ_WRITE)) {
    const source = own === TO_STDOUT ? session.execStdoutInput : session.execStderrInput
    if (source instanceof FileInput) {
      await writeDescription(dispatch, session, source.description, data)
      return [null, null, false]
    }
  }
  if (target === TO_STDOUT) return [data, null, false]
  if (target === TO_STDERR) return [null, data, false]
  if (target === TO_STDIN || target.startsWith(OPEN_FOR_READING)) {
    await discardStreams(data)
    return [null, null, true]
  }
  if (target === CLOSED) await discardStreams(data)
  else await append(dispatch, target, data)
  return [null, null, false]
}

/**
 * Send one write where an `exec` binding points its channel, for a redirect
 * level whose own descriptor the binding shadows: null while the channel is
 * unbound, else what is left for the level's stdout and stderr (`exec >&2`
 * crosses over, a file takes it all). Mirrors Python's route_rebound.
 */
export async function routeRebound(
  dispatch: DispatchFn,
  session: SessionState,
  channel: Channel,
  data: Uint8Array,
): Promise<[ByteSource | null, ByteSource | null, boolean] | null> {
  const stdout = channel === Channel.STDOUT
  const binding = stdout ? session.execStdout : session.execStderr
  if (binding === null) return null
  return route(dispatch, session, binding, data, stdout ? TO_STDOUT : TO_STDERR)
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
  const partial = session.execStderr
  Object.assign(session, saved)
  const [out, errBytes] = await route(dispatch, session, partial, err, TO_STDERR)
  return execFailure(await materialize(errBytes), await materialize(out))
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
    execStdoutAppend: session.execStdoutAppend,
    execStdoutInput: session.execStdoutInput,
    execStderr: session.execStderr,
    execStderrAppend: session.execStderrAppend,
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
    let stream = original?.stream ?? null
    if (
      stream === null &&
      fd > FD_STDERR &&
      (original?.file ?? null) === null &&
      (id === TO_STDOUT || id === TO_STDERR)
    )
      stream = new Inherited(session.terminal, id === TO_STDOUT ? Channel.STDOUT : Channel.STDERR)
    bind(session, fd, id, append, readEnd(session, target, stdin), original?.file ?? null, stream)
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
    return file?.source !== null || file.pipe ? null : file.scope.virtual
  }
  return sink instanceof Recorder ? sink.outputFile : null
}

/**
 * Send one statement's output where the shell's `exec` bindings point.
 * Called after each statement of a shell's own loop; with no `exec`
 * redirect in force (or no dispatcher) the output passes through. A
 * stream bound to a file is appended to it (the first write to each
 * target having truncated it at `exec` time), one bound to the other
 * terminal stream crosses over (`exec 2>&1` puts stderr on stdout), a
 * closed one is dropped, and one bound to stdin fails with bash's `write
 * error: Bad file descriptor`, which is reported on stderr through
 * stderr's own binding and makes the statement's status 1, which `$?`
 * shows. An unwritable stderr fails only a statement that sent its own
 * stdout there (`>&2`); a lost diagnostic leaves the status the command
 * earned. A closed pipe is SIGPIPE for the writer: a program or subshell ends
 * with 141, the shell's own write ends the shell. `command` is the statement's recorded
 * line; its first word names the writer in a write error. `written` is the
 * statement's output in order; what went to the terminal through a copy
 * keeps its place. Returns what is left for the terminal, in the order it
 * was written. Mirrors Python's divert_statement.
 */
export async function divertStatement(
  dispatch: DispatchFn | undefined,
  session: SessionState,
  written: readonly Written[],
  io: IOResult,
  statement: TSNodeLike,
  command: string,
): Promise<readonly Written[]> {
  if (dispatch === undefined || (session.execStdout === null && session.execStderr === null))
    return written
  const earned = io.exitCode
  const rest: Written[] = []
  let failed = false
  let unwritable = false
  // Adjacent chunks of one stream and one kind joined, in order.
  const grouped: Written[] = []
  for (const [channel, data, kept] of written) {
    const last = grouped[grouped.length - 1]
    if (last?.[0] === channel && last[2] === kept)
      grouped[grouped.length - 1] = [channel, asyncChain([last[1], data]), kept]
    else grouped.push([channel, data, kept])
  }
  for (const [index, [channel, data, kept]] of grouped.entries()) {
    if (kept) {
      rest.push([channel, data, true])
      continue
    }
    let refused: boolean
    try {
      refused = await routed(dispatch, session, channel, data, rest)
    } catch (err) {
      if (!(err instanceof PipeClosed)) throw err
      // SIGPIPE keeps what the writer already said on stderr.
      for (const [later, more, keptLater] of grouped.slice(index + 1)) {
        if (later !== Channel.STDERR) continue
        if (keptLater) rest.push([later, more, true])
        else await routed(dispatch, session, later, more, rest)
      }
      if (
        channel === Channel.STDOUT &&
        (await answerClosed(io, (said, more) => routed(dispatch, session, said, more, rest)))
      )
        break
      if (!writerForks(statement, session, io)) throw new ExitSignal(SIGPIPE_STATUS)
      io.exitCode = SIGPIPE_STATUS
      break
    }
    if (refused) {
      failed ||= channel === Channel.STDOUT
      unwritable ||= channel === Channel.STDERR
    }
  }
  if (failed) {
    io.exitCode = 1
    const line = writeErrorLine(command)
    await routed(dispatch, session, Channel.STDERR, line, rest)
  } else if (unwritable && io.exitCode === 0 && stdoutToStderr(statement)) {
    io.exitCode = 1
  }
  if (io.exitCode !== earned) recordStatus(session, io.exitCode)
  return rest
}

/** Route one run of output through its stream's binding, adding what
 * reaches the terminal to `rest`; true when the write failed. Mirrors
 * Python's _routed. */
async function routed(
  dispatch: DispatchFn,
  session: SessionState,
  channel: Channel,
  data: ByteSource,
  rest: Written[],
): Promise<boolean> {
  const stdout = channel === Channel.STDOUT
  const binding = stdout ? session.execStdout : session.execStderr
  const [out, err, failed] = await route(
    dispatch,
    session,
    binding,
    data,
    stdout ? TO_STDOUT : TO_STDERR,
  )
  if (out !== null) rest.push([Channel.STDOUT, out, false])
  if (err !== null) rest.push([Channel.STDERR, err, false])
  return failed
}

async function append(dispatch: DispatchFn, target: string, data: ByteSource): Promise<void> {
  if (target === CLOSED) return
  const scope = toScope(target)
  try {
    await dispatch('append', scope, [data])
  } catch (err) {
    if (err instanceof PipeClosed || isAborting(err) || err instanceof SyncModeNotImplementedError)
      throw err
    logger.debug?.(`exec write failed for ${target}: ${String(err)}`)
  }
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
