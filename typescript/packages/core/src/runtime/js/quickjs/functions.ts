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
import type { CodeMode, FunctionCall } from '../../types.ts'
import { HOST_FD } from '../../wasm/constants.ts'

const logger = getLogger('mirage.runtime.js.quickjs.functions')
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

/**
 * Answer one request a program wrote to its host descriptor, a JSON line:
 * `["call", name, arguments]` calls a function, `["store", key, value]` keeps
 * a value and `["load", key]` reads one. Out comes `{"value": ...}` (`{}` for
 * a key nothing is stored under), or `{"error": {"name": ..., "message": ...}}`
 * for the program to throw; a function fails as `McpToolError`, the name
 * Claude Code throws an MCP tool's failure by. Mirrors Python's `answer`.
 *
 * @param functions - the functions the program may call, by name.
 * @param stored - what the session's programs keep.
 * @param request - the line the program wrote.
 */
export async function answer(
  functions: Readonly<Record<string, FunctionCall>>,
  stored: StoredValues,
  request: Uint8Array,
): Promise<Uint8Array> {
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
  if (kind === 'store' && rest.length === 2) {
    try {
      stored.store(rest[0], rest[1])
    } catch (error) {
      if (!(error instanceof TypeError) && !(error instanceof RangeError)) throw error
      return failed(error.name, error.message)
    }
    return ENC.encode('{}')
  }
  if (kind === 'load' && rest.length === 1 && typeof rest[0] === 'string') {
    return stored.has(rest[0]) ? valued(stored.load(rest[0])) : ENC.encode('{}')
  }
  if (kind !== 'call' || rest.length !== 2)
    return failed('TypeError', 'a call is a name and one object')
  const [name, given] = rest as [unknown, unknown]
  const call = typeof name === 'string' && Object.hasOwn(functions, name) ? functions[name] : null
  if (call === null || call === undefined)
    return failed('ReferenceError', `${String(name)} is not defined`)
  if (typeof given !== 'object' || given === null || Array.isArray(given))
    return failed('TypeError', `${String(name)} takes one object of arguments`)
  let value: JsonValue
  try {
    value = await call(given as Record<string, JsonValue>)
  } catch (error) {
    if (!(error instanceof FunctionError)) throw error
    return failed('McpToolError', error.message)
  }
  return valued(value)
}

function valued(value: JsonValue): Uint8Array {
  return ENC.encode(JSON.stringify({ value }))
}
