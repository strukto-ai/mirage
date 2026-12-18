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
import { OpReport, type ByteSource, type OpenedStat } from '../../io/types.ts'
import type { FileDescription } from '../../shell/descriptors.ts'
import { DEFAULT_UMASK, getCurrentEvaluation } from '../../context/session_context.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { FileStat, FileType, PathSpec } from '../../types.ts'
import { ZERO_CHUNK_SIZE } from '../../core/dev/constants.ts'
import { isAborting, isFsError } from '../../errors/fs.ts'
import { SyncModeNotImplementedError } from '../../machine/sync/errors.ts'
import { closeQuietly, drain, OutputStream, sliceStream } from '../../io/stream.ts'
import type { SessionState } from '../session/session.ts'
import { hasAborted, makeAbortError } from '../../utils/abort.ts'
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
  if (file.emit !== null) {
    for await (const part of chunks(data)) await file.emit(part)
    return
  }
  const turn = file.writing
  let done = (): void => undefined
  file.writing = new Promise((resolve) => (done = resolve))
  try {
    await turn
    const writer = getCurrentEvaluation()?.frame.abortSignal ?? undefined
    if (!kept && hasAborted(writer)) throw makeAbortError(writer)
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
    let step = await parts.next()
    let moved = 0
    async function* counted(): AsyncGenerator<Uint8Array> {
      while (step.done !== true) {
        moved += step.value.byteLength
        yield step.value
        step = await parts.next()
      }
    }
    const report = new OpReport()
    try {
      if (data instanceof Uint8Array) {
        if (data.byteLength > 0) await dispatch('pwrite', file.where, [data, start], {}, report)
        moved = data.byteLength
      } else if (step.done !== true)
        await dispatch('pwrite', file.where, [counted(), start], {}, report)
    } catch (err) {
      moved = Math.min(moved, report.bytes ?? 0)
      throw err
    } finally {
      await parts.return?.()
      if (moved > 0) {
        file.offset = start + moved
        if (file.source !== null) {
          const content = (
            await dispatch('read', file.where, [], { stream: true })
          )[0] as ByteSource
          file.source.lines = await file.source.lines.reopen(sliceStream(content, file.offset))
        }
      }
    }
  } finally {
    done()
  }
}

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
      file.offset = (await sizeOf(dispatch, file.where)) ?? 0
      throw err
    }
    return true
  })
}

/**
 * Claim a description's file for a write from offset 0 as one stream, and
 * run `write` with whether the file is claimed and still empty. The same
 * bytes from offset 0 in `pwrite` windows cost a copy of the file each on a
 * store whose `pwrite` rewrites it, so `cmd > f` would move the file's size
 * squared. The backing file (the store and its key, alike for every
 * workspace mounting that store) is claimed before the size is read and kept
 * until the stream ends, so another description of it writing meanwhile
 * takes the windows, which interleave as two descriptors do, instead of
 * replacing what this one wrote; a file in another store never contends.
 * Mirrors Python's sole_stream.
 */
export async function soleStream<T>(
  dispatch: DispatchFn,
  file: FileDescription,
  write: (sole: boolean) => Promise<T>,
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
    return await write((await sizeOf(dispatch, file.where)) === 0)
  } finally {
    streaming.delete(store)
  }
}

/** The size of the file a description opened, null when unknown. Mirrors Python's _size. */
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
  let size = 0
  async function* counted(): AsyncGenerator<Uint8Array> {
    for await (const part of chunks(data)) {
      size += part.byteLength
      yield part
    }
  }
  await createFile(
    dispatch,
    session,
    scope,
    new OutputStream(counted(), () => closeQuietly(data)),
    append,
  )
  return size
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
 * null to read the file through: anything but a regular file of known size;
 * one of size zero on a store that keeps permission bits, where a named
 * pipe stats as a file; one the file cache holds, whose read serves that
 * copy and not the one the stat describes; and one whose size moved since
 * the stat (a listing the index holds), checked against a stat asked of the
 * backend now, as `fileSize` checks a named operand. Mirrors Python's
 * _length_of. */
async function lengthOf(dispatch: DispatchFn, scope: PathSpec): Promise<number | null> {
  const found = await statOf(dispatch, scope)
  if (
    found?.type !== FileType.FILE ||
    found.size === null ||
    (found.mode !== null && found.size === 0)
  ) {
    return null
  }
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
  return now instanceof FileStat && now.size === found.size ? found.size : null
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
