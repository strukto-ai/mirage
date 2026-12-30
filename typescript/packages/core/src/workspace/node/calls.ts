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

import { type TSNodeLike, NodeType } from '../../shell/types.ts'
import type { Judged } from './judgment.ts'
import type { Occurrence } from '../../policy/types.ts'
import { byDefault, inFolder } from './verdict.ts'
import { isBackgrounded, getFunctionName, literalWord } from '../../shell/helpers.ts'
import { walkTree } from '../../shell/parse/names.ts'
import { FUNCTION_DROPPERS, WORD_TYPES } from './constants.ts'
import { sameOccurrence } from '../../policy/decisions.ts'
import type { Walked } from './walk.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { runsFunction } from './inner_lines.ts'
import { SHELL_ONLY_BUILTINS } from '../lookup/constants.ts'

/**
 * The line's judgments with `Judged.defined` set on a word the line has
 * surely made a function call by the time it runs. The rule is kept narrow
 * so it never has to follow the shell: the word heads a simple command of
 * the line itself or of a function body the line defines; the line defines
 * a function of that name before it as one of its top-level statements,
 * not sent to the background, so under no `&&`, `||`, `!`, pipeline,
 * compound command or substitution, where it may not run or may not last;
 * and no word of the line, nor any command it is judged to run, can take a
 * function away or run text in this shell (`FUNCTION_DROPPERS`). Anything
 * else stays a folder's refusal, held with the line. The words of such a
 * call that a wrapper's grammar reads as a command (`timeout 1 rm f`) never
 * run, so they are let through with it. It is worked out only
 * when a folder entry's root refuses some command, the one verdict
 * `defined` changes. Mirrors the Python `with_calls`.
 */
export function withCalls(
  tree: TSNodeLike,
  judged: readonly Judged[],
  origin: Occurrence | null,
): Judged[] {
  const folder = judged.some(
    (one) => one.judgment.exitCode !== 0 && byDefault(one.judgment) && inFolder(one),
  )
  if (!folder) return [...judged]
  const base = tree.startIndex ?? 0
  const defined = new Map<string, number>()
  for (const node of tree.namedChildren) {
    if (isBackgrounded(node)) continue
    const definition =
      node.type === NodeType.REDIRECTED_STATEMENT ? (node.namedChildren[0] ?? node) : node
    if (definition.type !== NodeType.FUNCTION_DEFINITION) continue
    const name = getFunctionName(definition)
    if (!defined.has(name)) defined.set(name, (node.endIndex ?? 0) - base)
  }
  if (defined.size === 0) return [...judged]
  const nodes = [...walkTree(tree)]
  if (judged.some((one) => FUNCTION_DROPPERS.has(one.judgment.command)) || dropsFunctions(nodes)) {
    return [...judged]
  }
  const heads = new Map<string, string | null>()
  const bodies = new Set<number>()
  for (const node of nodes) {
    const start = (node.startIndex ?? 0) - base
    if (node.type === NodeType.FUNCTION_DEFINITION) bodies.add(start)
    if (node.type !== NodeType.COMMAND) continue
    const head = node.namedChildren.find((child) => child.type === NodeType.COMMAND_NAME)
    if (head === undefined) continue
    heads.set(`${String(start)}:${String((node.endIndex ?? 0) - base)}`, literalWord(head))
  }
  const calls = judged.map((one) => callsDefined(one, origin, defined, heads, bodies))
  const callers = judged.filter((_, i) => calls[i] === true).map((one) => one.occurrence)
  return judged.map((one, i) => ({
    ...one,
    defined: calls[i] === true || runsUnder(one.occurrence, callers),
  }))
}

/**
 * Whether a command is spelled by the words of a call to a function
 * (`timeout() { ls; }; timeout 1 rm f`), which runs the function and never
 * the command. Mirrors the Python `_runs_under`.
 */
function runsUnder(at: Occurrence, callers: readonly Occurrence[]): boolean {
  for (let parent = at.parent; parent !== null; parent = parent.parent) {
    if (callers.some((caller) => sameOccurrence(parent, caller))) return true
  }
  return false
}

/**
 * Whether a judgment is about the head word of a simple command that
 * stands, on the line or in a function body the line defines, after the
 * line's top-level definition of a function of that name: `defined` holds
 * where each such definition first ends, `heads` each simple command's head
 * word by its span, `bodies` where each definition starts. Mirrors the
 * Python `_calls_defined`.
 */
function callsDefined(
  one: Judged,
  origin: Occurrence | null,
  defined: ReadonlyMap<string, number>,
  heads: ReadonlyMap<string, string | null>,
  bodies: ReadonlySet<number>,
): boolean {
  const at = one.occurrence
  let offset = 0
  if (!sameOccurrence(at.parent, origin)) {
    const parent = at.parent
    if (parent === null || !sameOccurrence(parent.parent, origin) || !bodies.has(parent.start)) {
      return false
    }
    offset = parent.start
  }
  const name = one.judgment.command
  const end = defined.get(name)
  const start = offset + at.start
  return (
    end !== undefined &&
    end <= start &&
    heads.get(`${String(start)}:${String(offset + at.end)}`) === name
  )
}

/**
 * Whether a line has a word that can take a function away or run text in
 * this shell (`FUNCTION_DROPPERS`), so which names are functions where a
 * command stands is the run's to know. Mirrors the Python `drops_functions`.
 */
export function dropsFunctions(nodes: Iterable<TSNodeLike>): boolean {
  for (const node of nodes) {
    if (
      node.type === NodeType.UNSET_COMMAND ||
      (WORD_TYPES.has(node.type) && FUNCTION_DROPPERS.has(literalWord(node) ?? ''))
    ) {
      return true
    }
  }
  return false
}

/**
 * Whether a walked command calls a function: one the session holds
 * (`runsFunction`), or one the line defines before it, which shadows the name
 * as a held one does unless the shell keeps the name (`SHELL_ONLY_BUILTINS`).
 * Mirrors the Python `runs_a_function`.
 */
export function runsAFunction(item: Walked, registry: MountRegistry): boolean {
  const head = item.words[0]?.text ?? null
  return (
    head !== null &&
    (runsFunction(head, item.session, registry) ||
      (item.pipeline?.functions.has(head) === true && !SHELL_ONLY_BUILTINS.has(head)))
  )
}
