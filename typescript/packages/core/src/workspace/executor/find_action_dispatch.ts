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

import { EXEC_PLACEHOLDER } from '../../commands/builtin/constants.ts'
import { lineOutput } from '../../commands/builtin/general/interpreter.ts'
import {
  compilePrintf,
  renderPrintf,
  type PrintfStatFacts,
} from '../../commands/builtin/find_printf.ts'
import type { ExecAction, FindAction } from '../../commands/builtin/types.ts'
import { listedNames } from '../../commands/builtin/utils/files0.ts'
import { formatFindLs } from '../../commands/builtin/utils/formatting.ts'
import type { Identity } from '../../commands/builtin/utils/identity.ts'
import { linkView } from '../../commands/builtin/utils/links.ts'
import {
  currentCaller,
  getCurrentEvaluation,
  getCurrentSession,
  setProgramInvocation,
  withCaller,
} from '../../context/session_context.ts'
import { depthFirstOrder, modifiedTs } from '../../core/generic/find.ts'
import { printfKind, treeHas, treeHasTime } from '../../core/generic/find_eval.ts'
import { ELSE_PLACE, QUIT_PLACE } from '../../core/generic/types.ts'
import {
  ebusy,
  enoent,
  enotempty,
  isEbadf,
  isFsError,
  strerrorOf,
  isAborting,
} from '../../errors/fs.ts'
import { posixPhrase } from '../../errors/posix.ts'
import type { ProcessTable } from '../../execution/process/table.ts'
import { CHUNK_SIZE } from '../../io/constants.ts'
import { closeQuietly, drain, ensureStream, OutputStream, SharedStdin } from '../../io/stream.ts'
import {
  type ByteSource,
  IOResult,
  materialize,
  OutputState,
  type PathRecord,
  UnreadableInput,
} from '../../io/types.ts'
import { PolicyDenied } from '../../policy/errors.ts'
import type { FindExpr } from '../../rs/find.ts'
import type { OpenStream } from '../../rs/stream.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { encodeText } from '../../shell/bytes.ts'
import { Channel } from '../../shell/console/types.ts'
import type { JobConsole } from '../../shell/console/index.ts'
import { PipeConsole } from '../../shell/console/pipe.ts'
import { SIGPIPE_STATUS } from '../../shell/constants.ts'
import { shellJoin } from '../../shell/join.ts'
import { type FileStat, FileType, PathSpec } from '../../types.ts'
import { concat } from '../../stdlib/bytes.ts'
import { resolvePath } from '../../utils/path.ts'
import { quoteArg } from '../../utils/quote.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { blockCount, contentSize, linkCount } from '../../utils/stat_view.ts'
import type { NamespaceLinks, StatPath } from '../../view/types.ts'
import type { EvaluationContext } from '../evaluation.ts'
import type { ExecuteFn } from '../expand/types.ts'
import { type Files, readerOf } from '../files.ts'
import { brokenPipe } from './broken_pipe.ts'
import { EXEC_BYTES, STANDARD_WIDTH, UNUSED_BYTES } from './builtins/constants.ts'
import { environmentBytes } from './builtins/shared.ts'
import { forkCommand } from './fork.ts'
import { SHELL_ONLY_BUILTINS } from '../lookup/constants.ts'
import { lookupAll } from '../lookup/lookup.ts'
import { executable, onPath } from '../lookup/search.ts'
import { Consumer, OffPath } from '../lookup/types.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionState } from '../session/session.ts'
import { outsideOf } from './statement.ts'
import { envSnapshot } from '../session/state.ts'
import { zoneFromEnv } from '../../utils/timezone.ts'
import { getLogger } from '../../utils/log.ts'
import { mergeSignals } from '../../stdlib/asyncio.ts'
import type { Zone } from '../../stdlib/zoneinfo.ts'

const logger = getLogger('mirage.workspace.executor.find_action_dispatch')

/**
 * The argv one `-exec` run becomes, matches substituted: a per-match run
 * substitutes every `{}` inside every word (`x{}y` is `xd/a.txty`), a
 * batched run replaces its one bare `{}` with the matches, one word
 * each. The head is substituted like any other word, which is what lets
 * `-exec {} \;` run each match itself. `-execdir` hands its matches in
 * already spelled `./name`.
 */
export function execWords(action: ExecAction, paths: readonly string[]): string[] {
  const words: string[] = []
  for (const word of action.argv) {
    if (action.batch && word === EXEC_PLACEHOLDER) for (const item of paths) words.push(item)
    else if (!action.batch) words.push(word.replaceAll(EXEC_PLACEHOLDER, paths[0] ?? ''))
    else words.push(word)
  }
  return words
}

/**
 * The bytes one batched `-exec` command line holds, each word and its NUL,
 * the command's own words included: 128 KiB, or what the session's
 * environment leaves of exec's 2 MiB, as the reference's find fills it. A
 * null session counts no environment. Mirrors Python's `exec_width`.
 */
export function execWidth(session: SessionState | null): number {
  return Math.min(
    STANDARD_WIDTH,
    EXEC_BYTES - (session === null ? 0 : environmentBytes(session)) - UNUSED_BYTES,
  )
}

/** The bytes a batched run's own words take of its command line, each with its NUL. */
function commandBytes(action: ExecAction): number {
  let bytes = 0
  for (const word of action.argv) {
    if (word !== EXEC_PLACEHOLDER) bytes += encodeText(word).byteLength + 1
  }
  return bytes
}

/** What `execvp` comes to for a head word (`programHead`). Mirrors Python's `HeadAnswer`. */
export interface HeadAnswer {
  /**
   * The error it fails with (`No such file or directory`, `Permission
   * denied`); null when it runs.
   */
  readonly failure: string | null
  /**
   * The file in the workspace PATH found for the name, which runs by its
   * path; for a path that cannot run, the one it resolves to, which `exec`
   * names; null otherwise.
   */
  readonly file: string | null
  /** A shell function of the name stands in front of the program, which the run passes over. */
  readonly shadowed: boolean
}

/**
 * How a file PATH found is named to run it by its path: as found, or under
 * `./` for one an empty entry found in the working directory, whose name
 * alone would be searched again. Mirrors Python's `ran_file`.
 */
export function ranFile(path: string): string {
  return path.includes('/') ? path : `./${path}`
}

/**
 * What `execvp` comes to for a head word (`find -exec`, `exec`): whether it
 * finds the program, and whether a shell function shadows it. A head
 * carrying a slash is a file the loader runs, which no builtin, function or
 * CLI can claim, so it is statted where the line would read it: one the
 * loader does not run (no execute bit, a directory, a pipe) is `Permission
 * denied`, as on PATH. Any other head is searched on PATH, as `execvp`
 * searches it (`environ`: the PATH the environment exports; the shell's own
 * for its `exec`): a file in the workspace runs, one without an execute bit
 * is `Permission denied`, and a name PATH reaches none of Mirage's programs
 * for is missing. Where PATH leaves it to them, it is looked up by name
 * across the layers dispatch consults, in `session`'s shell. Outside a
 * workspace there is no stat and the loader answers for itself.
 */
export async function programHead(
  head: string,
  session: SessionState | null,
  registry: MountRegistry,
  cwd: string,
  statPath: StatPath | null,
  links: NamespaceLinks | null,
  environ = true,
): Promise<HeadAnswer> {
  const missing = 'No such file or directory'
  if (head.includes('/')) {
    const target = resolvePath(head, cwd)
    const row = statPath !== null ? await statPath(target) : null
    if (statPath !== null && row === null)
      return { failure: missing, file: target, shadowed: false }
    if (row !== null && !executable(row))
      return { failure: 'Permission denied', file: target, shadowed: false }
    return { failure: null, file: null, shadowed: false }
  }
  const sess = session
  // A shell function is not found either, nor a builtin that is the
  // shell's own: GNU execs the head through execvp, which sees programs
  // and nothing the shell defined, so `f(){ :; }; find d -exec f {} \;`
  // and `find d -exec cd {} \;` report `No such file or directory` per
  // match while `-exec echo` or `-exec sh -c` runs (SHELL_ONLY_BUILTINS
  // names the shell's own). Every layer is asked, not the winner: execvp
  // never sees the function `cat(){ ...; }` defines, so `-exec cat` still
  // finds the program, and the run bypasses the function the way
  // `command` does.
  if (sess === null) return { failure: null, file: null, shadowed: false }
  const layers = lookupAll(head, sess, registry)
  // A function is invisible to execvp, and `command` masks it for the run;
  // no alias rewrites a program line.
  const shadowed = layers.includes(Consumer.FUNCTION)
  const found =
    statPath !== null
      ? await onPath(head, sess, registry, statPath, links, { shell: false, environ })
      : null
  if (found !== null && found !== OffPath.MISSING) {
    return {
      failure: found.executable ? null : 'Permission denied',
      file: found.path,
      shadowed,
    }
  }
  if (found === OffPath.MISSING) return { failure: missing, file: null, shadowed }
  const program = layers.some(
    (layer) =>
      layer !== Consumer.FUNCTION && (layer !== Consumer.SESSION || !SHELL_ONLY_BUILTINS.has(head)),
  )
  return { failure: program ? null : missing, file: null, shadowed }
}

/**
 * Where `-execdir` runs for one row and what `{}` becomes: the directory
 * the row is printed under and `./` plus its last name, so `d/a.txt` runs
 * in `d` as `./a.txt` and a start point `.` in `.` as `./.`.
 */
export function execDir(path: string): [string, string] {
  const trimmed = rstripSlash(path) || '/'
  const at = trimmed.lastIndexOf('/')
  if (at < 0) return ['.', `./${trimmed}`]
  return [trimmed.slice(0, at) || '/', `./${trimmed.slice(at + 1)}`]
}

/** What `-ok` and `-okdir` ask on stderr before a run: the head word as
 * typed, `...`, and the row as find printed it, both unquoted and with no
 * newline, so `-okdir` names `d/a.txt` too. Mirrors Python's ok_prompt. */
export function okPrompt(action: ExecAction, path: string): Uint8Array {
  return encodeText(`< ${action.argv[0] ?? ''} ... ${path} > ? `)
}

/** Read one answer to an `-ok` question off find's own input, as GNU's
 * find reads it: a line from its buffered reader, which keeps what a read
 * brought past the line for the next question (`kept`) and gives none of
 * it back, so nothing after find reads it. A line starting `y` or `Y`
 * agrees; any other line, the end of the input or an input find cannot
 * read (`<&-`) declines. `stdin` is null for none. Mirrors Python's
 * ok_answer. */
export async function okAnswer(stdin: SharedStdin | null, kept: Uint8Array[]): Promise<boolean> {
  let held = concat(kept)
  while (!held.includes(0x0a) && stdin !== null) {
    let step: IteratorResult<Uint8Array>
    try {
      step = await stdin.next()
    } catch (err) {
      if (!isEbadf(err)) throw err
      logger.debug?.(`find -ok cannot read its input: ${String(err)}`)
      break
    }
    if (step.done === true) break
    held = concat([held, step.value])
  }
  const end = held.indexOf(0x0a)
  kept.splice(0, kept.length, ...(end < 0 ? [] : [held.subarray(end + 1)]))
  const line = end < 0 ? held : held.subarray(0, end)
  return line[0] === 0x79 || line[0] === 0x59
}

/**
 * Start one `-exec` invocation, its output passed on as the child writes it
 * (`lineOutput`). A command that cannot be found is GNU's `find: 'cmd': No
 * such file or directory` rather than the shell's `command not found`, and
 * counts as a failed run. That is decided by looking the head word up
 * before the line runs (GNU fails in `execvp`), never from the exit status:
 * a program that exists and exits 127 keeps its own stderr and is just a
 * failed run. The run's status, read once its stdout has ended, is the
 * action's truth value. Once find's reader has left, the run goes on until
 * a write of its own meets the closed pipe, as GNU's child does, and find
 * waits for it. `stdin` is find's own input, one cursor shared by every
 * child, or none at all for an `-ok` run, and `where` is `-execdir`'s
 * directory as printed, which the run enters first; null runs where find
 * does. Answers the run. One its write into the pipe its reader left
 * ended says so as any signal's end does; with SIGPIPE ignored the run says
 * its own failure, and one that exits 141 on its own has failed, as any
 * other status says. Mirrors Python's _run_exec.
 */
async function runExec(
  executeFn: ExecuteFn,
  session: SessionState | null,
  registry: MountRegistry,
  cwd: string,
  statPath: StatPath | null,
  links: NamespaceLinks | null,
  action: ExecAction,
  paths: readonly string[],
  stdin: ByteSource | null,
  where: string | null,
  signal: AbortSignal | undefined,
  // Whether the line runs under a UTF-8 locale.
  utf8 = false,
  // Where find's statement writes, which the run's stderr goes to in order.
  sink?: JobConsole,
  // The workspace's processes, which the run joins as a child of find's;
  // null runs the line as find's own.
  processes: ProcessTable | null = null,
  // find's reader has left, so the run writes into a pipe nobody reads: it
  // runs to its end at once, and a write ends it as SIGPIPE would, or fails
  // as its program says with SIGPIPE ignored.
  closed = false,
): Promise<IOResult> {
  // GNU substitutes the matches into the words and only then hands them
  // to execvp, so the head looked up is the substituted one: `-exec {}
  // \;` runs each match itself.
  const words = execWords(action, paths)
  const head = words[0] ?? action.argv[0] ?? ''
  const here = where === null ? cwd : resolvePath(where, cwd)
  const answer = await programHead(head, session, registry, here, statPath, links)
  if (answer.failure !== null) {
    const failure = new IOResult({
      exitCode: 1,
      stderr: encodeText(`find: ${quoteArg(head, utf8)}: ${answer.failure}\n`),
    })
    return failure
  }
  // The file PATH found runs by its path, as execvp runs it.
  const ran = answer.file === null ? words : [ranFile(answer.file), ...words.slice(1)]
  // A function or alias of the head's name is invisible to execvp, so the
  // line runs the program past it, as `command` does. The run is marked a
  // program run for the session, so a builtin that doubles as a program
  // answers as the program (`printf -v` is a format).
  const joined = (answer.shadowed ? 'command ' : '') + shellJoin(ran)
  const line = where === null ? joined : `cd -- ${shellJoin([where])} && ${joined}`
  // The run is a process find forks, a child of find's own (`forkCommand`),
  // and one a signal ends is GNU's `find: 'cmd' terminated by signal N`, a
  // failed run too. Without the workspace's processes there is none to fork
  // from, and find runs the line as its own.
  const context = getCurrentEvaluation()
  const forks =
    processes !== null && session !== null && context !== null && context.session === session
  if (!forks) {
    const process = currentCaller().process
    if (process != null) process.oneCommand = false
  }
  const runIn = async (relay: JobConsole, stop?: AbortSignal): Promise<IOResult> => {
    const merged = mergeSignals(signal, stop)
    if (!forks) {
      const run = (): Promise<IOResult> =>
        executeFn(`( ${line} )`, {
          sessionId: session?.sessionId ?? '',
          stdin,
          sink: relay,
          ...(merged !== undefined ? { signal: merged } : {}),
        })
      return session === null ? run() : setProgramInvocation(session, run)
    }
    const held: IOResult[] = []
    const command = async (evaluation: EvaluationContext, ended: AbortSignal): Promise<number> => {
      const child = evaluation.session
      const ran = await setProgramInvocation(child, () =>
        executeFn(`( ${line} )`, {
          sessionId: child.sessionId,
          context: evaluation,
          session: child,
          stdin,
          sink: relay,
          signal: ended,
        }),
      )
      held.push(ran)
      return ran.exitCode
    }
    let code: number
    let signaled: number | null
    try {
      ;[code, signaled] = await forkCommand(context, processes, line, command, true, merged ?? null)
    } catch (error) {
      if ((error as { code?: unknown }).code !== 'EAGAIN') throw error
      return new IOResult({ exitCode: 1, stderr: encodeText(CANNOT_FORK) })
    }
    const ran = held[0] ?? new IOResult()
    ran.exitCode = code
    if (signaled !== null) {
      ran.stderr = concat([
        await materialize(ran.stderr),
        encodeText(`find: ${quoteArg(head, utf8)} terminated by signal ${String(signaled)}\n`),
      ])
    }
    return ran
  }
  const outside = session === null ? null : outsideOf(session, sink ?? null)
  if (closed) {
    const pipe = new PipeConsole(undefined, null, undefined, false, outside)
    pipe.closeReader()
    const ran = await runIn(pipe)
    const said = concat([await pipe.snapshot(Channel.STDERR), await materialize(ran.stderr)])
    ran.stderr = said.byteLength > 0 ? said : null
    ran.stdout = null
    return ran
  }
  const [stdout, io] = lineOutput(runIn, 0, sink, null, false, outside)
  io.stdout = stdout
  return io
}

/** Where a row's chain takes up once the `-delete` at `place` has failed:
 * past the ELSE_PLACE that names it, or the chain's end when the row
 * reaches nothing more. */
function pastFailure(chain: readonly [number, FindAction | null][], place: number): number {
  for (let at = 0; at + 1 < chain.length; at += 1) {
    if (chain[at]?.[0] === ELSE_PLACE && chain[at + 1]?.[0] === place) return at + 2
  }
  return chain.length
}

/** Remove a matched entry through the dispatcher, which owns admission,
 * backend support, cache invalidation and namespace cleanup. */
async function deleteRow(
  ps: PathSpec,
  vfs: Files | null,
  dispatch: DispatchFn | null,
  errors: Uint8Array[],
  statPath: StatPath | null,
  registry: MountRegistry,
): Promise<boolean> {
  const path = ps.rawPath
  if (dispatch === null) {
    errors.push(encodeText('find: -delete requires an operation dispatcher\n'))
    return false
  }
  try {
    checkUnpinned(ps, registry)
    const link = (linkView(vfs ?? undefined)?.statAt(ps.virtual) ?? null) !== null
    const st = link || statPath === null ? null : await statPath(ps)
    if (!link && statPath !== null && st === null) throw enoent(ps)
    const op = st !== null && st.type === FileType.DIRECTORY ? 'rmdir' : 'unlink'
    await dispatch(op, ps)
    return true
  } catch (err) {
    if (isAborting(err)) throw err
    const why = err instanceof PolicyDenied ? err.message : strerrorOf(err)
    errors.push(encodeText(`find: cannot delete '${path}': ${why}\n`))
    return false
  }
}

/**
 * Render one accepted row in `find -ls`'s own layout.
 *
 * The row's facts come from the two entry points the command boundary has: a
 * symlink is namespace state no backend can see, so the link view
 * answers for one (lstat, as GNU's `-ls` reports the link itself), and
 * every other row is statted through the op dispatcher, which answers
 * for a mount point and a namespace-only ancestor as well as a backend
 * entry. A row that cannot be statted (an earlier `-delete` removed
 * it, or the backend refuses it) is GNU's `find: 'path': <reason>`;
 * null with a line appended is the caller's signal to end the row's
 * chain.
 */
async function rowStat(
  ps: PathSpec,
  vfs: Files | null,
  statPath: StatPath | null,
  errors: Uint8Array[],
  utf8 = false,
): Promise<FileStat | null> {
  const shown = ps.rawPath
  if (statPath === null) {
    errors.push(encodeText(`find: ${quoteArg(shown, utf8)}: no stat function\n`))
    return null
  }
  const link = linkView(vfs ?? undefined)?.statAt(ps.virtual) ?? null
  let st: FileStat | null
  try {
    st = link ?? (await statPath(ps))
  } catch (err) {
    if (isAborting(err)) throw err
    // GNU words it with the errno text; a policy refusal carries its
    // reason there (`frozen`, not the `Permission denied` its EACCES
    // code would spell).
    const why = err instanceof PolicyDenied ? err.message : strerrorOf(err)
    errors.push(encodeText(`find: ${quoteArg(shown, utf8)}: ${why}\n`))
    return null
  }
  if (st === null) {
    errors.push(encodeText(`find: ${quoteArg(shown, utf8)}: ${posixPhrase('ENOENT')}\n`))
    return null
  }
  return st
}

/** Render one accepted row in `find -ls`'s own layout. */
function lsRow(ps: PathSpec, st: FileStat, identity: Identity | null, zone: Zone): Uint8Array {
  const path = ps.rawPath
  return encodeText(`${formatFindLs(st.with({ name: path }), identity, zone)}\n`)
}

/**
 * Render one accepted row through a `-printf` format, from the stat find
 * holds for it (`st`, null when the format names no stat directive) and
 * the start point's spelling (`base`), which %P and %d measure from. A
 * symlink row is the link itself, and %Y reads what it points at through
 * the workspace, so a link into another mount classifies and a dangling
 * one reads N.
 */
async function printfRow(
  formatter: OpenStream,
  ps: PathSpec,
  base: string,
  st: FileStat | null,
  vfs: Files | null,
  identity: Identity | null,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const links = linkView(vfs ?? undefined) ?? null
  const link = st !== null && links !== null && links.statAt(ps.virtual) !== null
  const target = link ? await links.targetStat(ps.virtual) : null
  const facts: PrintfStatFacts | null =
    st === null
      ? null
      : {
          size: contentSize(st),
          links: linkCount(st),
          blocks: blockCount(st) ?? 0,
          kind: link ? 'l' : printfKind(st),
          mtimeEpoch: modifiedTs(st.modified) ?? 0,
          mode: st.mode,
          targetKind: !link ? null : target === null ? 'N' : printfKind(target),
          uid: st.uid,
          gid: st.gid,
        }
  return renderPrintf(formatter, ps.rawPath, base, facts, identity, signal)
}

/** Whether an action reads the row's stat: `-ls`, and a `-printf` whose
 * format names a stat directive (%s %y %m %T ...). */
function readsStat(action: FindAction): boolean {
  return action.kind === 'ls' || (action.kind === 'printf' && action.stat)
}

/** Refuse a row the mount table pins, as the kernel refuses its rmdir: a
 * mount point is busy, and a directory holding one is never empty, even
 * once `-delete` has removed everything else under it (coreutils' find
 * over a tmpfs). Ancestors use the raw mount table like isMountRoot: an
 * ungranted mount still pins its ancestors in the namespace. */
function checkUnpinned(path: PathSpec, registry: MountRegistry): void {
  const virtual = path.virtual
  if (registry.isMountRoot(virtual)) throw ebusy(path)
  if (registry.descendantMounts(virtual).length > 0) throw enotempty(path)
}

/**
 * Whether the expression's tests made find stat every row it kept. GNU
 * reads `-name`, `-path` and `-type` off the directory entry and stats
 * only for a test that needs the inode: a size or time window, `-newer`
 * and `-empty`.
 */
function testsStat(expr: FindExpr): boolean {
  return (
    expr.minSize !== null ||
    expr.maxSize !== null ||
    expr.mtimeMin !== null ||
    expr.mtimeMax !== null ||
    treeHasTime(expr.tree) ||
    treeHas(expr.tree, ['size', 'perm', 'count', 'owner', 'nouser', 'lname', 'xtype']) ||
    expr.usesEmpty ||
    expr.newer.length > 0
  )
}

/** Whether the actions differ from the implicit print: one explicit
 * `-print` is exactly what the backend already rendered, two of them
 * print every row twice, as GNU does. */
function hasActions(expr: FindExpr): boolean {
  return (
    expr.actions.length > 1 ||
    expr.actions.some((a) => a.kind !== 'print' || (a.file !== undefined && a.file !== null))
  )
}

// The files -fprint names that are find's own streams, not files.
const CANNOT_FORK = 'find: cannot fork: Resource temporarily unavailable\n'
const CANNOT_FIT = 'find: cannot fit single argument within argument list size limit\n'
const STDOUT = '/dev/stdout'
const STDERR = '/dev/stderr'
const NULL = '/dev/null'
const STREAMS: readonly string[] = [STDOUT, STDERR, NULL]

function fileSpec(file: string, cwd: string): PathSpec {
  return PathSpec.fromStrPath(file, undefined, cwd)
}

/**
 * Create every file `-fprint`, `-fprint0` and `-fprintf` name, empty,
 * before the walk, as the reference opens them while it parses: a file no row
 * reaches still exists, and one that cannot be created ends find before
 * it walks. Returns the reference's line for the first file that cannot be created,
 * null when every one was.
 */
export async function openFindFiles(
  expr: FindExpr,
  cwd: string,
  dispatch: DispatchFn | null,
): Promise<Uint8Array | null> {
  if (dispatch === null) return null
  for (const file of expr.files ?? []) {
    if (STREAMS.includes(resolvePath(file, cwd))) continue
    try {
      await dispatch('write', fileSpec(file, cwd), [new Uint8Array()])
    } catch (err) {
      if (isAborting(err)) throw err
      return encodeText(`find: ${quoteArg(file, expr.utf8)}: ${strerrorOf(err)}\n`)
    }
  }
  return null
}

// The words before find's start points that are not start points.
const LINK_OPTIONS: readonly string[] = ['-P', '-H', '-L']
// Start point names find's grammar would read as the expression.
const GRAMMAR: readonly string[] = ['!', '(', ')']

function findWarnings(expr: FindExpr): string {
  return expr.warnings.map((line) => `${line}\n`).join('')
}

/**
 * `find -files0-from LIST`: find over the start points a list of
 * NUL-terminated names holds, `-` reading the list from stdin. The names
 * become the line's start points, run as the line again, so each one
 * routes to its mount as a typed operand does. A start point typed beside
 * the list is refused, an empty name is refused by its place in the list
 * while the others run, and an empty list walks nothing. A name the
 * grammar would read as a test (`-x`, `!`) is handed on as `./-x`, which
 * is the same file.
 */
export async function runListedFind(
  expr: FindExpr,
  words: readonly string[],
  cwd: string,
  dispatch: DispatchFn | null,
  executeFn: ExecuteFn | null,
  sessionId: string,
  stdin: ByteSource | null,
  sink?: JobConsole,
): Promise<IOResult> {
  // A nested find reports its own expression warnings. Only a list
  // that ends here needs to report them itself.
  const source = expr.files0From ?? '-'
  const typed = words.slice(0, expr.start).filter((w) => !LINK_OPTIONS.includes(w))
  if (typed.length > 0) {
    return new IOResult({
      exitCode: 1,
      stderr: encodeText(
        findWarnings(expr) +
          `find: extra operand ${quoteArg(typed[0] ?? '', expr.utf8)}\n` +
          'find: file operands cannot be combined with -files0-from\n',
      ),
    })
  }
  async function* stream(): AsyncGenerator<Uint8Array> {
    let data: ByteSource
    if (source === '') throw enoent(fileSpec(source, cwd))
    if (source === '-') data = stdin ?? new Uint8Array()
    else if (dispatch === null) throw enoent(fileSpec(source, cwd))
    else {
      const [read] = await dispatch('read', fileSpec(source, cwd), [], { stream: true })
      data = read as ByteSource
    }
    for await (const chunk of ensureStream(data)) yield chunk
  }
  let names: string[]
  try {
    names = await listedNames(fileSpec(source, cwd), stream)
  } catch (err) {
    if (isAborting(err)) throw err
    return new IOResult({
      exitCode: 1,
      stderr: encodeText(
        findWarnings(expr) +
          `find: cannot open ${quoteArg(source, expr.utf8)} for reading: ${strerrorOf(err)}\n`,
      ),
    })
  }
  const label = source === '-' ? '(standard input)' : source
  const refused = names
    .map((name, at) =>
      name === ''
        ? `find: ${quoteArg(label, expr.utf8)}:${String(at + 1)}: invalid zero-length file name\n`
        : '',
    )
    .join('')
  const starts = names
    .filter((name) => name !== '')
    .map((name) => (name.startsWith('-') || GRAMMAR.includes(name) ? `./${name}` : name))
  if (starts.length === 0 || executeFn === null) {
    const opened = await openFindFiles(expr, cwd, dispatch)
    return new IOResult({
      exitCode: refused !== '' || opened !== null ? 1 : 0,
      stderr: opened ?? encodeText(findWarnings(expr) + refused),
    })
  }
  const dropped = new Set((expr.files0At ?? []).flatMap((at) => [at, at + 1]))
  const rest = words.slice(expr.start).filter((_, at) => !dropped.has(at))
  const line = shellJoin(['find', ...words.slice(0, expr.start), ...starts, ...rest])
  const given = source === '-' ? null : stdin
  const execute = executeFn
  const status = refused !== '' ? 1 : 0
  let said = refused
  if (said !== '' && sink !== undefined) {
    await sink.emit(Channel.STDERR, encodeText(said))
    said = ''
  }
  // The line is find itself: one that runs commands goes on past a reader
  // that left, as the walk's own output decides (`applyFindActions`).
  const { session } = currentCaller()
  const [stdout, io] = lineOutput(
    (relay, signal) => execute(line, { sessionId, stdin: given, sink: relay, signal }),
    status,
    sink,
    null,
    !expr.actions.some((a) => a.kind === 'exec'),
    session === null ? null : outsideOf(session, sink ?? null),
  )
  io.stdout = stdout
  if (said !== '') io.stderr = encodeText(said)
  return io
}

/**
 * Write what `-fprint`, `-fprint0`, `-fprintf` and `-fls` collected, each
 * file once; `moved` says an `-exec` child ran, which may have moved or
 * removed a file, and `utf8` that the line runs under a UTF-8 locale.
 * Returns find's line for each file it could not write, empty when every one
 * was written. Mirrors Python's `_write_files`.
 */
async function writeFiles(
  sinks: Map<string, Uint8Array[]>,
  cwd: string,
  dispatch: DispatchFn | null,
  moved: boolean,
  utf8 = false,
): Promise<Uint8Array> {
  const failed: Uint8Array[] = []
  for (const [file, rows] of sinks) {
    if (STREAMS.includes(resolvePath(file, cwd)) || dispatch === null) continue
    const spec = fileSpec(file, cwd)
    if (moved) {
      // The reference writes to the file it opened, wherever a child moves
      // it; a workspace has no open file to follow, so a file a child moved
      // or removed is not made again.
      try {
        await dispatch('stat', spec)
      } catch (err) {
        if (!isFsError(err)) throw err
        logger.debug?.(`find: ${file} is gone, rows dropped: ${String(err)}`)
        continue
      }
    }
    try {
      await dispatch('write', spec, [concat(rows)])
    } catch (err) {
      if (isAborting(err)) throw err
      failed.push(encodeText(`find: ${quoteArg(file, utf8)}: ${strerrorOf(err)}\n`))
    }
  }
  return concat(failed)
}

/** End find on a line its actions cannot run under, with exit 1 over a
 * selection's 0 and no rows. Mirrors Python's `_refuse`. */
function refuse(io: IOResult, line: Uint8Array): void {
  io.addStderr(line)
  if (io.exitCode === 0) io.exitCode = 1
}

/**
 * Apply find's actions (-exec / -delete / -print0 / -ls / -printf) to its
 * rows.
 *
 * Per-VFS find handlers only emit matched paths. This dispatcher
 * layer re-reads the actions off the expression and applies them per
 * match, in the order they were written, the way GNU's implicit `-a`
 * chain runs: each per-match `-exec` runs in turn and the first that
 * fails ends the chain for that match, so a later `-print` (or `-ls`,
 * `-print0`, `-printf`, `-delete`) sees only the matches every earlier
 * `-exec` accepted (`-exec grep -q x {} ";" -print`), and `-exec echo {}
 * ";" -print -exec echo again {} ";"` alternates the three per match. A
 * batched `-exec ... {} +` collects the match at its position and runs its
 * batch once the command line is full, an `-execdir` batch also once a row
 * from another directory comes, ahead of that row's actions, and what is
 * left after the walk; a match too long for an empty batch ends find there
 * with exit 1, the batches still pending unrun (a command whose own words
 * fill the line is refused as the line is parsed, before any walk); an
 * `-ok` or `-okdir` asks on stderr before each run (`okPrompt`), reads the
 * answer off find's own input (`okAnswer`) and runs only on a yes, with no
 * standard input of its own, a no being false as a failing run is; a failing
 * batch is find's exit 1, as is a row it could not delete, list or stat for
 * a `-printf`, and either ends that row's chain; a failing per-match run is
 * not, and neither is a command that cannot be found, which GNU reports per
 * match and carries on from with exit 0. An action other than `-print`
 * suppresses the implicit print. `-delete` runs at its position, so a later `-exec`
 * sees the row gone, and a row it cannot delete gets GNU's line and find's
 * exit 1: the `-delete` is false, so the row goes on to what its evaluation
 * reached past that failure (after the ELSE_PLACE that names the `-delete`),
 * the next `-o` term's actions, or ends there; a second `-delete` of a row
 * the first removed fails so. It also turns on `-depth`, which orders every
 * directory after its contents, the only order a tree can be removed in;
 * `-depth` alone reorders the implicit print the same way, and both
 * order one start point's walk at a time: GNU walks each start point to
 * completion before the next, so `find b a -depth` prints `b/x b a/y a`
 * and `find d d/sub -depth` finishes `d` before it begins `d/sub` again,
 * which is why each row names the start point it was found under;
 * `-printf`'s %P and %d measure a row from that start point.
 *
 * The actions run as the rows are read. A child's output passes on as the
 * child writes it. A reader that stops early stops a find that runs no
 * command there, so no later action runs, as `cat a b | head -n1` never
 * opens `b`; one that runs commands goes on as GNU's does: each later child
 * that writes dies of SIGPIPE, which find reports, and find's own next flush
 * ends it. What the actions say goes on stderr as they say it, before the
 * output that follows it, a child's after its own output; what `-fprint`
 * and its kind collected is written once, when the stream ends.
 *
 * Returns the rows to print: the selection's own when no action rewrites
 * them, else a stream the actions run in as it is read. `io` takes the
 * expression's warnings first, then what the actions say, and the status
 * they impose (1 over a selection's 0) as the stream ends
 * (`IOResult.output`).
 */
export async function applyFindActions(
  stdout: ByteSource | null,
  // The selection's result, whose `records` are the matches before rendering;
  // a selection that streams settles them as its rows drain, so they are read
  // after.
  io: IOResult,
  expr: FindExpr,
  registry: MountRegistry,
  cwd: string,
  options: {
    // Runs an `-exec` line in the session; absent outside a workspace,
    // where `-exec` is refused.
    executeFn?: ExecuteFn
    // The session find runs in: its `-exec` lines run there, and the head
    // each one names is looked up in it.
    session?: SessionState
    // The invocation's abort, checked between matches so a cancelled
    // `-delete` or `-exec` stops at the next row instead of the last one.
    signal?: AbortSignal
    // The name plane's facts, threaded into the -ls sub-dispatch so a
    // namespace-only row (a mount point, a symlink) renders the way
    // `ls -l` renders it.
    vfs?: Files | null
    // Dispatcher stat, threaded with it and used to find a
    // slash-carrying `-exec` head.
    statPath?: StatPath | null
    // The op dispatcher a `-delete` unlinks a symlink row through, since
    // the row is namespace state no mount's `rm` can reach.
    dispatch?: DispatchFn | null
    // Who the session is, for the owner and group columns of `-ls`.
    identity?: Identity | null
    // find's own input, which its `-exec` children share as one cursor, as
    // GNU's do (a pipe feeds one reader, and a child that never reads leaves
    // it for the next), and which `-ok` reads its answers from.
    stdin?: ByteSource | null
    /** The start operands, whose rows GNU statted when it opened the
     * walk; empty means the working directory. */
    readonly starts?: readonly PathSpec[]
    // Where find's statement writes, which each run's stderr goes to in order.
    sink?: JobConsole
    // The workspace's processes, which each `-exec` run joins as a child of
    // find's.
    processes?: ProcessTable | null
  } = {},
): Promise<ByteSource | null> {
  const warned = encodeText(findWarnings(expr))
  const reorders = expr.depthFirst
  if (stdout === null || !(hasActions(expr) || reorders)) {
    if (warned.byteLength > 0) io.stderr = concat([warned, await materialize(io.stderr)])
    return stdout
  }
  // Only the rows act; the lines the selection rendered are not kept.
  await drain(stdout)
  const said = concat([warned, await materialize(io.stderr)])
  io.stderr = said.byteLength > 0 ? said : null
  const executeFn = options.executeFn
  const hasExec = expr.actions.some((a) => a.kind === 'exec')
  // The walk ended before any -exec runs, so what it said goes out first,
  // ahead of the runs that now write to the sink as they go.
  if (options.sink !== undefined && hasExec && said.byteLength > 0) {
    await options.sink.emit(Channel.STDERR, said)
    io.stderr = null
  }
  if (hasExec && executeFn === undefined) {
    refuse(io, encodeText('find: -exec: no shell to run the command\n'))
    return null
  }
  const records = io.records
  if (records === null) {
    refuse(io, encodeText('find: actions require structured matches\n'))
    return null
  }
  // The rows are the actions' alone from here, each let go once it acted.
  io.records = null
  const session = options.session ?? getCurrentSession()
  const zone = zoneFromEnv(session !== null ? envSnapshot(session) : undefined)
  const vfs = options.vfs ?? null
  const statPath = options.statPath ?? null
  const links = vfs !== null ? readerOf(vfs) : null
  const dispatch = options.dispatch ?? null
  const identity = options.identity ?? null
  const starts = options.starts ?? []
  const signal = options.signal
  const once =
    options.stdin === undefined || options.stdin === null ? null : new SharedStdin(options.stdin)
  const kept: Uint8Array[] = []
  // The rows arrive in operand order, each naming the start point it was
  // found under, whose spelling it carries.
  const matches: (PathRecord | undefined)[] = reorders
    ? records.sort((a, b) => a.run - b.run || depthFirstOrder(a.path.rawPath, b.path.rawPath))
    : records
  // An expression with no action of its own prints, which is the one
  // implicit action -depth reorders.
  const actions: FindAction[] =
    expr.actions.length > 0 ? expr.actions.slice(0, expr.reached) : [{ kind: 'print' }]
  const caller = currentCaller()
  const batches = new Map<number, [string | null, string[], number]>()
  // A batched -exec runs once its words fill one command line, as the
  // reference's do; one whose own words do not fit was refused as the line
  // was parsed.
  const width = execWidth(session)
  const inDirs = new Set(
    [...actions.entries()]
      .filter(([, action]) => action.kind === 'exec' && action.batch && action.inDir === true)
      .map(([position]) => position),
  )
  const sinks = new Map<string, Uint8Array[]>((expr.files ?? []).map((file) => [file, []]))
  const held: [Channel, Uint8Array[]][] = []
  const errors: Uint8Array[] = []
  const stats = actions.some(readsStat)
  const statted = testsStat(expr)
  const startVirtuals = new Set(starts.length > 0 ? starts.map((s) => s.virtual) : [cwd])
  const formatters = new Map<number, OpenStream>()
  for (const [position, action] of actions.entries()) {
    if (action.kind === 'printf') formatters.set(position, compilePrintf(action.parts))
  }
  const state = new OutputState()
  io.output = state
  let size = 0
  let failed = false
  let walked = false
  // Once the reader leaves, a find that runs commands goes on as GNU's does
  // (`output`): each later run writes into the closed pipe, and find's own
  // next flush ends it (`died`), before a run, as its output fills or at its
  // end, as GNU's buffered stdout does. So does a first flush nobody reads any
  // more (`refused`).
  let left = false
  let died = false
  let refused = false
  let closing: Promise<void> | undefined
  const route = (file: string | null | undefined): Channel | Uint8Array[] => {
    if (file === null || file === undefined) return Channel.STDOUT
    const where = resolvePath(file, cwd)
    if (where === STDOUT) return Channel.STDOUT
    if (where === STDERR) return Channel.STDERR
    const rows = sinks.get(file) ?? []
    sinks.set(file, rows)
    return rows
  }
  const put = (target: Channel | Uint8Array[], data: Uint8Array): void => {
    if (Array.isArray(target)) {
      target.push(data)
      return
    }
    if (data.byteLength === 0) return
    if (target === Channel.STDOUT) size += data.byteLength
    const last = held.at(-1)
    if (last?.[0] === target) last[1].push(data)
    else held.push([target, [data]])
  }
  const heard = (): void => {
    for (const line of errors.splice(0)) put(Channel.STDERR, line)
  }
  async function* flushed(): AsyncGenerator<Uint8Array> {
    size = 0
    // An entry leaves `held` only once delivered, so the stderr queued behind
    // a write find dies of still reaches it (`finalize`), as GNU's flushes its
    // -fprintf files first.
    for (let entry = held.shift(); entry !== undefined; entry = held.shift()) {
      const [channel, parts] = entry
      if (channel !== Channel.STDERR) {
        refused = caller.enclosing?.unread(Channel.STDOUT) === true
        yield concat(parts)
        refused = false
      } else if (options.sink !== undefined && hasExec)
        await options.sink.emit(Channel.STDERR, concat(parts))
      else io.addStderr(concat(parts))
    }
  }
  async function* ran(run: IOResult): AsyncGenerator<Uint8Array> {
    try {
      if (run.stdout !== null) {
        for await (const chunk of ensureStream(run.stdout)) {
          yield chunk
          if (left) break
        }
      }
    } finally {
      await closeQuietly(run.stdout)
      put(Channel.STDERR, await materialize(run.stderr))
    }
  }
  async function* batch(position: number): AsyncGenerator<Uint8Array> {
    const pending = batches.get(position)
    const action = actions[position]
    if (pending === undefined || action?.kind !== 'exec' || executeFn === undefined) return
    batches.delete(position)
    signal?.throwIfAborted()
    const [where, paths] = pending
    // What find printed goes out before the run starts, as GNU's flushes its
    // output before a fork.
    yield* flushed()
    const run = await runExec(
      executeFn,
      session,
      registry,
      cwd,
      statPath,
      links,
      action,
      paths,
      once,
      where,
      signal,
      expr.utf8,
      options.sink,
      options.processes ?? null,
      left,
    )
    try {
      yield* ran(run)
    } finally {
      // A batch the reader cut short died of SIGPIPE, which fails find as
      // any failing batch does.
      failed ||= run.exitCode !== 0
    }
  }
  async function* walk(): AsyncGenerator<Uint8Array> {
    walked = true
    let stopped = false
    for (let row = 0; row < matches.length; row++) {
      const record = matches[row]
      if (record === undefined) continue
      matches[row] = undefined
      const { path: match, actions: places } = record
      // %P and %d measure from the start point's spelling; with no operand,
      // the working directory find walked, which prints as `.`.
      const start = starts[record.run]
      const base = start === undefined ? '.' : start.rawPath
      signal?.throwIfAborted()
      const path = match.rawPath
      if (inDirs.size > 0 && batches.size > 0) {
        // The reference runs a directory's -execdir batch as its walk leaves
        // the directory, ahead of the next row's actions.
        const [here] = execDir(path)
        const [few, many] =
          inDirs.size < batches.size ? [[...inDirs], batches] : [[...batches.keys()], inDirs]
        const pending = few.filter((position) => many.has(position))
        for (const position of pending.sort((a, b) => a - b)) {
          if (batches.get(position)?.[0] !== here) yield* batch(position)
        }
      }
      // A row runs the actions its evaluation reached; one that names none
      // (the implicit print, a row from outside a walk) runs them all. A
      // place below zero is no action: QUIT_PLACE and ELSE_PLACE mark where
      // the row quits or ends.
      const chain: [number, FindAction | null][] =
        places === undefined
          ? [...actions.entries()]
          : places.flatMap((place): [number, FindAction | null][] => {
              if (place < 0) return [[place, null]]
              const action = actions[place]
              return action === undefined ? [] : [[place, action]]
            })
      let at = 0
      // A -quit after a command run for the row or a -delete is reached only
      // once each has succeeded, which ends the rows here.
      let quits = false
      let whole = true
      // The stat -ls and -printf render is the one find already holds,
      // taken before any action of the chain can remove the row; a row it
      // never statted is looked up by the first action that reads it, and
      // held from there, as GNU stats a row once.
      let known =
        stats && (statted || startVirtuals.has(match.virtual))
          ? await rowStat(match, vfs, statPath, [], expr.utf8)
          : null
      for (let step = chain[at]; step !== undefined; step = chain[at]) {
        const [position, action] = step
        at += 1
        if (action === null) {
          if (position === QUIT_PLACE) {
            quits = true
            continue
          }
          // What follows is for a -delete that failed.
          break
        }
        const formatter = formatters.get(position)
        if (action.kind === 'exec') {
          const [where, arg] = action.inDir === true ? execDir(path) : [null, path]
          if (action.batch) {
            // -execdir batches the rows of one directory that arrive
            // together, as the reference's runs end where its walk leaves a
            // directory, and a batch runs once its command line is full.
            const word = encodeText(arg).byteLength + 1
            const pending = batches.get(position)
            if (pending === undefined) {
              if (commandBytes(action) + word > width) {
                // A match too long for an empty batch ends find there, the
                // batches still pending unrun.
                put(Channel.STDERR, encodeText(CANNOT_FIT))
                failed = true
                stopped = true
                whole = false
                break
              }
            } else if (pending[0] === where && pending[2] + word <= width) {
              pending[1].push(arg)
              pending[2] += word
              continue
            } else {
              // A full batch runs, and the match starts the next one even past
              // the line, as the reference's does.
              yield* batch(position)
            }
            batches.set(position, [where, [arg], commandBytes(action) + word])
            continue
          }
          if (executeFn === undefined) {
            whole = false
            break
          }
          if (action.ask === true) put(Channel.STDERR, okPrompt(action, path))
          // What find printed goes out before the run starts, as GNU's flushes
          // its output before a fork.
          yield* flushed()
          if (action.ask === true && !(await okAnswer(once, kept))) {
            whole = false
            break
          }
          const run = await runExec(
            executeFn,
            session,
            registry,
            cwd,
            statPath,
            links,
            action,
            [arg],
            action.ask === true ? new UnreadableInput(true) : once,
            where,
            signal,
            expr.utf8,
            options.sink,
            options.processes ?? null,
            left,
          )
          yield* ran(run)
          if (run.exitCode !== 0) {
            whole = false
            break
          }
        } else if (readsStat(action)) {
          if (known === null) {
            known = await rowStat(match, vfs, statPath, errors, expr.utf8)
            heard()
          }
          if (known === null) {
            // A row -ls or -printf cannot stat is false, so the chain ends
            // for it, as GNU's does.
            failed = true
            whole = false
            break
          }
          put(
            route(action.kind === 'printf' || action.kind === 'ls' ? action.file : null),
            formatter !== undefined
              ? await printfRow(formatter, match, base, known, vfs, identity, signal)
              : lsRow(match, known, identity, zone),
          )
        } else if (formatter !== undefined) {
          put(
            route(action.kind === 'printf' ? action.file : null),
            await printfRow(formatter, match, base, null, vfs, identity, signal),
          )
        } else if (action.kind === 'delete') {
          const deleted = await deleteRow(match, vfs, dispatch, errors, statPath, registry)
          heard()
          if (!deleted) {
            failed = true
            // A -delete that fails is false, and the row goes on to what
            // its evaluation reached past that.
            at = pastFailure(chain, position)
          }
        } else {
          put(
            route(action.kind === 'print' || action.kind === 'print0' ? action.file : null),
            encodeText(path + (action.kind === 'print0' ? '\0' : '\n')),
          )
        }
      }
      if (stopped) break
      if (size >= CHUNK_SIZE) yield* flushed()
      if (quits && whole) break
    }
    if (!stopped) {
      for (const position of [...batches.keys()].sort((a, b) => a - b)) yield* batch(position)
    }
    yield* flushed()
  }
  const finalize = async (): Promise<void> => {
    try {
      for (const engine of formatters.values()) engine.close()
      if (walked) {
        const unwritten = await writeFiles(sinks, cwd, dispatch, hasExec, expr.utf8)
        put(Channel.STDERR, unwritten)
        failed ||= unwritten.byteLength > 0
      }
      for (const [channel, parts] of held.splice(0)) {
        if (channel === Channel.STDERR) io.addStderr(concat(parts))
      }
    } finally {
      const broken = died && session !== null ? brokenPipe(['find'], session) : null
      if (broken !== null) {
        const [said, status] = broken
        io.addStderr(said)
        io.exitCode = status
      } else if (died) {
        io.exitCode = SIGPIPE_STATUS
      } else if (failed && io.exitCode === 0) {
        io.exitCode = 1
      }
      state.finish()
    }
  }
  const rows = walk()
  const close = (): Promise<void> => {
    closing ??= (async () => {
      try {
        await rows.return(undefined)
      } finally {
        await finalize()
      }
    })()
    return closing
  }
  async function* output(): AsyncGenerator<Uint8Array> {
    let ended = false
    let failure = false
    try {
      for (let next = await rows.next(); next.done !== true; next = await rows.next()) {
        yield next.value
      }
      ended = true
    } catch (error) {
      failure = true
      throw error
    } finally {
      try {
        if (!ended && !failure && hasExec) {
          // The reader left: the walk goes on, and find's own next flush
          // meets the pipe it left.
          left = true
          died = refused || (await rows.next()).done !== true
        }
      } finally {
        // The result settles even when the walk the reader left fails.
        await close()
      }
    }
  }
  const out = withCaller(output(), caller)
  if (!hasExec) return new OutputStream(out, close)
  // A run's command writes on its own time, and once the reader leaves the
  // runs are the ones a write kills, not find. The stream's close lets the
  // output go first, as Python's does, so it can run the rest of the walk.
  io.closedStdout = { stderr: new Uint8Array(), exitCode: null }
  return new OutputStream(
    out,
    async () => {
      await out.return(undefined)
      await close()
    },
    false,
    true,
  )
}
