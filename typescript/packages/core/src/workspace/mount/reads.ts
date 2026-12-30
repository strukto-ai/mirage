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

import type { PathSpec } from '../../types.ts'
import type { Handed } from '../../vfs/types.ts'
import { type ByteSource, materialize, type IOResult } from '../../io/types.ts'
import { currentCaller, withCaller, awaitsAs } from '../../context/session_context.ts'
import { memoryRoom, checkMemory } from '../../io/memory.ts'
import {
  type ByteWindow,
  sliceWindow,
  windowFor,
  isUnsatisfiableRange,
} from '../../utils/ranges.ts'
import type { Clock } from '../../utils/clock.ts'
import { sliceStream, OutputStream, closeQuietly } from '../../io/stream.ts'
import { publishRead } from '../../cache/context.ts'
import { latestFingerprint } from '../../cache/file/io.ts'
import type { OpRecord } from '../../observe/record.ts'
import {
  commandRecords,
  activeRecords,
  recordingScope,
  withMountContext,
} from '../../observe/context.ts'
import type { OpKwargs } from '../../view/types.ts'
import type { Activity } from '../../utils/activity.ts'
import { type Egress, withEgress } from '../../io/gateway.ts'

export type ReadFn = (
  path: PathSpec,
  handed?: Handed,
  offset?: number,
  size?: number | null,
) => Promise<ByteSource> | AsyncIterable<Uint8Array>

/**
 * A backend read's answer as a stream: a promise awaited on the first pull,
 * a stream passed through, bytes as one chunk. Mirrors Python's `as_stream`.
 */
export async function* asStream(
  answer: Promise<ByteSource> | AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  const found = await answer
  if (found instanceof Uint8Array) {
    if (found.byteLength > 0) yield found
    return
  }
  yield* found
}

/**
 * A streamed listing, asked for no more rows once its caller's file work is
 * aborted, as `observeStream` asks for no more of a file.
 */
export async function* untilAborted<T>(batches: AsyncIterable<T>): AsyncGenerator<T> {
  currentCaller().fileSignal?.throwIfAborted()
  for await (const batch of batches) {
    currentCaller().fileSignal?.throwIfAborted()
    yield batch
    currentCaller().fileSignal?.throwIfAborted()
  }
}

/**
 * The files of a batch read that fit together, in `scopes`' order, in what
 * the workspace's `max_memory` has left beside `heldBytes` now, and in `total`
 * where given; one that does not fit is left out for its own read to meet,
 * and a smaller one after it may still fit. Mirrors Python's `in_room`.
 *
 * @param scopes the files the batch asked for, in order
 * @param read what the batch read, by virtual path
 * @param heldBytes the bytes the batch already holds
 * @param total the most bytes the files kept may come to together, null for
 *   no bound but `max_memory`
 */
export function inRoom(
  scopes: readonly PathSpec[],
  read: Map<string, Uint8Array>,
  heldBytes: number,
  total: number | null = null,
): Map<string, Uint8Array> {
  const room = memoryRoom()
  let left = room === null ? null : room - heldBytes
  if (total !== null) left = left === null ? total : Math.min(left, total)
  if (left === null) return read
  const kept = new Map<string, Uint8Array>()
  for (const scope of scopes) {
    const data = read.get(scope.virtual)
    if (data === undefined || kept.has(scope.virtual) || data.byteLength > left) continue
    kept.set(scope.virtual, data)
    left -= data.byteLength
  }
  return kept
}

/**
 * A backend read's answer as bytes, a stream collected. A whole read's
 * stream publishes the version it recorded for the bytes collected from it,
 * as a whole read answering bytes publishes its own, so a read-modify-write
 * still sends the version it read. Its records are its own, so a read
 * running beside it never lends it a version, and reach the block around it
 * too, so the write a rewrite makes still sees the read that proves the copy
 * it extends. Bytes answered whole must fit in what the workspace's
 * `max_memory` has left unless they are what a RAM store holds (`counted`),
 * already counted. A `ranged` reader already applied the requested window.
 * Mirrors Python's `collected`.
 */
export async function collected(
  answer: Promise<ByteSource> | AsyncIterable<Uint8Array>,
  path: PathSpec,
  window: ByteWindow | undefined,
  clock: Clock,
  counted = false,
  ranged = false,
): Promise<Uint8Array> {
  const found = await answer
  if (found instanceof Uint8Array) {
    if (!counted) checkMemory(found.byteLength)
    if (window !== undefined && !ranged) return sliceWindow(found, window.offset, window.size)
    return found
  }
  if (window !== undefined) {
    return materialize(ranged ? found : sliceStream(found, window.offset, window.size))
  }
  const [data, records] = await recorded(() => materialize(found), clock)
  publishRead(path.virtual, data, latestFingerprint(records, path.virtual))
  return data
}

/**
 * Run a whole read's pull with the records it makes its own, which reach the
 * block around it too. Mirrors Python's `recorded`.
 */
export async function recorded<T>(
  pull: () => Promise<T>,
  clock: Clock,
): Promise<readonly [T, OpRecord[]]> {
  const held = currentCaller().commandSink
  const outer = held !== null && held[1] !== held[0] ? held[1] : null
  const collect = (): Promise<readonly [T, OpRecord[]]> =>
    commandRecords(async (records) => {
      try {
        return [await pull(), records] as const
      } finally {
        outer?.push(...records)
      }
    })
  return activeRecords() === undefined
    ? (await recordingScope(collect, null, clock))[0]
    : await collect()
}

/**
 * A read, honoring a byte window when one is asked for.
 *
 * A VFS that reads ranges natively fetches only the window, which is the
 * whole point on an object store: one ranged GET instead of the whole file.
 * Otherwise we slice the answer locally, stopping a stream as soon as
 * the requested window is complete. A zero-length read is answered here
 * without contacting the backend. A window starting at or past EOF answers
 * empty, the POSIX answer, even where an HTTP store refuses with 416.
 * `counted` says `read` answers bytes a RAM store holds,
 * already counted against the workspace's `max_memory`. A window's
 * `version`, the token of the stat its reader sized the file by, is handed
 * on to the read. Mirrors Python's `read_window`.
 */
export async function readWindow(
  read: ReadFn,
  ranges: boolean,
  counted: boolean,
  path: PathSpec,
  kwargs: OpKwargs,
  handed: Handed | undefined,
  clock: Clock,
): Promise<Uint8Array> {
  const offset = typeof kwargs.offset === 'number' ? kwargs.offset : 0
  const size = typeof kwargs.size === 'number' ? kwargs.size : null
  if (size === 0) return new Uint8Array(0)
  const window = windowFor(offset, size)
  if (ranges && window !== undefined) {
    const pinned =
      typeof kwargs.version === 'string' ? { ...handed, version: kwargs.version } : handed
    try {
      return await collected(read(path, pinned, offset, size), path, window, clock, counted, true)
    } catch (err) {
      if (!isUnsatisfiableRange(err)) throw err
      return new Uint8Array(0)
    }
  }
  return collected(read(path, handed), path, window, clock, counted)
}

/**
 * Preserve a streaming operation's recording owner, caller and egress after
 * its dispatch frame exits.
 */
export function wrapStream(
  result: unknown,
  mountId: string,
  activity: Activity,
  owner?: Egress | null,
): unknown {
  if (result !== null && typeof result === 'object' && Symbol.asyncIterator in result) {
    // The backend's own iterator, which the close reaches first: a pull
    // waiting inside it ends only once it is told.
    const iterator = (result as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    const caller = currentCaller()
    const kept = withCaller(
      withMountContext({ [Symbol.asyncIterator]: () => iterator }, mountId),
      caller,
    )
    // The close, a cleanup request it may send among it, runs as the
    // stream's own caller, whoever closes it and however late.
    return activity.hold(
      withEgress(
        new OutputStream(
          kept[Symbol.asyncIterator](),
          awaitsAs(caller, () => closeQuietly(iterator)),
        ),
        owner,
      ),
    )
  }
  return result
}

// Keep the command's caller on the stream the command handed back, so a
// deferred backend read records under the mount and reads the revisions its
// command bound, as an eager one does. Called inside the mount's command
// scope. Mirrors python's wrap_mount_streams.
export function wrapMountStreams(
  result: [ByteSource | null, IOResult],
  activity: Activity,
): [ByteSource | null, IOResult] {
  const [stream, io] = result
  if (stream === null || stream instanceof Uint8Array) return [stream, io]
  return [activity.hold(withCaller(stream, currentCaller())), io]
}
