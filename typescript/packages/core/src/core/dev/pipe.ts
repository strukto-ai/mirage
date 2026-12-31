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

import { BytePipe } from '../../io/pipe.ts'
import type { PipeStream } from '../../io/types.ts'
import { ebadf } from '../../errors/fs.ts'
import type { PathSpec } from '../../types.ts'
import { concat } from '../../stdlib/bytes.ts'
import { abortable, makeAbortError } from '../../stdlib/asyncio.ts'

/**
 * One directional virtual descriptor, with bounded producer backpressure.
 *
 * The read end belongs to the scope that opened it, which closes it, and the
 * reader streams still open (`readers`, held weakly), when its command ends;
 * no reader closes it, so a function can read one substitution twice. Readers
 * take turns a chunk at a time, so they split the stream, and a ranged read
 * leaves the rest of its chunk to the next. A reader whose signal fires while
 * it waits leaves that chunk to the next reader. Mirrors Python's DevicePipe.
 */
export class DevicePipe {
  readonly pipe = new BytePipe()
  readonly readers = new Set<WeakRef<PipeStream>>()
  private source: AsyncIterator<Uint8Array> | undefined
  private pull: Promise<IteratorResult<Uint8Array>> | undefined
  private pending: Uint8Array = new Uint8Array()
  private turn: Promise<unknown> = Promise.resolve()

  constructor(readonly readable: boolean) {
    this.pipe.shared = true
  }

  async write(data: Uint8Array, path: PathSpec, signal?: AbortSignal): Promise<void> {
    if (this.readable) throw ebadf(path)
    await this.pipe.write(data, signal)
  }

  async read(
    path: PathSpec,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    if (!this.readable) throw ebadf(path)
    const chunks: Uint8Array[] = []
    let remaining = size
    while (remaining === null || remaining > 0) {
      const chunk = await this.take(remaining, signal)
      if (chunk.byteLength === 0) break
      chunks.push(chunk)
      if (remaining !== null) remaining -= chunk.byteLength
    }
    return concat(chunks)
  }

  /** `signal` is the reader's own: once it fires, the reader takes nothing more. */
  async *stream(path: PathSpec, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    if (!this.readable) throw ebadf(path)
    for (;;) {
      const chunk = await this.take(null, signal)
      if (chunk.byteLength === 0) return
      yield chunk
    }
  }

  /** One reader's turn: the next bytes of the stream, at most `size`, empty at its end. */
  private take(size: number | null, signal?: AbortSignal): Promise<Uint8Array> {
    const taken = this.turn.then(() => this.next(size, signal))
    this.turn = taken.then(
      () => undefined,
      () => undefined,
    )
    return taken
  }

  private async next(size: number | null, signal?: AbortSignal): Promise<Uint8Array> {
    if (signal?.aborted === true) throw makeAbortError(signal)
    this.pipe.checkReader()
    if (this.pending.byteLength === 0) {
      this.pipe.noteReader()
      this.source ??= this.pipe.stream()[Symbol.asyncIterator]()
      // A pull outlives a reader that gives up while it waits: what it
      // brings is left for the next reader, as Python's shielded pull is.
      const pull = (this.pull ??= this.source.next())
      const step = await abortable(pull, signal).catch((error: unknown) => {
        if (signal?.aborted !== true) this.pull = undefined
        throw error
      })
      this.pull = undefined
      if (step.done === true) return new Uint8Array()
      this.pending = step.value
    }
    const count = size === null ? this.pending.byteLength : Math.min(size, this.pending.byteLength)
    const taken = this.pending.subarray(0, count)
    this.pending = this.pending.subarray(count)
    return taken
  }
}

/**
 * A stream the running command has a descriptor open on, named by its path
 * (`tee /dev/stderr`): each write goes on as it comes, through `emit`. Mirrors
 * Python's DescriptorPipe.
 */
export class DescriptorPipe extends DevicePipe {
  constructor(private readonly emit: (data: Uint8Array) => Promise<void>) {
    super(false)
  }

  override write(data: Uint8Array): Promise<void> {
    return this.emit(data)
  }
}
