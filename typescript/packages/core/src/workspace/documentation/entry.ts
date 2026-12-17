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

import type { Argument, CommandSpec } from '../../commands/spec/types.ts'

const ENTRY_ACTIONS: ReadonlySet<string> = new Set(['store', 'store_true', 'append', 'extend'])

function entryArgument(argument: Argument): boolean {
  const option = (argument.names[0] ?? '').startsWith('-')
  const nargs: readonly (string | number | null)[] = option ? [null] : [null, '?', '*']
  return (
    ENTRY_ACTIONS.has(argument.action) &&
    argument.env === null &&
    argument.providedBy.length === 0 &&
    argument.textWhen.length === 0 &&
    !argument.numericShorthand &&
    argument.shortValue &&
    !argument.attachedOnly &&
    argument.choices.every((c) => /^[^|\s]+$/.test(c)) &&
    nargs.includes(argument.nargs)
  )
}

export function entryNode(node: CommandSpec): boolean {
  if (node.subcommands.length > 0)
    return node.arguments.length === 0 && node.subcommands.every(entryNode)
  return (
    !node.oldOptionStyle &&
    node.operandBase === null &&
    node.ignoreTokens.size === 0 &&
    node.arguments.every(entryArgument)
  )
}

/** Every subcommand under `node` that runs, with its verbs. */
export function* leaves(
  node: CommandSpec,
  path: readonly string[] = [],
): Generator<[readonly string[], CommandSpec]> {
  if (node.subcommands.length === 0) {
    yield [path, node]
    return
  }
  for (const child of node.subcommands) yield* leaves(child, [...path, child.name])
}
