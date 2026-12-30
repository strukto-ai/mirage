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

import { isStdin, operandHeader, showsHeaders } from '../utils/stream.ts'
import { stdinStream, stdinStat } from '../utils/stream.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import { fsError, isFsError, isReadFailure } from '../../../errors/fs.ts'
import {
  type FileStat,
  FileType,
  Limit,
  type PathSpec,
  type StatFn,
  type ReadStreamFn,
} from '../../../types.ts'
import type { Context } from '../../types.ts'
import { CHAR_DEVICE_MAX_BYTES } from '../utils/constants.ts'
import { asyncChain, closeQuietly } from '../../../io/stream.ts'
import { chunks } from '../../../io/cooperative.ts'
import { MemoryExhausted } from '../../../io/errors.ts'
import { checkMemory, memoryRoom } from '../../../io/memory.ts'
import { SharedInput } from '../../../io/async_line_iterator.ts'
import { YieldBudget } from '../../../io/yield_budget.ts'
import { truncateStream } from '../utils/limit.ts'
import { mountsOf } from '../utils/links.ts'
import { operandLines, operandsIo, reportFsError, say, splitOpened } from '../utils/operands.ts'
import { resolveSource } from '../utils/stream.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { REFUSED } from '../../spec/constants.ts'
import { type FlagValue } from '../../spec/types.ts'
import { specOf } from '../../spec/builtins.ts'
import { revisionFor } from '../../../observe/context.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { loopRefused, refused, scan } from '../../../rs/scan.ts'
import { closeStream, openStream } from '../../../rs/stream.ts'
import { progress } from '../../../rs/select.ts'
import { CHUNK_SIZE } from '../../../io/constants.ts'

export interface HeadFlags {
  readonly lines: number
  readonly bytesMode: number | null
  readonly quiet: boolean
  readonly verbose: boolean
  readonly zeroTerminated: boolean
}

/**
 * What head refuses among the options typed before a refused word: its stderr
 * and exit status, or null when nothing before the word is refused.
 * `refusals` are the parser's, each as how many tape entries it read before it
 * and the line getopt printed for it; head's loop stops at the first.
 *
 * GNU head checks each count as its getopt loop takes it, and the loop stops
 * at the first word getopt refuses, so `head -n x --nope` refuses the count.
 * Mirrors loop_refusal in head.py.
 */
export function loopRefusal(
  ctx: Context,
  refusals: readonly (readonly [number, string])[],
): [Uint8Array, number] | null {
  const fl = new FlagView(ctx.flags, specOf('head'))
  const typed = fl.textsBefore(refusals[0]?.[0] ?? 0, 'lines', 'bytes')
  return loopRefused('head', [...typed, [REFUSED, '']])
}

/**
 * head's options, -n and -c read by mirage-rs before any operand is resolved:
 * the flags, or head's refusal of a count. Mirrors Python's `parse_flags`.
 */
export function parseFlags(bag: Record<string, FlagValue>): HeadFlags | IOResult {
  const fl = new FlagView(bag, specOf('head'))
  const typed = fl.texts('lines', 'bytes')
  let values
  try {
    values = scan('head', typed)
  } catch (err) {
    if (!(err instanceof StreamRefusal)) throw err
    return refused(err)
  }
  const { lines, bytes } = values
  if (
    (lines !== null && typeof lines !== 'number') ||
    (bytes !== null && typeof bytes !== 'number')
  ) {
    throw new Error(`head: mirage-rs read -n/-c as ${JSON.stringify(values)}`)
  }
  // Validate every count, then use the unit specified last.
  const unit = typed.at(-1)?.[0]
  // The last of -q and -v decides, as in GNU head.
  const headers = fl.typedOrder('quiet', 'silent', 'verbose').at(-1)
  return {
    lines: unit === 'bytes' ? 10 : (lines ?? 10),
    bytesMode: unit === 'lines' ? null : bytes,
    quiet: headers === 'quiet' || headers === 'silent',
    verbose: headers === 'verbose',
    zeroTerminated: fl.asBool('zero_terminated'),
  }
}

async function* headStream(
  source: AsyncIterable<Uint8Array>,
  lines: number,
  bytesMode: number | null,
  zeroTerminated = false,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const count = bytesMode ?? lines
  const engine = await openStream('select', {
    mode: count >= 0 ? 'first' : 'except_last',
    unit: bytesMode === null ? 'records' : 'bytes',
    count: String(Math.abs(count)),
    terminator: zeroTerminated ? 0 : 10,
  })
  const pulls = chunks(source, signal, false)
  const budget = new YieldBudget(signal)
  try {
    if (engine.done()) return
    for await (const chunk of pulls) {
      const paused = budget.run()
      if (paused !== undefined) await paused
      let selected = 0
      for (let offset = 0; offset < chunk.byteLength; offset += CHUNK_SIZE) {
        let output = engine.feed(chunk.subarray(offset, offset + CHUNK_SIZE))
        for (;;) {
          const done = engine.done()
          if (done && source instanceof SharedInput && source.seekable) {
            const { consumed } = progress(engine)
            source.lines.unread(chunk.subarray(offset + consumed))
          }
          if (count >= 0) selected += output.byteLength
          else if (output.byteLength > 0) yield output
          if (done) {
            if (selected > 0) yield chunk.subarray(0, selected)
            return
          }
          if (!engine.busy()) break
          const paused = budget.run()
          if (paused !== undefined) await paused
          output = engine.drain()
        }
        const paused = budget.run()
        if (paused !== undefined) await paused
      }
      if (count < 0) checkMemory(progress(engine).retained)
      if (selected > 0) yield chunk.subarray(0, selected)
    }
    const tail = engine.finish()
    if (tail.byteLength > 0) yield tail
    while (engine.busy()) {
      const paused = budget.run()
      if (paused !== undefined) await paused
      const output = engine.drain()
      if (output.byteLength > 0) yield output
    }
  } finally {
    await closeStream(engine)
    await pulls.return?.(undefined)
  }
}

async function* headMulti(
  stream: ReadStreamFn,
  paths: readonly (PathSpec | string)[],
  lines: number,
  bytesMode: number | null,
  showHeaders: boolean,
  zeroTerminated: boolean,
  unread: ReadonlyMap<string, string>,
  refused: ReadonlySet<string>,
  io: IOResult,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  let printed = false
  for (const p of paths) {
    if (typeof p === 'string') {
      await say(io, p)
      continue
    }
    // A directory opened: its header prints, then its read fails.
    const body = unread.has(p.rawPath)
      ? null
      : headStream(stream(p), lines, bytesMode, zeroTerminated, signal)
    try {
      // The first pull opens the file, and `stream` names in `refused` one
      // whose open it refused, which prints no header, as GNU opens a file
      // before it heads it.
      const first = await body?.next()
      if (showHeaders && !refused.has(p.virtual)) {
        yield operandHeader(p, printed)
        printed = true
      }
      if (body === null) {
        await say(io, unread.get(p.rawPath) ?? '')
        continue
      }
      if (first === undefined || first.done === true) continue
      yield first.value
      for (let next = await body.next(); next.done !== true; next = await body.next()) {
        yield next.value
      }
    } finally {
      await closeQuietly(body)
    }
  }
}

/**
 * Run head over resolved operands, GNU semantics. A line count (`-n N`, or
 * the default 10) is asked of `firstLines` first, so a mount that can fetch
 * the start of a file on its own (a `LIMIT` on a table) does not send the
 * rest. The opening stat selects byte prefixes even when the length is
 * unknown. Only resume a range when the mount can hold every window to
 * the same version and the length is known. Otherwise use one bounded
 * request or a single stream through EOF. Mirrors Python's
 * `head_generic`; `parsed` holds the options, read before the operands were.
 */
export async function headGeneric(
  parsed: HeadFlags,
  paths: PathSpec[],
  ctx: Context,
  stat: StatFn,
  stream: ReadStreamFn,
  firstLines?: (p: PathSpec, n: number) => Promise<Uint8Array | null>,
  readRange?: ReadStreamFn<[PathSpec, number, number | null]>,
): Promise<CommandOutput> {
  stat = stdinStat(stat)
  stream = stdinStream(stream, ctx.stdin)
  if (paths.length > 0) {
    const showHeaders = showsHeaders(parsed.verbose, parsed.quiet, paths.length)
    const count = parsed.bytesMode
    const devices = new Set<PathSpec>()
    const prefixes = new Map<PathSpec, boolean>()
    const mounts = readRange === undefined ? undefined : mountsOf(ctx)
    const rememberStat = async (p: PathSpec): Promise<FileStat> => {
      const info = await stat(p)
      if (count === null && info.type === FileType.CHAR_DEVICE) {
        devices.add(p)
      } else if (
        readRange !== undefined &&
        count !== null &&
        count > 0 &&
        info.type === FileType.FILE &&
        (info.size === null || count < info.size)
      ) {
        prefixes.set(
          p,
          info.size !== null &&
            !!info.fingerprint &&
            mounts?.answers(p.virtual, 'read_versioned_range') === true,
        )
      }
      return info
    }
    const [order, unread] = await splitOpened(paths, rememberStat, 'head')
    const lines = operandLines(order, unread)
    if (order.every((p) => typeof p === 'string')) {
      return [null, operandsIo([...lines.values()].join(''))]
    }
    const io = new IOResult({ exitCode: lines.size > 0 ? 1 : 0 })
    const refused = new Set<string>()
    const pushed = parsed.bytesMode === null && !parsed.zeroTerminated && parsed.lines > 0
    const sourceFor = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
      try {
        if (devices.has(p)) {
          yield* truncateStream(stream(p), io, new Limit({ maxBytes: CHAR_DEVICE_MAX_BYTES }))
          return
        }
        if (pushed && firstLines !== undefined && !isStdin(p)) {
          const lines = await firstLines(p, parsed.lines)
          if (lines !== null) {
            yield lines
            return
          }
        }
        if (
          readRange !== undefined &&
          count !== null &&
          prefixes.has(p) &&
          revisionFor(p.virtual) === null
        ) {
          const pinned = prefixes.get(p)
          let offset = 0
          while (offset < count) {
            const width = Math.min(1 << 20, count - offset, memoryRoom() ?? Infinity)
            if (!pinned && width < count) {
              yield* stream(p)
              return
            }
            if (width === 0) throw new MemoryExhausted()
            const start = offset
            for await (const chunk of readRange(p, offset, width)) {
              offset += chunk.byteLength
              yield chunk
            }
            if (!pinned) return
            if (offset === start) throw fsError(p, 'EIO')
          }
          return
        }
        yield* stream(p)
      } catch (err) {
        if (!isFsError(err)) throw err
        // Reported as it happens, so a reader that stops at the header still
        // leaves the status; the next operand still prints. One whose open was
        // refused prints no header; a read that fails once the stat passed (a
        // table past its read cap) keeps it.
        if (!isReadFailure(err)) refused.add(p.virtual)
        await reportFsError(io, 'head', p, err)
      }
    }
    // The line's one standard input on a directory, read from where the last
    // reader left it and never closed: the read it refuses is reported like
    // any operand's, after its header. Any other is handed over itself, so a
    // file's keeps what head leaves of it for the next reader. Mirrors
    // Python's shared.
    const shared = async function* (p: PathSpec, stdin: SharedInput): AsyncIterable<Uint8Array> {
      const chunks = stdin[Symbol.asyncIterator]()
      for (;;) {
        let next: IteratorResult<Uint8Array>
        try {
          next = await chunks.next()
        } catch (err) {
          if (!isFsError(err) || !isReadFailure(err)) throw err
          await reportFsError(io, 'head', p, err)
          return
        }
        if (next.done === true) return
        yield next.value
      }
    }
    return [
      headMulti(
        (path) =>
          isStdin(path) && ctx.stdin instanceof SharedInput
            ? ctx.stdin.directory === null
              ? ctx.stdin
              : shared(path, ctx.stdin)
            : sourceFor(path),
        order,
        parsed.lines,
        parsed.bytesMode,
        showHeaders,
        parsed.zeroTerminated,
        unread,
        refused,
        io,
        ctx.signal,
      ),
      io,
    ]
  }
  const source = resolveSource(ctx.stdin)
  const body = headStream(source, parsed.lines, parsed.bytesMode, parsed.zeroTerminated, ctx.signal)
  // -v heads a stdin nobody named with the name it gives `-`.
  return [
    parsed.verbose && !parsed.quiet ? asyncChain([operandHeader(null), body]) : body,
    new IOResult(),
  ]
}
