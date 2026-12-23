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

import { callsAs, currentCaller } from '../../../context/session_context.ts'
import { IOResult, type ByteSource } from '../../../io/types.ts'
import { closeQuietly } from '../../../io/stream.ts'
import { chunks } from '../../../io/cooperative.ts'
import type { LinkView, MountView, StatPath } from '../../../view/types.ts'
import type { FileStat, PathSpec, StatFn } from '../../../types.ts'
import { FileType } from '../../../types.ts'
import { eisdir, enoent, isDotWalkError, isFsError, isReadFailure } from '../../../errors/fs.ts'
import { fsErrorLine } from '../../../errors/render.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import { boundedMap } from '../../../concurrency/limiter.ts'
import { abortable, hasAborted, makeAbortError } from '../../../utils/abort.ts'
import { OPERAND_CONCURRENCY } from '../constants.ts'
import { encodeText } from '../../../shell/bytes.ts'
import { concat } from '../../../utils/bytes.ts'

// What a stat row's `name` should say for a path: the basename, or `/`
// for the workspace root, which is the spelling `namespaceStat` already
// uses for a namespace-only directory. Mirrors Python's `operand_name`,
// which takes a PathSpec because its one caller outside this module has
// one; here both callers hold the virtual string.
export function operandName(virtual: string): string {
  const trimmed = rstripSlash(virtual)
  const cut = trimmed.lastIndexOf('/')
  return trimmed.slice(cut + 1) || '/'
}

/**
 * Whether a line of an input and an output (uniq, xxd) names the output,
 * which a pattern the backend expands may name too; a quoted name is no
 * pattern. Mirrors Python's `names_output`.
 */
export function namesOutput(operands: readonly (string | PathSpec)[]): boolean {
  return operands.length > 1 || operands.some((w) => typeof w !== 'string' && w.pattern !== null)
}

/**
 * Stat one operand the way a reporting command needs it.
 *
 * Two things no single backend stat can get right, both about paths that
 * are namespace structure rather than backend state:
 *
 * A path that only exists because mounts or links sit under it (`/repos`
 * when `/repos/alpha` is mounted) has no backend to answer for it, so the
 * backend stat throws and the operand reads as absent. `statPath` routes
 * through the dispatcher, which answers such a path from the namespace,
 * so it is asked second and only on a miss. Its row is already named from
 * the path.
 *
 * A mount root has a backend, but that backend names its own root rather
 * than the path: ram answers `/`, and disk answers the host directory's
 * basename, which leaks the path behind the mount. So the row is renamed
 * here, the way `ls` renames a child-mount row for the same reason.
 *
 * `follow` is whether the command dereferences the operand: the namespace has
 * followed its own links already, so a link row left is one its store
 * reports, which is never followed and answers as one whose target is gone.
 *
 * Mirrors Python `mirage.commands.builtin.utils.operands.operand_stat`.
 */
export async function operandStat(
  path: PathSpec,
  stat: StatFn,
  statPath?: StatPath | null,
  mounts?: MountView | null,
  links?: LinkView | null,
  follow = false,
): Promise<FileStat> {
  let row: FileStat
  try {
    row = await stat(path)
  } catch (e) {
    // An operand that did not resolve is answered by no namespace
    // structure under the path it simplifies to.
    if (!isFsError(e) || isDotWalkError(e)) throw e
    if (
      mounts?.visibleDescendants(path.virtual).length === 0 &&
      (links?.subtree(path.virtual).length ?? 0) === 0
    )
      throw e
    const fallback = statPath === undefined || statPath === null ? null : await statPath(path)
    if (fallback === null) throw e
    return fallback
  }
  if (follow && row.type === FileType.SYMLINK) throw enoent(path)
  if (mounts?.isRoot(path.virtual) === true) {
    return row.with({ name: operandName(path.virtual) })
  }
  return row
}

/**
 * The mount roots a walk of `directory` reaches first, sorted: the edge of
 * the directory's own filesystem, so a mount nested in a mount is not one
 * of them. Mirrors Python's mount_points.
 */
export function mountPoints(mounts: MountView | null | undefined, directory: string): string[] {
  if (mounts === undefined || mounts === null) return []
  const prefixes = mounts.visibleDescendants(directory).map((root) => `${root}/`)
  const first: string[] = []
  let parent: string | undefined
  // A trailing slash keeps /a next to its descendants even when /a-b is mounted.
  for (const prefix of prefixes.sort(compareCodePoints)) {
    const root = prefix.slice(0, -1)
    if (parent === undefined || !root.startsWith(parent)) {
      first.push(root)
      parent = prefix
    }
  }
  return first.sort(compareCodePoints)
}

// Partition operands into readable paths and GNU stderr lines. Read-family
// commands (cat/head/tail/wc) process remaining operands after one fails,
// per GNU coreutils: each failed operand becomes one `<cmd>: <path>:
// <strerror>` line and the command exits 1 while still emitting output for
// the operands that resolved. Each path is stat'ed eagerly so a lazy output
// stream never aborts mid-drain on a missing operand. Non-filesystem errors
// keep propagating.
export async function splitReadable(
  paths: readonly PathSpec[],
  stat: StatFn,
  cmdName: string,
): Promise<[PathSpec[], string]> {
  const order = await splitInOrder(paths, stat, cmdName)
  return [
    order.filter((p): p is PathSpec => typeof p !== 'string'),
    order.filter((p): p is string => typeof p === 'string').join(''),
  ]
}

/**
 * splitReadable's partition kept in operand order: each operand that reads,
 * or the stderr line of one that failed, where it stood, for inOrder to say
 * when the output reaches it. Mirrors Python's split_in_order.
 */
export async function splitInOrder(
  paths: readonly PathSpec[],
  stat: StatFn,
  cmdName: string,
): Promise<(PathSpec | string)[]> {
  const order: (PathSpec | string)[] = []
  const found = await statted(paths, stat)
  for (const [i, p] of paths.entries()) {
    const st = found[i]
    if (st === undefined || 'failure' in st) {
      order.push(fsErrorLine(cmdName, p, st?.failure))
      continue
    }
    if (st.type === FileType.DIRECTORY) {
      order.push(fsErrorLine(cmdName, p, eisdir(p)))
      continue
    }
    order.push(p)
  }
  return order
}

// Each operand's stat in operand order, OPERAND_CONCURRENCY at once, so a
// store's round trips overlap: a filesystem failure stands in its place, and
// any other propagates. Mirrors Python's `_statted`.
function statted(
  paths: readonly PathSpec[],
  stat: StatFn,
): Promise<(FileStat | { failure: unknown })[]> {
  return boundedMap(
    paths,
    async (path) => {
      try {
        return await stat(path)
      } catch (failure) {
        if (!isFsError(failure)) throw failure
        return { failure }
      }
    },
    OPERAND_CONCURRENCY,
  )
}

/**
 * Each item's `fn`, `workers` at once, a slot taking the next item as soon as
 * its call ends, answered in item order as a loop over the items answers
 * them: the first item in order whose `fn` throws is the one that throws
 * here. Once one has, the items after it are told to stop through their
 * `stop`, which their work checks before each call it makes, and are no
 * longer waited on, and none is started; those before it run on, as one of
 * them may still fail first. Mirrors Python's `each_operand`, whose work is
 * cancelled instead.
 */
export async function eachOperand<T, R>(
  items: readonly T[],
  fn: (item: T, stop: AbortSignal) => Promise<R>,
  workers = OPERAND_CONCURRENCY,
): Promise<R[]> {
  const answers = new Array<R>(items.length)
  const failures = new Map<number, unknown>()
  const running = new Map<number, AbortController>()
  const remaining = items.entries()
  let first = items.length
  const worker = async (): Promise<void> => {
    for (const [index, item] of remaining) {
      if (index > first) return
      const stop = new AbortController()
      running.set(index, stop)
      try {
        answers[index] = await abortable(fn(item, stop.signal), stop.signal)
      } catch (failure) {
        // Stopped for an earlier item's failure, which is the one thrown.
        if (stop.signal.aborted) continue
        failures.set(index, failure)
        if (index < first) {
          first = index
          for (const [later, other] of running) if (later > index) other.abort()
        }
      } finally {
        running.delete(index)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, workers), items.length) }, worker))
  if (failures.size > 0) throw failures.get(Math.min(...failures.keys()))
  return answers
}

/**
 * `fn`, refused with `stop`'s abort instead of started once `stop` has fired,
 * as the command's files refuse a call once the line's signal has: how an
 * operand's work under `eachOperand` asks the backend for nothing more once
 * told to stop.
 */
export function guarded<A extends unknown[], R>(
  stop: AbortSignal,
  fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
  return (...args) => (hasAborted(stop) ? Promise.reject(makeAbortError(stop)) : fn(...args))
}

/**
 * Each part's output one after another, each bytes part a failed operand's
 * stderr line said on `io` when the output reaches it, as the reference
 * reports an operand and goes on (`cat a missing b`). `open` makes a part's
 * stream when the output reaches it, as the command that asked, and the stream
 * is let go once passed, so a command holds one operand's at a time however
 * many it names. A reader that stops early leaves the lines it never reached
 * unsaid: the closed pipe ends the reference's tool before it gets to those
 * operands (`cat big missing | head -n 1` reports nothing). Lines that meet
 * with no output between them are said together, so a run of them costs one
 * copy of what `io` holds. Mirrors Python's in_order.
 */
export function inOrder<T>(
  parts: readonly (T | Uint8Array)[],
  io: IOResult,
  open: (part: T) => AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  return opened(parts, io, callsAs(currentCaller(), open))
}

async function* opened<T>(
  parts: readonly (T | Uint8Array)[],
  io: IOResult,
  open: (part: T) => AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  let lines: Uint8Array[] = []
  let current: AsyncIterable<Uint8Array> | null = null
  try {
    for (const part of parts) {
      if (part instanceof Uint8Array) {
        lines.push(part)
        continue
      }
      if (lines.length > 0) {
        await say(io, concat(lines))
        lines = []
      }
      current = open(part)
      yield* current
      current = null
    }
    if (lines.length > 0) await say(io, concat(lines))
  } finally {
    if (current !== null) await closeQuietly(current)
  }
}

/**
 * `body` with each note, a stderr line and the offset in `body` it was
 * written before, said on `io` when the output reaches it, for a command that
 * renders all it prints before it prints (`wc a missing b`); `body` itself
 * when there is no note. Mirrors Python's at_offsets.
 */
export function atOffsets(
  body: Uint8Array,
  notes: readonly (readonly [number, Uint8Array])[],
  io: IOResult,
): ByteSource {
  if (notes.length === 0) return body
  const parts: (AsyncIterable<Uint8Array> | Uint8Array)[] = []
  let start = 0
  for (const [offset, line] of notes) {
    if (offset > start) parts.push(chunks(body.subarray(start, offset)))
    parts.push(line)
    start = Math.max(start, offset)
  }
  parts.push(chunks(body.subarray(start)))
  return inOrder(parts, io, (part) => part)
}

/**
 * splitInOrder for the commands that head each operand. GNU head and tail
 * open an operand before they read it, and a directory opens: its `==> name
 * <==` header prints and only the read after it fails. So a directory keeps
 * its place among the opened operands, its line said after its header, while
 * one that does not open at all (a missing name) leaves its line where it
 * stood, as splitInOrder does. Mirrors Python's split_opened.
 */
export async function splitOpened(
  paths: readonly PathSpec[],
  stat: StatFn,
  cmdName: string,
): Promise<[(PathSpec | string)[], Map<string, string>]> {
  const order: (PathSpec | string)[] = []
  const unread = new Map<string, string>()
  const found = await statted(paths, stat)
  for (const [i, p] of paths.entries()) {
    const st = found[i]
    const failure: unknown =
      st === undefined || 'failure' in st
        ? st?.failure
        : st.type === FileType.DIRECTORY
          ? eisdir(p)
          : null
    if (failure !== null) {
      const line = fsErrorLine(cmdName, p, failure)
      if (!isReadFailure(failure)) {
        order.push(line)
        continue
      }
      unread.set(p.rawPath, line)
    }
    order.push(p)
  }
  return [order, unread]
}

/**
 * Each stderr line of a splitOpened partition by its operand's index, in
 * operand order: a command takes each as it says it, and a line whose
 * operand it never reached before its reader stopped it stays unsaid, as
 * GNU's tool never gets to that operand. Mirrors Python's operand_lines.
 */
export function operandLines(
  order: readonly (PathSpec | string)[],
  unread: ReadonlyMap<string, string>,
): Map<number, string> {
  const lines = new Map<number, string>()
  order.forEach((p, i) => {
    const line = typeof p === 'string' ? p : unread.get(p.rawPath)
    if (line !== undefined && line !== '') lines.set(i, line)
  })
  return lines
}

/** Say an operand's stderr line on `io` after what it holds. Mirrors Python's say. */
export async function say(io: IOResult, line: Uint8Array | string): Promise<void> {
  if (io.stderr !== null && !(io.stderr instanceof Uint8Array)) await io.materializeStderr()
  io.addStderr(typeof line === 'string' ? encodeText(line) : line)
}

// IOResult carrying operand-split stderr lines: exit 1 when any operand
// failed, exit 0 otherwise.
export function operandsIo(err: string): IOResult {
  return new IOResult({
    exitCode: err === '' ? 0 : 1,
    stderr: err === '' ? null : encodeText(err),
  })
}

/** Report a deferred filesystem error while allowing later operands. */
export async function* reportedStream(
  source: AsyncIterable<Uint8Array>,
  io: IOResult,
  path: PathSpec,
  cmdName: string,
): AsyncIterable<Uint8Array> {
  try {
    yield* source
  } catch (err) {
    if (!isFsError(err)) throw err
    await reportFsError(io, cmdName, path, err)
  }
}

/**
 * Report one operand's filesystem failure on a result whose output goes on:
 * its fsErrorLine lands after the stderr already there, and the exit code
 * becomes 1. Mirrors Python's report_fs_error.
 */
export async function reportFsError(
  io: IOResult,
  cmdName: string,
  path: PathSpec,
  err: unknown,
): Promise<void> {
  await say(io, fsErrorLine(cmdName, path, err))
  io.exitCode = 1
}

/**
 * `each` over every operand in turn, or over stdin without one; a failed
 * operand's line (splitInOrder) is said where it stood. Mirrors Python's
 * per_operand.
 */
export function perOperand(
  paths: readonly (PathSpec | string)[],
  stream: (p: PathSpec) => AsyncIterable<Uint8Array>,
  stdin: ByteSource | null,
  io: IOResult,
  cmdName: string,
  each: (source: ByteSource) => AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  if (paths.length === 0) return each(stdin ?? new Uint8Array())
  return inOrder(
    paths.map((p) => (typeof p === 'string' ? encodeText(p) : p)),
    io,
    (p) => each(reportedStream(stream(p), io, p, cmdName)),
  )
}

/**
 * Put the split's lines before the output, as GNU's land when it holds its
 * output until it ends (`rev`, `tac`). Mirrors Python's errors_first.
 */
export async function errorsFirst(
  result: [ByteSource | null, IOResult],
  err: string,
): Promise<[ByteSource | null, IOResult]> {
  const [out, io] = result
  if (err === '') return result
  io.exitCode = 1
  if (out === null) {
    await say(io, err)
    return [null, io]
  }
  return [inOrder([encodeText(err), chunks(out)], io, (part) => part), io]
}
