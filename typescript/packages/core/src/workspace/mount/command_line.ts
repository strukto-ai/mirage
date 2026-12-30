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

import type { BackendClient } from '../../core/api/base.ts'
import { PathSpec } from '../../types.ts'
import { type Context, type CommandFnResult, Command } from '../../commands/types.ts'
import { type CLI, configClient } from '../../commands/cli/types.ts'
import { type FlagValue, CommandSpec, type CommandSpecInit } from '../../commands/spec/types.ts'
import { hasInjectedHelp, hasInjectedVersion } from '../../commands/spec/standard.ts'
import { STDIN_DASH_COMMANDS, STDIN_DASH_LEADING } from '../../commands/spec/constants.ts'
import { STDIN_OPERAND } from '../../commands/builtin/utils/constants.ts'
import type { HandlerVoice } from '../executor/command/handler.ts'
import { type ByteSource, IOResult } from '../../io/types.ts'
import { enoent } from '../../errors/fs.ts'

/**
 * A command tree's root, which never runs: the executor walks the tree and
 * runs the leaf the line names (`MountEntry.runLeaf`). Mirrors Python's
 * `_tree_root`.
 */
function treeRoot(
  _client: BackendClient,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): CommandFnResult {
  throw new Error(`${ctx.spec?.name ?? '?'}: a command tree runs the leaf its walk names`)
}

/**
 * The command a mount registers for a command tree: its root, under the
 * tree's name. The tree runs on the mount's client, so it declares none of
 * an installation's own: no config, no client, no script, no machine.
 * Mirrors Python's `tree_command`.
 */
export function treeCommand(cli: CLI): Command {
  const name = cli.spec.name
  for (const [setting, own] of [
    ['configModel', cli.configModel !== null],
    ['client', cli.client !== configClient],
    ['script', cli.script !== null],
    ['program', cli.program !== null],
  ] as const) {
    if (own) {
      throw new Error(
        `cli '${name}': a command tree on a mount runs on the mount's client; it cannot declare ${setting}`,
      )
    }
  }
  return new Command({
    name,
    spec: cli.spec,
    vfs: null,
    filetype: null,
    fn: treeRoot,
    write: Object.values(cli.handlers).some(
      (handler) => handler.write || handler.writeWhen.length > 0 || handler.writeIf !== null,
    ),
  })
}

/**
 * Whether a line asks for the help or version mirage gives a command that
 * declares none, so its handler never runs. Mirrors Python's `answers_itself`.
 */
export function answersItself(cmd: Command, flags: Record<string, FlagValue>): boolean {
  return (
    (flags.help === true && hasInjectedHelp(cmd.spec)) ||
    (flags.version === true && hasInjectedVersion(cmd.spec))
  )
}

/** How many leading operands of a line name standard input by `-`. */
export function stdinOperands(cmdName: string, count: number): number {
  if (!STDIN_DASH_COMMANDS.has(cmdName)) return 0
  return STDIN_DASH_LEADING.get(cmdName) ?? count
}

/** The files a line's options name, without one the parser read as standard
 * input. Mirrors Python's `named_by`. */
export function namedBy(flags: Record<string, FlagValue>): PathSpec[] {
  return (Object.values(flags).flat() as FlagValue[]).filter(
    (item): item is PathSpec => item instanceof PathSpec && item.virtual !== STDIN_OPERAND.virtual,
  )
}

/** What a command says that met a file that is not there. */
export function missing(voice: HandlerVoice, path: PathSpec): [ByteSource | null, IOResult] {
  const [printed, stderr, exitCode] = voice.fail(enoent(path))
  return [printed, new IOResult({ exitCode, stderr })]
}

// The grammar a handler sees at `ctx.spec`, named for the command it runs as
// (python3 or python, js or node). Mirrors Python's named_spec.
export function namedSpec(cmd: Command, cmdName: string): CommandSpec {
  if (cmd.spec.name === cmdName) return cmd.spec
  const spec: CommandSpecInit = cmd.spec
  return new CommandSpec({ ...spec, name: cmdName })
}
