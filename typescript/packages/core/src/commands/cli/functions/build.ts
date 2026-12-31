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

import { CommandSpec } from '../../spec/types.ts'
import { flagLeaf, inputsNote } from '../source.ts'
import { CLI, CLIHandler, type FlagInput } from '../types.ts'
import { callFunction } from './call.ts'
import { NAME } from './constants.ts'
import { FunctionsError } from './errors.ts'
import { scan } from './scan.ts'
import type { FunctionsSource, ScriptFunction } from './types.ts'
import { type CommandFn } from '../../types.ts'

/**
 * One function's subcommand, taking one option per argument: its name with
 * dashes, its description, and its options. Throws FunctionsError when an
 * argument has no usable option name. Mirrors Python's `leaf`.
 */
export function leaf(one: ScriptFunction): [CommandSpec, FlagInput[]] {
  try {
    return flagLeaf(one.name.replaceAll('_', '-'), one.description, one.inputSchema)
  } catch (error) {
    throw new FunctionsError(`function '${one.name}': ${(error as Error).message}`)
  }
}

/**
 * The CLI a script file's functions become, one subcommand a function. A
 * public Python name holds no dash and opens with no underscore, so no two
 * functions become one subcommand and none reads as an option. Throws
 * FunctionsError when an argument has no usable option name. Mirrors
 * Python's `build_cli`.
 */
export function buildCli(source: FunctionsSource): CLI {
  const leaves = source.functions.map((one) => [one, ...leaf(one)] as const)
  return new CLI({
    spec: new CommandSpec({
      name: NAME,
      epilog: inputsNote(),
      subcommands: leaves.map(([, spec]) => spec),
    }),
    handlers: Object.fromEntries(
      leaves.map(([one, spec, inputs]) => {
        const fn: CommandFn = (client, paths, texts, ctx) =>
          callFunction(source.source, one, inputs, client, paths, texts, ctx)
        return [spec.name, new CLIHandler({ fn, write: true })]
      }),
    ),
    functions: source,
  })
}

/**
 * Read a Python file's functions and build their CLI: each public function
 * at the file's top level is a subcommand that takes one option per
 * argument, and a function a program calls. Install it with
 * `ws.registerCli(name, cli)`. Throws FunctionsError when the file defines
 * no function, or its functions cannot be made into a CLI. Mirrors Python's
 * `functions_cli`.
 */
export function functionsCli(source: string): CLI {
  return buildCli({ source, functions: scan(source) })
}
