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

import { chunks } from '../../io/cooperative.ts'
import { followedTarget } from '../../commands/builtin/utils/paths.ts'
import { regularSize } from '../../commands/builtin/utils/stream.ts'
import { PipeClosed } from '../../io/errors.ts'
import { OpReport, type ByteSource, type OpenedStat } from '../../io/types.ts'
import { ByteWriter } from '../../io/writer.ts'
import type { FileDescription, OpenFiles } from '../../shell/descriptors.ts'
import {
  bindCaller,
  currentCaller,
  DEFAULT_UMASK,
  getCurrentEvaluation,
  runLanding,
} from '../../context/session_context.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { FileStat, FileType, PathSpec } from '../../types.ts'
import { ZERO_CHUNK_SIZE } from '../../core/dev/constants.ts'
import { isAborting, isFsError } from '../../errors/fs.ts'
import { SyncModeNotImplementedError } from '../../machine/sync/errors.ts'
import {
  asyncChain,
  closeQuietly,
  counted,
  drain,
  OutputStream,
  sliceStream,
} from '../../io/stream.ts'
import type { SessionState } from '../session/session.ts'
import { hasAborted, makeAbortError, settledWithin } from '../../utils/abort.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.executor.create')

/**
 * Write or append, giving a newly created file the umask's mode.
 *
 * Every shell path that opens a file for writing goes through here, so
 * `echo x > f` and `exec > f` agree about the mode a fresh file gets:
 * 0666 masked by the session's umask, which is what `open(2)` with
 * `O_CREAT` does. Living in one place is the point; the two callers had
 * drifted while it was private to one of them.
 *
 * The existence probe runs only under a non-default umask, because that
 * is the one case the answer changes anything: a fresh file already
 * renders as 644, which is 0666 under bash's default mask. A mode that
 * cannot be written is swallowed and not fatal, since the bytes are
 * already there and the write is what the caller asked for.
 *
 * Returns the live pipe the open reached, directly or through a link, which
 * a descriptor goes on writing to whatever becomes of the name it was opened
 * by; null for anything else. Mirrors Python's create_file.
 */
export async function createFile(
  dispatch: DispatchFn,
  session: SessionState,
  scope: PathSpec,
  data: ByteSource,
  append = false,
): Promise<PathSpec | null> {
  let created = false
  if (session.umask !== DEFAULT_UMASK) {
    try {
      await dispatch('stat', scope)
    } catch (statErr) {
      if (!isFsError(statErr)) throw statErr
      created = true
    }
  }
  const report = new OpReport()
  await dispatch(append ? 'append' : 'write', scope, [data], {}, report)
  const pipe = await reachedPipe(dispatch, report.path)
  if (!created || pipe !== null) return pipe
  try {
    await dispatch('setattr', scope, [], { mode: 0o666 & ~session.umask })
  } catch (modeErr) {
    if (!isFsError(modeErr)) throw modeErr
  }
  return null
}

/** The live pipe a write ran on, null when it ran on anything else. Mirrors Python's _reached_pipe. */
async function reachedPipe(dispatch: DispatchFn, path: string | null): Promise<PathSpec | null> {
  if (!path?.startsWith('/dev/fd/')) return null
  const scope = PathSpec.fromStrPath(path)
  let stat: unknown
  try {
    ;[stat] = await dispatch('stat', scope)
  } catch (err) {
    if (!isFsError(err)) throw err
    logger.debug?.(`written descriptor ${path} is gone: ${String(err)}`)
    return null
  }
  return stat instanceof FileStat && stat.type === FileType.FIFO ? scope : null
}

/**
 * Write through a shared open description and advance its offset.
 *
 * A write-only description lands at its offset with one `pwrite`, so it
 * needs no read of the file, as a write to a write-only descriptor needs none
 * (`exec 3>f; echo a >&3`). Its first write into a file still empty lands as
 * one stream instead (`firstWrite`). A read-write one (`<>`) still reads it:
 * that description was opened to read, and its own reader resumes over what
 * the write left. Writes through one description take turns, the first one
 * (which opens the file) included, as the kernel orders writes to an open
 * file: a background job writing alongside the shell neither reopens the
 * file nor lands on an offset another write has not advanced yet. A writer
 * killed while it waits for its turn writes nothing: a promise cannot be
 * cancelled, so the turn checks the writer's execution frame, as
 * Python's cancelled task leaves the queue. What a killed command wrote
 * before it stopped (`kept`) still lands, as Python's task writes on once
 * it has taken its cancel. A store that rewrites the file per pwrite rewrites
 * it once per write; writing nothing sends none, and a write that fails
 * advances the offset by what its store landed, as the dispatcher's report
 * counts it.
 */
export async function writeDescription(
  dispatch: DispatchFn,
  session: SessionState,
  file: FileDescription,
  data: ByteSource,
  replace = false,
  kept = false,
): Promise<void> {
  if (file.lost) {
    await drain(data)
    return
  }
  const emit = await inTurn(file, async () => {
    if (file.emit !== null) return file.emit
    const writer = getCurrentEvaluation()?.frame.abortSignal ?? undefined
    if (!kept && hasAborted(writer)) throw makeAbortError(writer)
    await writeOn(dispatch, session, file, data, replace)
    return null
  })
  if (emit !== null) for await (const part of chunks(data)) await emit(part)
}

/** Run `write` once every one before it has run. */
async function inTurn<T>(queue: { writing: Promise<void> }, write: () => Promise<T>): Promise<T> {
  const turn = queue.writing
  let done = (): void => undefined
  queue.writing = new Promise((resolve) => (done = resolve))
  try {
    await turn
    return await write()
  } finally {
    done()
  }
}

/** `writeDescription` once the write's turn has come. Mirrors Python's _write_on. */
async function writeOn(
  dispatch: DispatchFn,
  session: SessionState,
  file: FileDescription,
  data: ByteSource,
  replace: boolean,
): Promise<void> {
  if (file.source === null && (!file.opened || file.append || (replace && file.offset === 0))) {
    file.offset += await createCounted(dispatch, session, file.where, data, file.append)
    file.opened = true
    return
  }
  if (
    file.source === null &&
    file.offset === 0 &&
    (await firstWrite(dispatch, session, file, data))
  ) {
    return
  }
  if (!file.opened) {
    await createFile(dispatch, session, file.where, new Uint8Array(), file.append)
    file.opened = true
  }
  const start = file.offset + (file.source?.lines.position ?? 0)
  const parts = chunks(data)
  const first = await parts.next()
  const moved: [number] = [0]
  const report = new OpReport()
  try {
    if (data instanceof Uint8Array) {
      if (data.byteLength > 0) await dispatch('pwrite', file.where, [data, start], {}, report)
      moved[0] = data.byteLength
    } else if (first.done !== true) {
      const body = counted(asyncChain([first.value, parts]), moved)
      await dispatch('pwrite', file.where, [body, start], {}, report)
    }
  } catch (err) {
    moved[0] = Math.min(moved[0], report.bytes ?? 0)
    throw err
  } finally {
    await parts.return?.()
    if (moved[0] > 0) {
      file.offset = start + moved[0]
      if (file.source !== null) {
        const content = (await dispatch('read', file.where, [], { stream: true }))[0] as ByteSource
        file.source.lines = await file.source.lines.reopen(sliceStream(content, file.offset))
      }
    }
  }
}

// How long a stream's first bytes wait for more before they go out alone.
const SETTLE_SECONDS = 0.05

const streaming = new Set<string>()

/**
 * Land an opened description's first write into a file still empty as one
 * stream (`soleStream`), and answer whether it did. A stream that fails
 * leaves the offset at what landed. `data` is untouched when this answers
 * false. Mirrors Python's _first_write.
 */
async function firstWrite(
  dispatch: DispatchFn,
  session: SessionState,
  file: FileDescription,
  data: ByteSource,
): Promise<boolean> {
  return soleStream(dispatch, file, async (sole) => {
    if (!sole) return false
    try {
      file.offset = await createCounted(dispatch, session, file.where, data)
    } catch (err) {
      file.offset = await endOf(dispatch, file.where, 0)
      throw err
    }
    return true
  })
}

/**
 * Claim a description's file for a write at its end as one stream, and run
 * `write` with whether the file is claimed and ends at `offset`, where the
 * description stands. The same bytes from offset 0 in `pwrite` windows cost a
 * copy of the file each on a store whose `pwrite` rewrites it, so `cmd > f`
 * would move the file's size squared, and a slow command's would not show
 * until a window is full. The backing file (the store and its key, alike for
 * every workspace mounting that store) is claimed before the size is read and
 * kept until the stream ends, so another description of it writing meanwhile
 * takes the windows, which interleave as two descriptors do, instead of
 * replacing what this one wrote; a file in another store never contends.
 * Mirrors Python's sole_stream.
 */
export async function soleStream<T>(
  dispatch: DispatchFn,
  file: FileDescription,
  write: (sole: boolean) => Promise<T>,
  offset = 0,
): Promise<T> {
  const report = new OpReport()
  try {
    await dispatch('stat', file.where, [], { admit_only: true }, report)
  } catch (err) {
    if (!isFsError(err)) throw err
    logger.debug?.(`write target ${file.scope.rawPath} has no store: ${String(err)}`)
    return write(false)
  }
  const store = report.store ?? file.where.virtual
  if (streaming.has(store)) return write(false)
  streaming.add(store)
  try {
    return await write((await sizeOf(dispatch, file.where)) === offset)
  } finally {
    streaming.delete(store)
  }
}

/**
 * A stream's bytes when it ends with its first ones, as one command's output
 * does, which one write lands; else the stream, those bytes still ahead.
 * Mirrors Python's _settled.
 */
async function settled(source: ByteSource): Promise<ByteSource> {
  const parts = chunks(source)
  const first = await parts.next()
  if (first.done === true) return new Uint8Array()
  const coming = parts.next()
  if ((await settledWithin(coming, SETTLE_SECONDS)) && (await coming).done === true)
    return first.value

  async function* whole(): AsyncIterable<Uint8Array> {
    try {
      yield first.value as Uint8Array
      let part = await coming
      while (part.done !== true) {
        yield part.value
        part = await parts.next()
      }
    } finally {
      await parts.return?.()
    }
  }
  return whole()
}

/**
 * The files a level's commands write as they run, each through one stream,
 * whichever descriptor of it the bytes came on, so they keep their order. A
 * stream starts with the first bytes, so a command that writes the file itself
 * (`shuf -o f > f`) is not clobbered by an empty write, and each of its writes
 * takes all that came while the last one ran, so a loop's many small writes
 * cost a backend a few. An op of the line that reaches the file commits first
 * what went in (`hold`), so it finds it there as a descriptor's writes leave
 * it; what comes after starts a stream at the description's offset, for the
 * next op to find (`{ echo A; wc -l < f; echo B; wc -l < f; } > f`). Mirrors
 * Python's FileWriters.
 */
export class FileWriters implements OpenFiles {
  /** The first write that failed, and the file it was on. */
  failure: readonly [FileDescription, unknown] | null = null
  /** Whether one failed that was made where `set -e` ends the shell. */
  endedShell = false
  // Where the last such write not yet committed ends in its file.
  private readonly strict = new Map<FileDescription, number>()
  writing: Promise<void> = Promise.resolve()
  private readonly files = new Set<FileDescription>()
  private readonly opened = new Set<FileDescription>()
  private readonly taken = new Set<FileDescription>()
  // Opened by the level and written by nothing since.
  private readonly fresh = new Set<FileDescription>()
  // A file whose write failed, and how: the rest of its bytes go nowhere, each
  // write failing again, and its descriptor stands where its store stopped.
  private readonly broken = new Map<FileDescription, unknown>()
  private readonly landed = new Map<FileDescription, number>()
  private readonly streams = new Map<FileDescription, ByteWriter>()
  // The commits under way, which `keep` waits for: whoever asked for one may
  // have stopped waiting.
  private committing = 0
  private over = false

  constructor(
    private readonly dispatch: DispatchFn,
    private readonly session: SessionState,
  ) {}

  /** Whether `finish` has a file to let go. */
  get busy(): boolean {
    return this.streams.size > 0 || this.taken.size > 0 || this.committing > 0
  }

  /** The files written here, and those the shell's descriptors hold open. */
  *descriptions(): Iterable<FileDescription> {
    yield* this.files
    yield* this.session.openFiles()
  }

  /** Write a file the level opened, empty or to append to, through a stream from its start. */
  open(file: FileDescription): void {
    this.files.add(file)
    this.opened.add(file)
    this.fresh.add(file)
  }

  /** Whether a file is written through a stream here. */
  holds(file: FileDescription): boolean {
    return this.opened.has(file)
  }

  /**
   * Write bytes to a file a descriptor holds open, through a stream, which
   * every other write to the description joins meanwhile; into a pipe, or a file
   * open to read too, at once. Mirrors Python's write.
   */
  async write(file: FileDescription, data: Uint8Array): Promise<void> {
    if (!this.holds(file) && !file.pipe && file.source === null)
      await inTurn(file, () => {
        if (file.emit === null && !this.over) {
          file.emit = (more) => this.write(file, more)
          this.files.add(file)
          this.opened.add(file)
          this.taken.add(file)
        }
        return Promise.resolve()
      })
    if (await this.stream(file, data)) return
    try {
      await writeDescription(this.dispatch, this.session, file, data)
    } catch (error) {
      if (this.over) throw error
      if (this.session.errexitHolds) this.strict.set(file, file.offset + data.byteLength)
      this.failed(file, error)
    }
  }

  /**
   * Write bytes into a file's stream; false when it has none here, or `finish`
   * ended it while the write waited. Mirrors Python's stream.
   */
  async stream(file: FileDescription, data: Uint8Array): Promise<boolean> {
    return inTurn(this, async () => {
      if (!this.opened.has(file)) return false
      if (data.byteLength === 0 || file.lost) return true
      if (this.session.errexitHolds) this.strict.set(file, file.offset + data.byteLength)
      if (this.broken.has(file)) {
        this.failed(file, this.broken.get(file))
        return true
      }
      let writer = this.streams.get(file)
      if (writer === undefined) {
        // Another description of the file writes at its own offset.
        for (const other of [...this.streams.keys()])
          if (other.where.virtual === file.where.virtual) await this.commit(other)
        writer = this.start(file)
        this.streams.set(file, writer)
      }
      try {
        await writer.write(data)
        file.offset += data.byteLength
      } catch (error) {
        this.failed(file, error)
      }
      return true
    })
  }

  /** Commit what went into a file, for an op that reaches it. */
  async hold(file: FileDescription): Promise<void> {
    await inTurn(this, async () => {
      this.fresh.delete(file)
      await this.commit(file)
    })
  }

  /** Commit what went into each file, which goes on being written. Mirrors Python's settle. */
  async settle(): Promise<void> {
    await inTurn(this, async () => {
      for (const file of [...this.streams.keys()]) await this.commit(file)
    })
  }

  /**
   * Commit what went into each file and let it go; a file the level opened
   * stays with it once its write failed, so the rest of its bytes go nowhere.
   * What a descriptor writes later goes straight to its file. Mirrors Python's
   * finish.
   */
  async finish(): Promise<void> {
    await inTurn(this, async () => {
      this.over = true
      try {
        for (const file of [...this.streams.keys()]) await this.commit(file)
      } finally {
        for (const file of this.taken) file.emit = null
        for (const file of [...this.opened])
          if (this.taken.has(file) || !this.broken.has(file)) this.opened.delete(file)
        this.taken.clear()
      }
    })
  }

  /**
   * Commit what a statement cut short had written, as a program a signal ends
   * leaves its writes in its files; nothing after `finish`. Mirrors Python's
   * keep.
   */
  async keep(): Promise<void> {
    if (!this.busy) return
    try {
      await runLanding(() => this.finish())
    } catch (error) {
      logger.debug?.(`kept output not written: ${String(error)}`)
    }
  }

  /** Drop what the streams have not written, for a level that failed. */
  async abort(): Promise<void> {
    for (const [file, writer] of this.streams) {
      await writer.abort()
      this.stand(file)
    }
    this.streams.clear()
    await this.finish()
  }

  private start(file: FileDescription): ByteWriter {
    const offset = file.append || this.fresh.has(file) ? null : file.offset
    return new ByteWriter((source) => this.consume(file, offset, source), true)
  }

  private async consume(
    file: FileDescription,
    offset: number | null,
    source: ByteSource,
  ): Promise<void> {
    // The write is the level's own, so it waits on no hold of its file.
    let window: OpReport | null = null
    await bindCaller({ ...currentCaller(), streamed: [] }, async () => {
      try {
        if (offset === null) {
          await this.dispatch(file.append ? 'append' : 'write', file.where, [source])
          return
        }
        const data = offset > 0 ? await settled(source) : source
        const streamed = async (sole: boolean): Promise<boolean> => {
          if (sole) await this.dispatch(offset > 0 ? 'append' : 'write', file.where, [data])
          return sole
        }
        if (
          !(data instanceof Uint8Array) &&
          (await soleStream(this.dispatch, file, streamed, offset))
        )
          return
        window = new OpReport()
        await this.dispatch('pwrite', file.where, [data, offset], {}, window)
      } catch (error) {
        const start = offset ?? 0
        this.landed.set(
          file,
          window === null
            ? await endOf(this.dispatch, file.where, start)
            : start + (window.bytes ?? 0),
        )
        throw error
      }
    })
  }

  private async commit(file: FileDescription): Promise<void> {
    const writer = this.streams.get(file)
    if (writer === undefined) return
    this.streams.delete(file)
    this.fresh.delete(file)
    this.committing += 1
    try {
      await writer.finish()
      this.strict.delete(file)
    } catch (error) {
      this.failed(file, error)
    } finally {
      this.committing -= 1
    }
  }

  /**
   * Put a descriptor where its store stopped, not past the bytes that went
   * nowhere: a later write goes on from there. Mirrors Python's _stand.
   */
  private stand(file: FileDescription): void {
    file.offset = this.landed.get(file) ?? file.offset
    this.landed.delete(file)
  }

  private failed(file: FileDescription, error: unknown): void {
    const written = file.offset
    this.stand(file)
    if (
      error instanceof PipeClosed ||
      isAborting(error) ||
      error instanceof SyncModeNotImplementedError
    )
      throw error
    this.broken.set(file, error)
    // The last write of a commit that failed did fail, and so did one that ends
    // past where the store stopped; an earlier one may have landed. How much of
    // an append landed is not known.
    const ends = this.strict.get(file)
    this.strict.delete(file)
    if (ends !== undefined && (file.append || ends >= written || ends > file.offset))
      this.endedShell = true
    this.failure ??= [file, error]
  }
}

/**
 * Where a file ends after a write into it failed: `start`, where the write
 * began, when its store cannot say. Mirrors Python's _end_of.
 */
async function endOf(dispatch: DispatchFn, scope: PathSpec, start: number): Promise<number> {
  try {
    return (await sizeOf(dispatch, scope)) ?? start
  } catch (err) {
    logger.debug?.(`no size after a failed write: ${String(err)}`)
    return start
  }
}

/** The size of the file a description opened, null when unknown. Mirrors Python's _size_of. */
async function sizeOf(dispatch: DispatchFn, scope: PathSpec): Promise<number | null> {
  let stat: unknown
  try {
    ;[stat] = await dispatch('stat', scope)
  } catch (err) {
    if (!isFsError(err)) throw err
    logger.debug?.(`write target ${scope.rawPath} has no stat: ${String(err)}`)
    return null
  }
  return stat instanceof FileStat ? stat.size : null
}

/**
 * Open `scope` for an input redirect: its stream, and whether it is a
 * character device that refuses a whole read, as an endless one does
 * (`/dev/zero`, `/dev/urandom`), read instead as a kernel answers each read
 * of one (`deviceRanges`). Mirrors Python's open_read.
 */
export async function openRead(
  dispatch: DispatchFn,
  scope: PathSpec,
): Promise<[ByteSource, boolean]> {
  try {
    const read = (await dispatch('read', scope, [], { stream: true }))[0] as ByteSource | null
    return [read ?? new Uint8Array(), false]
  } catch (err) {
    const code = err !== null && typeof err === 'object' ? (err as { code?: unknown }).code : null
    if (code !== 'EINVAL' || !(await isDevice(dispatch, scope))) throw err
    return [deviceRanges(dispatch, scope), true]
  }
}

/** Whether `scope` is a character device. Mirrors Python's _is_device. */
async function isDevice(dispatch: DispatchFn, scope: PathSpec): Promise<boolean> {
  let stat: unknown
  try {
    ;[stat] = await dispatch('stat', scope)
  } catch (err) {
    if (!isFsError(err)) throw err
    logger.debug?.(`read target ${scope.rawPath} has no stat: ${String(err)}`)
    return false
  }
  return stat instanceof FileStat && stat.type === FileType.CHAR_DEVICE
}

/**
 * A character device read in successive ranges, endless until the reader
 * stops, ended by a short one. Each range is a dispatcher read, so hides,
 * path rules and policies judge it. Mirrors Python's _device_ranges.
 */
async function* deviceRanges(dispatch: DispatchFn, scope: PathSpec): AsyncIterable<Uint8Array> {
  let offset = 0
  for (;;) {
    const [read] = await dispatch('read', scope, [], {
      offset,
      size: ZERO_CHUNK_SIZE,
      filetype: null,
    })
    const chunk = read as Uint8Array
    if (chunk.byteLength > 0) yield chunk
    if (chunk.byteLength < ZERO_CHUNK_SIZE) return
    offset += chunk.byteLength
  }
}

/**
 * `createFile` that answers how many bytes it wrote. A store that refuses
 * the bytes unread still closes what produces them. Mirrors Python's
 * create_counted.
 */
async function createCounted(
  dispatch: DispatchFn,
  session: SessionState,
  scope: PathSpec,
  data: ByteSource,
  append = false,
): Promise<number> {
  if (data instanceof Uint8Array) {
    await createFile(dispatch, session, scope, data, append)
    return data.byteLength
  }
  const size: [number] = [0]
  await createFile(
    dispatch,
    session,
    scope,
    new OutputStream(counted(chunks(data), size), () => closeQuietly(data)),
    append,
  )
  return size[0]
}

/** The stat of the file a redirect opened, as fstat answers it, null when
 * nothing answers there. Mirrors Python's _stat_of. */
async function statOf(dispatch: DispatchFn, scope: PathSpec): Promise<FileStat | null> {
  let stat: unknown
  try {
    ;[stat] = await dispatch('stat', scope)
  } catch (err) {
    if (isAborting(err) || err instanceof SyncModeNotImplementedError) throw err
    logger.debug?.(`redirect fstat probe failed at ${scope.rawPath}: ${String(err)}`)
    return null
  }
  return stat instanceof FileStat ? stat : null
}

/** The length of the file a redirect opened, for a command that seeks past
 * what it does not read (`wc -c < f`, `tail < f`) as GNU's seeks by fstat's;
 * null to read the file through: one its stat gives no size for
 * (`regularSize`); one the file cache holds, whose read serves that copy and
 * not the one the stat describes; and one whose size moved since the stat (a
 * listing the index holds), checked against a stat asked of the backend now,
 * as `fileSize` checks a named operand. Mirrors Python's _length_of. */
async function lengthOf(dispatch: DispatchFn, scope: PathSpec): Promise<number | null> {
  const size = regularSize(await statOf(dispatch, scope))
  if (size === null) return null
  let now: unknown
  try {
    const [held] = await dispatch('read', scope, [], { filetype: null, warm: true })
    if (held === true) return null
    ;[now] = await dispatch('stat', scope, [], { fresh: true })
  } catch (err) {
    if (isAborting(err) || err instanceof SyncModeNotImplementedError) throw err
    logger.debug?.(`redirect length check failed at ${scope.rawPath}: ${String(err)}`)
    return null
  }
  return now instanceof FileStat && now.size === size ? size : null
}

/** What fstat answers for the file a `<` or `<>` has just opened: the
 * file's own stat, wherever the line renames it and after it removes it,
 * and the length a command may seek by (`OpenedStat`, `lengthOf`). `follow`
 * resolves a path's links, which name the file the open reached. Mirrors
 * Python's opened_stat. */
export function openedStat(
  dispatch: DispatchFn,
  scope: PathSpec,
  follow: ((path: string) => string) | null,
): OpenedStat {
  let kept: { readonly found: FileStat | null } | null = null
  const opened: OpenedStat = Object.assign(
    (): Promise<FileStat | null> =>
      kept === null ? statOf(dispatch, opened.where) : Promise.resolve(kept.found),
    {
      where: PathSpec.fromStrPath(followedTarget(scope, follow)),
      keep: (found: FileStat | null): void => {
        kept ??= { found }
      },
      named: (): PathSpec | null => (kept === null ? opened.where : null),
      size: (): Promise<number | null> =>
        kept === null ? lengthOf(dispatch, opened.where) : Promise.resolve(null),
    },
  )
  return opened
}
