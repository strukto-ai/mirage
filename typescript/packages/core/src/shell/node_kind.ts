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

import { getPipelineStages, getRedirects } from './helpers.ts'
import { NodeType as NT, type TSNodeLike } from './types.ts'
import { REDIRECT_NODE_TYPES } from './constants.ts'

/**
 * Statement kinds the executor dispatches on.
 *
 * `nodeKind` owns every node-type check, including the
 * lookahead that distinguishes `select` from `for`, `until` from `while`
 * and a `(( ))` command from a `{ }` group.
 */
export const NodeKind = Object.freeze({
  COMMENT: 'comment',
  PROGRAM: 'program',
  TIMED: 'timed',
  COMMAND: 'command',
  PIPELINE: 'pipeline',
  LIST: 'list',
  REDIRECT: 'redirect',
  SUBSHELL: 'subshell',
  COMPOUND: 'compound',
  ARITH: 'arith',
  IF: 'if',
  FOR: 'for',
  CFOR: 'cfor',
  SELECT: 'select',
  WHILE: 'while',
  UNTIL: 'until',
  CASE: 'case',
  FUNCTION_DEF: 'function_def',
  DECLARATION: 'declaration',
  UNSET: 'unset',
  TEST: 'test',
  NEGATED: 'negated',
  VAR_ASSIGN: 'var_assign',
  VAR_ASSIGNS: 'var_assigns',
  UNSUPPORTED: 'unsupported',
} as const)
export type NodeKind = (typeof NodeKind)[keyof typeof NodeKind]

/** How a statement or word body can reach the enclosing shell. */
export const ScopeKind = {
  SHARED: 'shared',
  FORK: 'fork',
  PIPELINE: 'pipeline',
  SUBSTITUTION: 'substitution',
  REPEATED: 'repeated',
  DEFERRED: 'deferred',
} as const
export type ScopeKind = (typeof ScopeKind)[keyof typeof ScopeKind]

const SCOPE_KINDS: Readonly<Partial<Record<NodeKind, ScopeKind>>> = {
  [NodeKind.SUBSHELL]: ScopeKind.FORK,
  [NodeKind.PIPELINE]: ScopeKind.PIPELINE,
  [NodeKind.FOR]: ScopeKind.REPEATED,
  [NodeKind.CFOR]: ScopeKind.REPEATED,
  [NodeKind.SELECT]: ScopeKind.REPEATED,
  [NodeKind.WHILE]: ScopeKind.REPEATED,
  [NodeKind.UNTIL]: ScopeKind.REPEATED,
  [NodeKind.FUNCTION_DEF]: ScopeKind.DEFERRED,
}

export function scopeKind(node: TSNodeLike, kind = nodeKind(node)): ScopeKind {
  if (node.type === NT.COMMAND_SUBSTITUTION || node.type === NT.PROCESS_SUBSTITUTION)
    return ScopeKind.SUBSTITUTION
  return SCOPE_KINDS[kind] ?? ScopeKind.SHARED
}

/**
 * Whether the shell spawned to run a background job owns a pipeline, rather
 * than run a list that ends in one (`a && b <f | c &`), which the parse puts
 * inside it.
 */
export function backgroundPipeline(node: TSNodeLike): boolean {
  const command = node.type === NT.REDIRECTED_STATEMENT ? getRedirects(node)[0] : node
  return (
    command !== null &&
    nodeKind(command) === NodeKind.PIPELINE &&
    getPipelineStages(command).lead === null
  )
}

export interface PipelineScope {
  readonly lastpipe: boolean
  readonly monitor: boolean
  readonly backgroundPipeline: boolean
}

/** Only the last stage of a foreground pipeline can run in its caller. */
export function pipelineStageForks(last: boolean, scope: PipelineScope): boolean {
  return !last || !scope.lastpipe || scope.monitor || scope.backgroundPipeline
}

/** Whether the left status lets the next command of a list run. */
export function connectionRunsRight(op: string | null, status: number): boolean {
  if (op === NT.AND) return status === 0
  if (op === NT.OR) return status !== 0
  return true
}

const SIMPLE_KINDS: Readonly<Record<string, NodeKind>> = Object.freeze({
  [NT.COMMENT]: NodeKind.COMMENT,
  [NT.PROGRAM]: NodeKind.PROGRAM,
  [NT.TIMED_STATEMENT]: NodeKind.TIMED,
  [NT.COMMAND]: NodeKind.COMMAND,
  [NT.PIPELINE]: NodeKind.PIPELINE,
  [NT.LIST]: NodeKind.LIST,
  [NT.REDIRECTED_STATEMENT]: NodeKind.REDIRECT,
  [NT.SUBSHELL]: NodeKind.SUBSHELL,
  [NT.COMPOUND_STATEMENT]: NodeKind.COMPOUND,
  [NT.IF_STATEMENT]: NodeKind.IF,
  [NT.CASE_STATEMENT]: NodeKind.CASE,
  [NT.FUNCTION_DEFINITION]: NodeKind.FUNCTION_DEF,
  [NT.DECLARATION_COMMAND]: NodeKind.DECLARATION,
  [NT.UNSET_COMMAND]: NodeKind.UNSET,
  [NT.TEST_COMMAND]: NodeKind.TEST,
  [NT.NEGATED_COMMAND]: NodeKind.NEGATED,
  [NT.VARIABLE_ASSIGNMENT]: NodeKind.VAR_ASSIGN,
  [NT.VARIABLE_ASSIGNMENTS]: NodeKind.VAR_ASSIGNS,
  [NT.C_STYLE_FOR_STATEMENT]: NodeKind.CFOR,
})

// Statement kinds that are not pipelines of their own: they run other
// statements and report the last one's status, so `${PIPESTATUS[@]}`
// after them is whatever the last pipeline inside them left (bash:
// `{ false | true; }` keeps `1 0`, `! false | true` keeps `1 0`).
// Everything else, a simple command, a function call, a subshell, an
// assignment, a `(( ))`, is a pipeline of one segment and stamps its own
// status. A redirected statement is not here because it is as
// transparent as what it redirects (`pipelineTransparent` looks inside).
// A list is not here either: its left side is closed by the list handler
// and its right side by the list's own boundary, so `false | true && true`
// reports the `true`; a list that short-circuits carries its left
// pipeline to that boundary (`carryStatus`).
const PIPELINE_TRANSPARENT_KINDS: ReadonlySet<NodeKind> = new Set([
  NodeKind.COMPOUND,
  NodeKind.IF,
  NodeKind.FOR,
  NodeKind.CFOR,
  NodeKind.SELECT,
  NodeKind.WHILE,
  NodeKind.UNTIL,
  NodeKind.CASE,
  NodeKind.NEGATED,
  NodeKind.TIMED,
  NodeKind.FUNCTION_DEF,
])

/**
 * Whether a statement leaves `PIPESTATUS` to the pipelines inside it
 * rather than stamping its own exit status.
 */
export function pipelineTransparent(node: TSNodeLike): boolean {
  const kind = nodeKind(node)
  if (kind === NodeKind.REDIRECT) {
    // A redirected statement is as transparent as what it redirects:
    // `{ false | true; } >f` keeps the group's record, while `echo hi >f`
    // and `cat </missing` are a simple command's own one-segment status
    // whether or not the redirect opened. A bare redirect (`>f`) runs
    // the empty command, one segment too.
    const inner = node.namedChildren.find((child) => !REDIRECT_NODE_TYPES.has(child.type))
    return inner !== undefined && pipelineTransparent(inner)
  }
  return PIPELINE_TRANSPARENT_KINDS.has(kind)
}

const SIMPLE_COMMAND_KINDS: ReadonlySet<NodeKind> = new Set([
  NodeKind.COMMAND,
  NodeKind.DECLARATION,
  NodeKind.UNSET,
  NodeKind.VAR_ASSIGN,
  NodeKind.VAR_ASSIGNS,
])

// What a redirect, a `!` and a `time` leave to the statement they are on.
const WRAPPING_KINDS: ReadonlySet<NodeKind> = new Set([
  NodeKind.REDIRECT,
  NodeKind.NEGATED,
  NodeKind.TIMED,
])

/**
 * Whether a statement is a simple command: a command word, a function call
 * or a declaration, not a compound command. A child shell forked to run one
 * (a pipeline stage, a `&` job) is that command, so an error that ends it
 * reports the status the shell itself would exit with (`: ${U?} &` is 127);
 * a compound command forked the same way reports a subshell's
 * (`{ : ${U?}; } &` is 1).
 */
export function simpleCommand(node: TSNodeLike): boolean {
  const kind = nodeKind(node)
  if (kind === NodeKind.REDIRECT) {
    const inner = node.namedChildren.find((child) => !REDIRECT_NODE_TYPES.has(child.type))
    return inner === undefined || simpleCommand(inner)
  }
  return SIMPLE_COMMAND_KINDS.has(kind)
}

/**
 * Whether a shell forked for one statement, a pipeline stage or a job, runs
 * the EXIT action the statement sets as it ends. bash's does after a simple
 * command, a subshell or a group, though not after a group that is a stage of
 * a background pipeline (`backgroundStage`), and leaves without it after any
 * other compound command or a list.
 */
export function runsExitAction(node: TSNodeLike, backgroundStage = false): boolean {
  let statement = node
  while (WRAPPING_KINDS.has(nodeKind(statement))) {
    const inner = statement.namedChildren[0]
    if (inner === undefined) break
    statement = inner
  }
  const kind = nodeKind(statement)
  return (
    SIMPLE_COMMAND_KINDS.has(kind) ||
    kind === NodeKind.SUBSHELL ||
    (kind === NodeKind.COMPOUND && !backgroundStage)
  )
}

/**
 * Classify a parsed node into the shared statement kind, or
 * UNSUPPORTED for node types neither walker implements (future grammar
 * additions).
 */
export function nodeKind(node: TSNodeLike): NodeKind {
  const ntype = node.type
  const simple = SIMPLE_KINDS[ntype]
  if (simple === NodeKind.COMPOUND && node.children[0]?.type === NT.ARITH_OPEN) {
    return NodeKind.ARITH
  }
  if (simple !== undefined) return simple
  if (ntype === NT.FOR_STATEMENT) {
    if (node.children[0]?.type === NT.SELECT) return NodeKind.SELECT
    return NodeKind.FOR
  }
  if (ntype === NT.WHILE_STATEMENT) {
    if (node.children[0]?.type === NT.UNTIL) return NodeKind.UNTIL
    return NodeKind.WHILE
  }
  return NodeKind.UNSUPPORTED
}
