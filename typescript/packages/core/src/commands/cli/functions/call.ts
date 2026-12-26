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

import type { BackendClient } from '../../../core/api/base.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import { shellJoin } from '../../../shell/join.ts'
import type { JsonValue, PathSpec } from '../../../types.ts'
import type { Context } from '../../config.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { flagObject } from '../operand.ts'
import type { FlagInput } from '../types.ts'
import { ARGUMENTS, AWAITED, CALL, CALLED, INTERPRETER } from './constants.ts'
import type { ScriptFunction } from './types.ts'
import { encodeText } from '../../../shell/bytes.ts'

/**
 * The program one call of a file's function runs: the file's text, then the
 * call with its keyword arguments written in as a JSON string, an `async def`
 * run by `asyncio.run` so CPython runs it as Monty does, what it returned
 * printed. A call restores typed containers after decoding JSON, using
 * unpacking for sets and tuples and the `frozenset` builtin for frozen sets.
 * Its own names start with enough underscores to avoid a file's helpers
 * such as `_json`. Arguments stay in the program rather than in `argv`.
 * Mirrors Python's `program`.
 */
export function program(
  source: string,
  one: ScriptFunction,
  args: Readonly<Record<string, JsonValue>>,
): string {
  const names = new Set(
    [...(CALL + ARGUMENTS + AWAITED).matchAll(/\{p\}(\w+)/g)].map((found) => found[1] ?? ''),
  )
  let prefix = '_'
  while ([...names].some((name) => source.includes(prefix + name))) prefix += '_'
  const written = JSON.stringify(JSON.stringify(args))
  let decoded = `${prefix}json.loads(${written})`
  const casts = [...(one.conversions ?? [])]
    .filter(([name]) => Object.hasOwn(args, name))
    .map(([, cast]) => cast + '\n')
    .join('')
  let prepare = ''
  if (casts !== '') {
    prepare =
      ARGUMENTS.replaceAll('{p}', prefix).replace('{decoded}', () => decoded) +
      casts.replaceAll('{p}', prefix)
    decoded = `${prefix}args`
  }
  const called = CALLED.replace('{name}', () => one.name).replace('{arguments}', () => decoded)
  const call = one.awaits
    ? AWAITED.replaceAll('{p}', prefix).replace('{called}', () => called)
    : called
  return `${source}\n${CALL.replaceAll('{p}', prefix)
    .replace('{call}', () => call)
    .replace('{prepare}', () => prepare)}`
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
 * @param _client unused; the file reaches what it needs itself.
 * @param _paths unused; a function takes no path.
 * @param texts none; a function takes options.
 * @param ctx the command context.
 */
export async function callFunction(
  source: string,
  one: ScriptFunction,
  inputs: readonly FlagInput[],
  _client: BackendClient,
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
    return [null, new IOResult({ exitCode: 2, stderr: encodeText(said) })]
  }
  if (ctx.shell === undefined) {
    const said = `${name}: needs a session to run in\n`
    return [null, new IOResult({ exitCode: 1, stderr: encodeText(said) })]
  }
  const ran = await ctx.shell(shellJoin([INTERPRETER, '-c', program(source, one, given)]))
  return [
    await ran.materializeStdout(),
    new IOResult({ exitCode: ran.exitCode, stderr: await ran.materializeStderr() }),
  ]
}
