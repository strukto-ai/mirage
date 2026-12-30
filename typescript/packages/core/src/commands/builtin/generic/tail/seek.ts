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

import { rangedStream, regularInput, resolveSource } from '../../utils/stream.ts'
import { sliceStream } from '../../../../io/stream.ts'
import { materialize, type ByteSource, type SeekableInput } from '../../../../io/types.ts'
import { PathSpec, type ReadStreamFn } from '../../../../types.ts'
import type { Context } from '../../../types.ts'
import { isEnoent } from '../../../../errors/fs.ts'
import { getLogger } from '../../../../utils/log.ts'
import { chunks } from '../../../../io/cooperative.ts'
import { memoryRoom } from '../../../../io/memory.ts'
import { mountsOf } from '../../utils/links.ts'
import { openStream, closeStream } from '../../../../rs/stream.ts'
import { YieldBudget } from '../../../../io/yield_budget.ts'
import { progress } from '../../../../rs/select.ts'
import type { TailCounts } from './types.ts'
import { MAX_WINDOW } from './constants.ts'
import { CHUNK_SIZE } from '../../../../io/constants.ts'

const logger = getLogger('mirage.commands.builtin.generic.tail.seek')

/**
 * The last `n` records of a file's bytes from `low` to `size`, found reading
 * windows back from the end, each twice the last up to `MAX_WINDOW`, and
 * streamed from where they start; null when a window comes back short, the
 * file changing under the read, for the caller to read it whole. The windows
 * read past on the way are handed on again while they and the next fit in
 * `MAX_WINDOW` and the workspace's memory room; past that, the bytes after
 * the records are read again. Mirrors Python's records_from_end.
 */
export async function recordsFromEnd(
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
 * descriptor (`leftAtEnd`). Mirrors Python's tail_input.
 */
export async function tailInput(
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
      yield* sliceStream(chunks(resolveSource(given)), err.offset - offset)
    }
  } finally {
    if (!through) await stdin.seekTo(size)
  }
}
