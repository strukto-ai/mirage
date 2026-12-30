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

import { type Judged, type Judgment, refuses } from './judgment.ts'
import { underPath } from '../../utils/key_prefix.ts'
import {
  type CommandContext,
  Outcome,
  type Deny,
  type HandOff,
  type Claimant,
  type Ask,
  type Route,
} from '../../policy/types.ts'
import { operandPaths } from '../../policy/match/rule.ts'
import { WordKind } from '../../commands/spec/types.ts'
import { redirectAsked, resolved } from './admission.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { Walked } from './walk.ts'
import { settled } from '../../policy/policies.ts'

/**
 * Whether the compound-line pass puts a command through the gate.
 *
 * A verdict is, so the line is refused whole. So is a command that would
 * run, because "would run" may mean a standing grant answers its ask,
 * and only the gate can claim that grant for this line: read but not
 * claimed, one nod answered every spelling of the command on the line,
 * and a grant given to a line that was then refused stood for the next
 * one. What stays out is the rule-less DENY, which `isVerdict` explains
 * is answered where it happens.
 */
export function isJudged(one: Judged): boolean {
  return one.judgment.exitCode === 0 || isVerdict(one)
}

/**
 * Whether a tree's root decided the command by its own decision, which
 * speaks for every command the tree names nothing for. A root leaf with
 * paths states a rule about those paths, and holds the line. Mirrors the
 * Python `by_default`.
 */
export function byDefault(expl: Judgment): boolean {
  const rule = expl.rule
  return rule !== null && (rule.paths ?? []).length === 0 && (rule.at ?? '').split('/')[1] === '*'
}

/**
 * Whether the leaf that decided the command belongs to a mount entry's
 * tree, and the command surely works inside that folder: a word of its own
 * names an absolute path there, or the walk knows where it stands
 * (`Judged.placed`) and its cwd or a path it reaches is there, or, every
 * path word being absolute, a path it reaches through a link is there, or it walks
 * or moves a whole tree from an absolute path the folder lies under
 * (`grep -r x /a` for a folder `/a/b`, but not `mv`'s destination,
 * `destination`), as the matcher's `touches` reads it.
 * Where the walk only guesses the cwd (after `cd -`, `cd "$d"`, a `cd` that may
 * fail), the per-command gate judges the command in the cwd the shell
 * really has. Mirrors the Python `in_folder`.
 */
export function inFolder(one: Judged): boolean {
  const mount = one.judgment.rule?.mount ?? ''
  if (mount === '') return false
  const ctx = one.ctx
  if (ctx === undefined) return true
  if (
    one.placed !== false &&
    [ctx.cwd, ...ctx.paths.map((path) => path.virtual)].some((path) => underPath(path, mount))
  ) {
    return true
  }
  const words = ctx.words ?? []
  if (
    words.every((word) => word.path === null || word.text.startsWith('/')) &&
    ctx.paths.some((path) => underPath(path.virtual, mount))
  ) {
    return true
  }
  const walks = ctx.walks === true || ctx.subtree === true
  const into = ctx.walks === true ? null : destination(ctx)
  return words.some(
    (word) =>
      word.path !== null &&
      word.text.startsWith('/') &&
      (underPath(word.path.virtual, mount) ||
        (walks && word.path.virtual !== into && underPath(mount, word.path.virtual))),
  )
}

/**
 * The directory a move puts its sources into, which it does not move as a
 * tree: `mv -t`'s target, or else the last of two or more operands, as the
 * matcher's `touches` leaves it out. Mirrors the Python `_destination`.
 */
function destination(ctx: CommandContext): string | null {
  if (ctx.command !== 'mv' || (ctx.moveTarget ?? null) !== null) return ctx.moveTarget ?? null
  const operands = operandPaths(ctx)
  return operands.length >= 2 ? (operands.at(-1)?.virtual ?? null) : null
}

/**
 * Whether a redirect target of the command is one the session's trees refuse
 * as they judge a redirect no command owns (`redirectAsked`), inside any mount
 * entry whose root speaks, or ask about by the rule that decided the command,
 * so the line's one question is the redirect's. An ask from another entry is
 * the redirect's own question, which the gate asks as it opens. An absolute
 * target counts always, a relative one where the walk knows where the command
 * stands (`Judged.placed`), as `inFolder` reads a path. Mirrors the Python
 * `_opens_held`.
 */
function opensHeld(one: Judged): boolean {
  const ctx = one.ctx
  const session = one.session
  if (ctx === undefined || session === undefined) return false
  return (ctx.words ?? []).some((word) => {
    if (word.kind !== WordKind.REDIRECT || word.path === null) return false
    if (one.placed === false && !word.text.startsWith('/')) return false
    const answer = redirectAsked([word.path], session, one.namespace ?? null)?.answer
    return answer?.kind === 'deny' || answer?.rule === one.judgment.rule
  })
}

/**
 * Whether the profile refuses a command no tree names (by a root's own
 * decision, or a CLI that reaches a service, `unlistedService`), on its
 * own words, which nothing that runs before it on the line can change.
 * Mirrors the Python `uncovered`.
 */
export function uncovered(expl: Judgment): boolean {
  return (
    expl.outcome === Outcome.DENY &&
    (expl.source === 'commands' || byDefault(expl)) &&
    refuses(expl)
  )
}

/**
 * Whether the pass may answer a command's question on the gate's
 * behalf: it may when the gate will read the words the pass read, and a
 * deny is always the pass's to enforce, since it speaks on the name
 * alone. What is left is a question about a spelling the runtime
 * completes, which is the gate's: asked here, it would be answered for
 * words that never run.
 */
export function asksFor(one: Judged): boolean {
  return one.stated || refuses(one.judgment)
}

/**
 * Whether an explanation refuses the line's intent, rather than just
 * failing one command.
 *
 * A deny a tree states for a command it names, and command-scoped policy
 * refusals, hold the line. Operand-scoped filesystem refusals wait for
 * the per-command gate, where earlier commands have established the live
 * cwd and namespace. Rule-less DENY results also wait, and so does a
 * top-level tree root's own decision (`byDefault`): an unavailable head
 * word, a command no tree names, or words only the runtime can expand
 * fail where they occur rather than against the whole line. A mount
 * entry's root speaks about its folder, as a root leaf with paths speaks
 * about those paths, so it holds the line where the command surely works
 * inside that folder (`inFolder`), except for a word the line defines as a
 * function (`Judged.defined`): the call runs the function, whose body's
 * commands are each judged, and the gate sees whether it does. The call's
 * redirect targets are not the body's: the shell opens them whatever the
 * body does, so one a tree refuses, or asks about by the call's own rule
 * (`opensHeld`), holds the line still.
 */
export function isVerdict(one: Judged): boolean {
  const expl = one.judgment
  if (
    expl.exitCode === 0 ||
    (byDefault(expl) && ((one.defined === true && !opensHeld(one)) || !inFolder(one)))
  ) {
    return false
  }
  if (expl.rule !== null && expl.outcome === Outcome.DENY) return true
  // Filesystem refusals use the live cwd and fail only their command.
  const denied = expl.answers.find((a): a is Deny => a.kind === 'deny')
  if (denied !== undefined && (denied.path !== undefined || denied.error !== undefined)) {
    return false
  }
  return expl.rule !== null || expl.outcome === Outcome.ALLOW
}

/**
 * Whether a verdict's answer refuses the command, putting an
 * unanswered ask's question to the host.
 *
 * The rules' own answer the pass recorded is read, the first deny else
 * the first ask, the way the gate picks it. A deny refuses outright. An
 * ask's settled record is read without being spent (`Decisions.held`), so
 * the gate that then runs the line consumes the same answer, in its own
 * voice and behind the line's redirections; an unanswered rule is raised
 * through the same decisions the gate reads, so the answer lands exactly once
 * and the gate does not ask again.
 */
export async function verdictRefuses(
  judged: Judged,
  registry: MountRegistry,
  // The line's hand-off, on which an answer given here is claimed for
  // the gate.
  handed: HandOff,
  signal?: AbortSignal,
  // The agent the line is attributed to, which a question raised here
  // names for the host.
): Promise<boolean> {
  const ctx = judged.ctx
  if (ctx === undefined) return true
  const asked = refusal(judged.judgment.answers)
  if (asked?.kind !== 'ask') return asked !== null
  const claimant: Claimant = { line: handed, occurrence: judged.occurrence }
  const standing = await registry.decisions.held(ctx, asked, claimant)
  if (standing === null) return false
  if (standing.kind === 'deny') return true
  // handOff: this pass exists to decide whether a secret is fetched, and the
  // gate behind it still has to admit the line. An answer given here is
  // claimed for that gate, which runs on it, so the host is asked once.
  return (await resolved(ctx, asked, registry, signal, claimant)) !== null
}

/**
 * Whether the line's admission holds it back, which is what placement
 * waits on: admission comes first, so a line the rules refuse, or that
 * waits on the host, is never shown to a placing policy. A verdict
 * (`isVerdict`) that refuses holds the line. A question is put to the
 * host now, on the line's hand-off, so the gate that later runs the
 * command finds the answer claimed for it and does not ask again; one
 * still waiting holds the line, and a question the gate will ask about
 * other words (`Judged.stated` false) is left to it. A word the allow
 * list leaves out fails where it stands while the rest of its line runs,
 * so it does not hold the line, except where a folder entry's root refuses
 * it inside that folder (`isVerdict`). Mirrors the Python `line_held`.
 */
export async function lineHeld(
  judged: readonly [Walked, Judged[]][],
  registry: MountRegistry,
  handed: HandOff,
  signal?: AbortSignal,
  // The agent the line is attributed to, which a question raised here
  // names for the host.
): Promise<boolean> {
  for (const [, explained] of judged) {
    for (const one of explained) {
      const expl = one.judgment
      if (!isVerdict(one) || expl.exitCode === 0) continue
      if (refuses(expl)) return true
      const asked = refusal(expl.answers)
      if (one.ctx === undefined || asked?.kind !== 'ask' || !one.stated) continue
      const claimant: Claimant = { line: handed, occurrence: one.occurrence }
      if ((await resolved(one.ctx, asked, registry, signal, claimant)) !== null) return true
    }
  }
  return false
}

/**
 * Whether some command's judgment is a verdict that refuses it or waits
 * on the host (`isVerdict`), the line-level answer placement waits on.
 * Mirrors the Python `holds`.
 */
export function holds(judged: readonly Judged[]): boolean {
  return judged.some((one) => isVerdict(one) && one.judgment.exitCode !== 0)
}

/**
 * What a command's answers come to as the gate reads them: the first Deny
 * (two routes that disagree among them), else the first Ask; a route the
 * answers agree on refuses nothing. Mirrors the Python `refusal`.
 */
export function refusal(answers: readonly (Deny | Ask | Route)[]): Deny | Ask | null {
  const verdict = settled(answers)
  return verdict?.kind === 'route' ? null : verdict
}
