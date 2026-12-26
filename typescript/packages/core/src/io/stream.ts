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

import { KeyLock } from '../cache/lock.ts'
import { concat } from '../utils/bytes.ts'
import { SharedInput } from './async_line_iterator.ts'
import type { ByteSource, IOResult } from './types.ts'
import { YieldBudget } from './yield_budget.ts'
import { getLogger } from '../utils/log.ts'

const logger = getLogger('mirage.io.stream')

/**
 * One lazy cursor shared by the commands inheriting an input descriptor
 * (xargs's and find's children). Pulls are serialized, so concurrent
 * consumers neither replay bytes nor pull the source at once. Each pull hands
 * over a whole chunk, and a command that stops early gives back what it left,
 * as off a file (`seekable`), so its successor reads on from there; one that
 * fails leaves the input to the next. Mirrors Python's SharedStdin.
 */
export class SharedStdin extends SharedInput {
  private readonly lock = new KeyLock()

  constructor(source: ByteSource) {
    super(source, null, true)
  }

  override next(): Promise<IteratorResult<Uint8Array>> {
    return this.lock.withLock('read', () => super.next())
  }

  override discard(): Promise<void> {
    return Promise.resolve()
  }
}

export async function drain(stream: ByteSource | null): Promise<void> {
  if (stream === null || stream instanceof Uint8Array) return
  for await (const _chunk of stream) {
    void _chunk
  }
}

export async function closeQuietly<T>(
  stream: Uint8Array | AsyncIterable<T> | AsyncIterator<T> | null,
): Promise<void> {
  if (stream === null || stream instanceof Uint8Array) return
  const closer = (stream as { return?: () => Promise<unknown> }).return
  if (typeof closer !== 'function') return
  try {
    await closer.call(stream)
  } catch (err) {
    logger.debug?.(`stream closer failed: ${String(err)}`)
  }
}

/**
 * `source` passed on, its bytes added up in `count`, a part's before the part
 * goes on, and closed with this. Mirrors Python's `counted`.
 */
export async function* counted(
  source: AsyncIterable<Uint8Array>,
  count: [number],
): AsyncGenerator<Uint8Array> {
  try {
    for await (const part of source) {
      count[0] += part.byteLength
      yield part
    }
  } finally {
    await closeQuietly(source)
  }
}

/**
 * Own producer cleanup even when its byte iterator was never started.
 * `eager` says pulling ahead reads nothing (a command with no input or file
 * operands, `seq`), so a pipe takes what fits in its buffer as a writer's
 * own process would write it. `paced` says its bytes come on their own time
 * (an interpreter, a network body, a followed file), so the runner never
 * marks it `steady`. `steady` says a pull waits on nothing but storage and
 * the command's input, so once its reader leaves a pipe goes on pulling it
 * into the room the pipe's buffer had, as a writer process goes on writing
 * (`pump`); the handler runner sets it for a stream that is not `paced`.
 * Mirrors Python's OutputStream.
 */
export class OutputStream<T = Uint8Array> implements AsyncIterableIterator<T> {
  private closing: Promise<IteratorResult<T>> | null = null
  constructor(
    private readonly source: AsyncIterator<T>,
    private readonly close: () => Promise<void>,
    readonly eager = false,
    readonly paced = false,
    readonly steady = false,
  ) {}

  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this
  }
  async next(): Promise<IteratorResult<T>> {
    if (this.closing !== null) return { done: true, value: undefined }
    try {
      const next = await this.source.next()
      if (next.done === true) await this.return()
      return next
    } catch (error) {
      await this.return()
      throw error
    }
  }
  return(): Promise<IteratorResult<T>> {
    this.closing ??= this.finish()
    return this.closing
  }
  private async finish(): Promise<IteratorResult<T>> {
    await this.close()
    return (await this.source.return?.()) ?? { done: true, value: undefined }
  }
}

/** Discard failed reads without changing normal early-consumer close semantics. */
export async function discardStreams(...streams: (ByteSource | null)[]): Promise<void> {
  for (const stream of new Set(streams)) {
    if (stream instanceof SharedInput) {
      await stream.discard()
    } else {
      await closeQuietly(stream)
    }
  }
}

export async function discardIo(io: IOResult): Promise<void> {
  await discardStreams(io.stdout, io.stderr)
}

/**
 * `source`, which passes `stream` on, with the flags `stream` carries
 * (`OutputStream.eager`, `paced`, `steady`), since it writes as what it passes
 * on does; closing the result closes `source`. Mirrors Python's
 * `with_flags_of`.
 */
export function withFlagsOf(
  stream: ByteSource | null,
  source: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  if (!(stream instanceof OutputStream) || !(stream.eager || stream.paced || stream.steady)) {
    return source
  }
  return new OutputStream(
    source[Symbol.asyncIterator](),
    () => closeQuietly(source),
    stream.eager,
    stream.paced,
    stream.steady,
  )
}

/**
 * Whether pulling `stream` waits on no clock or program: output already made,
 * or a stream marked so (`OutputStream.steady`). Mirrors Python's is_steady.
 */
export function isSteady(stream: ByteSource | null): boolean {
  return (
    stream === null ||
    stream instanceof Uint8Array ||
    (stream instanceof OutputStream && stream.steady)
  )
}

/**
 * The streams one after another, `paced` if any of them is and `steady` if they
 * all are. Mirrors Python's async_chain.
 */
export function asyncChain(streams: Iterable<ByteSource | null>): AsyncIterable<Uint8Array> {
  const sources = [...streams]
  async function* output(): AsyncGenerator<Uint8Array> {
    for (const source of sources) {
      if (source !== null) yield* ensureStream(source)
    }
  }
  return new OutputStream(
    output(),
    async () => {
      for (const source of sources) await closeQuietly(source)
    },
    false,
    sources.some((source) => source instanceof OutputStream && source.paced),
    sources.every(isSteady),
  )
}

/**
 * Write a program's input as it is read, then end it: a finite command
 * waits for that end. Writing stops once `stopped` says the program has
 * gone, and a program that closed its input (`closed` says which errors
 * mean that) has taken what it wanted, so neither fails the run; an input
 * that fails as it is read does. Mirrors Python's `feed`.
 */
export async function feed(
  stdin: ByteSource | null,
  write: (chunk: Uint8Array) => Promise<void>,
  end: () => Promise<void>,
  stopped: () => boolean,
  closed: (error: unknown) => boolean = () => false,
): Promise<void> {
  try {
    for await (const chunk of asyncChain([stdin])) {
      if (stopped()) return
      if (!(await delivered(write(chunk), closed))) return
    }
    if (!stopped()) await delivered(end(), closed)
  } catch (error) {
    if (!stopped()) throw error
    logger.debug?.(`a program ended before consuming its input: ${String(error)}`)
  }
}

/**
 * Whether one step of a program's input landed; false when the program had
 * closed its input. Mirrors Python's `_delivered`.
 */
async function delivered(
  step: Promise<void>,
  closed: (error: unknown) => boolean,
): Promise<boolean> {
  try {
    await step
    return true
  } catch (error) {
    if (!closed(error)) throw error
    logger.debug?.(`a program closed its input: ${String(error)}`)
    return false
  }
}

export async function* yieldBytes(data: Uint8Array): AsyncGenerator<Uint8Array> {
  await Promise.resolve()
  yield data
}

/**
 * Present a byte source as a stream. An iterable is returned as itself, so
 * closing the consumer closes its source; bytes become a one-chunk stream.
 */
export function ensureStream(src: ByteSource): AsyncIterable<Uint8Array> {
  return src instanceof Uint8Array ? yieldBytes(src) : src
}

/** Open a reader before creating its destination; retain ownership before the first pull. */
export async function primeStream(
  source: AsyncIterable<Uint8Array>,
  failed?: (error: unknown) => void,
): Promise<ByteSource> {
  const cursor = source[Symbol.asyncIterator]()
  let first: IteratorResult<Uint8Array>
  try {
    first = await cursor.next()
  } catch (error) {
    await cursor.return?.()
    throw error
  }
  async function* rest(): AsyncGenerator<Uint8Array> {
    try {
      if (first.done !== true) yield first.value
      for (;;) {
        const step = await cursor.next()
        if (step.done === true) return
        yield step.value
      }
    } catch (error) {
      failed?.(error)
      throw error
    } finally {
      await cursor.return?.()
    }
  }
  return new OutputStream(rest(), async () => {
    await cursor.return?.()
  })
}

/** Take a byte window without materializing its prefix or suffix. */
export function sliceStream(
  source: ByteSource,
  offset = 0,
  size: number | null = null,
): OutputStream {
  if (offset < 0 || (size !== null && size < 0))
    throw new RangeError('stream window must be nonnegative')
  let cursor: AsyncIterator<Uint8Array> | undefined
  async function* window(): AsyncGenerator<Uint8Array> {
    let skipped = offset
    let remaining = size
    if (remaining === 0) return
    const budget = new YieldBudget()
    cursor = ensureStream(source)[Symbol.asyncIterator]()
    // OutputStream owns return(), including when a window ends mid-chunk.
    for (;;) {
      const next = await cursor.next()
      if (next.done === true) return
      let part = next.value
      // Skipped and empty chunks never reach the consumer's budget.
      if (part.length <= skipped) {
        skipped -= part.length
        const pending = budget.run()
        if (pending !== undefined) await pending
        continue
      }
      if (skipped > 0) {
        part = part.subarray(skipped)
        skipped = 0
      }
      if (remaining !== null) {
        part = part.subarray(0, remaining)
        remaining -= part.length
      }
      yield part
      if (remaining === 0) return
    }
  }
  return new OutputStream(window(), () => closeQuietly(cursor ?? source))
}

async function* rechunkParts(
  source: ByteSource,
  size: number,
  active: { cursor: AsyncIterator<Uint8Array> | null },
): AsyncGenerator<Uint8Array> {
  const cursor = ensureStream(source)[Symbol.asyncIterator]()
  if (!Object.is(source, cursor)) active.cursor = cursor
  let pending: Uint8Array[] = []
  let held = 0
  for (;;) {
    const step = await cursor.next()
    if (step.done === true) break
    const part = step.value
    for (let start = 0; start < part.byteLength;) {
      if (held === 0 && part.byteLength - start >= size) {
        yield part.subarray(start, start + size)
        start += size
        continue
      }
      const take = Math.min(size - held, part.byteLength - start)
      const piece = take === part.byteLength ? part : part.subarray(start, start + take)
      start += take
      held += take
      // A short view can pin a whole input buffer until another read completes.
      pending.push(
        held < size && piece.buffer.byteLength > 2 * take ? new Uint8Array(piece) : piece,
      )
      if (held === size) {
        const block = concat(pending)
        pending = []
        held = 0
        yield block
      }
    }
  }
  active.cursor = null
  if (held > 0) yield concat(pending)
}

/**
 * Re-cut a stream into parts of up to `size` bytes, joining short ones, so a
 * consumer pays once per block rather than once per record. Mirrors Python's
 * rechunk.
 */
export function rechunk(source: ByteSource, size: number): OutputStream {
  if (!Number.isSafeInteger(size) || size <= 0) throw new RangeError('chunk size must be positive')
  const active: { cursor: AsyncIterator<Uint8Array> | null } = { cursor: null }
  return new OutputStream(rechunkParts(source, size, active), async () => {
    if (active.cursor !== null) await closeQuietly(active.cursor)
    await closeQuietly(source)
  })
}
