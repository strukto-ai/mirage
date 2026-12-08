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
import { abortable, makeAbortError } from '../utils/abort.ts'
import { concat } from '../utils/bytes.ts'

/** Opt-in sink for the debug lines a shared stream logs. */
export const logger: { debug?: (message: string) => void } = {}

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

/**
 * A cold streamed read in progress, which readers of its file share.
 *
 * One pull runs at a time, only while a reader waits past what is buffered,
 * under the flight's own signal, so no reader's abort lands in the shared
 * source. Each reader keeps its own place: one that joins late replays the
 * buffered chunks, then follows. The source runs while any reader is
 * attached; the last to leave before the end closes it and aborts its
 * signal, keeping nothing. At the end the bytes are kept, then the readers
 * see the end. Past the budget the flight takes no new reader and keeps
 * nothing. Mirrors Python's `StreamFlight`.
 */
export class StreamFlight {
  private static readonly dropped = new FinalizationRegistry<() => void>((detach) => {
    detach()
  })
  private chunks: Uint8Array[] = []
  private base = 0
  private freed = 0
  private size = 0
  private over = false
  private done = false
  private closed = false
  private failed = false
  private error: unknown = null
  private readonly at = new Map<number, number>()
  private readers = 0
  private pulling: Promise<void> | null = null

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
    const me = this.readers
    this.readers += 1
    this.at.set(me, this.base)
    const iterator: AsyncIterableIterator<Uint8Array> = {
      next: () => this.next(me, signal),
      return: async () => {
        await this.detach(me)
        return { done: true, value: undefined }
      },
      [Symbol.asyncIterator]: () => iterator,
    }
    StreamFlight.dropped.register(iterator, () => {
      void this.detach(me)
    })
    return iterator
  }

  private async next(me: number, signal?: AbortSignal): Promise<IteratorResult<Uint8Array>> {
    for (;;) {
      if (signal?.aborted === true) {
        await this.detach(me)
        throw makeAbortError(signal)
      }
      const at = this.at.get(me)
      if (at === undefined) return { done: true, value: undefined }
      const chunk = this.chunks[at - this.base]
      if (chunk !== undefined) {
        this.at.set(me, at + 1)
        this.trim()
        return { done: false, value: chunk }
      }
      if (this.failed || this.done) {
        await this.detach(me)
        if (this.failed) throw this.error
        return { done: true, value: undefined }
      }
      try {
        await abortable(this.pull(), signal)
      } catch (err) {
        await this.detach(me)
        throw err
      }
    }
  }

  private pull(): Promise<void> {
    this.pulling ??= this.source
      .next()
      .then(async (next) => {
        if (next.done !== true) {
          this.add(next.value)
          return
        }
        if (!this.over && !this.closed) await this.keep(concat(this.chunks))
        this.done = true
        this.leave()
      })
      .catch((err: unknown) => {
        if (this.closed)
          logger.debug?.(`shared stream failed after its readers left: ${String(err)}`)
        this.failed = true
        this.error = err
        this.leave()
      })
      .finally(() => {
        this.pulling = null
      })
    return this.pulling
  }

  private add(chunk: Uint8Array): void {
    this.chunks.push(chunk)
    this.size += chunk.byteLength
    if (!this.over && this.size > this.budget) {
      // shortcut: past the budget the chunks between the slowest and the
      // fastest reader stay buffered; detach laggards to their own fetch if
      // a stalled reader of a large file shows up.
      this.over = true
      this.leave()
    }
    this.trim()
  }

  private trim(): void {
    if (!this.over || this.at.size === 0) return
    const low = Math.min(...this.at.values()) - this.base
    for (let at = this.freed; at < low; at += 1) this.chunks[at] = new Uint8Array(0)
    this.freed = Math.max(this.freed, low)
    if (this.freed * 2 > this.chunks.length) {
      this.chunks.splice(0, this.freed)
      this.base += this.freed
      this.freed = 0
    }
  }

  /**
   * Take a reader off; the last to leave before the end closes the flight.
   * A pull still running ends at the abort, and the close waits behind it.
   */
  private async detach(me: number): Promise<void> {
    if (!this.at.delete(me)) return
    this.trim()
    if (this.at.size > 0 || this.done || this.failed) return
    this.closed = true
    this.leave()
    this.stop.abort()
    const closing = closeQuietly(this.source)
    if (this.pulling === null) await closing
    else void closing
  }
}
