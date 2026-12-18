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

import { isStdin, operandHeader, rangedStream } from '../../utils/stream.ts'
import { closeQuietly, sliceStream, type OutputStream } from '../../../../io/stream.ts'
import { abortable, hasAborted } from '../../../../utils/abort.ts'
import { materialize, type ByteSource, type IOResult } from '../../../../io/types.ts'
import {
  FileType,
  type FileStat,
  type PathSpec,
  type ReadStreamFn,
  type StatFn,
} from '../../../../types.ts'
import type { SessionProcesses } from '../../../../execution/process/session.ts'
import { enoent, fsStrerror, isEisdir, isFsError, isReadFailure } from '../../../../errors/fs.ts'
import { shellQuote } from '../../../../utils/quote.ts'
import { reportFsError } from '../../utils/operands.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { chunks } from '../../../../io/cooperative.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { STDIN_HEADER_NAME } from '../../utils/constants.ts'
import type { FollowFlags } from './types.ts'

// What a waited-for name is announced as when it turns up: a missing file
// has appeared, an untailable one (a directory) has become accessible.
const APPEARED = 'has appeared;  following new file'

const ACCESSIBLE = 'has become accessible'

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

// A source passed through, with how many bytes it gave left in `box`.
export async function* counted(
  source: AsyncIterable<Uint8Array>,
  box: { end: number },
): AsyncIterable<Uint8Array> {
  box.end = 0
  for await (const chunk of source) {
    box.end += chunk.byteLength
    yield chunk
  }
}

/**
 * A follow poll's stat: what the backend holds now, at the dispatcher, past the
 * mount's index and past the stat the command's freshness probe kept: the poll
 * looks for exactly the change neither has yet. Mirrors Python's `polled_stat`.
 */
export async function polledStat(dispatch: DispatchFn, p: PathSpec): Promise<FileStat> {
  const [found] = await dispatch('stat', p, [], { fresh: true })
  if (found === null || found === undefined) throw enoent(p)
  return found as FileStat
}

/**
 * A follow poll's ranged read: what the backend holds now in a window, at the
 * dispatcher. A direct read, never served from the file cache nor kept in it:
 * the poll looks for exactly the bytes a cached copy does not have yet. Mirrors
 * Python's `polled_window`.
 */
export async function* polledWindow(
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
 * `polledWindow` is. Mirrors Python's `polled_read`.
 */
export async function* polledRead(dispatch: DispatchFn, p: PathSpec): AsyncGenerator<Uint8Array> {
  const [data] = await dispatch('read', p, [], { filetype: null, direct: true, stream: true })
  yield* chunks(data as ByteSource)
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
export async function* follow(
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
export async function unfollowable(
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
