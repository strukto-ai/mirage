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
import type { util } from 'zod'
import { SEALED } from '../../io/cooperative.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { memoryRoom } from '../../io/memory.ts'
import { getLogger } from '../../utils/log.ts'
import { StreamRefusal } from '../errors.ts'
import { compileSync, type ModuleSource } from './module.ts'

const logger = getLogger('mirage.rs.wasm.stream_module')

/** The raw ABI mirage-rs-wasm exports (`rust/wasm/src/lib.rs`). */
export interface StreamExports {
  readonly memory: WebAssembly.Memory
  mirage_rs_allow(bytes: number): void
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
const WORKERS =
  (globalThis as { navigator?: { userAgent: string } }).navigator?.userAgent ===
  'Cloudflare-Workers'
const RECYCLE_BYTES = (WORKERS ? 8 : 32) * 1024 * 1024

// The streams that open by compiling a pattern or a program, what their config
// calls it, and the least that takes for each byte of it.
const COMPILED = new Map([
  ['awk', 'program'],
  ['grep', 'patterns'],
  ['rg', 'patterns'],
  ['sed', 'pieces'],
])
const COMPILED_BYTES = 100

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** A stream an instance closes as it retires, whose owner opens it again on the next one. */
export interface MovableHandle {
  busy(): boolean
  /** Close the handle, on the instance itself unless it trapped. */
  drop(release: boolean): void
}

const movables = new WeakMap<StreamExports, Set<MovableHandle>>()

/**
 * Whether `err` stopped an instance inside a call: a trap (a Rust panic), or
 * the host's stack running out under it. Its state is then still borrowed, so
 * every later call on it would trap too.
 */
export function stopped(err: unknown): boolean {
  return err instanceof WebAssembly.RuntimeError || err instanceof RangeError
}

/** Bytes copied out of an instance's memory, which nothing writes again. */
export function bytesAt(exports: StreamExports, ptr: number, len: number): Uint8Array {
  if (len === 0) return new Uint8Array(0)
  const bytes = new Uint8Array(exports.memory.buffer, ptr, len).slice()
  SEALED.add(bytes.buffer)
  return bytes
}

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
  private exports: StreamExports | undefined
  // Made ahead to replace a retiring instance, so a browser, whose main
  // thread refuses to instantiate a module over 8 MB synchronously, never
  // has to.
  private next: StreamExports | undefined
  private making: Promise<void> | undefined
  private retiring: StreamExports | undefined
  /**
   * The instance a call is on, still set after one that ran out of stack so
   * far down that what retires the instance ran out of it too.
   */
  entered: StreamExports | undefined

  /**
   * `recycle`: the size past which an instance a stream grew is dropped
   * once none is open on it. `metered`: whether a stream answers for the
   * memory it grows (`OpenStream.charge`), as on Workers, where one isolate's
   * 128 MB is all that its workspaces have between them.
   */
  constructor(
    private readonly source: ModuleSource,
    readonly recycle = RECYCLE_BYTES,
    readonly metered = WORKERS,
  ) {}

  /**
   * The most bytes a stream may grow the instance by: what its workspace has
   * left, or what an idle instance keeps where that is more, so a full
   * workspace can still sort a listing. Null where no stream answers for them.
   */
  room(): number | null {
    const room = this.metered ? memoryRoom() : null
    return room === null ? null : Math.max(room, this.recycle)
  }

  /**
   * Say how much the next calls may grow the instance by, for a stream whose
   * own grew it by `grown`. What would take more refuses before it does, where
   * `OpenStream.charge` sees only what was taken.
   */
  allow(exports: StreamExports, grown = 0): void {
    if (!this.metered) return
    const room = this.room() ?? Infinity
    exports.mirage_rs_allow(Math.min(Math.max(room - grown, 0), 0xffffffff))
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
      const made = instance.exports as unknown as StreamExports
      if (this.exports === undefined) this.exports = made
      else if (AHEAD) this.next ??= made
      if (this.retiring !== undefined && this.next !== undefined) {
        const retiring = this.retiring
        this.retiring = undefined
        this.retireIfIdle(retiring)
      }
    }
  }

  retireIfIdle(exports: StreamExports): void {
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
  retire(exports: StreamExports, trapped: boolean): void {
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

  // The live instance. One made here, when none was made ahead, is one a
  // browser allows only up to 8 MB.
  private get instance(): StreamExports {
    if (this.entered !== undefined) {
      // Forgotten only once retired, which may run out of stack again.
      this.retire(this.entered, true)
      this.entered = undefined
    }
    this.exports ??= new WebAssembly.Instance(this.compiledModule(), unbound(this.compiledModule()))
      .exports as unknown as StreamExports
    return this.exports
  }

  /**
   * Open the stream `kind` on the live instance; the instance, the handle it
   * has there and the bytes opening it grew the memory by.
   */
  open(
    kind: string,
    config: Readonly<Record<string, util.JSONType>>,
  ): [StreamExports, number, number] {
    const exports = this.instance
    const before = exports.memory.buffer.byteLength
    const kindBytes = encoder.encode(kind)
    const configBytes = encoder.encode(JSON.stringify(config))
    const size = kindBytes.byteLength + configBytes.byteLength
    const room = this.room()
    const compiled = COMPILED.get(kind)
    if (room !== null && compiled !== undefined) {
      const source = JSON.stringify(config[compiled] ?? null)
      if (source.length * COMPILED_BYTES > room) throw new MemoryExhausted()
    }
    this.entered = exports
    try {
      this.allow(exports)
      // The call may grow the memory, which detaches the buffer it had.
      const args = exports.mirage_rs_args(size)
      const view = new Uint8Array(exports.memory.buffer, args, size)
      view.set(kindBytes)
      view.set(configBytes, kindBytes.byteLength)
      const handle = exports.mirage_rs_open(kindBytes.byteLength, configBytes.byteLength)
      if (handle !== 0) {
        this.entered = undefined
        return [exports, handle, exports.memory.buffer.byteLength - before]
      }
      const message = decoder.decode(
        bytesAt(exports, exports.mirage_rs_error(0), exports.mirage_rs_error_len(0)),
      )
      throw new StreamRefusal(message, new Uint8Array(), exports.mirage_rs_error_status(0))
    } catch (err) {
      // No stream is left to answer for the instance: one that stopped takes
      // no other, and what a refused one grew goes as a closed one's does.
      if (stopped(err)) this.retire(exports, true)
      else this.retireIfIdle(exports)
      this.entered = undefined
      throw err
    }
  }

  /** Close `stream` when the instance it is on retires. */
  keep(exports: StreamExports, stream: MovableHandle): void {
    const held = movables.get(exports) ?? new Set()
    held.add(stream)
    movables.set(exports, held)
  }

  /** `stream` closed on its own. */
  release(exports: StreamExports, stream: MovableHandle): void {
    movables.get(exports)?.delete(stream)
  }
}

/** The module every stream runs on but those of the commands that bring their own. */
export const MAIN = new StreamModule(MIRAGE_RS_WASM)

// A page's loader compiled the module asynchronously, and its main thread
// refuses to instantiate one over 8 MB synchronously, so the page makes the
// instances as it loads, before any synchronous utility (a profile's
// validation) opens a stream.
if (AHEAD) await MAIN.ready()

/**
 * The compiled module, for the page to hand the workers it starts without a
 * copy. `#mirage-rs-wasm` is the module itself where the host's bundler loads
 * `.wasm` files (the `workerd` condition: no code is compiled at run time) and
 * where a browser or Node compiled it as this module loaded, and a function
 * that throws in a browser worker's bundle, which carries no bytes.
 */
export function compiledModule(): WebAssembly.Module {
  return MAIN.compiledModule()
}

/**
 * Run on a module the host compiled: a browser worker's bundle leaves the
 * bytes out, and a runtime that refuses to compile code at run time hands
 * in the `.wasm` its bundler loaded (`@struktoai/mirage-core/mirage_rs.wasm`).
 */
export function adoptModule(module: WebAssembly.Module): void {
  MAIN.adopt(module)
}
