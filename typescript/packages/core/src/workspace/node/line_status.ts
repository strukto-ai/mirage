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

import type { Judgment } from './judgment.ts'
import { type TSNodeLike, NodeType } from '../../shell/types.ts'
import type { SessionState } from '../session/session.ts'
import { tildeHomes } from '../session/shell_dirs.ts'
import {
  type PipelineWalk,
  changesPipelineOptions,
  wordsOf,
  stageForks,
  pipelineWalk,
} from './walk.ts'
import { INERT, REDIRECT_TYPES } from './constants.ts'
import {
  isBackgrounded,
  literalWord,
  getIfBranches,
  getFunctionName,
  getCaseItems,
  getCaseWord,
  getText,
} from '../../shell/helpers.ts'
import {
  backgroundPipeline,
  nodeKind,
  scopeKind,
  NodeKind,
  connectionRunsRight,
  ScopeKind,
} from '../../shell/node_kind.ts'
import { byDefault } from './verdict.ts'

/**
 * What a line does as `lineStatus` follows it: its exit code, the
 * refusals it would print in order, the judgments (by span and place among
 * their span's) of the commands that call a function the shell has
 * defined when they run, the judgments the fold reached, run or skipped,
 * for each node the fold enters, by where it starts, the functions defined
 * when it runs, and for each definition the line runs, by where it starts,
 * the functions defined at every command that calls it, which is what its
 * body sees. Mirrors the Python
 * Traced.
 */
export interface Traced {
  readonly exitCode: number
  readonly ran: readonly Judgment[]
  readonly calls: ReadonlySet<string>
  readonly reached: ReadonlySet<string>
  readonly at: ReadonlyMap<number, ReadonlySet<string>>
  readonly bodies: ReadonlyMap<number, ReadonlySet<string>>
}

/**
 * The exit code a line would return and the refusals it would print on
 * the way, read off the line's control flow with every command let
 * through taken to succeed: a list returns its last statement's status,
 * `&&` and `||` skip what bash skips, a pipeline returns its last stage's
 * (its last failing one under `pipefail`), `!` inverts a command or a whole
 * pipeline, an `if` runs the branch its condition picks, a loop its body
 * once when its condition lets it in, a `case` the arm its word certainly
 * matches (an arm before it whose pattern is a glob leaves it unknown, and
 * none runs), a statement sent to the background (`&`) 0, and a node whose
 * redirect no command owns is refused fails with 1 without running. A
 * function definition, a call to a function and the lines a command runs
 * in turn (`$( )`, `bash -c`, `eval`) answer 0. The fold also follows
 * which functions the shell has defined: a definition counts once it runs,
 * one in a subshell, a pipeline stage or a substitution is gone when that
 * child shell ends, and one on a branch the line skips never counts; a
 * function's body sees the functions defined at every call of it, and a
 * line a command runs in turn the functions defined where that command
 * stands, its own substitutions folded as child shells before it. A tree
 * root's own decision about a command that calls such a function is no
 * refusal.
 * `commands` holds each command's judgments on the typed line, and
 * `redirects` those of the redirects no command owns, by the span of the
 * node they open for. Mirrors the Python `line_status`.
 */
export function lineStatus(
  tree: TSNodeLike,
  commands: ReadonlyMap<string, readonly Judgment[]>,
  redirects: ReadonlyMap<string, readonly Judgment[]>,
  session: SessionState,
): Traced {
  const homes = tildeHomes(session)
  const ran: Judgment[] = []
  const calls = new Set<string>()
  const reached = new Set<string>()
  const defined = new Set<string>()
  const at = new Map<number, ReadonlySet<string>>()
  const starts = new Map<string, number[]>()
  const seen = new Map<string, Set<string>>()
  const spanOf = (node: TSNodeLike): string =>
    `${String(node.startIndex ?? 0)}:${String(node.endIndex ?? 0)}`
  const refused = (judgments: readonly Judgment[], runs: boolean): number => {
    const first = judgments.find((j) => j.exitCode !== 0)
    if (first === undefined || !runs) return 0
    ran.push(first)
    return first.exitCode
  }
  const forked = (run: () => number): number => {
    const kept = new Set(defined)
    const code = run()
    defined.clear()
    for (const name of kept) defined.add(name)
    return code
  }
  const statements = (
    nodes: readonly TSNodeLike[],
    runs: boolean,
    pipeline: PipelineWalk,
  ): number => {
    let code = 0
    for (const node of nodes) {
      if (node.isNamed !== true || INERT.has(node.type)) continue
      if (isBackgrounded(node)) {
        // The owning statement has consumed the `&`; walk the job body once.
        forked(() => status(node, false, { ...pipeline, background: backgroundPipeline(node) }))
        code = 0
      } else {
        code = status(node, runs, pipeline)
      }
    }
    return code
  }
  const command = (span: string, runs: boolean): number => {
    const kept: Judgment[] = []
    for (const [place, judgment] of (commands.get(span) ?? []).entries()) {
      const key = `${span}:${String(place)}`
      reached.add(key)
      if (defined.has(judgment.command) && byDefault(judgment)) {
        calls.add(key)
        const visible = seen.get(judgment.command)
        seen.set(
          judgment.command,
          visible === undefined
            ? new Set(defined)
            : new Set([...visible].filter((name) => defined.has(name))),
        )
      } else {
        kept.push(judgment)
      }
    }
    return refused(kept, runs)
  }
  const status = (node: TSNodeLike, runs: boolean, pipeline: PipelineWalk): number => {
    const kind = nodeKind(node)
    const scope = scopeKind(node, kind)
    const span = spanOf(node)
    const start = node.startIndex ?? 0
    if (!at.has(start)) at.set(start, new Set(defined))
    const code = refused(redirects.get(span) ?? [], runs)
    if (code !== 0) return code
    if (kind === NodeKind.COMMAND || kind === NodeKind.TEST) {
      for (const sub of substitutions(node.children)) status(sub, runs, pipeline)
      const code = command(span, runs)
      if (kind === NodeKind.COMMAND && !pipeline.optionsMayChange) {
        const head = node.namedChildren.find((child) => child.type === NodeType.COMMAND_NAME)
        const name = head === undefined ? null : literalWord(head)
        if (
          name === 'shopt' ||
          name === 'set' ||
          name === 'command' ||
          name === 'builtin' ||
          (name !== null &&
            (pipeline.functions.has(name) || Object.hasOwn(session.functions, name)))
        ) {
          pipeline.optionsMayChange = changesPipelineOptions(
            wordsOf(node, homes),
            session,
            pipeline,
          )
        }
      }
      return code
    }
    if (kind === NodeKind.REDIRECT) {
      for (const sub of substitutions(node.namedChildren.slice(1))) status(sub, runs, pipeline)
      const body = node.namedChildren[0]
      if (body === undefined || REDIRECT_TYPES.has(body.type)) return 0
      return status(body, runs, pipeline)
    }
    if (kind === NodeKind.LIST) {
      const left = node.children[0]
      const op = node.children[1]
      const right = node.children[node.children.length - 1]
      if (left === undefined || op === undefined || right === undefined) return 0
      const code = status(left, runs, pipeline)
      const goes = connectionRunsRight(op.type, code)
      const later = status(right, runs && goes, pipeline)
      return goes ? later : code
    }
    if (scope === ScopeKind.PIPELINE) {
      const stages = [...node.namedChildren]
      const first = stages[0]
      const negated = first?.type === NodeType.NEGATED_COMMAND
      if (negated) {
        const inner = first.namedChildren[first.namedChildren.length - 1]
        if (inner !== undefined) stages[0] = inner
      }
      const codes = stages.map((stage, index) =>
        !stageForks(index === stages.length - 1, session, pipeline)
          ? status(stage, runs, pipeline)
          : forked(() => status(stage, runs, { ...pipeline, background: false })),
      )
      const last =
        session.shellOptions.pipefail === true
          ? ([...codes].reverse().find((c) => c !== 0) ?? 0)
          : (codes[codes.length - 1] ?? 0)
      return negated ? (last !== 0 ? 0 : 1) : last
    }
    if (kind === NodeKind.NEGATED) return statements(node.children, runs, pipeline) !== 0 ? 0 : 1
    if (scope === ScopeKind.FORK || scope === ScopeKind.SUBSTITUTION)
      return forked(() => statements(node.children, runs, { ...pipeline, background: false }))
    if (kind === NodeKind.IF) {
      const [branches, elseBody] = getIfBranches(node)
      let code = 0
      let taken = false
      for (const [head, body] of branches) {
        const live = runs && !taken
        const hit = statements(head, live, pipeline) === 0 && live
        const result = statements(body, hit, pipeline)
        if (hit) {
          code = result
          taken = true
        }
      }
      if (elseBody !== null) {
        const live = runs && !taken
        const result = statements(elseBody, live, pipeline)
        if (live) code = result
      }
      return code
    }
    if (scope === ScopeKind.REPEATED && (kind === NodeKind.WHILE || kind === NodeKind.UNTIL)) {
      const loop = node.namedChildren.filter((c) => c.type === NodeType.DO_GROUP)
      const head = node.children.filter((c) => c.type !== NodeType.DO_GROUP)
      const until = kind === NodeKind.UNTIL
      const entered = runs && (statements(head, runs, pipeline) === 0) !== until
      const code = statements(loop, entered, pipeline)
      return entered ? code : 0
    }
    if (scope === ScopeKind.DEFERRED) {
      const name = getFunctionName(node)
      pipeline.functions = new Set([...pipeline.functions, name])
      if (runs) {
        defined.add(name)
        starts.set(name, [...(starts.get(name) ?? []), node.startIndex ?? 0])
      }
      return 0
    }
    if (kind === NodeKind.CASE) {
      const arm = caseArm(node)
      let code = 0
      for (const [index, [, body]] of getCaseItems(node).entries()) {
        const hit = runs && index === arm
        const result = statements(body, hit, pipeline)
        if (hit) code = result
      }
      return code
    }
    if (scope === ScopeKind.REPEATED) {
      return statements(
        node.namedChildren.filter((c) => c.type === NodeType.DO_GROUP),
        runs,
        pipeline,
      )
    }
    return statements(node.children, runs, pipeline)
  }
  const exitCode = status(tree, true, pipelineWalk())
  const bodies = new Map<number, ReadonlySet<string>>()
  for (const [name, places] of starts) {
    for (const start of places) bodies.set(start, seen.get(name) ?? new Set<string>())
  }
  return { exitCode, ran, calls, reached, at, bodies }
}

/**
 * The outermost substitutions (`$( )`, `<( )`) among a command's words or a
 * statement's redirects, which run, each in a child shell, before the
 * command does. Mirrors the Python `_substitutions`.
 */
function substitutions(nodes: readonly TSNodeLike[]): TSNodeLike[] {
  const found: TSNodeLike[] = []
  for (const node of nodes) {
    if (scopeKind(node) === ScopeKind.SUBSTITUTION) {
      found.push(node)
    } else {
      found.push(...substitutions(node.children))
    }
  }
  return found
}

/**
 * The arm of a `case` its word certainly matches: the first whose pattern
 * is the word itself or a bare `*`, when the word is literal and no arm
 * before it holds a pattern only the shell's matcher can decide (a glob, a
 * quote, an expansion). Null when no arm is certain. Mirrors the Python
 * `_case_arm`.
 */
function caseArm(node: TSNodeLike): number | null {
  const word = literalWord(getCaseWord(node))
  if (word === null) return null
  for (const [index, [patterns]] of getCaseItems(node).entries()) {
    for (const pattern of patterns) {
      const text = getText(pattern)
      if (text === '*' || text === word) return index
      if (/[*?[\]\\'"$`]/.test(text)) return null
    }
  }
  return null
}
