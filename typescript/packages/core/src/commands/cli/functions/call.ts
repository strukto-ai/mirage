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

import type { Accessor } from '../../../accessor/base.ts'
import { compactJsonText } from '../../../core/render/json.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import { shellJoin } from '../../../shell/join.ts'
import type { JsonValue, PathSpec } from '../../../types.ts'
import type { Context } from '../../config.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { flagObject } from '../operand.ts'
import type { FlagInput } from '../types.ts'
import { AWAITED, CALL, CALLED, INTERPRETER } from './constants.ts'
import type { ScriptFunction } from './types.ts'

const ENCODER = new TextEncoder()

/**
 * The program one call of a file's function runs: the file's text, then the
 * call with the keyword arguments its first word carries as JSON, an
 * `async def` run by `asyncio.run` so CPython runs it as Monty does, what it
 * returned printed. The names the call binds open with underscores enough
 * that the file's text holds none of them, so a helper of the file's own,
 * such as `_json`, stays its own. Mirrors Python's `program`.
 */
export function program(source: string, one: ScriptFunction): string {
  const names = new Set(
    [...(CALL + CALLED + AWAITED).matchAll(/\{p\}(\w+)/g)].map((found) => found[1] ?? ''),
  )
  let prefix = '_'
  while ([...names].some((name) => source.includes(prefix + name))) prefix += '_'
  const called = CALLED.replace('{name}', one.name).replaceAll('{p}', prefix)
  const call = one.awaits ? AWAITED.replace('{called}', called).replaceAll('{p}', prefix) : called
  return `${source}\n${CALL.replace('{call}', call).replaceAll('{p}', prefix)}`
}

/**
 * Run one function of a script file with the object its options describe,
 * as a program on the interpreter the session's `python3` is, so the file
 * reads the workspace and calls its commands as any program there does.
 * Mirrors Python's `call_function`.
 *
 * @param source the file's text.
 * @param one the function.
 * @param inputs the subcommand's options.
 * @param _accessor unused; the file reaches what it needs itself.
 * @param _paths unused; a function takes no path.
 * @param texts none; a function takes options.
 * @param ctx the command context.
 */
export async function callFunction(
  source: string,
  one: ScriptFunction,
  inputs: readonly FlagInput[],
  _accessor: Accessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  const name = one.name.replaceAll('_', '-')
  let given: Record<string, JsonValue>
  try {
    given = flagObject(inputs, new FlagView(ctx.flags, ctx.spec), texts)
  } catch (error) {
    const said = `${name}: ${(error as Error).message}\n`
    return [null, new IOResult({ exitCode: 2, stderr: ENCODER.encode(said) })]
  }
  if (ctx.shell === undefined) {
    const said = `${name}: needs a session to run in\n`
    return [null, new IOResult({ exitCode: 1, stderr: ENCODER.encode(said) })]
  }
  const ran = await ctx.shell(
    shellJoin([INTERPRETER, '-c', program(source, one), compactJsonText(given)]),
  )
  return [
    await ran.materializeStdout(),
    new IOResult({ exitCode: ran.exitCode, stderr: await ran.materializeStderr() }),
  ]
}
