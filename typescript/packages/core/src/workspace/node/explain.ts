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

import { voiceName } from '../../context/session_context.ts'
import { isPending, sameOccurrence } from '../../policy/decisions.ts'
import { sourceOf } from '../../policy/match/decide.ts'
import {
  Outcome,
  type CommandExplanation,
  type Occurrence,
  type ShellExplanation,
  type ShellNode,
} from '../../policy/types.ts'
import { getText } from '../../shell/helpers.ts'
import { ScopeKind, scopeKind } from '../../shell/node_kind.ts'
import { walkTree } from '../../shell/parse/names.ts'
import { NodeType, type TSNodeLike } from '../../shell/types.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import type { SessionState } from '../session/session.ts'
import { redirectAsked, redirectPaths, redirectRefused } from './admission.ts'
import { wordValue } from './inner_lines.ts'
import { rootFrame } from './occurrence.ts'
import { decodeText } from '../../shell/bytes.ts'
import { SHAPES, STRICTNESS } from './constants.ts'
import { walkedLine } from './walk.ts'
import { JudgmentMode, type Judgment, type Judged, judgeLine } from './judgment.ts'
import { isVerdict, byDefault, asksFor, refusal } from './verdict.ts'
import { dropsFunctions, runsAFunction, withCalls } from './calls.ts'
import { type Traced, lineStatus } from './line_status.ts'

/**
 * A redirect no command owns (`{ cat; } < f`, `> f`), as the dry run judges
 * it: what opening its target would do (`command` empty), and where the
 * node it opens for stands. Mirrors the Python Opened.
 */
export interface Opened {
  readonly judgment: Judgment
  readonly occurrence: Occurrence
}

/**
 * What every command of a line would do, in the order the gate reads
 * them, each where it stands, without running any of it (`explainedLine`
 * turns them into the public tree).
 *
 * The dry run of the gate: the same visibility check, the same context,
 * the same policy chain and the same outcome table, so a host reading
 * this and an agent typing the line cannot be told different things.
 * What it deliberately does not do is the half of admission that costs
 * something, since a line nobody typed must not consume a grant or put
 * a question to a host.
 *
 * The words are read literally, as `admitLine` reads them. The prepass asks
 * the profile's rules alone. Both explanation modes ask every policy.
 */
export async function explainLine(
  root: TSNodeLike,
  session: SessionState,
  registry: MountRegistry,
  namespace: Namespace | null,
  reparse: (line: string) => TSNodeLike,
  mode: JudgmentMode = JudgmentMode.EXPLAIN,
): Promise<Judged[]> {
  const judged: Judged[] = []
  for await (const one of judgeLine(
    root,
    session,
    registry,
    namespace,
    reparse,
    rootFrame(root, null),
    mode,
  )) {
    judged.push(one)
  }
  return withCalls(root, judged, null)
}

/**
 * A line's public explanation: its verdict and its parse tree, with every
 * command's explanation where the command stands. A line the profile's
 * rules hold (`holds`, read off `verdicts`, the line judged with `every`
 * false) runs none of it, so its verdict is the first command, in the
 * order the gate reads them, whose refusal holds it, as the run reports
 * it. A runtime that takes the line whole (`wholeLine`) runs none of it
 * once any command is refused (`admitLine`), so there every refusal is
 * the line's, `verdicts` is `judged` itself, whose gate asks every policy,
 * and a line it runs carries the first ask an approval lets through.
 * Otherwise the line runs, and a command refused where it stands (a word a
 * closed tree names nothing for, a policy's own `preCommand` refusal) or a
 * redirect no command owns that its tree refuses (`opened`) fails while
 * the rest goes on. The outcome is then the strictest of every command and
 * every such redirect, deny over ask over allow; the reason, source and
 * decision are the first part's that gives it, in line order; the exit
 * code and stderr are the run's, read off the line's own control flow
 * (`lineStatus`, with `pipefail` the session's option), on the assumption
 * that every command let through succeeds. A line nothing refuses or asks
 * about exits 0 here, since what it returns then is its commands' own
 * business. Every scope a command reads
 * its words in (the typed line, a `$( )` body, a `bash -c` string) is
 * parsed on its own with `reparse`, as the nested line will be; a
 * judgment is placed on the command at its span in that scope, and a
 * nested scope under the command holding it. Mirrors the Python
 * `explained_line`.
 */
export function explainedLine(
  line: string,
  judged: readonly Judged[],
  verdicts: readonly Judged[],
  placedOf: (one: Judged) => string,
  reparse: (line: string) => TSNodeLike,
  wholeLine: boolean,
  opened: readonly Opened[],
  session: SessionState,
): ShellExplanation {
  const scopes: Scope[] = []
  for (const one of judged) {
    const at = one.occurrence
    let scope = scopes.find((s) => s.source === at.source && sameOccurrence(s.parent, at.parent))
    if (scope === undefined) {
      scope = { parent: at.parent, source: at.source, judged: [] }
      scopes.push(scope)
    }
    scope.judged.push(one)
  }
  const root = scopes.find((s) => s.parent === null) ?? { parent: null, source: line, judged: [] }
  const node = scopeNode('line', root, scopes, placedOf, reparse)
  // The run holds a line only on a verdict the pass may give on the gate's
  // behalf (`prejudgeLine`): a question about words the runtime completes
  // (`find -exec`, `xargs`) is the gate's, asked where it runs, so it holds
  // nothing here either.
  const held = verdicts.find(
    (one) => one.judgment.exitCode !== 0 && (wholeLine || (isVerdict(one) && asksFor(one))),
  )
  if (held !== undefined) {
    const judgment = held.judgment
    const [outcome, reason, source] = verdictOf(judgment)
    return {
      line,
      node,
      outcome,
      reason,
      source,
      answers: [],
      decision: judgment.decision,
      exitCode: judgment.exitCode,
      stderr: judgment.stderr,
    }
  }
  if (wholeLine) {
    const asked = verdicts.find(
      (one) => one.judgment.exitCode === 0 && verdictOf(one.judgment)[0] === Outcome.ASK,
    )
    const [outcome, reason, source] =
      asked === undefined ? [Outcome.ALLOW, '', ''] : verdictOf(asked.judgment)
    return {
      line,
      node,
      outcome,
      reason,
      source,
      answers: [],
      decision: null,
      exitCode: 0,
      stderr: '',
    }
  }
  const tree = reparse(line)
  const commands = new Map<string, Judgment[]>()
  const keys: (string | null)[] = []
  for (const one of judged) {
    const at = one.occurrence
    if (at.parent !== null) {
      keys.push(null)
      continue
    }
    const span = `${String(at.start)}:${String(at.end)}`
    const list = commands.get(span) ?? []
    keys.push(`${span}:${String(list.length)}`)
    list.push(one.judgment)
    commands.set(span, list)
  }
  const redirects = new Map<string, Judgment[]>()
  for (const open of opened) {
    const at = open.occurrence
    if (at.parent !== null) continue
    const span = `${String(at.start)}:${String(at.end)}`
    const list = redirects.get(span) ?? []
    list.push(open.judgment)
    redirects.set(span, list)
  }
  const traced = lineStatus(tree, commands, redirects, session)
  const parts = inLineOrder(
    judged.filter((one, i) => !callsFunction(one, keys[i] ?? null, traced)),
    opened,
  )
  let strictest = Outcome.ALLOW
  for (const part of parts) {
    const [said] = verdictOf(part)
    if ((STRICTNESS.get(said) ?? 0) > (STRICTNESS.get(strictest) ?? 0)) strictest = said
  }
  const first =
    strictest === Outcome.ALLOW ? undefined : parts.find((part) => verdictOf(part)[0] === strictest)
  if (first === undefined) {
    return {
      line,
      node,
      outcome: Outcome.ALLOW,
      reason: '',
      source: '',
      answers: [],
      decision: null,
      exitCode: 0,
      stderr: '',
    }
  }
  const [outcome, reason, source] = verdictOf(first)
  return {
    line,
    node,
    outcome,
    reason,
    source,
    answers: [],
    decision: first.decision,
    exitCode: traced.exitCode,
    stderr: traced.ran.map((part) => part.stderr).join(''),
  }
}

/**
 * Whether a judgment is a tree root's own decision about a command that
 * calls a function, which no root's own decision speaks for (`isTool`); a
 * rule that names the function still does. The walk reads the line before
 * any definition runs, so it judges every such call as a tool. A command
 * the fold reached (`key`, its span and place on the typed line) is a call
 * when the function was defined where it stands; one in a function's body
 * when the function was defined at every call of that body; any other, in a
 * substitution or a line a command runs, when the function was defined
 * where that command stands. Mirrors the Python `_calls_function`.
 */
function callsFunction(one: Judged, key: string | null, traced: Traced): boolean {
  if (key !== null && traced.reached.has(key)) return traced.calls.has(key)
  const start = lineStart(one.occurrence)
  const visible = traced.bodies.get(start) ?? traced.at.get(start) ?? new Set<string>()
  return visible.has(one.judgment.command) && byDefault(one.judgment)
}

/**
 * Every command's judgment and every unowned redirect's, in the order the
 * line reaches them: a command where its statement starts on the typed
 * line (one a nested line runs, where the command that runs it does), a
 * redirect where the statement it opens for starts, since the shell opens
 * it before the statement runs. Mirrors the Python `_in_line_order`.
 */
function inLineOrder(judged: readonly Judged[], opened: readonly Opened[]): Judgment[] {
  const placed: [number, Judgment][] = [
    ...judged.map((one): [number, Judgment] => [lineStart(one.occurrence), one.judgment]),
    ...opened.map((open): [number, Judgment] => [lineStart(open.occurrence), open.judgment]),
  ]
  placed.sort((a, b) => a[0] - b[0])
  return placed.map(([, judgment]) => judgment)
}

/**
 * Where on the typed line a part stands: its own start, or for a part a
 * nested line runs, the start of what runs that line. Mirrors the Python
 * `_line_start`.
 */
function lineStart(at: Occurrence): number {
  let top = at
  while (top.parent !== null) top = top.parent
  return top.start
}

/**
 * Every redirect of a line no command owns that the session's trees refuse
 * or ask about, judged where its statement stands, a `cd` before it on the
 * line included, as `admitRedirect` judges it when the shell opens it,
 * without asking anyone: an ask reads the session's standing grants and
 * stops there (`Decisions.held`), as a command's does. A function call's
 * redirects count as no command's too (`runsAFunction`), as the gate judges
 * them, unless the line can drop a function (`dropsFunctions`). A target only
 * the runtime can expand (`> $f`), or a relative one after a `cd` the walk
 * could not follow or of a call in a function body, whose cwd is its
 * caller's, is left to the run. Mirrors the Python `explain_redirects`.
 */
export async function explainRedirects(
  root: TSNodeLike,
  session: SessionState,
  registry: MountRegistry,
  namespace: Namespace | null,
  reparse: (line: string) => TSNodeLike,
): Promise<Opened[]> {
  const out: Opened[] = []
  const calls = !dropsFunctions(walkTree(root))
  for (const item of walkedLine(root, session, reparse, null, false, true)) {
    if (item.words.length > 0 && !(calls && runsAFunction(item, registry))) continue
    const at = item.occurrence
    const row = at.source.slice(0, at.start).split('\n').length
    const voice = `${voiceName(item.session)}: line ${String(row)}: `
    const unsure = item.lost === true || (item.words.length > 0 && item.deferred === true)
    for (const word of item.redirects) {
      if (unsure && !wordValue(word).startsWith('/')) continue
      const targets = redirectPaths([word], registry, item.session.cwd)
      const asked = redirectAsked(targets, item.session, namespace)
      if (asked === null) continue
      const answer = asked.answer
      const action =
        answer.kind === 'ask' ? await registry.decisions.held(asked.question, answer) : answer
      const rule = answer.rule ?? null
      let judgment: Judgment = {
        command: '',
        argv: asked.question.argv,
        outcome: answer.kind === 'ask' ? Outcome.ASK : Outcome.DENY,
        rule,
        reason: answer.reason,
        source: rule === null ? '' : sourceOf(rule),
        matchedPath: asked.named,
        paths: asked.question.argv,
        exitCode: 0,
        stderr: '',
        decision: null,
        answers: [answer],
        words: [],
      }
      if (action !== null) {
        const refusal = redirectRefused(targets, asked.named, action, voice)
        judgment = {
          ...judgment,
          exitCode: refusal.exitCode,
          stderr: decodeText(refusal.stderr),
          decision: refusal.decision,
        }
      }
      out.push({ judgment, occurrence: at })
    }
  }
  return out
}

/** One scope of a line: the occurrence its text was evaluated from, the text, and its judgments. */
interface Scope {
  readonly parent: Occurrence | null
  readonly source: string
  readonly judged: Judged[]
}

/**
 * A command's outcome, reason and source as its explanation states them:
 * the refusal it meets (`ASK` for a question waiting on the host, `DENY`
 * for any other, a policy that failed included), else the ask an approval
 * lets through, else `DENY` for a command no tree names. The reason
 * and source are the deciding answer's, which a coded policy may give over
 * the document's own. Mirrors the Python `_verdict_of`.
 */
function verdictOf(judgment: Judgment): [Outcome, string, string] {
  const decider = refusal(judgment.answers)
  const source =
    decider?.rule !== undefined
      ? sourceOf(decider.rule)
      : judgment.source === 'commands'
        ? judgment.source
        : ''
  const refused = judgment.decision
  if (refused !== null) {
    return [isPending(refused) ? Outcome.ASK : Outcome.DENY, refused.reason, source]
  }
  if (decider?.kind === 'ask') return [Outcome.ASK, decider.reason, source]
  if (judgment.exitCode !== 0) return [Outcome.DENY, '', source]
  return [Outcome.ALLOW, '', source]
}

/**
 * One scope of a line as a node: its text parsed, the commands judged in
 * it placed by span, and the scopes evaluated from it placed under the
 * command holding them. Mirrors the Python `_scope_node`.
 */
function scopeNode(
  kind: string,
  scope: Scope,
  scopes: readonly Scope[],
  placedOf: (one: Judged) => string,
  reparse: (line: string) => TSNodeLike,
): ShellNode {
  const text = scope.source
  const mine = new Map<string, Judged[]>()
  for (const one of scope.judged) {
    const span = `${String(one.occurrence.start)}:${String(one.occurrence.end)}`
    mine.set(span, [...(mine.get(span) ?? []), one])
  }
  const nested = scopes
    .filter(
      (s): s is Scope & { parent: Occurrence } =>
        s.parent !== null &&
        s.parent.source === text &&
        sameOccurrence(s.parent.parent, scope.parent),
    )
    .sort((a, b) => a.parent.start - b.parent.start || a.parent.end - b.parent.end)
  const take = (start: number, end: number): ShellNode[] => {
    const inside = nested.filter((s) => start <= s.parent.start && s.parent.end <= end)
    for (const s of inside) nested.splice(nested.indexOf(s), 1)
    return inside.map((s) =>
      scopeNode(
        s.parent.start === start && s.parent.end === end ? 'line' : 'substitution',
        s,
        scopes,
        placedOf,
        reparse,
      ),
    )
  }
  const convert = (node: TSNodeLike): (ShellNode | CommandExplanation)[] => {
    const start = node.startIndex ?? 0
    const end = node.endIndex ?? 0
    if (node.type === NodeType.COMMAND || node.type === NodeType.TEST_COMMAND) {
      const kids = take(start, end)
      const span = `${String(start)}:${String(end)}`
      const ones = mine.get(span) ?? []
      mine.delete(span)
      if (ones.length === 0) return [{ type: 'command', text: getText(node), children: kids }]
      return ones.map((one, i) => commandOf(one, getText(node), i === 0 ? kids : [], placedOf))
    }
    if (scopeKind(node) === ScopeKind.SUBSTITUTION) return take(start, end)
    const inner = node.namedChildren.flatMap(convert)
    const shape = SHAPES.get(node.type)
    return shape === undefined ? inner : [{ type: shape, text: getText(node), children: inner }]
  }
  const children = convert(reparse(text))
  for (const [span, ones] of mine) {
    const [start, end] = span.split(':').map(Number)
    const spoken = text.slice(start, end)
    for (const item of ones.map((one) => commandOf(one, spoken, [], placedOf))) children.push(item)
  }
  for (const item of take(0, Number.MAX_SAFE_INTEGER)) children.push(item)
  return { type: kind, text, children }
}

/** One command's public explanation. Mirrors the Python `_command_of`. */
function commandOf(
  one: Judged,
  text: string,
  children: readonly ShellNode[],
  placedOf: (one: Judged) => string,
): CommandExplanation {
  const judgment = one.judgment
  const [outcome, reason, source] = verdictOf(judgment)
  const machine = placedOf(one)
  return {
    type: 'command',
    command: judgment.command,
    words: judgment.words,
    exitCode: judgment.exitCode,
    stderr: judgment.stderr,
    outcome,
    reason,
    source,
    answers: judgment.answers,
    decision: judgment.decision,
    machine,
    text,
    children,
  }
}
