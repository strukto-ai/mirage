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

import type { util } from 'zod'
import { chunks } from '../io/cooperative.ts'
import { MemoryExhausted } from '../io/errors.ts'
import { memoryRoom } from '../io/memory.ts'
import { YieldBudget } from '../io/yield_budget.ts'
import { concat } from '../stdlib/bytes.ts'
import { StreamRefusal } from './errors.ts'
import { CHUNK_SIZE } from '../io/constants.ts'
import { MAIN, bytesAt, type StreamExports, type StreamModule } from './wasm/stream_module.ts'

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const EMPTY_REPLY = encoder.encode('{}')

/** One mirage-rs stream: chunks go in, the bytes they produce come out. Mirrors Python's OpenStream. */
export class OpenStream {
  private active:
    | { readonly exports: StreamExports; readonly module: StreamModule; readonly handle: number }
    | undefined
  /** The most bytes one call into the stream takes: its input window. */
  readonly capacity: number
  // The bytes opening it and its calls grew the instance's memory by, and
  // the memory's size when it last counted them.
  private grown = 0
  private size: number
  private exhausted = false

  /**
   * Open the stream `kind` on `module`. A `movable` one does not keep a grown
   * instance alive: it closes when the instance retires.
   */
  constructor(
    kind: string,
    config: Readonly<Record<string, util.JSONType>>,
    readonly movable = false,
    module: StreamModule = MAIN,
  ) {
    const [exports, handle, grew] = module.open(kind, config)
    this.active = { exports, module, handle }
    this.capacity = exports.mirage_rs_input_capacity()
    if (movable) module.keep(exports, this)
    // An lzma encoder takes all it will hold as it opens.
    this.size = exports.memory.buffer.byteLength - grew
    this.charge()
  }

  /** Whether the stream is still open; a movable one closes when its instance retires. */
  get live(): boolean {
    return this.active !== undefined
  }

  private get exports(): StreamExports {
    if (this.active === undefined) throw this.gone()
    return this.active.exports
  }

  private get handle(): number {
    if (this.active === undefined) throw this.gone()
    return this.active.handle
  }

  private gone(): Error {
    return this.exhausted ? new MemoryExhausted() : new Error('stream is closed')
  }

  /** Push one chunk and return what it produced. */
  feed(chunk: Uint8Array): Uint8Array {
    return this.guard(() =>
      this.push(chunk, (len) => this.exports.mirage_rs_feed(this.handle, len)),
    )
  }

  /**
   * Push a chunk that fits the input window in one call, so its output
   * describes that chunk alone; a larger chunk is refused before any of it
   * reaches the stream.
   */
  feedWindow(chunk: Uint8Array): Uint8Array {
    if (chunk.byteLength > this.capacity)
      throw new RangeError(
        `${String(chunk.byteLength)} bytes exceed the ${String(this.capacity)}-byte input window`,
      )
    return this.feed(chunk)
  }

  /** End the input and return what the stream held back. */
  finish(): Uint8Array {
    return this.guard(() => this.collect(this.exports.mirage_rs_finish(this.handle), []))
  }

  /** Whether `drain` has work or output left. */
  busy(): boolean {
    return this.guard(() => this.exports.mirage_rs_busy(this.handle) === 1)
  }

  /** Stop processing and report whether bounded retirement is available. */
  cancel(): boolean {
    return this.guard(() => this.exports.mirage_rs_cancel(this.handle) === 1)
  }

  /** Bounded steps of the work `busy` reports, up to a piece of output, and that output. */
  drain(): Uint8Array {
    return this.guard(() => this.collect(this.exports.mirage_rs_drain(this.handle), []))
  }

  /** The input a multi-input stream needs next, null for none. */
  wants(): number | null {
    const index = this.guard(() => this.exports.mirage_rs_wants(this.handle))
    return index < 0 ? null : index
  }

  /** Push one chunk of input `index` to a multi-input stream. */
  feedInput(index: number, chunk: Uint8Array): Uint8Array {
    return this.guard(() =>
      this.push(chunk, (len) => this.exports.mirage_rs_feed_input(this.handle, index, len)),
    )
  }

  /** End input `index` of a multi-input stream. */
  endInput(index: number): Uint8Array {
    return this.guard(() => this.collect(this.exports.mirage_rs_end_input(this.handle, index), []))
  }

  /** Start the next input of a stream that reads one after another. */
  begin(config: Readonly<Record<string, util.JSONType>>): void {
    const bytes = encoder.encode(JSON.stringify(config))
    if (bytes.byteLength > this.capacity)
      throw new StreamRefusal('stream input configuration too large', new Uint8Array())
    this.guard(() => {
      const window = this.exports.mirage_rs_input(this.handle)
      new Uint8Array(this.exports.memory.buffer, window, bytes.byteLength).set(bytes)
      this.collect(this.exports.mirage_rs_begin(this.handle, bytes.byteLength), [])
    })
  }

  /** Whether the input fed since the last answer, then `chunk`, passes the stream's test, in one call. */
  test(chunk: Uint8Array): boolean {
    return this.guard(() => {
      const cut = Math.max(0, chunk.byteLength - this.capacity)
      if (cut > 0)
        this.push(chunk.subarray(0, cut), (len) => this.exports.mirage_rs_feed(this.handle, len))
      const tail = chunk.subarray(cut)
      const window = this.exports.mirage_rs_input(this.handle)
      new Uint8Array(this.exports.memory.buffer, window, tail.byteLength).set(tail)
      const answer = this.exports.mirage_rs_test(this.handle, tail.byteLength)
      if (answer < 0) this.collect(1, [])
      return answer === 1
    })
  }

  /** Whether the stream wants no more of the current input. */
  done(): boolean {
    return this.guard(() => this.exports.mirage_rs_done(this.handle) === 1)
  }

  /** The command's exit status for the input so far. */
  status(): number {
    return this.guard(() => this.exports.mirage_rs_status(this.handle))
  }

  /** The stream's current progress as its typed JSON record. */
  metadata(): Uint8Array {
    return this.guard(() => this.collect(this.exports.mirage_rs_metadata(this.handle), []))
  }

  /** What the stream wrote to stderr since the last call. */
  takeStderr(): Uint8Array {
    return this.guard(() => this.collect(this.exports.mirage_rs_take_stderr(this.handle), []))
  }

  /** The host operation the stream waits on and the bytes it carries, null while it waits on none. */
  request(): [Record<string, util.JSONType>, Uint8Array] | null {
    return this.guard(() => {
      const { exports, handle } = this
      const len = exports.mirage_rs_request(handle)
      if (len < 0) return null
      const size = exports.mirage_rs_output_len(handle)
      try {
        const header = new Uint8Array(exports.memory.buffer, exports.mirage_rs_header(handle), len)
        const request = JSON.parse(decoder.decode(header)) as Record<string, util.JSONType>
        const data =
          size === 0 ? new Uint8Array() : bytesAt(exports, exports.mirage_rs_output(handle), size)
        return [request, data]
      } finally {
        if (size + len > this.capacity) exports.mirage_rs_release_request(handle)
      }
    })
  }

  /** Answer the request taken last with the host's reply and the bytes it carries. */
  respond(
    reply: Readonly<Record<string, util.JSONType>>,
    data: Uint8Array | readonly Uint8Array[],
  ): Uint8Array {
    const json = JSON.stringify(reply)
    const header = json === '{}' ? EMPTY_REPLY : encoder.encode(json)
    const size =
      data instanceof Uint8Array
        ? data.byteLength
        : data.reduce((total, part) => total + part.byteLength, 0)
    const len = size + header.byteLength
    return this.guard(() => {
      const { exports, handle } = this
      const ptr =
        len <= this.capacity ? exports.mirage_rs_input(handle) : exports.mirage_rs_args(len)
      const buffer = new Uint8Array(exports.memory.buffer, ptr, len)
      if (data instanceof Uint8Array) buffer.set(data)
      else {
        let offset = 0
        for (const part of data) {
          buffer.set(part, offset)
          offset += part.byteLength
        }
      }
      buffer.set(header, size)
      return this.collect(exports.mirage_rs_respond(handle, len, size), [])
    })
  }

  close(): void {
    const active = this.active
    if (active === undefined) return
    this.guard(() => {
      this.drop(true)
      active.module.retireIfIdle(active.exports)
    })
  }

  /** Close the handle, on the instance itself unless it trapped. */
  drop(release: boolean): void {
    const active = this.active
    if (active === undefined) return
    this.active = undefined
    if (this.movable) active.module.release(active.exports, this)
    if (release) active.exports.mirage_rs_close(active.handle)
  }

  // A trap (a Rust panic) stops the instance mid-call with its state still
  // borrowed, so every later call on it would trap too: this stream is
  // done, and the next stream gets a fresh instance.
  private guard<T>(call: () => T): T {
    const active = this.active
    if (active !== undefined) this.size = active.exports.memory.buffer.byteLength
    try {
      const result = call()
      this.charge()
      return result
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError && active !== undefined) {
        this.drop(false)
        active.module.retire(active.exports, true)
      }
      throw err
    }
  }

  // What a stream holds (a record with no end, a table's cells) is in linear
  // memory, where the workspace's budget does not see it, and every stream of
  // an isolate shares the instance. One whose own calls grew it past what its
  // workspace has left is refused between calls, so the streams beside it go
  // on, where a memory that ran out would trap them all. Each may grow it by
  // what an idle instance keeps, so a full workspace can still sort a listing.
  private charge(): void {
    if (this.active?.module.metered !== true) return
    const { exports, module } = this.active
    const size = exports.memory.buffer.byteLength
    if (size === this.size) return
    this.grown += size - this.size
    this.size = size
    const room = memoryRoom()
    if (room === null || this.grown <= Math.max(room, module.recycle)) return
    this.exhausted = true
    this.close()
    throw new MemoryExhausted()
  }

  private push(chunk: Uint8Array, feed: (len: number) => number): Uint8Array {
    const { exports, handle } = this
    if (chunk.byteLength <= this.capacity) {
      // An empty chunk still reaches the stream: a sort starts a buffered run.
      if (chunk.byteLength !== 0) {
        const window = exports.mirage_rs_input(handle)
        new Uint8Array(exports.memory.buffer, window, chunk.byteLength).set(chunk)
      }
      return this.collect(feed(chunk.byteLength), [])
    }
    const parts: Uint8Array[] = []
    for (let offset = 0; offset < chunk.byteLength; offset += this.capacity) {
      const piece = chunk.subarray(offset, offset + this.capacity)
      const window = exports.mirage_rs_input(handle)
      new Uint8Array(exports.memory.buffer, window, piece.byteLength).set(piece)
      const out = this.collect(feed(piece.byteLength), parts)
      this.charge()
      if (out.byteLength) parts.push(out)
    }
    const [only] = parts
    return parts.length === 1 && only !== undefined ? only : concat(parts)
  }

  private collect(status: number, before: readonly Uint8Array[]): Uint8Array {
    const { exports, handle } = this
    const len = exports.mirage_rs_output_len(handle)
    const output =
      len === 0 ? new Uint8Array() : bytesAt(exports, exports.mirage_rs_output(handle), len)
    if (status === 0) return output
    const message = decoder.decode(
      bytesAt(exports, exports.mirage_rs_error(handle), exports.mirage_rs_error_len(handle)),
    )
    throw new StreamRefusal(
      message,
      concat([...before, output]),
      exports.mirage_rs_error_status(handle),
    )
  }
}

/** What a host made of one request: the reply, the bytes it carries, and output it wrote doing it. Mirrors Python's Served. */
export interface Served {
  readonly reply: Record<string, util.JSONType>
  /** The bytes, or the parts they come in. */
  readonly data?: Uint8Array | readonly Uint8Array[]
  readonly output?: Uint8Array | AsyncIterable<Uint8Array> | null
}

/** Serves the requests of a stream that reaches files and commands; `errors` gathers its stderr and theirs, in order. Mirrors Python's RequestHost. */
export interface RequestHost {
  readonly errors: { readonly closed: boolean; append(data: Uint8Array): Promise<void> }
  serve(request: Readonly<Record<string, util.JSONType>>, data: Uint8Array): Promise<Served>
}

/**
 * Run a stream until it waits on neither work nor its host, a bounded call
 * at a time, serving each request it makes. What a step says on stderr goes
 * to `host.errors` after the output it wrote, as its order within the step is
 * unknown, and still goes when a reader closes on that output, unless closing
 * it closed the host first; a stream pauses around a diagnostic that must
 * come before the output that follows it. Mirrors Python's serve_requests.
 */
export async function* serveRequests(
  stream: OpenStream,
  host: RequestHost,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const budget = new YieldBudget(signal)
  let finished = false
  while (!finished) {
    let output: Uint8Array
    if (stream.busy()) {
      const pending = budget.run()
      if (pending !== undefined) await pending
      output = stream.drain()
    } else {
      const taken = stream.request()
      if (taken === null) {
        output = stream.finish()
        finished = true
      } else {
        const pending = budget.run()
        if (pending !== undefined) await pending
        const served = await host.serve(...taken)
        if (served.output !== undefined && served.output !== null)
          yield* chunks(served.output, signal)
        output = stream.respond(served.reply, served.data ?? [])
      }
    }
    const said = stream.takeStderr()
    try {
      if (output.byteLength > 0) yield output
    } finally {
      if (said.byteLength > 0 && !host.errors.closed) await host.errors.append(said)
    }
  }
}

/** Open the mirage-rs stream `kind`. Mirrors Python's open_stream. */
export async function openStream(
  kind: string,
  config: Readonly<Record<string, util.JSONType>>,
): Promise<OpenStream> {
  await MAIN.ready()
  return new OpenStream(kind, config)
}

/**
 * Open a stream for synchronous pure utilities, initializing Wasm on first use.
 */
export function openStreamSync(
  kind: string,
  config: Readonly<Record<string, util.JSONType>>,
): OpenStream {
  return new OpenStream(kind, config)
}

/**
 * Stream `source` through `kind`, one bounded chunk at a time. A refusal
 * throws StreamRefusal holding the output written before it, so the caller
 * records the failure before it passes that output on: a reader that stops
 * at the output would otherwise never see it. Mirrors Python's run_stream.
 */
export async function* runStream(
  kind: string,
  config: Readonly<Record<string, util.JSONType>>,
  source: Uint8Array | AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<Uint8Array> {
  const stream = await openStream(kind, config)
  yield* streamOutputChunks(stream, source, signal)
}

/** Join short reads up to one chunk without retaining the fragments. */
async function* batches(
  source: Uint8Array | AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  let pending: Uint8Array | undefined
  let size = 0
  for await (const part of chunks(source, signal)) {
    if (pending !== undefined && size + part.byteLength > CHUNK_SIZE) {
      yield pending.subarray(0, size)
      pending = undefined
      size = 0
    }
    if (part.byteLength === CHUNK_SIZE) yield part
    else {
      pending ??= new Uint8Array(CHUNK_SIZE)
      pending.set(part, size)
      size += part.byteLength
      if (size === CHUNK_SIZE) {
        yield pending
        pending = undefined
        size = 0
      }
    }
  }
  if (pending !== undefined) yield pending.subarray(0, size)
}

/** Batch input only for commands that read through EOF for one result. */
export async function reduceStream(
  kind: string,
  config: Readonly<Record<string, util.JSONType>>,
  source: Uint8Array | AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  const bounded = source instanceof Uint8Array ? chunks(source, signal) : batches(source, signal)
  const stream = await openStream(kind, config)
  for await (const part of feedStream(stream, bounded, signal)) parts.push(part)
  return concat(parts)
}

/** Yield a step and its bounded drains. Include silent steps for commands
 * which must report status or diagnostics before their next read. */
export async function* drained(
  stream: OpenStream,
  budget: YieldBudget,
  first?: Uint8Array,
  everyStep = false,
): AsyncGenerator<Uint8Array> {
  if (first !== undefined && (first.byteLength > 0 || everyStep)) yield first
  while (stream.busy()) {
    const pending = budget.run()
    if (pending !== undefined) await pending
    const output = stream.drain()
    if (output.byteLength > 0 || everyStep) yield output
  }
}

/**
 * Feed a multi-input stream the input its `wants` names until it wants none,
 * handing on its output a bounded call at a time. Mirrors Python's
 * merge_output.
 */
export async function* mergeOutput(
  stream: OpenStream,
  read: (index: number) => Promise<Uint8Array | null>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const budget = new YieldBudget(signal)
  let output: Uint8Array = new Uint8Array()
  for (;;) {
    if (output.byteLength > 0) yield output
    if (stream.busy()) yield* drained(stream, budget)
    const index = stream.wants()
    if (index === null) break
    const pending = budget.run()
    if (pending !== undefined) await pending
    const chunk = await read(index)
    output = chunk === null ? stream.endInput(index) : stream.feedInput(index, chunk)
  }
  yield* drained(stream, budget, stream.finish())
}

/**
 * Feed a stream that reads its inputs one after another each source in turn,
 * through mergeOutput, and close the sources. Mirrors Python's chain_output.
 */
export async function* chainOutput(
  stream: OpenStream,
  sources: readonly (Uint8Array | AsyncIterable<Uint8Array>)[],
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const inputs = sources.map((source) => chunks(source, signal))
  try {
    yield* mergeOutput(
      stream,
      async (index) => {
        const next = await inputs[index]?.next()
        return next === undefined || next.done === true ? null : next.value
      },
      signal,
    )
  } finally {
    for (const [index, input] of inputs.entries()) {
      await input.return?.(undefined)
      await (sources[index] as { return?: () => Promise<unknown> }).return?.()
    }
  }
}

export function streamOutputChunks(
  stream: OpenStream,
  source: Uint8Array | AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
  ownsStream = true,
): AsyncGenerator<Uint8Array> {
  return feedStream(stream, chunks(source, signal), signal, ownsStream)
}

async function* feedStream(
  stream: OpenStream,
  bounded: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
  ownsStream = true,
): AsyncGenerator<Uint8Array> {
  const budget = new YieldBudget(signal)
  try {
    for await (const chunk of bounded) {
      const output = stream.feed(chunk)
      if (output.byteLength > 0) yield output
      if (stream.busy()) yield* drained(stream, budget)
      if (stream.done()) break
    }
    yield* drained(stream, budget, stream.finish())
  } finally {
    if (ownsStream) await closeStream(stream)
  }
}

/** Retire cancelled records through bounded calls before releasing the handle. */
export async function closeStream(stream: OpenStream): Promise<void> {
  if (!stream.live) return
  try {
    if (stream.cancel()) for await (const _ of drained(stream, new YieldBudget())) void _
  } finally {
    stream.close()
  }
}
