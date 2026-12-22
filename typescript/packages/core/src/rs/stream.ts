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

import MIRAGE_RS_WASM, { AHEAD } from '#mirage-rs-wasm'
import { CHUNK_SIZE, chunks } from '../io/cooperative.ts'
import { SEALED } from '../io/pipe.ts'
import type { util } from 'zod'
import { turnAfterSetup, YieldBudget } from '../io/yield_budget.ts'
import { hasAborted, makeAbortError } from '../utils/abort.ts'
import { concat } from '../utils/bytes.ts'
import { StreamRefusal } from './errors.ts'
import { getLogger } from '../utils/log.ts'

interface Exports {
  readonly memory: WebAssembly.Memory
  mirage_rs_args(len: number): number
  mirage_rs_open(kindLen: number, configLen: number): number
  mirage_rs_input_capacity(): number
  mirage_rs_input(handle: number): number
  mirage_rs_feed(handle: number, len: number): number
  mirage_rs_finish(handle: number): number
  mirage_rs_wants(handle: number): number
  mirage_rs_busy(handle: number): number
  mirage_rs_cancel(handle: number): number
  mirage_rs_drain(handle: number): number
  mirage_rs_feed_input(handle: number, index: number, len: number): number
  mirage_rs_end_input(handle: number, index: number): number
  mirage_rs_begin(handle: number, len: number): number
  mirage_rs_test(handle: number, len: number): number
  mirage_rs_done(handle: number): number
  mirage_rs_status(handle: number): number
  mirage_rs_metadata(handle: number): number
  mirage_rs_take_stderr(handle: number): number
  mirage_rs_request(handle: number): number
  mirage_rs_header(handle: number): number
  mirage_rs_release_request(handle: number): void
  mirage_rs_respond(handle: number, len: number, dataLen: number): number
  mirage_rs_output(handle: number): number
  mirage_rs_output_len(handle: number): number
  mirage_rs_error(handle: number): number
  mirage_rs_error_len(handle: number): number
  mirage_rs_error_status(handle: number): number
  mirage_rs_close(handle: number): void
  mirage_rs_open_count(): number
}

// Linear memory only grows, so an instance a large stream (a big sort) grew
// is dropped once no stream is open and the next stream gets a fresh one.
// Movable streams (the matchers a cache keeps) do not hold it: they close
// with it, and their owners open them again on the next instance. One in the
// middle of a search (busy) does hold it, so the search keeps its progress.
// A long-lived Workers isolate shares its heap budget with later requests.
const RECYCLE_BYTES =
  ((globalThis as { navigator?: { userAgent: string } }).navigator?.userAgent ===
  'Cloudflare-Workers'
    ? 8
    : 32) *
  1024 *
  1024

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const EMPTY_REPLY = encoder.encode('{}')
const movables = new WeakMap<Exports, Set<OpenStream>>()

const logger = getLogger('mirage.rs.stream')

type ModuleSource = WebAssembly.Module | (() => WebAssembly.Module)

/**
 * A refusing stand-in for every function a module imports. The streams
 * call no host function: a module whose crates link JavaScript glue (the
 * PDF module's random number and clock bindings) names it on paths no
 * stream takes, and a call that ever reached one would fail loudly here.
 */
function unbound(module: WebAssembly.Module): WebAssembly.Imports {
  const imports: Record<string, Record<string, () => never>> = {}
  for (const { module: from, name, kind } of WebAssembly.Module.imports(module)) {
    if (kind !== 'function') continue
    imports[from] ??= {}
    imports[from][name] = () => {
      throw new Error(`mirage-rs: the stream called ${from}.${name}, which no host provides`)
    }
  }
  return imports
}

/**
 * One embedded streams module and the instance its streams run on. A module
 * holds what it compiled, so each compiles once, and recycles its own instance.
 */
export class StreamModule {
  private compiled: WebAssembly.Module | undefined
  private exports: Exports | undefined
  // Made ahead to replace a retiring instance, so a browser, whose main
  // thread refuses to instantiate a module over 8 MB synchronously, never
  // has to.
  private next: Exports | undefined
  private making: Promise<void> | undefined
  private retiring: Exports | undefined

  /**
   * `recycle`: the size past which an instance a stream grew is dropped
   * once none is open on it.
   */
  constructor(
    private readonly source: ModuleSource,
    readonly recycle = RECYCLE_BYTES,
  ) {}

  get needsCompilation(): boolean {
    return typeof this.source === 'function' && this.compiled === undefined
  }

  compiledModule(): WebAssembly.Module {
    this.compiled ??= compileSync(this.source)
    return this.compiled
  }

  adopt(module: WebAssembly.Module): void {
    this.compiled ??= module
  }

  /** Prepare the instance asynchronously, with a spare on browser main threads. */
  ready(): Promise<void> {
    if (this.exports !== undefined && (!AHEAD || this.next !== undefined)) return Promise.resolve()
    this.making ??= this.make().finally(() => {
      this.making = undefined
    })
    return this.making
  }

  private async make(): Promise<void> {
    while (this.exports === undefined || (AHEAD && this.next === undefined)) {
      const instance = await WebAssembly.instantiate(
        this.compiledModule(),
        unbound(this.compiledModule()),
      )
      const made = instance.exports as unknown as Exports
      if (this.exports === undefined) this.exports = made
      else if (AHEAD) this.next ??= made
      if (this.retiring !== undefined && this.next !== undefined) {
        const retiring = this.retiring
        this.retiring = undefined
        this.retireIfIdle(retiring)
      }
    }
  }

  retireIfIdle(exports: Exports): void {
    const held = movables.get(exports)
    if (
      exports.mirage_rs_open_count() === (held?.size ?? 0) &&
      exports.memory.buffer.byteLength > this.recycle &&
      ![...(held ?? [])].some((stream) => stream.busy())
    )
      this.retire(exports, false)
  }

  // The next stream gets the instance made ahead, and another is made behind
  // it; the movable streams still on this one close, and `live` says so to
  // their owners. With none made ahead yet, a grown instance stays until one
  // is: a page's main thread cannot make one synchronously. A trapped one
  // cannot stay.
  retire(exports: Exports, trapped: boolean): void {
    if (this.exports === exports) {
      if (AHEAD && this.next === undefined && !trapped) {
        this.retiring = exports
        this.refill()
        return
      }
      this.retiring = undefined
      this.exports = this.next
      this.next = undefined
      if (AHEAD) this.refill()
    }
    for (const stream of movables.get(exports) ?? []) stream.drop(!trapped)
    movables.delete(exports)
  }

  private refill(): void {
    this.ready().catch((err: unknown) => {
      logger.debug?.(`mirage-rs: no instance made ahead: ${String(err)}`)
    })
  }

  async open(kind: string, config: Readonly<Record<string, util.JSONType>>): Promise<OpenStream> {
    await this.ready()
    return this.openSync(kind, config, false)
  }

  // An instance made here, when none was made ahead, is one a browser allows
  // only up to 8 MB.
  openSync(
    kind: string,
    config: Readonly<Record<string, util.JSONType>>,
    movable: boolean,
  ): OpenStream {
    this.exports ??= new WebAssembly.Instance(this.compiledModule(), unbound(this.compiledModule()))
      .exports as unknown as Exports
    return open(this.exports, this, kind, config, movable)
  }
}

const MAIN = new StreamModule(MIRAGE_RS_WASM)

// A page's loader compiled the module asynchronously, and its main thread
// refuses to instantiate one over 8 MB synchronously, so the page makes the
// instances as it loads, before any synchronous utility (a profile's
// validation) opens a stream.
if (AHEAD) await MAIN.ready()

/**
 * A synchronous option scan can load and compile the whole module on Node.
 * Take a timer turn before opening the matcher only if this scan compiled it.
 * Run the checkpoint outside the option handler so aborts stay aborts.
 */
export function streamCompilationCheckpoint(
  signal?: AbortSignal,
): (() => Promise<void>) | undefined {
  if (!MAIN.needsCompilation) return
  if (hasAborted(signal)) throw makeAbortError(signal)
  return async () => {
    if (hasAborted(signal)) throw makeAbortError(signal)
    if (MAIN.needsCompilation) return
    await turnAfterSetup()
    if (hasAborted(signal)) throw makeAbortError(signal)
  }
}

/**
 * The compiled module, for the page to hand the workers it starts without a
 * copy. `#mirage-rs-wasm` is the module itself where the host's bundler loads
 * `.wasm` files (the `workerd` condition: no code is compiled at run time) or
 * a browser fetched and compiled it as the page loaded, and a function that
 * reads it on first use under `node`.
 */
export function compiledModule(): WebAssembly.Module {
  return MAIN.compiledModule()
}

/** An embedded module (a `#mirage-*-wasm` import), compiled now where its loader waits for a first use. */
export function compileSync(source: ModuleSource): WebAssembly.Module {
  return source instanceof WebAssembly.Module ? source : source()
}

/**
 * Run on a module the host compiled: a browser worker's bundle leaves the
 * bytes out, and a runtime that refuses to compile code at run time hands
 * in the `.wasm` its bundler loaded (`@struktoai/mirage-core/mirage_rs.wasm`).
 */
export function adoptModule(module: WebAssembly.Module): void {
  MAIN.adopt(module)
}

function bytesAt(exports: Exports, ptr: number, len: number): Uint8Array {
  if (len === 0) return new Uint8Array(0)
  const bytes = new Uint8Array(exports.memory.buffer, ptr, len).slice()
  SEALED.add(bytes.buffer)
  return bytes
}

/** One mirage-rs stream: chunks go in, the bytes they produce come out. Mirrors Python's OpenStream. */
export class OpenStream {
  private active:
    | { readonly exports: Exports; readonly module: StreamModule; readonly handle: number }
    | undefined
  /** The most bytes one call into the stream takes: its input window. */
  readonly capacity: number

  constructor(
    exports: Exports,
    module: StreamModule,
    handle: number,
    readonly movable = false,
  ) {
    this.active = { exports, module, handle }
    this.capacity = exports.mirage_rs_input_capacity()
    if (movable) {
      const held = movables.get(exports) ?? new Set()
      held.add(this)
      movables.set(exports, held)
    }
  }

  /** Whether the stream is still open; a movable one closes when its instance retires. */
  get live(): boolean {
    return this.active !== undefined
  }

  private get exports(): Exports {
    if (this.active === undefined) throw new Error('stream is closed')
    return this.active.exports
  }

  private get handle(): number {
    if (this.active === undefined) throw new Error('stream is closed')
    return this.active.handle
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
    movables.get(active.exports)?.delete(this)
    if (release) active.exports.mirage_rs_close(active.handle)
  }

  // A trap (a Rust panic) stops the instance mid-call with its state still
  // borrowed, so every later call on it would trap too: this stream is
  // done, and the next stream gets a fresh instance.
  private guard<T>(call: () => T): T {
    const active = this.active
    try {
      return call()
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError && active !== undefined) {
        this.drop(false)
        active.module.retire(active.exports, true)
      }
      throw err
    }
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
  return MAIN.open(kind, config)
}

/**
 * Open a stream for synchronous pure utilities, initializing Wasm on first use.
 * A `movable` stream does not keep a grown instance alive: it closes when the
 * instance retires, and its owner opens it again.
 */
export function openStreamSync(
  kind: string,
  config: Readonly<Record<string, util.JSONType>>,
  movable = false,
): OpenStream {
  return MAIN.openSync(kind, config, movable)
}

const movableFinalizer = new FinalizationRegistry<OpenStream>((stream) => {
  stream.close()
})

/**
 * A movable synchronous stream for an object a cache keeps, such as a compiled
 * matcher: it opens again on the live instance once the one it was on retired,
 * and closes when its owner is collected. A retired stream is unregistered, so
 * it never holds its instance's memory.
 */
export class MovableStream {
  private stream: OpenStream

  constructor(
    private readonly kind: string,
    private readonly config: Readonly<Record<string, util.JSONType>>,
  ) {
    this.stream = this.open()
  }

  /** Close the stream now rather than when its owner is collected. */
  close(): void {
    movableFinalizer.unregister(this)
    this.stream.close()
  }

  /** The stream, opened again first when its instance retired. */
  get live(): OpenStream {
    if (!this.stream.live) {
      movableFinalizer.unregister(this)
      this.stream = this.open()
    }
    return this.stream
  }

  private open(): OpenStream {
    const stream = openStreamSync(this.kind, this.config, true)
    movableFinalizer.register(this, stream, this)
    return stream
  }
}

function open(
  exports: Exports,
  module: StreamModule,
  kind: string,
  config: Readonly<Record<string, util.JSONType>>,
  movable = false,
): OpenStream {
  const kindBytes = encoder.encode(kind)
  const configBytes = encoder.encode(JSON.stringify(config))
  const args = exports.mirage_rs_args(kindBytes.byteLength + configBytes.byteLength)
  const view = new Uint8Array(
    exports.memory.buffer,
    args,
    kindBytes.byteLength + configBytes.byteLength,
  )
  view.set(kindBytes)
  view.set(configBytes, kindBytes.byteLength)
  const handle = exports.mirage_rs_open(kindBytes.byteLength, configBytes.byteLength)
  if (handle === 0) {
    const message = decoder.decode(
      bytesAt(exports, exports.mirage_rs_error(0), exports.mirage_rs_error_len(0)),
    )
    throw new StreamRefusal(message, new Uint8Array(), exports.mirage_rs_error_status(0))
  }
  return new OpenStream(exports, module, handle, movable)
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
