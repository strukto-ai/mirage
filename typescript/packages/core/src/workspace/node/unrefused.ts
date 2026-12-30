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

import type { TSNodeLike } from '../../shell/types.ts'
import type { SessionState } from '../session/session.ts'
import type { HandOff } from '../../policy/types.ts'
import { type Frame, gateFrame } from './occurrence.ts'
import { type Walked, walkedLine } from './walk.ts'
import { referencedNames, opaqueReads } from '../../shell/parse/index.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { type Judged, judgeWords, JudgmentMode } from './judgment.ts'
import { uncovered, isVerdict, asksFor, verdictRefuses } from './verdict.ts'
import type { YieldBudget } from '../../io/yield_budget.ts'

/**
 * Whether the node defines a function anywhere in its tree.
 *
 * A definition's body is walked by `walkedLine` like any other scope,
 * but it runs at invocation, not here, so a command inside one must
 * not be read as the node's own: judging it would refuse a line that
 * only stores text, and the read walks already charge nothing for it.
 */
function definesFunction(node: TSNodeLike): boolean {
  const stack = [node]
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    if (current.type === 'function_definition') return true
    for (const child of current.namedChildren) stack.push(child)
  }
  return false
}

/**
 * The node's one fully-literal command, when nothing else in the node
 * can read a name.
 *
 * A walked node's reads can be discounted only when the whole node is
 * one command, every word and redirect of it is literal, it defines
 * nothing, and its tree reads no name any other way: such a node reads
 * only what that one command's own grammar reads, so a refusal of the
 * command is a refusal of every read the node contributes. Anything
 * less provable -- a second command, a word only the runtime can
 * expand, a `$NAME` anywhere -- returns null, and the caller keeps the
 * node, because some part of it may still run and read.
 */
function soleLiteralCommand(
  node: TSNodeLike,
  line: TSNodeLike,
  session: SessionState,
  handed: HandOff,
  frames: Map<number | TSNodeLike, Frame>,
  reparse: (line: string) => TSNodeLike,
): Walked | null {
  if (definesFunction(node)) return null
  const frame = gateFrame(node, line, session, handed, frames)
  const items = [...walkedLine(node, session, reparse, frame)]
  const item = items[0]
  if (items.length !== 1 || item === undefined) return null
  if ([...item.words, ...item.redirects].some((word) => word.text === null)) return null
  if (referencedNames(node).size > 0 || opaqueReads(node)) return null
  return item
}

/**
 * Whether one walked command is refused on its text, resolving an
 * unanswered ask through the decisions the gate reads. `line` says the
 * command is the whole line, which runs nothing at all once a tree's root
 * refuses it.
 */
async function commandRefused(
  item: Walked,
  registry: MountRegistry,
  namespace: Namespace | null,
  handed: HandOff,
  reparse: (line: string) => TSNodeLike,
  signal?: AbortSignal,
  line = false,
): Promise<boolean> {
  const explained: Judged[] = []
  for await (const one of judgeWords(
    { ...item, intrinsic: false },
    JudgmentMode.PREPASS,
    registry,
    namespace,
    reparse,
  )) {
    explained.push(one)
  }
  // The profile refusing the line's one command on words no glob can
  // change means nothing runs. A line it hands on, or a line handed on to
  // it, is not enough: what runs it may not ask the gate.
  const globbed = [...item.words, ...item.redirects].some((word) => word.glob === true)
  const [own] = explained
  if (line && own !== undefined && !globbed && uncovered(own.judgment)) return true
  for (const judged of explained) {
    // A question about a spelling the runtime completes is the gate's
    // (`asksFor`); the node is kept, and over-keeping only ever
    // over-fetches.
    if (!isVerdict(judged) || !asksFor(judged)) continue
    if (await verdictRefuses(judged, registry, handed, signal)) return true
  }
  return false
}

/**
 * The walked nodes whose reads an env-plane fetch still serves.
 *
 * The fill derives its fetch set from this same list (`lineNodes`: the
 * line's own tree first, then every stored body and alias expansion
 * its words can invoke), and a fetch serves a command that is going to
 * run, so refusals are judged over the same nodes reads are. One rule
 * for every node: when it is one fully-literal command with no other
 * read in it (`soleLiteralCommand`), the gate is asked here on exactly
 * the words it will read at run time, and a refusal discounts every
 * read the node contributes. The line's own refusal drops the whole
 * list, because nothing runs at all; a refused body or alias drops
 * just itself, because the invocation still runs and is refused in
 * place. A node this pass cannot prove silent is kept, and over-keeping
 * only ever over-fetches.
 *
 * An ASK is resolved rather than skipped, because the fetch is itself
 * an effect: contacting a secret store for a line the host then
 * refuses would do a piece of exactly what was refused. A settled
 * answer is read without being spent; an unanswered rule is put to the
 * host now, through the same decisions the gate reads, so the answer
 * lands exactly once -- an approval keeps the node and the gate
 * consumes the grant, while a denial or a question left waiting drops
 * it, and the line still runs into the gate, which refuses in place
 * with its wording and its redirections.
 */
export async function unrefusedNodes(
  nodes: readonly TSNodeLike[],
  session: SessionState,
  registry: MountRegistry,
  namespace: Namespace | null,
  // The line's hand-off, on which an approval given here is claimed
  // for the gate.
  handed: HandOff,
  reparse: (line: string) => TSNodeLike,
  budget: YieldBudget,
  // How the line runs, as its plan read it. Asked again here, a browser could
  // answer for another session's line.
  asProgram: boolean,
  signal?: AbortSignal,
): Promise<TSNodeLike[]> {
  const out: TSNodeLike[] = []
  const frames = new Map<number | TSNodeLike, Frame>()
  for (const [position, node] of nodes.entries()) {
    await budget.run()
    // Each node is read in the frame of its own tree: the line's, or
    // the one a stored body was parsed from, which is the frame its gate
    // will read it in. An alias expansion is parsed here with a rest
    // word no reader can spell (`lineNodes`), so it is never one literal
    // command and its frame goes unread; its gate reads it under the
    // word that invoked it.
    const item = soleLiteralCommand(node, nodes[0] ?? node, session, handed, frames, reparse)
    if (item === null) {
      out.push(node)
      continue
    }
    const judged = { ...item, asProgram: item.session === session ? asProgram : undefined }
    if (
      await commandRefused(judged, registry, namespace, handed, reparse, signal, position === 0)
    ) {
      if (position === 0) return []
      continue
    }
    out.push(node)
  }
  return out
}
