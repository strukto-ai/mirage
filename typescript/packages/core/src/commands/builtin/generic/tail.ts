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

import {
  isStdin,
  operandHeader,
  rangedStream,
  regularInput,
  resolveSource,
  showsHeaders,
} from '../utils/stream.ts'
import { stdinStream, stdinStat } from '../utils/stream.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView, typedText } from '../../spec/flag_view.ts'
import { REFUSED } from '../../spec/constants.ts'
import type { FlagValue, ParsedFlagValue } from '../../spec/types.ts'
import { closeQuietly, OutputStream, sliceStream } from '../../../io/stream.ts'
import { abortable, hasAborted } from '../../../utils/abort.ts'
import { IOResult, materialize, type ByteSource, type SeekableInput } from '../../../io/types.ts'
import {
  FileType,
  PathSpec,
  type FileStat,
  type JsonValue,
  type ReadStreamFn,
  type StatFn,
} from '../../../types.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import type { SessionProcesses } from '../../../execution/process/session.ts'
import {
  enoent,
  fsStrerror,
  isEisdir,
  isEnoent,
  isFsError,
  isReadFailure,
} from '../../../errors/fs.ts'
import { getLogger } from '../../../utils/log.ts'
import { shellQuote } from '../../../utils/quote.ts'
import { operandLines, reportFsError, say, splitOpened } from '../utils/operands.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { CHUNK_SIZE, chunks } from '../../../io/cooperative.ts'
import { checkMemory, memoryRoom } from '../../../io/memory.ts'
import { encodeText } from '../../../shell/bytes.ts'
import { posixPhrase } from '../../../errors/posix.ts'
import { revisionFor } from '../../../observe/context.ts'
import { dispatchOf, mountsOf } from '../utils/links.ts'
import { STDIN_HEADER_NAME } from '../utils/constants.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { loopRefused, refused, scan } from '../../../rs/scan.ts'
import { openStream, closeStream } from '../../../rs/stream.ts'
import { YieldBudget } from '../../../io/yield_budget.ts'
import { progress } from '../../../rs/select.ts'

const logger = getLogger('mirage.commands.builtin.generic.tail')

/**
 * `-n`/`-c` split by the end they count from. A leading `+` counts forward
 * from the start, 1-indexed, so `+0` and `+1` both mean the whole input; any
 * other spelling counts back from the end. Mirrors Python's `TailCounts`.
 */
export interface TailCounts {
  readonly lines: number | null
  readonly fromLine: number | null
  readonly byteCount: number | null
  readonly fromByte: number | null
  /** The byte that ends a line, NUL under `-z`; 10 when left off. */
  readonly terminator?: number
}

/**
 * -f/--follow[=HOW], -F, --retry, -s and --pid as tail reads them: a follow
 * ends once `pid`'s process is gone, and 0 names none.
 */
export interface FollowFlags {
  readonly follow: boolean
  readonly byName: boolean
  readonly retry: boolean
  readonly interval: number
  readonly pid: number | null
}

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
// exits 1 at once, so no later operand opens and nothing is followed. A count
// of lines from the end, or of lines to skip, reports the failure and goes on
// to the next operand. Mirrors Python's `_read_ends`.
function readEnds(counts: TailCounts): boolean {
  return (
    counts.byteCount !== null ||
    counts.fromByte !== null ||
    (counts.fromLine !== null && counts.fromLine <= 1)
  )
}

// Say a follow-time diagnostic on the result. A following tail's stdout is a
// stream the caller drains as the file grows, and a notice raised mid-follow
// goes out among it (`addStderr`).
function note(io: IOResult, message: string): void {
  io.addStderr(encodeText(message))
}

// Sleep for the poll interval, or until the caller's signal fires.
async function pause(seconds: number, signal: AbortSignal | undefined): Promise<void> {
  if (hasAborted(signal)) return
  await new Promise<void>((resolve) => {
    // An infinite interval waits on the abort signal alone, never on a
    // timer. `setTimeout` holds a 32-bit signed delay, so Node warns
    // (`TimeoutOverflowWarning`) and clamps `Infinity` to 1ms, which
    // would poll the backend continuously where python's
    // `asyncio.sleep(inf)` waits. GNU accepts `-s inf` (measured,
    // coreutils 9.4), so the acceptance is right and only the wait was
    // wrong. With no signal there is nothing to wake on, which is the
    // indefinite wait python performs.
    if (!Number.isFinite(seconds)) {
      signal?.addEventListener(
        'abort',
        () => {
          resolve()
        },
        { once: true },
      )
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, seconds * 1000)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * `source` a chunk at a time, the position `box` holds moved past each chunk
 * handed on. Mirrors Python's `_advancing`.
 */
async function* advancing(source: ByteSource, box: { end: number }): AsyncGenerator<Uint8Array> {
  for await (const part of chunks(source)) {
    box.end += part.byteLength
    yield part
  }
}

/**
 * What a size-unknown file gained past the position `box` holds, read from
 * there a window at a time (`rangedStream`), leaving there where the next
 * poll starts. A read that finds nothing at a position the file no longer
 * reaches, its byte before the position gone too, means it was truncated,
 * which is noted and read from the start. Mirrors Python's `_gained`.
 */
async function* gained(
  readRange: ReadStreamFn<[PathSpec, number, number | null]>,
  io: IOResult,
  p: PathSpec,
  box: { end: number },
): AsyncGenerator<Uint8Array> {
  const start = box.end
  yield* advancing(rangedStream(readRange, p, start, null), box)
  if (
    box.end > start ||
    start === 0 ||
    (await materialize(readRange(p, start - 1, 1))).byteLength > 0
  )
    return
  note(io, `tail: ${p.rawPath}: file truncated\n`)
  box.end = 0
  yield* advancing(rangedStream(readRange, p, 0, null), box)
}

/**
 * What a followed file gained past the position `box` holds, as it is read,
 * leaving there where the next poll starts. Where the backend reads windows,
 * a size-unknown file is read from that position (`gained`) and a sized one
 * in the window it grew by; elsewhere the file is read whole as a stream, the
 * bytes already shown skipped (`past`), and a size-unknown file is measured
 * by that same read. Either way a poll holds a chunk, or a window where the
 * backend answers one whole, never what the file gained. A file shorter than
 * the position was truncated, which is noted and read from the start.
 * Mirrors Python's `_catch_up`.
 */
async function* catchUp(
  stream: ReadStreamFn,
  readRange: ReadStreamFn<[PathSpec, number, number | null]> | null,
  io: IOResult,
  p: PathSpec,
  size: number | null,
  box: { end: number },
): AsyncGenerator<Uint8Array> {
  let start = box.end
  if (readRange !== null && size === null) {
    yield* gained(readRange, io, p, box)
    return
  }
  let length = size
  if (length === null) {
    const seen = { end: 0 }
    yield* advancing(past(stream, p, start, null, seen), box)
    if (seen.end >= start) return
    length = seen.end
  }
  if (length < start) {
    note(io, `tail: ${p.rawPath}: file truncated\n`)
    start = box.end = 0
  }
  if (length <= start) return
  yield* advancing(
    readRange !== null
      ? rangedStream(readRange, p, start, length)
      : past(stream, p, start, length - start, { end: 0 }),
    box,
  )
}

/**
 * A window of a file read whole, streamed: the bytes before `offset` are read
 * and dropped a chunk at a time, never held, so a backend with no ranged read
 * costs the file's length in time and a chunk in memory. `seen` counts every
 * byte read, the dropped ones included, which is the file's length once a
 * window to the end is drained. Mirrors Python's `_past`.
 */
function past(
  stream: ReadStreamFn,
  p: PathSpec,
  offset: number,
  size: number | null,
  seen: { end: number },
): OutputStream {
  return sliceStream(counted(chunks(stream(p)), seen), offset, size)
}

/**
 * A follow poll's stat: what the backend holds now, at the dispatcher, past the
 * mount's index and past the stat the command's freshness probe kept: the poll
 * looks for exactly the change neither has yet. Mirrors Python's `_polled_stat`.
 */
async function polledStat(dispatch: DispatchFn, p: PathSpec): Promise<FileStat> {
  const [found] = await dispatch('stat', p, [], { fresh: true })
  if (found === null || found === undefined) throw enoent(p)
  return found as FileStat
}

/**
 * A follow poll's ranged read: what the backend holds now in a window, at the
 * dispatcher. A direct read, never served from the file cache nor kept in it:
 * the poll looks for exactly the bytes a cached copy does not have yet. Mirrors
 * Python's `_polled_window`.
 */
async function* polledWindow(
  dispatch: DispatchFn,
  p: PathSpec,
  offset = 0,
  size: number | null = null,
): AsyncIterable<Uint8Array> {
  const [data] = await dispatch('read', p, [], { filetype: null, offset, size, direct: true })
  yield await materialize(data as ByteSource)
}

/**
 * A follow poll's whole read, streamed as the backend answers it: what it holds
 * now, at the dispatcher, for a backend with no ranged read, which the poll
 * skips through to the bytes it has not shown. A direct read, as
 * `polledWindow` is. Mirrors Python's `_polled_read`.
 */
async function* polledRead(dispatch: DispatchFn, p: PathSpec): AsyncGenerator<Uint8Array> {
  const [data] = await dispatch('read', p, [], { filetype: null, direct: true, stream: true })
  yield* chunks(data as ByteSource)
}

const MAX_WINDOW = 1 << 20

/**
 * The last `n` records of a file's bytes from `low` to `size`, found reading
 * windows back from the end, each twice the last up to `MAX_WINDOW`, and
 * streamed from where they start; null when a window comes back short, the
 * file changing under the read, for the caller to read it whole. The windows
 * read past on the way are handed on again while they and the next fit in
 * `MAX_WINDOW` and the workspace's memory room; past that, the bytes after
 * the records are read again. Mirrors Python's _records_from_end.
 */
async function recordsFromEnd(
  readRange: ReadStreamFn<[PathSpec, number, number | null]>,
  path: PathSpec,
  low: number,
  size: number,
  n: number,
  terminator: number,
): Promise<AsyncIterable<Uint8Array> | null> {
  let end = size
  let window = CHUNK_SIZE
  let held: Uint8Array[] | null = []
  const budget = new YieldBudget()
  const selector = await openStream('select', {
    mode: 'reverse',
    unit: 'records',
    count: String(n),
    terminator,
  })
  try {
    while (end > low) {
      await budget.run()
      const start = Math.max(low, end - window)
      if (held !== null) {
        const room = memoryRoom()
        if (size - start > MAX_WINDOW || (room !== null && size - start > room)) held = null
      }
      const data = await materialize(readRange(path, start, end - start))
      if (data.byteLength !== end - start) return null
      let selected: number | null = null
      for (let stop = data.byteLength; stop > 0; stop -= CHUNK_SIZE) {
        const offset = Math.max(0, stop - CHUNK_SIZE)
        selector.feed(data.subarray(offset, stop))
        while (selector.busy()) {
          const paused = budget.run()
          if (paused !== undefined) await paused
          selector.drain()
        }
        if (selector.done()) {
          selected = offset + progress(selector).consumed
          break
        }
        const paused = budget.run()
        if (paused !== undefined) await paused
      }
      if (selected !== null || start === low) {
        return recordsThen(data.subarray(selected ?? 0), held, readRange, path, end, size)
      }
      end = start
      window = Math.min(window * 2, MAX_WINDOW)
      held?.push(data)
    }
    return recordsThen(new Uint8Array(), null, readRange, path, size, size)
  } finally {
    await closeStream(selector)
  }
}

/** What a backward read found, then the bytes after its window: the windows
 * it read past (`held`, last first), or read again when it let them go
 * (null). Mirrors Python's _records_then. */
async function* recordsThen(
  found: Uint8Array,
  held: readonly Uint8Array[] | null,
  readRange: ReadStreamFn<[PathSpec, number, number | null]>,
  path: PathSpec,
  end: number,
  size: number,
): AsyncGenerator<Uint8Array> {
  yield* chunks(found)
  if (held !== null && held.length > 0) {
    for (const part of held.slice().reverse()) yield* chunks(part)
  } else if (end < size) {
    yield* rangedStream(readRange, path, end, size)
  }
}

/**
 * What a window of standard input's file throws once its name no longer leads
 * to the file tail measured (`held`): the line removed it or renamed another
 * over it, or the name holds less than it did. The bytes before `offset` were
 * read; the rest is the descriptor's alone. Mirrors Python's _NameLost.
 */
export class NameLost extends Error {
  constructor(
    readonly offset: number,
    options?: ErrorOptions,
  ) {
    super(`standard input's file lost its name at ${String(offset)}`, options)
  }
}

/**
 * Standard input where a redirect opened a regular file, tailed as GNU's tail
 * seeks one: what the counts keep of the file from where reading stands to its
 * end, read there alone, and the offset left at the end; null to read it
 * through: counts that run forward (`-n +N`), input that is no such file, a
 * mount that reads no byte ranges, and a file that changes under the read or
 * loses its name before the records are found; one the line renames is read
 * at its new name, as a descriptor holds its file wherever the name goes, and
 * one that loses its name once they are found is read on through the
 * descriptor (`leftAtEnd`). Mirrors Python's _tail_input.
 */
async function tailInput(
  ctx: Context,
  read: ReadStreamFn<[PathSpec, number, number | null]> | null,
  counts: TailCounts,
): Promise<AsyncIterable<Uint8Array> | null> {
  if (read === null || counts.fromLine !== null) return null
  const mounts = mountsOf(ctx)
  const found = await regularInput(ctx.stdin, mounts)
  const where = found?.[0].named() ?? null
  if (found === null || where === null || !mounts?.answers(where, 'read_range')) {
    return null
  }
  const [stdin, offset, size] = found
  const path = PathSpec.fromStrPath(where)
  const windows = held(read, stdin)
  let source: AsyncIterable<Uint8Array> | null
  if (counts.fromByte !== null) {
    const start = Math.min(size, offset + Math.max(0, counts.fromByte - 1))
    source = rangedStream(windows, path, start, size)
  } else if (counts.byteCount !== null) {
    const start = Math.max(offset, size - Math.abs(counts.byteCount))
    source = rangedStream(windows, path, start, size)
  } else {
    try {
      source = await recordsFromEnd(
        windows,
        path,
        offset,
        size,
        Math.abs(counts.lines ?? 10),
        counts.terminator ?? 10,
      )
    } catch (err) {
      if (!(err instanceof NameLost)) throw err
      logger.debug?.(`tail reads ${where} through: it lost its name`, err.cause)
      return null
    }
    if (source === null) return null
  }
  return leftAtEnd(source, ctx.stdin ?? null, stdin, offset, size)
}

/**
 * `read` at the name standard input's file has as each window is asked, not
 * the one it had when tail began: a rename the line makes meanwhile moves it,
 * as a descriptor holds its file wherever the name goes. A window throws
 * `NameLost` where the name no longer leads to the file: the line removed it
 * or renamed another over it, its read finds nothing there (a removal
 * elsewhere in the line), or it comes back short of the length tail measured.
 * Mirrors Python's _held.
 */
export function held(
  read: ReadStreamFn<[PathSpec, number, number | null]>,
  stdin: Pick<SeekableInput, 'named'>,
): ReadStreamFn<[PathSpec, number, number | null]> {
  return async function* (_path: PathSpec, offset: number, size: number | null) {
    const name = stdin.named()
    if (name === null) throw new NameLost(offset)
    let got = 0
    try {
      for await (const part of chunks(read(PathSpec.fromStrPath(name), offset, size))) {
        got += part.byteLength
        yield part
      }
    } catch (err) {
      if (!isEnoent(err)) throw err
      throw new NameLost(offset + got, { cause: err })
    }
    if (size !== null && got < size) throw new NameLost(offset + got)
  }
}

/** A tail of standard input, then its offset at the file's end, as the tail
 * that seeks there leaves it, however the reader left. A file that loses its
 * name partway (`NameLost`) is read on through the descriptor to its end, as
 * GNU's reads the file it holds whatever its name: what tail promised comes
 * whole, or the descriptor's own read fails. `given` is standard input as the
 * command has it, which reads the descriptor on from `offset`, where reading
 * stood when tail began. Mirrors Python's _left_at_end. */
async function* leftAtEnd(
  source: AsyncIterable<Uint8Array>,
  given: ByteSource | null,
  stdin: SeekableInput,
  offset: number,
  size: number,
): AsyncGenerator<Uint8Array> {
  let through = false
  try {
    try {
      yield* source
    } catch (err) {
      if (!(err instanceof NameLost)) throw err
      logger.debug?.(
        `tail reads standard input on from ${String(err.offset)}: its file lost its name`,
        err.cause,
      )
      through = true
      yield* readOn(given, err.offset - offset)
    }
  } finally {
    if (!through) await stdin.seekTo(size)
  }
}

/** Standard input read on from where it stands to its end, past its first
 * `skip` bytes. Mirrors Python's _read_on. */
async function* readOn(given: ByteSource | null, skip: number): AsyncGenerator<Uint8Array> {
  let left = skip
  for await (const part of chunks(resolveSource(given))) {
    if (left >= part.byteLength) {
      left -= part.byteLength
      continue
    }
    yield left > 0 ? part.subarray(left) : part
    left = 0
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
  yield* tail(box === undefined ? read(path) : counted(read(path), box), counts)
}

// A source passed through, with how many bytes it gave left in `box`.
async function* counted(
  source: AsyncIterable<Uint8Array>,
  box: { end: number },
): AsyncIterable<Uint8Array> {
  box.end = 0
  for await (const chunk of source) {
    box.end += chunk.byteLength
    yield chunk
  }
}

async function* tail(source: ByteSource, rawCounts: TailCounts): AsyncIterable<Uint8Array> {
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
  } finally {
    await closeStream(engine)
    await input.return?.(undefined)
  }
}

// Each opened operand's tail under its header. An unread operand (a
// directory) prints only its header; a read that fails once the stat passed
// is reported and the next operand still prints. Mirrors Python's
// `tail_multi`.
async function* tailMulti(
  paths: readonly (PathSpec | string)[],
  read: ReadStreamFn,
  counts: TailCounts,
  showHeaders: boolean,
  unread: ReadonlyMap<string, string>,
  io: IOResult,
  selected = false,
  ends = false,
): AsyncIterable<Uint8Array> {
  let printed = 0
  for (const p of paths) {
    if (typeof p === 'string') {
      await say(io, p)
      continue
    }
    let pending = showHeaders ? operandHeader(p, printed > 0) : null
    if (unread.has(p.rawPath)) {
      if (pending !== null) {
        yield pending
        printed++
      }
      await say(io, unread.get(p.rawPath) ?? '')
      continue
    }
    const source = read(p)
    try {
      for await (const part of selected ? chunks(source) : tail(source, counts)) {
        if (pending !== null) {
          yield pending
          pending = null
        }
        yield part
      }
      if (pending !== null) yield pending
      printed++
    } catch (err) {
      if (!isFsError(err)) throw err
      await reportFsError(io, 'tail', p, err)
      if (pending !== null && isReadFailure(err)) {
        yield pending
        printed++
      }
      // A read error in a one-pass print ends tail (readEnds), the later
      // operands unsaid.
      if (ends && isReadFailure(err)) return
    } finally {
      await closeQuietly(source)
    }
  }
}

// Print each operand's tail, then keep printing what it gains. GNU tail
// -f is a poll: every -s seconds each followed file is stat'ed, bytes
// past the last position are printed under that file's header when the
// previous output was another file's, and a size that shrank is `file
// truncated` and a restart from the top. An operand whose first read
// fails after its stat passed is a failed open, reported as one and,
// under --retry, waited for like a file that was never there. A file that
// goes away later is dropped with `has become inaccessible` under
// --follow=name; --retry
// keeps polling for it (and for one that was never there) and announces
// `has appeared` when it turns up, reading it from the start as GNU does
// after a rotation. The loop ends only when nothing is left to follow
// (`no files remaining`, exit 1), when --pid's process is gone (a poll that
// finds nothing new looks, and once it is gone one more poll reads what it
// wrote last), or when the caller's signal fires, which is how `timeout` and
// a killed job end it. The first print is a plain tail's (`tailFile`),
// printed as it is read, so a count from the end reads only the end where
// the backend reads windows; the polls go on from where it ended. Its first
// bytes are the open: a read that fails before them is a failed open, and
// one that fails later is reported and the file dropped the same way. A read
// error (READ_FAILURES) is not a failed open, since the operand opened: its
// header prints, and under readEnds it ends tail there, exit 1, nothing
// followed. The first print goes in operand order, each operand's stderr lines
// (`notes`, by index in `order`, where an operand that did not open is its
// line) said at its turn, as GNU's first pass says them. A poll
// reads only the bytes past where the last one ended where the backend reads
// windows. Elsewhere it reads the file whole, as a stream that skips what was
// shown and prints the rest as it comes, so it holds a chunk rather than the
// file. A file whose stat carries no size (a backend that cannot know one
// without reading reports null, never a guess) is polled the same way, from
// where the last poll ended, and measured by that read, rather than a follow
// that never prints.
// State is per operand, not per path: `tail -f f f` prints what
// f gains twice, under a header each time, as GNU does. Standard input is
// printed once and never followed: POSIX has tail ignore -f on a pipe, and
// GNU extends that to every `-` operand; a line that named nothing else has
// nothing left to wait for, so it ends there, without `no files remaining`.
// A standard input whose read fails (a directory) cannot be followed either,
// and GNU says so (`cannot follow end of this type of file`), then ends with
// `no files remaining` when nothing else is left.
// An unread operand (a directory) prints its header and is not followed.
// One file followed by descriptor, under a count of lines from the end, is
// asked of the mount's `follow` first: a mount that is told about new lines
// (a change stream), or can be asked for only the new ones every -s seconds,
// hands over the last lines and then each new one as it lands, so the file is
// not read again on each poll and the two meet at one point; a line with a
// --pid polls, since only a poll can look for the process.
async function* follow(
  order: readonly (PathSpec | string)[],
  pending: readonly [PathSpec, string][],
  notes: ReadonlyMap<number, string>,
  firstPrint: (p: PathSpec, box: { end: number }) => AsyncGenerator<Uint8Array>,
  pollStream: ReadStreamFn,
  stat: StatFn,
  readRange: ReadStreamFn<[PathSpec, number, number | null]> | null,
  showHeaders: boolean,
  flags: FollowFlags,
  io: IOResult,
  signal: AbortSignal | undefined,
  unread: ReadonlySet<string>,
  onlyStdin: boolean,
  ends: boolean,
  followLines: number | null = null,
  followOp?: (
    p: PathSpec,
    n: number,
    interval: number,
  ) => Promise<AsyncIterable<Uint8Array> | null>,
  processes?: SessionProcesses,
): AsyncGenerator<Uint8Array> {
  const writer = flags.pid === 0 ? null : flags.pid
  const positions = new Map<number, number>()
  let added: AsyncIterable<Uint8Array> | null = null
  const active: [number, PathSpec][] = []
  order.forEach((p, i) => {
    if (typeof p !== 'string') active.push([i, p])
  })
  const opened = active.length
  const waiting: [number, PathSpec, string][] = pending.map(([p, how], i) => [
    order.length + i,
    p,
    how,
  ])
  const unsaid = new Map(notes)
  let last: number | null = null
  let gaveUp = false
  const tell = (slot: number): void => {
    const line = unsaid.get(slot)
    if (line === undefined) return
    unsaid.delete(slot)
    note(io, line)
  }
  // A failed open is waited for under --retry; a read error ends tail under
  // readEnds, and a standard input that cannot be read cannot be followed.
  // True when tail ends here.
  const dropped = async (entry: [number, PathSpec], err: unknown): Promise<boolean> => {
    await reportFsError(io, 'tail', entry[1], err)
    active.splice(active.indexOf(entry), 1)
    if (isReadFailure(err) && ends) {
      unsaid.clear()
      return true
    }
    if (isReadFailure(err) && isStdin(entry[1])) {
      gaveUp = true
      note(
        io,
        `tail: ${shellQuote(STDIN_HEADER_NAME)}: cannot follow end of this type of file` +
          (flags.retry ? '\n' : '; giving up on this name\n'),
      )
    } else if (flags.retry) {
      waiting.push([entry[0], entry[1], APPEARED])
    }
    return false
  }
  // A path that went away, whether its stat failed or the read right after it
  // did (a rotation between the two). Only name-following notices; under a
  // descriptor --retry covers the initial open alone, as in GNU, which words
  // the loss as an inaccessible name only when it means to wait for it.
  const vanished = (entry: [number, PathSpec], err: unknown): void => {
    if (!flags.byName) return
    const [slot, p] = entry
    const strerror = fsStrerror(err) ?? posixPhrase('ENOENT')
    note(
      io,
      flags.retry
        ? `tail: '${p.rawPath}' has become inaccessible: ${strerror}\n`
        : `tail: ${shellQuote(p.rawPath)}: ${strerror}\n`,
    )
    active.splice(active.indexOf(entry), 1)
    if (flags.retry) waiting.push([slot, p, APPEARED])
  }
  try {
    for (const [slot, p] of order.entries()) {
      if (typeof p === 'string') {
        tell(slot)
        continue
      }
      const entry = active.find(([s]) => s === slot)
      if (entry === undefined) continue
      if (unread.has(p.rawPath)) {
        if (showHeaders) yield operandHeader(p, last !== null)
        last = slot
        active.splice(active.indexOf(entry), 1)
        tell(slot)
        continue
      }
      const box = { end: 0 }
      let printed: AsyncGenerator<Uint8Array> | null = null
      let head: IteratorResult<Uint8Array> | null = null
      let failed = false
      let failure: unknown = null
      try {
        if (
          followOp !== undefined &&
          followLines !== null &&
          opened === 1 &&
          pending.length === 0 &&
          !flags.byName &&
          writer === null &&
          !isStdin(p)
        ) {
          added = await followOp(p, followLines, flags.interval)
        }
        // A follow's stream holds the first print too.
        if (added === null) {
          printed = firstPrint(p, box)
          head = await printed.next()
        }
      } catch (err) {
        await closeQuietly(added)
        added = null
        await printed?.return(undefined)
        if (!isFsError(err)) throw err
        failed = true
        failure = err
      }
      if (failed && !isReadFailure(failure)) {
        // There is no handle to hold, so this first read is the open: one
        // that fails after the operand's stat passed is GNU's failed open,
        // reported the way the stat's failure would have been, and under
        // --retry waited for like a file that was never there (this is the
        // initial open that a descriptor follow's --retry covers).
        await dropped(entry, failure)
        continue
      }
      const header = showHeaders ? operandHeader(p, last !== null) : null
      last = slot
      if (failed) {
        // A read error: the operand opened, so its header prints, after the
        // report, as a reader may stop at the header.
        const stop = await dropped(entry, failure)
        if (header !== null) yield header
        if (stop) return
        continue
      }
      if (printed === null) {
        if (header !== null) yield header
        continue
      }
      // The header goes out inside the scope that closes the opened read, so
      // a reader that stops at the header closes it too.
      try {
        if (header !== null) yield header
        if (head !== null && head.done !== true) yield head.value
        for await (const chunk of printed) yield chunk
      } catch (err) {
        if (!isFsError(err)) throw err
        if (await dropped(entry, err)) return
        continue
      } finally {
        await printed.return(undefined)
      }
      positions.set(slot, box.end)
    }
    if (added !== null) {
      // A stream waits for the next line, so an abort ends the wait rather
      // than the next line.
      const lines = added[Symbol.asyncIterator]()
      try {
        for (;;) {
          const next = await abortable(lines.next(), signal)
          if (next.done === true) break
          yield next.value
        }
      } catch (err) {
        if (hasAborted(signal)) return
        throw err
      }
      note(io, 'tail: no files remaining\n')
      io.exitCode = 1
      return
    }
  } finally {
    // The stream follow opened holds the mount busy, so it closes however
    // the print ends, a reader that stops early included; it may be
    // waiting for the next line, so the close is not waited on.
    if (added !== null) void closeQuietly(added as AsyncIterableIterator<Uint8Array>)
    // A reader that stopped early still gets the lines it did not reach, as
    // tailMulti says them.
    if (unsaid.size > 0) note(io, [...unsaid.values()].join(''))
  }
  for (const entry of active.filter(([, p]) => isStdin(p))) active.splice(active.indexOf(entry), 1)
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- dropped sets it during the first pass
  if (onlyStdin && !gaveUp) return
  let gone = false
  let idle = true
  while ((active.length > 0 || waiting.length > 0) && !hasAborted(signal)) {
    if (writer !== null && idle) {
      if (gone) return
      gone = !writerRuns(processes, writer)
    }
    if (!gone) await pause(flags.interval, signal)
    if (hasAborted(signal)) return
    idle = true
    for (const entry of [...waiting]) {
      const [slot, p, how] = entry
      let found: FileStat
      try {
        found = await stat(p)
      } catch (err) {
        if (!isFsError(err)) throw err
        // The name is gone now, so whatever stands there next has
        // appeared, whatever stood there before.
        if (how !== APPEARED) waiting.splice(waiting.indexOf(entry), 1, [slot, p, APPEARED])
        continue
      }
      if (found.type === FileType.DIRECTORY) continue
      note(io, `tail: '${p.rawPath}' ${how}\n`)
      waiting.splice(waiting.indexOf(entry), 1)
      active.push([slot, p])
      positions.set(slot, 0)
    }
    for (const entry of [...active]) {
      const [slot, p] = entry
      const box = { end: positions.get(slot) ?? 0 }
      let grown: AsyncGenerator<Uint8Array> | null = null
      let piece: IteratorResult<Uint8Array> | null = null
      try {
        const current = await stat(p)
        if (current.type !== FileType.DIRECTORY) {
          grown = catchUp(pollStream, readRange, io, p, current.size, box)
          // The first pull is the read: one that finds the path gone or a
          // directory there answers here.
          piece = await grown.next()
        }
      } catch (err) {
        if (!isFsError(err)) throw err
        if (!isEisdir(err)) {
          vanished(entry, err)
          continue
        }
        grown = null
      }
      if (grown === null) {
        // A directory replaced the file: name-following gives the name
        // up, or under --retry waits for a file to stand there again; a
        // descriptor follow prints nothing, as GNU's does while it holds
        // the old descriptor.
        if (!flags.byName) continue
        const line = `tail: '${p.rawPath}' has been replaced with an untailable file`
        note(io, line + (flags.retry ? '\n' : '; giving up on this name\n'))
        active.splice(active.indexOf(entry), 1)
        if (flags.retry) waiting.push([slot, p, ACCESSIBLE])
        continue
      }
      // What the file gained goes out as it is read, so the read closes
      // however the print ends, a reader that stops early included; a read
      // that fails partway keeps what it printed.
      try {
        while (piece !== null && piece.done !== true) {
          if (showHeaders && last !== slot) yield operandHeader(p, true)
          last = slot
          idle = false
          yield piece.value
          piece = await grown.next()
        }
      } catch (err) {
        if (!isFsError(err)) throw err
        vanished(entry, err)
      } finally {
        await grown.return(undefined)
      }
      positions.set(slot, box.end)
    }
  }
  if (hasAborted(signal)) return
  note(io, 'tail: no files remaining\n')
  io.exitCode = 1
}

// Whether --pid's process still runs, as kill(pid, 0) answers: one the
// session cannot see is gone, and one it sees but may not signal still runs.
function writerRuns(processes: SessionProcesses | undefined, pid: number): boolean {
  if (processes === undefined) return false
  try {
    return processes.probe(pid)
  } catch (err) {
    if ((err as { code?: string }).code === 'EPERM') return true
    throw err
  }
}

// Sort the operands that did not open into the ones --retry waits for and
// the ones tail gives up on, wording the latter. A directory cannot be
// followed. Without --retry that is `giving up on this name`; with it
// GNU drops the suffix, and under --follow=name keeps polling the name
// until something tailable replaces it, announced as `has become
// accessible` rather than the `has appeared` a missing file gets. Answers the
// operands --retry waits for, each with its notice, and the line each given-up
// operand adds after its own, by its spelling.
async function unfollowable(
  paths: readonly PathSpec[],
  opened: ReadonlySet<string>,
  stat: StatFn,
  flags: FollowFlags,
): Promise<[[PathSpec, string][], Map<string, string>]> {
  const pending: [PathSpec, string][] = []
  const refusals = new Map<string, string>()
  for (const p of paths) {
    if (opened.has(p.virtual)) continue
    let isDir: boolean
    try {
      isDir = (await stat(p)).type === FileType.DIRECTORY
    } catch (err) {
      if (!isFsError(err)) throw err
      if (!isEisdir(err)) {
        if (flags.retry) pending.push([p, APPEARED])
        continue
      }
      isDir = true
    }
    if (!isDir) continue
    const line = `tail: ${shellQuote(p.rawPath)}: cannot follow end of this type of file`
    if (!flags.retry) {
      refusals.set(p.rawPath, `${line}; giving up on this name\n`)
      continue
    }
    refusals.set(p.rawPath, `${line}\n`)
    if (flags.byName) pending.push([p, ACCESSIBLE])
  }
  return [pending, refusals]
}

const RETRY_IGNORED = 'tail: warning: --retry ignored; --retry is useful only when following\n'
const RETRY_INITIAL = 'tail: warning: --retry only effective for the initial open\n'
const PID_IGNORED = 'tail: warning: PID ignored; --pid=PID is useful only when following\n'
// What tail's scan reads, each value where it was typed.
const SCANNED = ['lines', 'bytes', 'sleep_interval', 'pid', 'max_unchanged_stats', 'follow']
// A name is what -F follows, and standard input has none.
const STDIN_BY_NAME = "tail: cannot follow '-' by name\n"
// What a waited-for name is announced as when it turns up: a missing file
// has appeared, an untailable one (a directory) has become accessible.
const APPEARED = 'has appeared;  following new file'
const ACCESSIBLE = 'has become accessible'

export interface TailFlags {
  readonly counts: TailCounts
  readonly quiet: boolean
  readonly verbose: boolean
  readonly following: FollowFlags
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
      note(io, 'tail: no files remaining\n')
      io.exitCode = 1
      return [null, io]
    }
    if (!followed) {
      if (opened.length === 0) return [null, io]
      return [
        tailMulti(
          order,
          (p) =>
            tailFile(p, stream, seekSize, readRange, lastLines, counts, undefined, () =>
              tailInput(ctx, readRange, counts),
            ),
          counts,
          showHeaders,
          unreadLines,
          io,
          true,
          ends,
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
