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

import shim from '../../../generated/quickjs_functions.ts'
import type { JsonValue } from '../../../types.ts'
import { getLogger } from '../../../utils/log.ts'
import { FunctionError } from '../../errors.ts'
import type { StoredValues } from '../../stored.ts'
import type { CallBudget, CodeControl, CodeMode, FunctionCall, OutputFn } from '../../types.ts'
import { HOST_FD } from '../../wasm/constants.ts'

const logger = getLogger('mirage.runtime.js.quickjs.functions')
const CALL_LIMIT = 32
const ENC = new TextEncoder()
const DEC = new TextDecoder()

// The code mode globals a program gets, the `tools` object it calls its
// functions on, the mode's output helpers and `store` and `load`, as a
// function that takes the host descriptor, the functions' names and the code
// mode. The build embeds the guest script shipped by the Python package.
export const FUNCTIONS_SHIM: string = shim

/**
 * The source that gives a program its code mode globals before it runs, with
 * or without functions. Mirrors Python's `functions_preamble`.
 *
 * @param names - the functions' names.
 * @param mode - whose code mode they answer as: Claude Code's also makes
 *   each a global, and each has its own way to print.
 */
export function functionsPreamble(names: readonly string[], mode: CodeMode): string {
  return `std.evalScript(${JSON.stringify(FUNCTIONS_SHIM)})(${String(HOST_FD)}, ${JSON.stringify(names)}, ${JSON.stringify(mode)});`
}

function failed(name: string, message: string): Uint8Array {
  return ENC.encode(JSON.stringify({ error: { name, message } }))
}

/** One QuickJS program's tool calls, delivered in completion order.
 * A synchronous write starts a call and immediately returns its id.
 * Completed calls share one byte budget until the guest takes them.
 * Each reply includes its descriptor newline in the count. An
 * over-budget call keeps only a sentinel for its RangeError.
 */
export class FunctionCalls {
  private readonly controller = new AbortController()
  private readonly pending = new Map<
    number,
    Promise<{ result: Uint8Array | null } | { failure: unknown }>
  >()
  private held = 0
  private written = 0
  private readonly ready: number[] = []
  private wake: (() => void) | undefined
  private serial = 0

  constructor(
    private readonly functions: Readonly<Record<string, FunctionCall>>,
    private readonly stored: StoredValues,
    private readonly catalog?: () => JsonValue,
    private readonly room: number | null = null,
    private readonly budget?: CallBudget,
    private readonly control?: CodeControl,
  ) {}

  track(sink: OutputFn): OutputFn {
    if (!this.control) return sink
    return async (data) => {
      await sink(data)
      this.written += data.length
    }
  }

  /** Stop and drain calls left behind by exit, cancellation or a trap. */
  async close(): Promise<void> {
    this.controller.abort()
    this.wake?.()
    await Promise.all(this.pending.values())
    this.pending.clear()
    this.ready.length = 0
    this.held = 0
  }

  /** Answer one JSON line. Catalog, store and load stay synchronous. */
  async answer(request: Uint8Array): Promise<Uint8Array> {
    let read: unknown
    try {
      read = JSON.parse(DEC.decode(request))
    } catch (error) {
      logger.debug?.('a program wrote its host a line that is no JSON', error)
      read = null
    }
    if (!Array.isArray(read) || read.length === 0)
      return failed('TypeError', 'a request is a JSON list')
    const [kind, ...rest] = read as unknown[]
    if (kind === 'yield' && !rest.length) {
      this.control?.('yield', String(this.written))
      return ENC.encode('{}')
    }
    if (kind === 'notify' && rest.length === 1 && typeof rest[0] === 'string') {
      if (!rest[0].trim()) return failed('TypeError', 'notify expects non-empty text')
      if (this.control?.('notify', rest[0])) return ENC.encode('{"print":true}')
      return ENC.encode('{}')
    }
    if (kind === 'catalog' && !rest.length) return valued(this.catalog?.() ?? [])
    if (kind === 'store' && rest.length === 2) {
      try {
        this.stored.store(rest[0], rest[1])
      } catch (error) {
        if (!(error instanceof TypeError) && !(error instanceof RangeError)) throw error
        return failed(error.name, error.message)
      }
      return ENC.encode('{}')
    }
    if (kind === 'load' && rest.length === 1 && typeof rest[0] === 'string') {
      return this.stored.has(rest[0]) ? valued(this.stored.load(rest[0])) : ENC.encode('{}')
    }
    if (kind === 'next' && !rest.length) return this.next()
    if (kind !== 'call' || rest.length !== 2)
      return failed('TypeError', 'a call is a name and one object')
    const [name, given] = rest as [unknown, unknown]
    const fn =
      typeof name === 'string' && Object.hasOwn(this.functions, name) ? this.functions[name] : null
    if (fn === null || fn === undefined)
      return failed('ReferenceError', `${String(name)} is not defined`)
    if (typeof given !== 'object' || given === null || Array.isArray(given))
      return failed('TypeError', `${String(name)} takes one object of arguments`)
    if (this.budget) {
      try {
        this.budget.admit(String(name), ENC.encode(JSON.stringify(given)).length, this.pending.size)
      } catch (error) {
        if (!(error instanceof FunctionError)) throw error
        return failed('RangeError', error.message)
      }
    } else if (this.pending.size >= CALL_LIMIT)
      return failed('RangeError', 'too many pending calls')
    const id = ++this.serial
    const task = this.call(id, String(name), fn, given as Record<string, JsonValue>)
      .then(
        (result) => ({ result }),
        (failure: unknown) => ({ failure }),
      )
      .finally(() => {
        this.ready.push(id)
        this.wake?.()
      })
    this.pending.set(id, task)
    return valued(id)
  }

  private async call(
    id: number,
    name: string,
    fn: FunctionCall,
    given: Readonly<Record<string, JsonValue>>,
  ): Promise<Uint8Array | null> {
    let reply: Reply
    try {
      const value = this.budget
        ? await this.budget.invoke(name, fn, given, this.controller.signal)
        : await fn(given, this.controller.signal)
      reply = { value }
    } catch (error) {
      if (!(error instanceof FunctionError)) throw error
      reply = { error: { name: 'McpToolError', message: error.message } }
    }
    const encoded = ENC.encode(JSON.stringify([id, reply]))
    const held = this.held + encoded.length + 1
    if (this.room !== null && held > this.room) return null
    this.held = held
    return encoded
  }

  private async next(): Promise<Uint8Array> {
    // Return control regularly for guest timers and promise continuations.
    if (this.pending.size && !this.ready.length) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25)
        this.wake = () => {
          clearTimeout(timer)
          resolve()
        }
      })
      this.wake = undefined
    }
    const id = this.ready.shift()
    if (id === undefined) return ENC.encode('null')
    const outcome = await this.pending.get(id)
    this.pending.delete(id)
    if (outcome === undefined) return ENC.encode('null')
    if ('failure' in outcome) throw outcome.failure
    if (outcome.result === null) {
      const error = { name: 'RangeError', message: 'pending tool replies exceed max_memory' }
      return ENC.encode(JSON.stringify([id, { error }]))
    }
    this.held -= outcome.result.length + 1
    return outcome.result
  }
}

type Reply = { value: JsonValue } | { error: { name: string; message: string } }

function valued(value: JsonValue): Uint8Array {
  return ENC.encode(JSON.stringify({ value }))
}
