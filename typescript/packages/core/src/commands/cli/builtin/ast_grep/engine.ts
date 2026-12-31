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

import { MemoryExhausted } from '../../../../io/errors.ts'
import { loadModule } from '../../../../rs/wasm/module.ts'
import type { JsonValue } from '../../../../types.ts'
import { UsageError } from '../../../errors.ts'
import { INITIAL, PAGE } from './config.ts'
import { hasAborted, makeAbortError } from '../../../../stdlib/asyncio.ts'

/** What a refused request answers with; a reply that succeeded has none. */
interface Failure {
  error?: string
  causes?: string[]
  part?: string | null
  unsupported?: boolean
}

/**
 * A project's rule directories (`config`), a pattern's fixed text (`literal`)
 * or what `--debug-query` prints of a pattern (`debug`).
 */
export interface Values {
  values: string[]
}

/** A rule stream's languages, its rules' ids, and why its globs do not build. */
export interface Rules extends Values {
  ids: string[]
  glob: string[] | null
}

/** A run's matcher, built once: whether its pattern holds an ERROR node. */
export interface Check extends Values {
  error_node: boolean
}

/** One file run, scanned or outlined: what it printed and what it changed. */
export interface Run {
  output: string
  updated: string | null
  count: number
  errors: number
  applied: number
}

export type Reply = Values | Rules | Check | Run

/** What the engine answers a request of `verb` with; a file's run for any other verb. */
export type ReplyOf<V extends string> = V extends 'config' | 'literal' | 'debug'
  ? Values
  : V extends 'rules'
    ? Rules
    : V extends 'check'
      ? Check
      : Run

/** One request: its verb, and the fields that verb reads. */
export type Request<V extends string = string> = Record<string, JsonValue> & { verb: V }

/**
 * A refusal the engine answered with, worded by the caller: the error and the
 * errors it was caused by, the part of the request that failed (a run's
 * `pattern` or `selector`, or a `source` that is not UTF-8), and whether it is
 * a capability this build leaves out. Mirrors Python's `EngineError`.
 */
export class EngineError extends Error {
  readonly causes: readonly string[]
  readonly part: string | null
  readonly unsupported: boolean

  constructor(reply: Failure) {
    super(reply.error ?? '')
    this.name = 'EngineError'
    this.causes = reply.causes ?? []
    this.part = reply.part ?? null
    this.unsupported = reply.unsupported ?? false
  }

  /** The error, then each error it was caused by. */
  get lines(): string[] {
    return [this.message, ...this.causes]
  }
}

function module(signal?: AbortSignal): Promise<WebAssembly.Module> {
  return loadModule(() => import('#mirage-ast-grep-wasm'), signal)
}

/**
 * Reuse the bounded guest for successive files in one command. Each verb's
 * reply carries only its own fields, so a caller reads `ids` off a `rules`
 * reply and nothing else. `signal` ends the command's wait for the engine.
 */
export function processor(maxMemory: number, signal?: AbortSignal) {
  type Exports = WebAssembly.Exports & {
    input(length: number): number
    process(header: number): number
    output(): number
  }
  let guest: { maximum: number; memory: WebAssembly.Memory; exports: Exports } | undefined
  return async function process<V extends string>(
    options: Request<V>,
    data: Uint8Array,
    room: number,
  ): Promise<ReplyOf<V>> {
    if (hasAborted(signal)) throw makeAbortError(signal)
    const header = new TextEncoder().encode(JSON.stringify(options))
    const available = room - header.length * 3 - data.length
    const maximum = Math.floor(Math.min(maxMemory, available) / PAGE)
    if (maximum < INITIAL) throw new MemoryExhausted()
    if (guest?.maximum !== maximum) {
      const compiled = await module(signal)
      if (hasAborted(signal)) throw makeAbortError(signal)
      const memory = new WebAssembly.Memory({ initial: INITIAL, maximum })
      guest = {
        maximum,
        memory,
        exports: new WebAssembly.Instance(compiled, { env: { memory } }).exports as Exports,
      }
    }
    const { exports, memory } = guest
    try {
      const address = exports.input(header.length + data.length)
      const bytes = new Uint8Array(memory.buffer)
      bytes.set(header, address)
      bytes.set(data, address + header.length)
      const size = exports.process(header.length)
      if (size * 4 > available - memory.buffer.byteLength) throw new MemoryExhausted()
      const result = JSON.parse(
        new TextDecoder().decode(new Uint8Array(memory.buffer, exports.output(), size)),
      ) as ReplyOf<V> & Failure
      if (result.error !== undefined) throw new EngineError(result)
      return result
    } catch (error) {
      if (error instanceof WebAssembly.RuntimeError) {
        guest = undefined
        throw new UsageError('ast-grep: parser resource limit exceeded', 1)
      }
      throw error
    }
  }
}
