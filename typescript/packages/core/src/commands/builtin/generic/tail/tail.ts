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

import { isStdin, operandHeader, rangedStream, showsHeaders } from '../../utils/stream.ts'
import { stdinStream, stdinStat } from '../../utils/stream.ts'
import { specOf } from '../../../spec/builtins.ts'
import { FlagView, typedText } from '../../../spec/flag_view.ts'
import { REFUSED } from '../../../spec/constants.ts'
import type { FlagValue, ParsedFlagValue } from '../../../spec/types.ts'
import { closeQuietly, OutputStream } from '../../../../io/stream.ts'
import { IOResult, materialize, type ByteSource } from '../../../../io/types.ts'
import {
  FileType,
  PathSpec,
  type JsonValue,
  type ReadStreamFn,
  type StatFn,
} from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { classify } from '../../../../errors/classify.ts'
import { isFsError, isReadFailure, StaleReadError, strerrorOf } from '../../../../errors/fs.ts'
import { shellQuoteAlways } from '../../../../utils/quote.ts'
import { operandLines, reportFsError, say, splitOpened } from '../../utils/operands.ts'
import { chunks } from '../../../../io/cooperative.ts'
import { checkMemory } from '../../../../io/memory.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { revisionFor } from '../../../../observe/context.ts'
import { dispatchOf } from '../../utils/links.ts'
import { StreamRefusal } from '../../../../rs/errors.ts'
import { loopRefused, refused, scan } from '../../../../rs/scan.ts'
import { openStream, closeStream } from '../../../../rs/stream.ts'
import { YieldBudget } from '../../../../io/yield_budget.ts'
import { progress, skipComplete } from '../../../../rs/select.ts'
import type { TailCounts, TailFlags, TailRead } from './types.ts'
import { MAX_WINDOW } from './constants.ts'
import { recordsFromEnd, tailInput } from './seek.ts'
import { counted, follow, polledRead, polledStat, polledWindow, unfollowable } from './follow.ts'

const RETRY_IGNORED = 'tail: warning: --retry ignored; --retry is useful only when following\n'

const RETRY_INITIAL = 'tail: warning: --retry only effective for the initial open\n'

const PID_IGNORED = 'tail: warning: PID ignored; --pid=PID is useful only when following\n'

// What tail's scan reads, each value where it was typed.
const SCANNED = ['lines', 'bytes', 'sleep_interval', 'pid', 'max_unchanged_stats', 'follow']

// A name is what -F follows, and standard input has none.
const STDIN_BY_NAME = "tail: cannot follow '-' by name\n"

// -f, --follow[=HOW] and -F as (follow, by name, retry), `how` the last
// --follow word mirage-rs read, if one was typed. -F is --follow=name --retry.
// The mode is whichever of -f/--follow and -F came last, GNU's own order
// (`-F --follow=descriptor` follows the descriptor), while -F's --retry half
// stays on either way. A last --follow with no word follows the descriptor,
// whatever word an earlier one gave (`--follow=name -f`).
function followFlags(fl: FlagView, how: string | null): [boolean, boolean, boolean] {
  const raw: unknown = fl.raw('follow')
  const typed = fl
    .typedOrder('follow', 'F')
    .filter((k) =>
      k === 'F' ? fl.asBool('F') : raw !== undefined && raw !== null && raw !== false,
    )
  const follow = typed.length > 0
  const byName =
    follow && (typed[typed.length - 1] === 'F' || (typeof raw === 'string' && how === 'name'))
  return [follow, byName, fl.asBool('retry') || typed.includes('F')]
}

// A count mirage-rs read, `{count, from_start}` or null, as (from the end,
// from the start).
function countsOf(value: JsonValue | undefined): [number | null, number | null] {
  if (value === null) return [null, null]
  if (typeof value !== 'object' || Array.isArray(value) || typeof value.count !== 'number') {
    throw new Error(`tail: mirage-rs read a count as ${JSON.stringify(value)}`)
  }
  return value.from_start === true ? [null, value.count] : [value.count, null]
}

// Whether a read that fails after its operand opened ends tail. GNU tail
// reads what it prints in one pass under a byte count, from either end, and
// under -n +1 (or +0), which skips nothing; a read that fails in that pass
// exits 1 at once. A failure counting lines from the end or skipping lines
// advances to the next operand. Once the skip is complete the same one-pass
// print starts, even at a chunk boundary. Mirrors Python's `_read_ends`.
function readEnds(counts: TailCounts): boolean {
  return (
    counts.byteCount !== null ||
    counts.fromByte !== null ||
    (counts.fromLine !== null && counts.fromLine <= 1)
  )
}

// The values tail checks, as its scan reads them in the order typed, a count as
// its digits: a `--follow` with no word (`-f`) has nothing to check. Mirrors
// Python's `_typed_values`.
function typedValues(occurrences: readonly [string, ParsedFlagValue][]): [string, string][] {
  return occurrences
    .filter(([, value]) => typeof value !== 'boolean')
    .map(([name, value]): [string, string] => [name, typedText(value)])
}

/**
 * What tail refuses among the options typed before a refused word: its stderr
 * and exit status, or null when nothing before the word is refused.
 * `refusals` are the parser's, each as how many tape entries it read before it
 * and the line getopt printed for it; tail's loop stops at the first.
 *
 * GNU tail checks each count, interval, PID and `--follow` word as its getopt
 * loop takes it, and the loop stops at the first word getopt refuses, so `tail
 * --follow=bogus --nope` refuses the word. Mirrors loop_refusal in tail.py.
 */
export function loopRefusal(
  ctx: Context,
  refusals: readonly (readonly [number, string])[],
): [Uint8Array, number] | null {
  const fl = new FlagView(ctx.flags, specOf('tail'))
  const typed = typedValues(fl.occurrencesBefore(refusals[0]?.[0] ?? 0, ...SCANNED))
  return loopRefused('tail', [...typed, [REFUSED, '']])
}

/**
 * tail's options, the values read by mirage-rs before any operand is resolved:
 * the flags, or tail's refusal of a value. Mirrors Python's `parse_flags`.
 */
export function parseFlags(bag: Record<string, FlagValue>): TailFlags | IOResult {
  const fl = new FlagView(bag, specOf('tail'))
  let values
  try {
    values = scan('tail', typedValues(fl.occurrences(...SCANNED)))
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return refused(err)
  }
  const how = values.follow
  if (how !== null && typeof how !== 'string') {
    throw new Error(`tail: mirage-rs read --follow as ${JSON.stringify(how)}`)
  }
  const [follow, byName, retry] = followFlags(fl, how)
  // The last of -q and -v decides, as in GNU tail, and so does the last of
  // -n and -c.
  const headers = fl.typedOrder('quiet', 'silent', 'verbose').at(-1)
  const unit = fl.typedOrder('lines', 'bytes').at(-1)
  const [lines, fromLine] = countsOf(unit === 'bytes' ? null : values.lines)
  const [byteCount, fromByte] = countsOf(unit === 'lines' ? null : values.bytes)
  // mirage-rs answers -s, typed or GNU's default of 1, as null when it is
  // infinite.
  const interval = values.sleep_interval
  if (interval !== null && typeof interval !== 'number') {
    throw new Error(`tail: mirage-rs read -s as ${JSON.stringify(interval)}`)
  }
  const pid = values.pid
  if (pid !== null && typeof pid !== 'number') {
    throw new Error(`tail: mirage-rs read --pid as ${JSON.stringify(pid)}`)
  }
  return {
    counts: {
      lines,
      fromLine,
      byteCount,
      fromByte,
      terminator: fl.asBool('zero_terminated') ? 0 : 10,
    },
    quiet: headers === 'quiet' || headers === 'silent',
    verbose: headers === 'verbose',
    following: {
      follow,
      byName,
      retry,
      interval: interval ?? Number.POSITIVE_INFINITY,
      pid,
    },
  }
}

async function* tail(
  source: ByteSource,
  rawCounts: TailCounts,
  status?: TailRead,
): AsyncIterable<Uint8Array> {
  // The struct is a plain object, so a caller that omits a field — or a
  // JavaScript one that passes something else entirely — supplies undefined,
  // and a bare `!== null` test waves that straight into the first branch,
  // where `slice(NaN)` quietly returns the whole input. Python's twin is a
  // dataclass whose four fields all default to None and has no such hole;
  // reading every field through `?? null` gives this side the same floor.
  const counts: TailCounts = {
    lines: rawCounts.lines ?? null,
    fromLine: rawCounts.fromLine ?? null,
    byteCount: rawCounts.byteCount ?? null,
    fromByte: rawCounts.fromByte ?? null,
    terminator: rawCounts.terminator ?? 10,
  }
  const forward = counts.fromByte !== null || counts.fromLine !== null
  const byteMode =
    counts.fromByte !== null || (counts.fromLine === null && counts.byteCount !== null)
  const count =
    counts.fromByte !== null
      ? Math.max(0, counts.fromByte - 1)
      : counts.fromLine !== null
        ? Math.max(0, counts.fromLine - 1)
        : Math.abs(counts.byteCount ?? counts.lines ?? 10)
  const engine = await openStream('select', {
    mode: forward ? 'skip' : 'last',
    unit: byteMode ? 'bytes' : 'records',
    count: String(count),
    terminator: counts.terminator ?? 10,
  })
  const budget = new YieldBudget()
  const input = chunks(source)
  try {
    if (engine.done()) return
    for await (const part of input) {
      const output = engine.feed(part)
      if (output.byteLength > 0) yield output
      while (engine.busy()) {
        const paused = budget.run()
        if (paused !== undefined) await paused
        const output = engine.drain()
        if (output.byteLength > 0) yield output
      }
      if (!forward) checkMemory(progress(engine).retained)
    }
    const output = engine.finish()
    if (output.byteLength > 0) yield output
    while (engine.busy()) {
      const paused = budget.run()
      if (paused !== undefined) await paused
      const output = engine.drain()
      if (output.byteLength > 0) yield output
    }
  } catch (err) {
    if (
      status !== undefined &&
      counts.fromLine !== null &&
      (isReadFailure(err) || classify(err) === 'EIO')
    ) {
      status.ends = skipComplete(engine)
    }
    throw err
  } finally {
    await closeStream(engine)
    await input.return?.(undefined)
  }
}

// Each opened operand's tail under its header. An unread operand (a
// directory) prints only its header. A failed read can end the command
// or allow the next operand to print. Mirrors Python's `tail_multi`.
async function* tailMulti(
  paths: readonly (PathSpec | string)[],
  read: ReadStreamFn,
  showHeaders: boolean,
  unread: ReadonlyMap<string, string>,
  io: IOResult,
  status: TailRead,
): AsyncIterable<Uint8Array> {
  let printed = false
  for (const p of paths) {
    if (typeof p === 'string') {
      await say(io, p)
      continue
    }
    let pending = showHeaders ? operandHeader(p, printed) : null
    if (unread.has(p.rawPath)) {
      if (pending !== null) {
        yield pending
        printed = true
      }
      await say(io, unread.get(p.rawPath) ?? '')
      continue
    }
    const source = read(p)
    try {
      for await (const part of chunks(source)) {
        if (pending !== null) {
          yield pending
          printed = true
          pending = null
        }
        yield part
      }
      if (pending !== null) {
        yield pending
        printed = true
      }
    } catch (err) {
      let failedRead: boolean
      if (isFsError(err)) {
        await reportFsError(io, 'tail', p, err)
        failedRead = isReadFailure(err)
      } else if (classify(err) === 'EIO') {
        const name = isStdin(p) ? 'standard input' : p.rawPath
        await say(io, `tail: error reading ${shellQuoteAlways(name)}: ${strerrorOf(err)}\n`)
        io.exitCode = 1
        if (err instanceof StaleReadError) return
        failedRead = true
      } else throw err
      if (pending !== null && failedRead) {
        yield pending
        printed = true
      }
      // A read error in a one-pass print ends tail (readEnds), the later
      // operands unsaid.
      if (status.ends && failedRead) return
    } finally {
      await closeQuietly(source)
    }
  }
}

async function* tailFile(
  path: PathSpec,
  read: ReadStreamFn,
  sizeOf: (p: PathSpec) => Promise<number | null>,
  readRange: ReadStreamFn<[PathSpec, number, number | null]> | null,
  lastLines: ((p: PathSpec, n: number) => Promise<Uint8Array | null>) | undefined,
  counts: TailCounts,
  box?: { end: number },
  sought?: () => Promise<AsyncIterable<Uint8Array> | null>,
  status?: TailRead,
): AsyncGenerator<Uint8Array> {
  const n = counts.lines ?? 10
  const fromEnd = counts.fromLine === null && counts.fromByte === null
  if (isStdin(path) && sought !== undefined) {
    const found = await sought()
    if (found !== null) {
      yield* found
      return
    }
  }
  // A print from a byte (`-c +N`) is read from that byte on. +N is
  // one-based. Seek only past at least a window: a nearer start costs about
  // as much read through, and needs no size.
  if (
    !isStdin(path) &&
    counts.fromByte !== null &&
    counts.fromByte > MAX_WINDOW &&
    readRange !== null &&
    revisionFor(path.virtual) === null
  ) {
    const size = await sizeOf(path)
    if (size !== null && size > 0) {
      if (box !== undefined) box.end = size
      const offset = counts.fromByte - 1
      if (offset >= size) {
        // Nothing to print, but the file opens first, as GNU's does, so one
        // that may not be read fails as it would: its last byte is read for
        // that.
        await materialize(rangedStream(readRange, path, size - 1, size))
        return
      }
      yield* rangedStream(readRange, path, offset, size)
      return
    }
  }
  if (!isStdin(path) && fromEnd) {
    if (counts.byteCount === null && (counts.terminator ?? 10) === 10 && lastLines !== undefined) {
      const answer = await lastLines(path, Math.abs(n))
      if (answer !== null) {
        yield* chunks(answer)
        return
      }
    }
    if (readRange !== null && revisionFor(path.virtual) === null) {
      const size = await sizeOf(path)
      if (size !== null && size > 0) {
        if (box !== undefined) box.end = size
        if (counts.byteCount !== null) {
          const offset = Math.max(0, size - Math.abs(counts.byteCount))
          yield* rangedStream(readRange, path, offset, size)
          return
        }
        if (n === 0) return
        const found = await recordsFromEnd(
          readRange,
          path,
          0,
          size,
          Math.abs(n),
          counts.terminator ?? 10,
        )
        if (found !== null) {
          yield* found
          return
        }
      }
    }
  }
  if (box !== undefined && fromEnd && Math.abs(counts.byteCount ?? n) === 0) {
    // Nothing to print, but the follow starts at the file's end.
    for await (const chunk of counted(read(path), box)) void chunk
    return
  }
  yield* tail(box === undefined ? read(path) : counted(read(path), box), counts, status)
}

/**
 * Run tail over resolved operands, GNU semantics. A line count from the end
 * (`-n N`, or the default 10) is asked of `lastLines` first, so a mount that
 * can fetch the end of a file on its own does not send the rest; `-f` on one
 * file asks `followOp(p, n, interval)` (see `follow`). Null, or no such op, reads
 * or polls the file. Mirrors Python's `tail_generic`; `parsed` holds the
 * options, read before the operands were.
 */
export async function tailGeneric(
  parsed: TailFlags,
  paths: PathSpec[],
  texts: string[],
  ctx: Context,
  stream: ReadStreamFn,
  stat: StatFn,
  readRange: ReadStreamFn<[PathSpec, number, number | null]> | null = null,
  lastLines?: (p: PathSpec, n: number) => Promise<Uint8Array | null>,
  followOp?: (
    p: PathSpec,
    n: number,
    interval: number,
  ) => Promise<AsyncIterable<Uint8Array> | null>,
  sizeOf?: (p: PathSpec) => Promise<number | null>,
): Promise<CommandFnResult> {
  stat = stdinStat(stat)
  // Only a seek needs a verified size.
  async function seekSize(path: PathSpec): Promise<number | null> {
    if (sizeOf !== undefined) return sizeOf(path)
    const info = await stat(path)
    return info.type === FileType.FILE ? info.size : null
  }
  const backend = stream
  stream = stdinStream(stream, ctx.stdin)
  const { counts, quiet: qFlag, verbose: vFlag, following } = parsed
  const n = counts.lines ?? 10
  const fromEnd =
    counts.byteCount === null &&
    counts.fromLine === null &&
    counts.fromByte === null &&
    (counts.terminator ?? 10) === 10
  if (
    following.follow &&
    following.byName &&
    (paths.length === 0 || paths.some((p) => isStdin(p)))
  ) {
    return [null, new IOResult({ exitCode: 1, stderr: encodeText(STDIN_BY_NAME) })]
  }
  // The warnings come first, then tail runs as if --retry and --pid were not
  // there; a descriptor it follows only after the initial open says so too.
  const warnings =
    (following.retry && !following.follow
      ? RETRY_IGNORED
      : following.retry && !following.byName
        ? RETRY_INITIAL
        : '') + (following.pid !== null && !following.follow ? PID_IGNORED : '')
  // GNU opens nothing when a tail from the end keeps no line or byte.
  if (
    !following.follow &&
    counts.fromLine === null &&
    counts.fromByte === null &&
    (counts.byteCount ?? n) === 0
  ) {
    return [null, new IOResult({ stderr: warnings === '' ? null : encodeText(warnings) })]
  }
  // A follow of the input nobody named is one of `-`: a directory there is
  // given up on as a named one is.
  const operands = following.follow && paths.length === 0 ? [PathSpec.fromStrPath('-')] : paths
  if (operands.length > 0) {
    const showHeaders = showsHeaders(vFlag, qFlag, operands.length)
    const [split, unreadLines] = await splitOpened(operands, stat, 'tail')
    const unread = new Set(unreadLines.keys())
    const ends = readEnds(counts)
    const stop = split.findIndex((p) => typeof p !== 'string' && unread.has(p.rawPath))
    const cut = ends && stop >= 0
    const order = cut ? split.slice(0, stop + 1) : split
    const followed = following.follow && !cut
    const opened = order.filter((p): p is PathSpec => typeof p !== 'string')
    const readable = opened.filter((p) => !unread.has(p.rawPath))
    const notes = operandLines(order, unreadLines)
    let pending: [PathSpec, string][] = []
    if (followed) {
      const [waits, refusals] = await unfollowable(
        operands,
        new Set(readable.map((p) => p.virtual)),
        stat,
        following,
      )
      pending = waits
      order.forEach((p, i) => {
        const refusal = typeof p === 'string' ? undefined : refusals.get(p.rawPath)
        if (refusal !== undefined) notes.set(i, (notes.get(i) ?? '') + refusal)
      })
    }
    const stalled =
      followed &&
      readable.length === 0 &&
      pending.length === 0 &&
      !(showHeaders && opened.length > 0)
    const err = stalled || opened.length === 0 ? [...notes.values()].join('') : ''
    const io = new IOResult({
      exitCode: notes.size > 0 ? 1 : 0,
      stderr: warnings + err === '' ? null : encodeText(warnings + err),
    })
    if (stalled) {
      io.addStderr(encodeText('tail: no files remaining\n'))
      io.exitCode = 1
      return [null, io]
    }
    if (!followed) {
      if (opened.length === 0) return [null, io]
      const status = { ends }
      return [
        tailMulti(
          order,
          (p) =>
            tailFile(
              p,
              stream,
              seekSize,
              readRange,
              lastLines,
              counts,
              undefined,
              () => tailInput(ctx, readRange, counts),
              status,
            ),
          showHeaders,
          unreadLines,
          io,
          status,
        ),
        io,
      ]
    }
    // The first print reads like any other tail; the polls ask the dispatcher
    // for what the backend holds now, past the file cache and past the
    // stat the command's freshness probe kept: they look for exactly the
    // change neither has yet. A window is asked for only of a backend that
    // reads one; any other is read whole, as a stream.
    const first = stdinStream(backend, ctx.stdin)
    const dispatch = dispatchOf(ctx)
    const polled =
      dispatch === undefined
        ? { stream: first, stat, readRange }
        : {
            stream: (p: PathSpec) => polledRead(dispatch, p),
            stat: (p: PathSpec) => polledStat(dispatch, p),
            readRange:
              readRange === null
                ? null
                : (p: PathSpec, offset: number, size: number | null) =>
                    polledWindow(dispatch, p, offset, size),
          }
    const polls = follow(
      order,
      pending,
      notes,
      (p, box) => tailFile(p, first, seekSize, readRange, undefined, counts, box),
      polled.stream,
      polled.stat,
      polled.readRange,
      showHeaders,
      following,
      io,
      ctx.signal,
      unread,
      operands.every((p) => isStdin(p)),
      ends,
      fromEnd ? n : null,
      followOp,
      ctx.processes,
    )
    return [new OutputStream(polls, () => closeQuietly(polls), false, true), io]
  }

  async function* output(): AsyncIterable<Uint8Array> {
    const found = await tailInput(ctx, readRange, counts)
    if (vFlag && !qFlag) yield operandHeader(null)
    yield* found ?? tail(ctx.stdin ?? new Uint8Array(), counts)
  }
  return [output(), new IOResult({ stderr: warnings === '' ? null : encodeText(warnings) })]
}
