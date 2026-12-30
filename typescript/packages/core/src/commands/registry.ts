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

import { Command, type CommandFn, type AggregateFn } from './types.ts'
import type { BackendClient } from '../core/api/base.ts'
import type { CommandSpec } from './spec/types.ts'
import type { Limit } from '../types.ts'
import { compileSpec } from './spec/compile.ts'
import { isBuiltinGrammar, registeredSpec } from './spec/builtins.ts'
import { OWN_OPTION_LOOP } from './spec/constants.ts'
import { helpPage, versionLine } from './spec/standard.ts'
import { IOResult } from '../io/types.ts'

/** A fixed list of commands, looked up by name and file extension. */
export class CommandCatalog extends Array<Command> {
  readonly #byKey: ReadonlyMap<string, Command>

  constructor(commands: readonly Command[]) {
    super(...commands)
    const byKey = new Map<string, Command>()
    for (const command of commands) {
      byKey.set(CommandCatalog.key(command.name, command.filetype), command)
    }
    this.#byKey = byKey
    Object.freeze(this)
  }

  get size(): number {
    return this.length
  }

  toArray(): readonly Command[] {
    return this
  }

  get(name: string, filetype: string | null = null): Command | null {
    return this.#byKey.get(CommandCatalog.key(name, filetype)) ?? null
  }

  require(name: string, filetype: string | null = null): Command {
    const found = this.get(name, filetype)
    if (found === null) {
      throw new Error(`command '${name}' with filetype ${String(filetype)} is not registered`)
    }
    return found
  }

  private static key(name: string, filetype: string | null): string {
    return `${name}\0${filetype ?? ''}`
  }

  static override get [Symbol.species](): ArrayConstructor {
    return Array
  }
}

export interface CommandOptions<A extends BackendClient = BackendClient> {
  name: string
  vfs: string | string[] | null
  spec: CommandSpec
  fn: CommandFn<A>
  filetype?: string | null
  aggregate?: AggregateFn | null
  write?: boolean
  limit?: Limit | null
}

type RegisteredHandler = Pick<Command, 'spec' | 'fn'>

const ENC = new TextEncoder()

/**
 * Add `--help` and `--version` to a command, as GNU tools have.
 *
 * Either one prints to stdout and exits 0 without running the handler. A
 * command that declares its own `--version`, or a program that runs its own
 * option loop (OWN_OPTION_LOOP), answers that option itself.
 */
function answerStandardOptions(name: string, spec: CommandSpec, fn: CommandFn): RegisteredHandler {
  const ownVersion = compileSpec(spec).options.some((o) => o.names.includes('--version'))
  const ownHelp = isBuiltinGrammar(name, spec) && OWN_OPTION_LOOP.has(name)
  const helpText = helpPage(name, spec)
  const versionText = versionLine(name)
  const wrapped: CommandFn = async (client, paths, texts, ctx) => {
    if (!ownHelp && ctx.flags.help === true) return [ENC.encode(helpText), new IOResult()]
    if (!ownVersion && ctx.flags.version === true) {
      return [ENC.encode(versionText), new IOResult()]
    }
    return fn(client, paths, texts, ctx)
  }
  return { spec: registeredSpec(name, spec), fn: wrapped }
}

/**
 * Register a handler as a command of one or more VFSes: one
 * `Command` per VFS, with the handler wrapped to answer `--help`
 * and `--version`.
 */
export function command<A extends BackendClient = BackendClient>(
  options: CommandOptions<A>,
): Command[] {
  const vfsNames = Array.isArray(options.vfs) ? options.vfs : [options.vfs]
  const { spec, fn } = answerStandardOptions(options.name, options.spec, options.fn as CommandFn)
  return vfsNames.map(
    (vfs) =>
      new Command({
        name: options.name,
        spec,
        vfs,
        filetype: options.filetype ?? null,
        fn,
        aggregate: options.aggregate ?? null,
        write: options.write ?? false,
        limit: options.limit ?? null,
      }),
  )
}
