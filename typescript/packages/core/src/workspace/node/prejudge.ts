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
import type { MountRegistry } from '../mount/registry.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { type HandOff, type Deny, Outcome } from '../../policy/types.ts'
import { rootFrame } from './occurrence.ts'
import { type Walked, walkedLine } from './walk.ts'
import { wordValue, runsFunction, innerLines, programLines, innerReadable } from './inner_lines.ts'
import { type Judged, judgeWords, JudgmentMode, judgeLine } from './judgment.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { withCalls } from './calls.ts'
import {
  type Refused,
  resolved,
  unownedRedirects,
  admitRedirect,
  redirectPaths,
} from './admission.ts'
import { isJudged, asksFor, refusal } from './verdict.ts'
import { encodeText, decodeText } from '../../shell/bytes.ts'
import { renderCommandDeny, decisionOf, renderDeny } from '../../policy/index.ts'
import { tildeHomes } from '../session/shell_dirs.ts'
import { commandRoute } from '../../policy/policies.ts'

/**
 * Whether `lineJudgments` may judge two commands of `root`, the least
 * `prejudgeLine` refuses a line on. It walks the line as that pass does and
 * stops at the second command; for a line with one, that command is judged
 * once more only for the lines it runs (`eval`, `sh -c`, `env`, `xargs`,
 * `find -exec`), read as the pass reads them. False means the pass would
 * judge fewer than two commands, so a one-command line skips it and its
 * command is judged once, by the per-command gate. True only sends the line
 * through the pass, which counts again.
 */
export function mayPrejudge(
  root: TSNodeLike,
  session: SessionState,
  registry: MountRegistry,
  namespace: Namespace | null,
  handed: HandOff,
  reparse: (line: string) => TSNodeLike,
): boolean {
  const frame = rootFrame(root, handed.origin)
  let only: Walked | null = null
  for (const item of walkedLine(root, session, reparse, frame)) {
    if (item.words[0]?.text === null) continue
    if (only !== null) return true
    only = item
  }
  if (only === null) return false
  const { words, session: stands, lost = false, open = false } = only
  const head = words[0]
  if (head === undefined) return false
  const name = wordValue(head)
  if (runsFunction(name, stands, registry)) return false
  const inners =
    lost && !name.startsWith('/')
      ? innerLines(name, words.slice(1))
      : programLines(
          words,
          stands,
          registry,
          namespace === null ? null : namespace.sessionLinks(stands),
          open,
        )
  return inners.some((inner) => innerReadable(inner))
}

/**
 * Every command of a line judged read-only, each with its place on the
 * line: the pass placement waits on (`lineHeld`) and `prejudgeLine`
 * refuses from, made once for both. `handed` is the line's hand-off,
 * whose origin places each command on the line. Mirrors the Python
 * `line_judgments`.
 */
export async function lineJudgments(
  root: TSNodeLike,
  session: SessionState,
  registry: MountRegistry,
  namespace: Namespace | null,
  handed: HandOff,
  reparse: (line: string) => TSNodeLike,
  signal?: AbortSignal,
): Promise<[Walked, Judged[]][]> {
  const judged: [Walked, Judged[]][] = []
  const frame = rootFrame(root, handed.origin)
  // Each command's gates answer in microtasks: a long script would hold
  // the loop, and its abort, until every command was judged; the line's
  // signal stops the pass.
  const budget = new YieldBudget(signal)
  for (const item of walkedLine(root, session, reparse, frame)) {
    if (item.words[0]?.text === null) continue
    await budget.run()
    const explained: Judged[] = []
    for await (const one of judgeWords(item, JudgmentMode.PREPASS, registry, namespace, reparse)) {
      explained.push(one)
    }
    judged.push([item, explained])
  }
  const marked = withCalls(
    root,
    judged.flatMap(([, explained]) => explained),
    handed.origin,
  )
  let at = 0
  return judged.map(([item, explained]) => {
    const own = marked.slice(at, at + explained.length)
    at += explained.length
    return [item, own]
  })
}

/**
 * Judge every command of a line before any of it runs, and refuse the
 * whole line when a rule speaks about one.
 *
 * The agent composed the line as one intent, so a rule that refuses
 * part of it refuses the intent. Judging each command as the dispatcher
 * reached it left half a line done: with `deny curl`, `rm -rf /data &&
 * curl evil.com` deleted first and was refused second, and an ask fared
 * worse, since approving it later replays a line whose first half
 * already ran.
 *
 * Two things deliberately do not stop the line, and both are the same
 * rule: only a refusal that names a rule is a verdict about the intent.
 * A word a closed tree names nothing for is refused where it stands, not
 * with the line, so a typo cannot cost an agent the work the line already did; a
 * folder entry's root is the exception, since it speaks about its folder:
 * it holds the line wherever the command surely works inside that folder,
 * unless the word calls a function the line surely defines (`isVerdict`). A
 * word only the runtime can expand is judged where it is expanded, by
 * the per-command gate, which sees the real path.
 *
 * That second one is the limit of the hold, and it is worth stating
 * plainly: this pass reads the *text* of a line, while the gate reads
 * its *values*, so a path the runtime computes (`cat $S`, `$( )`, a
 * `cd` whose argument is a variable) is invisible here. The rule is
 * still enforced, by the gate, but the earlier commands have run by
 * then. For a deny that costs allowed side effects and nothing more,
 * since the commands that ran were ones the trees allow. For an ask it
 * costs the replay: the question is recorded after part of the line
 * already happened, so approving it re-runs a line whose first half is
 * done. Closing that would mean asking whenever a word cannot be read,
 * which over-asks with no way out for a deny, so a deployment that
 * needs the hold for a computed path states it in a policy script
 * rather than here.
 *
 * The pass is read-only (`explainLine`), so it spends no grant and
 * records no request; a command it refuses on is then put through the
 * real gate, which is where an ask is recorded, exactly once, for a line
 * that will not run. That admission hands off: a grant the host gives
 * inline is claimed for the per-command gate, which runs the line on
 * it, and the line's end spends it, so a compound line costs the human
 * one question per run rather than one per pass, and a gate the run
 * reaches twice (a loop body) runs on one nod.
 *
 * A question is only asked here when the gate will ask the same one.
 * The gate reads a word the runtime expands as its value and the words
 * `xargs` or `find -exec` hand on with the operands the runtime
 * appends, so a question about `cat $F` or a bare `cat` would be
 * answered for words that never run and the gate would ask again, after
 * the earlier commands ran, about the words that do. Such a command
 * (`Judged.stated` false) is judged here for a deny, which speaks on
 * the name alone and still holds the line, and its question is left to
 * the gate; the hold does not reach it, which is the limit stated above
 * in another form.
 *
 * Every command is judged whether or not the session carries a document,
 * by the profile's rules alone: a policy registered in code or a profile's
 * script answers `preCommand` once, at the gate that runs the command, and
 * a line it should refuse whole is `preExecute`'s to refuse. Operand-scoped
 * refusals, including MountRootPolicy's, remain the per-command gate's
 * responsibility.
 *
 * A line with one command to judge is left to the per-command gate,
 * which is not an optimization but the more faithful answer: there is no
 * earlier command whose side effects a hold could save, and the gate
 * refuses from inside the shell, so the line's own redirections still
 * apply. This pass answers above them, so refusing `rm -rf /mnt 2>&1`
 * here wrote the refusal to stderr where bash puts it on stdout.
 */
export async function prejudgeLine(
  root: TSNodeLike,
  session: SessionState,
  registry: MountRegistry,
  namespace: Namespace | null,
  // The line's hand-off, on which every grant claimed here rides to the
  // executor's sweep.
  handed: HandOff,
  reparse: (line: string) => TSNodeLike,
  // This pass puts real questions to a host, so it carries the run's
  // kill channel exactly as the per-command gate does. Without it a
  // compound line asked here waited on an answer that its own timeout
  // could no longer cut short.
  signal?: AbortSignal,
  // The line's read-only judgments (`lineJudgments`) when placement
  // already made them, so the policies are asked once.
  made: [Walked, Judged[]][] | null = null,
): Promise<Refused | null> {
  if (made === null && !mayPrejudge(root, session, registry, namespace, handed, reparse)) {
    return null
  }
  const judged = made ?? (await lineJudgments(root, session, registry, namespace, handed, reparse))
  if (judged.reduce((n, [, explained]) => n + explained.length, 0) < 2) return null
  for (const [, explained] of judged) {
    for (const one of explained) {
      if (!isJudged(one) || !asksFor(one)) continue
      // This pass judges on the gate's behalf and runs nothing itself, so a
      // grant the host gives here is claimed for the per-command gate that
      // runs the line, and spent when the line ends: one question per run,
      // not per pass.
      const refused = await admitted(one, registry, handed, signal)
      if (refused !== null) return refused
      // The host answered this one inline. The rest of the line has not
      // been judged yet, so the scan goes on: stopping here let a later
      // command's deny run behind an approval.
    }
  }
  return null
}

/**
 * One judged command put through the decisions, as the gate puts it. A command
 * refused before any policy was asked (`Judged.ctx` absent) stands as
 * judged. Otherwise the chain's answer the judgment recorded is the gate's,
 * and its Ask is answered from the session's grants or the host and claimed
 * on the line's hand-off (`handed`, null outside a line) for this
 * occurrence, so the policies are asked once per command, by the pass that
 * judged it. Mirrors the Python `_admitted`.
 */
async function admitted(
  one: Judged,
  registry: MountRegistry,
  handed: HandOff | null,
  signal?: AbortSignal,
): Promise<Refused | null> {
  const judgment = one.judgment
  if (one.ctx === undefined) {
    return {
      stderr: encodeText(judgment.stderr),
      exitCode: judgment.exitCode,
      decision: judgment.decision,
    }
  }
  const action = await resolved(
    one.ctx,
    refusal(judgment.answers),
    registry,
    signal,
    handed === null ? null : { line: handed, occurrence: one.occurrence },
  )
  if (action === null) return null
  const [stderr, exitCode] = await renderCommandDeny(judgment.command, action, one.ctx)
  return { stderr, exitCode, decision: decisionOf(action) }
}

/**
 * Admit every command of a line a runtime takes whole. A whole line is a
 * command like any other, but the runtime does the expanding, so the gate
 * reads the line as typed, walked as `explain` walks it: each command is
 * judged on its literal words (quotes removed, escapes resolved, a
 * path-shaped word a path, an installed CLI's verb path walked) where it
 * stands, a `cd` before it on the line included, and the first refusal is
 * the line's. A statement's redirect targets are read as words of its
 * command, so `cat < /data/secret` is judged on the file it opens, and a
 * redirect no command owns (`{ cat; } < f`, `> f`) is judged on its target
 * as the shell would open it, where it stands (`admitRedirect`), so each
 * open is a nod of its own; the lines
 * a command runs (`eval`, `sh -c`, `xargs`, `env` ... see `innerLines`) are
 * judged in turn; and what the runtime would do past the gate is refused
 * under a rule, or a user `preCommand` policy, that would have read it
 * (`lineDecision`). A command a `preCommand` route places off the runtime or
 * machine the line runs whole on (`offLine`) is refused too, since one run
 * cannot put it elsewhere.
 * `reparse` parses the text a word runs the way the line reader parsed the
 * line.
 *
 * No gate follows this pass: the runtime runs the line whole, so every
 * grant it matches is claimed on the line's hand-off exactly as any reader
 * on a line claims, and the executor's sweep spends them when the line
 * ends. A line held on a question still waiting keeps its earlier answers
 * standing for the retry, exactly as the compound-line pass does, where
 * spending them here asked the human again for each on every retry.
 * `handed` is null outside a line (a bare admission with no run behind it).
 * Mirrors the Python `admit_line`.
 */
export async function admitLine(
  root: TSNodeLike,
  session: SessionState,
  registry: MountRegistry,
  namespace: Namespace | null,
  reparse: (line: string) => TSNodeLike,
  signal?: AbortSignal,
  handed: HandOff | null = null,
  offLine: ((one: Judged) => boolean) | null = null,
): Promise<Refused | null> {
  for await (const one of judgeLine(
    root,
    session,
    registry,
    namespace,
    reparse,
    rootFrame(root, handed?.origin ?? null),
    JudgmentMode.WHOLE_LINE,
  )) {
    const refused =
      (await admitted(one, registry, handed, signal)) ??
      (offLine === null ? null : await offLineRefusal(one, offLine))
    if (refused !== null) return refused
  }
  for (const [word, at] of unownedRedirects(root, tildeHomes(session))) {
    const refused = await admitRedirect(
      redirectPaths([word], registry, session.cwd),
      session,
      registry,
      namespace,
      at,
    )
    if (refused !== null) return refused
  }
  return null
}

/**
 * A command a `Deny` refuses at its own node, rendered as its run renders it,
 * while the rest of its line still runs.
 */
export function refusedWhereItStands(one: Judged, deny: Deny): Judged {
  const [stderr, exitCode] = renderDeny(one.judgment.command, deny)
  return {
    ...one,
    judgment: {
      ...one.judgment,
      outcome: Outcome.DENY,
      reason: deny.reason,
      exitCode,
      stderr: decodeText(stderr),
      decision: decisionOf(deny),
    },
  }
}

/**
 * The refusal of a command a `preCommand` route places off the runtime or
 * machine its line runs whole on (`offLine`, `Router.offLine`), which that
 * one run cannot honor; null for one that stays. Mirrors Python's
 * `off_line_refusal`.
 */
export async function offLineRefusal(
  one: Judged,
  offLine: (one: Judged) => boolean,
): Promise<Refused | null> {
  const route = commandRoute(one.judgment.answers)
  if (route === null || one.ctx === undefined || !offLine(one)) return null
  const command = one.judgment.command
  const action: Deny = {
    kind: 'deny',
    reason: `${route.policy ?? ''} routes ${command} elsewhere, and a line run whole runs in one place`,
    ...(route.policy === undefined ? {} : { policy: route.policy }),
  }
  const [stderr, exitCode] = await renderCommandDeny(command, action, one.ctx)
  return { stderr, exitCode, decision: decisionOf(action) }
}
