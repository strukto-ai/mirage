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

import type { OpRecord } from '../observe/record.ts'
import { closeQuietly } from '../io/stream.ts'
import { CHUNK_SIZE, SPOOL_MEMORY_LIMIT } from '../io/constants.ts'
import { checkMemory } from '../io/memory.ts'
import { ByteSpool } from '../io/spool.ts'
import { getLogger } from '../utils/log.ts'
import { abortable, makeAbortError } from '../stdlib/asyncio.ts'

const logger = getLogger('mirage.cache.flight')

/**
 * A cold whole-file read in progress, which readers of its file share: the
 * read generation it began in, the tick it was sent at, and its bytes with
 * their token once fetched (`Unshared` or the fetch's own error otherwise).
 * Its answer is marked handled from the start, so a fill no reader joined
 * leaves no unhandled rejection. Mirrors Python's `Fill`.
 */
export class Fill {
  readonly answer: Promise<readonly [Uint8Array, string | null]>
  private settle: (answer: readonly [Uint8Array, string | null]) => void = () => undefined
  private reject: (error: unknown) => void = () => undefined

  constructor(
    readonly generation: number,
    readonly sent: number,
  ) {
    this.answer = new Promise((resolve, reject) => {
      this.settle = resolve
      this.reject = reject
    })
    this.answer.catch(() => undefined)
  }

  done(data: Uint8Array, token: string | null): void {
    this.settle([data, token])
  }

  fail(error: unknown): void {
    this.reject(error)
  }
}

// The most bytes of files a command has read ahead that are held for it.
const AHEAD_BYTES = 1 << 20

/**
 * The files one command has read ahead and not read yet, the newest
 * AHEAD_BYTES of them, each with its token and the change it was read after.
 * The file cache holds them too, until a host drops it. Mirrors Python's
 * `ReadAhead`.
 */
export class ReadAhead {
  private readonly files = new Map<string, readonly [Uint8Array, string | null, number]>()
  private size = 0

  hold(key: string, data: Uint8Array, token: string | null, changed: number): void {
    this.take(key, changed)
    this.files.set(key, [data, token, changed])
    this.size += data.byteLength
    for (const oldest of this.files.keys()) {
      if (this.size <= AHEAD_BYTES) break
      this.take(oldest, changed)
    }
  }

  /** Whether the file is held and nothing has changed since `changed`. */
  holds(key: string, changed: number): boolean {
    return this.files.get(key)?.[2] === changed
  }

  /** The file and its token, held no longer; null for one not held or changed since. */
  take(key: string, changed: number): [Uint8Array, string | null] | null {
    const held = this.files.get(key)
    if (held === undefined) return null
    this.files.delete(key)
    this.size -= held[0].byteLength
    return held[2] === changed ? [held[0], held[1]] : null
  }
}

interface Reader {
  flight: StreamFlight | null
  at: number
}

/**
 * A cold streamed read in progress, which readers of its file share.
 *
 * One pull runs at a time, only while a reader waits past what is buffered,
 * under the flight's own signal, so no reader's abort lands in the shared
 * source. Each reader keeps its own place: one that joins late replays the
 * buffered chunks, then follows. The source runs while any reader is
 * attached; the last to leave before the end closes it and aborts its
 * signal, keeping nothing. At the end the bytes are kept, then the readers
 * see the end. Past the budget the flight takes no new reader. Only the
 * unread bytes of existing readers are spooled, in two rotating segments.
 * Mirrors Python's `StreamFlight`.
 */
export class StreamFlight {
  private static readonly drop = (reader: Reader): void => {
    void reader.flight?.detach(reader).catch((error: unknown) => {
      logger.debug?.('shared stream cleanup failed', error)
    })
  }
  private static readonly dropped = new FinalizationRegistry<Reader>(StreamFlight.drop)
  private prefix: Uint8Array[] | Uint8Array = []
  private last: Uint8Array = new Uint8Array()
  private readonly replay: { base: number; spool: ByteSpool }[] = []
  private size = 0
  private over = false
  private done = false
  private closed = false
  private failed = false
  private error: unknown = null
  private readonly readers = new Set<Reader>()
  private pulling: Promise<Uint8Array | undefined> | null = null

  /**
   * @param source the cold stream, opened under `stop`'s signal.
   * @param records what its backend records.
   * @param generation the read generation it began in.
   * @param sent the tick it was opened at.
   * @param budget bytes it may buffer to be kept.
   * @param keep keeps the whole file.
   * @param leave takes it off its manager's map.
   * @param stop aborts its calls once no reader is left.
   */
  constructor(
    private readonly source: AsyncIterator<Uint8Array>,
    readonly records: OpRecord[],
    readonly generation: number,
    readonly sent: number,
    private readonly budget: number,
    private readonly keep: (data: Uint8Array) => Promise<void>,
    private readonly leave: () => void,
    private readonly stop: AbortController,
  ) {}

  /** Whether a new reader may still join from the first byte. */
  get joinable(): boolean {
    return !(this.over || this.done || this.closed || this.failed)
  }

  /**
   * A reader from the first byte, attached until it ends or is closed. A
   * reader dropped without either detaches once it is collected, as
   * Python's finalizer does.
   *
   * @param signal the reader's own signal, which ends only its read.
   */
  reader(signal?: AbortSignal): AsyncIterableIterator<Uint8Array> {
    const me: Reader = { flight: this, at: 0 }
    this.readers.add(me)
    const iterator: AsyncIterableIterator<Uint8Array> = {
      next() {
        return me.flight?.next(me, signal) ?? Promise.resolve({ done: true, value: undefined })
      },
      async return() {
        await me.flight?.detach(me)
        return { done: true, value: undefined }
      },
      [Symbol.asyncIterator]() {
        return this
      },
    }
    StreamFlight.dropped.register(iterator, me, me)
    return iterator
  }

  private async next(me: Reader, signal?: AbortSignal): Promise<IteratorResult<Uint8Array>> {
    try {
      while (me.flight !== null) {
        if (signal?.aborted === true) throw makeAbortError(signal)
        const at = me.at
        if (at < this.size) {
          const start = this.size - this.last.length
          let chunk: Uint8Array
          if (at === start) chunk = this.last
          else {
            let segment = this.replay.at(-1)
            if (segment !== undefined && at < segment.base) segment = this.replay[0]
            const count = Math.min(start - at, CHUNK_SIZE)
            chunk =
              segment === undefined
                ? this.buffer().slice(at, at + count)
                : await abortable(segment.spool.read(at - segment.base, count), signal)
            if (!this.readers.has(me)) break
            if (me.at !== at) continue
            if (chunk.length === 0) throw new Error('short read from shared stream spool')
          }
          me.at += chunk.length
          return { done: false, value: chunk }
        }
        if (this.failed) throw this.error
        if (this.done) break
        // Pass empty pulls on to the caller's cooperative yield budget.
        const empty = await abortable(this.pull(), signal)
        if (empty !== undefined && this.readers.has(me)) {
          return { done: false, value: empty }
        }
      }
    } catch (error) {
      if (signal?.aborted === true) StreamFlight.drop(me)
      else await this.detach(me)
      throw error
    }
    await this.detach(me)
    return { done: true, value: undefined }
  }

  private pull(): Promise<Uint8Array | undefined> {
    this.pulling ??= this.pullOne().finally(() => {
      this.pulling = null
    })
    return this.pulling
  }

  private async pullOne(): Promise<Uint8Array | undefined> {
    try {
      const next = await this.source.next()
      if (this.closed) return
      if (next.done !== true) {
        if (next.value.length === 0) return next.value
        await this.add(next.value)
        return
      }
      if (!this.over) {
        const bytes = this.buffer()
        await this.keep(bytes.length === this.size ? bytes : bytes.slice(0, this.size))
      }
      this.done = true
      this.leave()
    } catch (err) {
      if (this.closed) logger.debug?.(`shared stream failed after its readers left: ${String(err)}`)
      this.failed = true
      this.error = err
      this.leave()
      await closeQuietly(this.source)
    }
  }

  /** Pack the prefix once a reader or the cache needs it, or tiny chunks arrive. */
  private buffer(end = this.size): Uint8Array {
    const prefix = this.prefix
    if (!Array.isArray(prefix) && prefix.length >= end) return prefix
    const capacity = end === this.size ? end : Math.min(this.budget, Math.max(end, this.size * 2))
    const bytes = new Uint8Array(capacity)
    if (Array.isArray(prefix)) {
      let at = 0
      for (const block of prefix) {
        bytes.set(block, at)
        at += block.length
      }
    } else bytes.set(prefix)
    this.prefix = bytes
    return bytes
  }

  private async add(chunk: Uint8Array): Promise<void> {
    // Live readers take the source chunk directly. Only a reader behind
    // it needs replay, or the cache while the whole file still fits.
    const end = this.size + chunk.length
    if (end <= this.budget) {
      // Retain whole blocks directly. A small view could pin a much larger allocation.
      if (
        Array.isArray(this.prefix) &&
        chunk.length >= CHUNK_SIZE &&
        chunk.buffer.byteLength === chunk.length
      ) {
        this.prefix.push(chunk)
      } else this.buffer(end).set(chunk, this.size)
    } else {
      if (!this.over) {
        this.over = true
        this.leave()
      }
      let low = this.size
      for (const reader of this.readers) low = Math.min(low, reader.at)
      if (this.replay.length > 0 || low < this.size) await this.save(low)
      if (this.prefix.length > 0) this.prefix = new Uint8Array()
    }
    if (!this.closed) {
      this.last = chunk
      this.size = end
    }
  }

  private async release(): Promise<void> {
    const segment = this.replay.shift()
    try {
      await segment?.spool.close()
    } catch (error) {
      logger.debug?.(`shared stream spool close failed: ${String(error)}`)
    }
  }

  private async save(low: number): Promise<void> {
    // Keep at most two segments. Once all readers have passed the older
    // one we can retire it, even if they never quite catch the leader.
    while (this.replay[0] !== undefined) {
      const { base, spool } = this.replay[0]
      if (base + spool.size > low || (low < this.size && spool.size < SPOOL_MEMORY_LIMIT)) break
      await this.release()
    }
    if (low === this.size || this.closed) return
    let tail = this.replay.at(-1)
    if (tail === undefined) {
      const spool = new ByteSpool()
      this.replay.push({ base: low, spool })
      const prior = this.prefix.length === 0 ? this.last : this.buffer().subarray(0, this.size)
      await spool.append(prior.subarray(low - this.size))
    } else {
      if (this.replay.length === 1 && tail.spool.size >= SPOOL_MEMORY_LIMIT) {
        tail = { base: this.size - this.last.length, spool: new ByteSpool() }
        this.replay.push(tail)
      }
      const first = this.replay[0]
      if (first !== undefined && first !== tail && tail.spool.memoryOnly) {
        checkMemory(this.size - first.base)
      }
      await tail.spool.append(this.last)
    }
  }

  private async detach(me: Reader): Promise<void> {
    if (!this.readers.delete(me)) return
    StreamFlight.dropped.unregister(me)
    me.flight = null
    if (this.readers.size > 0) return
    this.closed = true
    this.last = this.prefix = new Uint8Array()
    if (!this.done && !this.failed) {
      this.leave()
      this.stop.abort()
      const closing = closeQuietly(this.source)
      if (this.pulling === null) await closing
      else void closing
    }
    while (this.replay.length > 0) await this.release()
  }
}
