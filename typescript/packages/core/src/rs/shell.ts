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

import { turn } from '../io/yield_budget.ts'
import { decodeText } from '../shell/bytes.ts'
import { batch, printed } from './wasm/engine.ts'
import { type ShellNode, ShellParse, ShellTree } from './wasm/tree.ts'
import { hasAborted, makeAbortError } from '../stdlib/asyncio.ts'

/** A shell's value as the engine holds it: text, or an array's elements. */
export type RawValue = string | ReadonlyMap<bigint, string> | ReadonlyMap<string, string> | null

/** A managed variable's pointer: source, reference, key, eager. */
export type Managed = readonly [string, string, string, boolean]

/** A record: the value, null for declared but unset; the cluster `declare -p` prints; the pointer. */
export type ShellRecord = readonly [RawValue, string, Managed | null]

/** A C-style `for` expression: its nodes and the node whose start ends its text. */
export type ShellSlot = readonly [readonly ShellNode[], ShellNode | null]

export type PrintMode = 'command' | 'loop_head' | 'case_head'

export function printShellNode(node: ShellNode, mode: PrintMode): string {
  return decodeText(printed('print_node', [node.tree.handle, node.index, mode]))
}

/** The stages of the job `node` starts, as `jobs` names them. */
export function printShellJob(node: ShellNode): string[] {
  const stages = batch([['shell', 'print_job', node.tree.handle, node.index]], true)
  return (stages as Uint8Array[]).map((text) => decodeText(text))
}

export function printShellFunction(
  name: string,
  source: string,
  aliases: ReadonlyMap<string, string>,
): string {
  return decodeText(printed('print_function', [name, source, [...aliases]]))
}

/**
 * Parse a shell program with mirage's own bash parser: tree-sitter-bash's
 * node kinds, fields and spans, bash's reading where that grammar misreads
 * bash. `aliases` are the names the shell expands as aliases: one is a
 * command where a command starts, never a reserved word. Mirrors Python's
 * parse_shell.
 */
export function parseShell(
  source: string,
  aliases: Iterable<string> = [],
  extglob = true,
): ShellTree {
  return ShellTree.parse(source, aliases, extglob)
}

/** Let the line's caller stop between parser batches. Mirrors Python's parse_shell_async. */
export async function parseShellAsync(
  source: string,
  aliases: Iterable<string>,
  extglob: boolean,
  signal?: AbortSignal,
): Promise<ShellTree> {
  if (hasAborted(signal)) throw makeAbortError(signal)
  const parse = new ShellParse(source, aliases, extglob)
  try {
    for (;;) {
      const tree = parse.advance()
      if (tree !== null) return tree
      await turn()
      if (hasAborted(signal)) throw makeAbortError(signal)
    }
  } finally {
    parse.close()
  }
}
