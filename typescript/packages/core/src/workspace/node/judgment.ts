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

import {
  Outcome,
  type CommandRule,
  type Deny,
  type Ask,
  type Route,
  type CommandWord,
  type Occurrence,
  type CommandContext,
  type Pending,
  type AdmissionRules,
} from '../../policy/types.ts'
import { type PolicyDecision, PathSpec } from '../../types.ts'
import type { SessionState } from '../session/session.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import {
  type Word,
  wordValue,
  type InnerLine,
  innerReadable,
  wordLiteral,
  runsFunction,
  innerLines,
  programLines,
  isHook,
} from './inner_lines.ts'
import { resolvePath } from '../../utils/path.ts'
import { renderDeny, decisionOf, PermissionsPolicy, renderCommandDeny } from '../../policy/index.ts'
import { decodeText } from '../../shell/bytes.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { settled } from '../../policy/policies.ts'
import { sourceOf } from '../../policy/match/decide.ts'
import { scopesPaths, readsArgs, hasRules } from '../../policy/match/reads.ts'
import { lineFacts } from '../lookup/index.ts'
import { isGlob } from '../../utils/hidden.ts'
import { UNREADABLE_LINES, HOOK_VARS, HOME_VAR } from './constants.ts'
import { type Walked, afterCd, pipelineWalk, type PipelineWalk, walkedLine } from './walk.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { classifiedWords, redirectPaths, gate } from './admission.ts'
import { classifyBarePath } from '../expand/classify/path.ts'
import { envChild, envVars } from '../executor/builtins/env/env.ts'
import { lineFrame, wholeOccurrence, argvFrame, type Frame, occurrenceIn } from './occurrence.ts'
import { isPending } from '../../policy/decisions.ts'
import { written } from './written.ts'
import { envSnapshot } from '../session/state.ts'
import { tildeHomes } from '../session/shell_dirs.ts'

// An unquoted `~` bash expands after an assignment-shaped word's `=` or `:`.
const _ASSIGNED_TILDE = /^[A-Za-z_][A-Za-z0-9_]*=(?:[^~'"\\]*[:=])?~/

/**
 * What the gate decides about one command of a line, as the pass reads
 * it: the per-command record `explain` and the admission pass share,
 * which `explainedLine` turns into the public tree. `outcome` is the
 * document's answer and `rule` says who gave it; a line a closed tree
 * names nothing for arrives as `DENY` with the root's own leaf as its
 * rule, at 126. Mirrors the
 * Python Judgment.
 */
export interface Judgment {
  /** The head word, as the gate read it. */
  readonly command: string
  /** The words after it. */
  readonly argv: readonly string[]
  /** What the profile's rules say. */
  readonly outcome: Outcome
  /** The leaf that spoke, null when a coded condition did or nothing did. */
  readonly rule: CommandRule | null
  /** The rule's reason, empty when there is no rule. */
  readonly reason: string
  /** Where in the document the rule was written. */
  readonly source: string
  /** The operand a path-scoped rule matched, as typed. */
  readonly matchedPath: string | null
  /** The paths the rules were shown, after the session's hides. */
  readonly paths: readonly string[]
  /** What the line would exit with, 0 to run. */
  readonly exitCode: number
  /** What the agent would read, empty to run. */
  readonly stderr: string
  /** The record the refused result would carry, null when the line would run. */
  readonly decision: PolicyDecision | null
  /** Every policy's answer to the command, in the order the chain asks them. */
  readonly answers: readonly (Deny | Ask | Route)[]
  /** The command line word by word, each with its kind and the path it names, redirect targets last. */
  readonly words: readonly CommandWord[]
}

/**
 * One command's explanation and where the command stands. The
 * occurrence is what the pass hands the decisions beside the explanation:
 * a grant claimed for the command is bound to it, so the gate that runs
 * the same occurrence finds it and no other reader does. `stated` says
 * whether the gate will read the command in the words the pass read:
 * every word literal, and no operand the runtime appends. The gate
 * reads `cat $F` as the path `$F` expands to and `xargs cat` as `cat`
 * plus the items on its stdin, so a question the pass asked about
 * either spelling would be answered for words that never run, and the
 * gate would ask again about the words that do. Such a command is
 * judged here for a deny, which speaks on the name alone, and asked
 * about at the gate. `unread` holds the paths no policy was shown
 * (`unreadPaths`), so a pass that asks the gate again asks about what
 * this explanation judged.
 */
export interface Judged {
  readonly judgment: Judgment
  readonly occurrence: Occurrence
  readonly intrinsic?: boolean
  readonly stated: boolean
  readonly unread?: ReadonlySet<string>
  /**
   * The context the chain was shown, absent for a command refused before
   * it, so the pass that admits the line before placement can put the
   * command's question to the decisions without asking the chain again.
   */
  readonly ctx?: CommandContext
  /**
   * The session the command was judged in, set beside `ctx`: for a command
   * a line runs in turn (`eval`), the one its own walk reached, so a `cd`
   * before it in that line is where it stands.
   */
  readonly session?: SessionState
  /**
   * The link table the command was judged against, so a redirect target is
   * followed through its links as the run follows it.
   */
  readonly namespace?: Namespace | null
  /**
   * The word calls a function the line surely defines before it runs
   * (`withCalls`), so the gate, which sees the call, says whether a tree
   * root's own decision speaks for it (`isTool`).
   */
  readonly defined?: boolean
  /**
   * The walk knows where the command stands: it is not in a function body,
   * which runs where it is called, and no `cd` the walk could not follow,
   * nor one that may have been skipped or failed, ran before it
   * (`Walked.lost`, `Walked.elsewhere`, `Walked.deferred`), so `ctx.cwd` is
   * the shell's.
   * Absent means known.
   */
  readonly placed?: boolean
}

/**
 * The paths a command's words may name that the pass cannot vouch for:
 * what a word only the runtime expands names, and, once a `cd` lost the
 * cwd, the cwd and what every relative word names. Judged as typed in
 * the cwd the pass last knew, a glob in a rule matched them and refused
 * lines that touch only allowed files. A path some word names outright as
 * a path stays read: `rm -rf /data/old` names `/data/old` even when that
 * is the cwd a `cd` lost, while the pattern in `grep -r -e /data/old`
 * names no path at all. `kinds` holds the same words classified, a path
 * as a PathSpec.
 */
function unreadPaths(
  words: readonly Word[],
  kinds: readonly (string | PathSpec)[],
  cwd: string,
  lost: boolean,
): Set<string> {
  const unread = new Set(lost ? [cwd] : [])
  const read = new Set<string>()
  words.forEach((w, i) => {
    const value = wordValue(w)
    const kind = kinds[i]
    if (w.text === null || (lost && !value.startsWith('/'))) unread.add(resolvePath(value, cwd))
    else if (kind instanceof PathSpec) read.add(kind.virtual)
  })
  for (const path of read) unread.delete(path)
  return unread
}

/** The explanation of a command the gate refuses outright. */
function denied(command: string, reason: string): Judgment {
  const deny: Deny = { kind: 'deny', reason }
  const [stderr, exitCode] = renderDeny(command, deny)
  return {
    command,
    argv: [],
    outcome: Outcome.DENY,
    rule: null,
    reason,
    source: '',
    matchedPath: null,
    paths: [],
    exitCode,
    stderr: decodeText(stderr),
    decision: decisionOf(deny),
    answers: [],
    words: [],
  }
}

/** Why the gate refuses a word only the runtime can expand. */
export function unreadable(raw: string): string {
  return `cannot read ${raw} before the runtime expands it`
}

/**
 * One command's explanation, read off the answers the gate's chain gave
 * and rendered from the same table the gate renders a refusal with: the
 * profile's rules (`PermissionsPolicy`) say the outcome and the rule that
 * spoke, the chain's answer what the line would do.
 *
 * An Ask reads the session's standing grants and stops there
 * (`Decisions.held`): a dry run must not spend one, record a question
 * or reach the host. An answer that already covers the ask leaves the
 * outcome ASK, because that is what the document says, with exit 0,
 * because that is what the line would do.
 */
async function explained(
  ctx: CommandContext,
  registry: MountRegistry,
  asked: Deny | Ask | null,
  answers: readonly (Deny | Ask | Route)[],
): Promise<Judgment> {
  const document = settled(
    answers.filter(
      (a): a is Deny | Ask => a.kind !== 'route' && a.policy === PermissionsPolicy.name,
    ),
  )
  const rule = document?.rule ?? null
  const base: Judgment = {
    command: ctx.command,
    argv: ctx.argv,
    outcome:
      document === null ? Outcome.ALLOW : document.kind === 'deny' ? Outcome.DENY : Outcome.ASK,
    rule,
    reason: document?.reason ?? '',
    source: rule !== null ? sourceOf(rule) : document !== null ? 'commands' : '',
    matchedPath: document?.kind === 'deny' ? (document.path ?? null) : null,
    paths: ctx.paths.map((p) => p.virtual),
    exitCode: 0,
    stderr: '',
    decision: null,
    answers,
    words: [],
  }
  const action: Deny | Pending | null =
    asked !== null && asked.kind === 'ask' ? await registry.decisions.held(ctx, asked) : asked
  if (action === null) return base
  const [stderr, exitCode] = await renderCommandDeny(ctx.command, action, ctx)
  return {
    ...base,
    reason: base.reason === '' ? action.reason : base.reason,
    exitCode,
    stderr: decodeText(stderr),
    decision: decisionOf(action),
  }
}

/**
 * Why a runtime that takes the line whole may not run a command the chain
 * did not refuse, null when it may. Such a runtime expands, walks, globs and
 * changes directory on its own (a remote sandbox's own disk, a host
 * process), where no entry gate follows an I/O below the judged words, so a
 * command a rule reads must not reach it with any of them in hand. A command
 * a path or mount rule reads is refused when it walks (`find`, `grep -r`,
 * `tar -c`) or names a glob; one a rule reads the arguments of when a word
 * only the runtime can expand (a parameter, a substitution, an unquoted glob)
 * stands among them, when the runtime appends operands (`xargs`,
 * `find -exec`) or when it runs after a `cd` the walk could not follow; and
 * any command, under any rule, that runs lines the gate cannot read (a
 * sourced file, a script, `eval "$p"`). A user policy answering `preCommand`
 * (in code, or a profile's program) is shown every command's expanded words
 * off such a runtime, so here it refuses as a rule that reads every command's
 * arguments does; it is never shown a walk's files, so a walk stays. With
 * neither in force nothing is refused on this account. `words` are the
 * command's words, name first, and the statement's redirect targets, as the
 * gate read them; `operands` the words after the name, classified; `coded` whether a policy
 * other than Mirage's own answers `preCommand` for the session; `cwd` the
 * working directory the line runs in. Mirrors the Python `_line_decision`.
 */
function lineDecision(
  name: string,
  args: readonly string[],
  words: readonly Word[],
  operands: readonly (string | PathSpec)[],
  redirects: readonly PathSpec[],
  inners: readonly InnerLine[],
  rules: AdmissionRules | null,
  coded: boolean,
  open: boolean,
  lost: boolean,
  cwd: string,
): string | null {
  if (scopesPaths(rules, name)) {
    if (lineFacts(name, [name, ...args], cwd).readsSubtree) {
      return 'walks a tree the gate cannot follow'
    }
    const globby = [...operands, ...redirects].some(
      (p) => p instanceof PathSpec && isGlob(p.rawPath),
    )
    if (globby) return 'expands a pattern only the runtime can read'
  }
  if (coded || readsArgs(rules, name)) {
    const unread = words.find((w) => w.text === null || w.glob === true)?.raw
    if (unread !== undefined) return unreadable(unread)
    if (open) return 'runs on operands the gate cannot read'
    if (lost) return 'runs after a cd the gate cannot follow'
  }
  if ((coded || hasRules(rules)) && inners.some((inner) => !innerReadable(inner))) {
    return UNREADABLE_LINES
  }
  return null
}

/** How a static read asks the policy chain and where its judgment is used. */
export const JudgmentMode = {
  PREPASS: 'prepass',
  EXPLAIN: 'explain',
  WHOLE_LINE: 'whole_line',
  EXPLAIN_WHOLE_LINE: 'explain_whole_line',
} as const
export type JudgmentMode = (typeof JudgmentMode)[keyof typeof JudgmentMode]

function takesWholeLine(mode: JudgmentMode): boolean {
  return mode === JudgmentMode.WHOLE_LINE || mode === JudgmentMode.EXPLAIN_WHOLE_LINE
}

/**
 * Judge one command and whatever lines it runs in turn, each with its
 * occurrence, one at a time, so a reader that stops at a refusal never asks
 * the chain about what comes after it. The redirect targets are read as
 * words of the command: the shell opens them on its own fds, outside the
 * window the command's own gate covers, so a rule about `/protected` sees
 * `echo x > /protected` only if they are passed here; they are empty for a
 * command with none and for the inner lines a command runs. A line the
 * command runs (`eval`, `sh -c`) is parsed on its own and read under the
 * command's occurrence, exactly as the nested evaluation will stand when it
 * runs. For a runtime that takes the line whole this is the gate itself
 * (`admitLine`), so what `explain` says about such a line is what its
 * admission does: a deny first, then what the runtime would do past the gate
 * (`lineDecision`), then an ask.
 */
export async function* judgeWords(
  item: Walked,
  mode: JudgmentMode,
  registry: MountRegistry,
  namespace: Namespace | null,
  reparse: (line: string) => TSNodeLike,
): AsyncGenerator<Judged> {
  const {
    occurrence,
    session,
    stated = true,
    intrinsic = false,
    lost = false,
    stdin = null,
    open = false,
    asProgram,
  } = item
  const placed = !lost && (item.elsewhere ?? []).length === 0 && item.deferred !== true
  const wholeLine = takesWholeLine(mode)
  const words = wholeLine ? item.words.map(machineWord) : item.words
  const redirectWords = wholeLine ? item.redirects.map(machineWord) : item.redirects
  const head = words[0]
  if (head === undefined) return
  const rules = session.commands
  // The runtime runs the commands itself: no command's result comes back
  // for a postCommand policy to judge.
  if (wholeLine && (await registry.policies.wantsFor('postCommand', session.sessionId))) {
    const reason = 'a post_command policy cannot judge a line a runtime runs whole'
    yield { judgment: denied(head.raw, reason), occurrence, stated: false, placed }
    return
  }
  if (head.text === null && !wholeLine) return
  if (wholeLine && (head.text === null || head.glob === true) && hasRules(rules)) {
    yield { judgment: denied(head.raw, unreadable(head.raw)), occurrence, stated: false, placed }
    return
  }
  const literal = stated && [...words, ...redirectWords].every((w) => w.text !== null)
  const name = wordValue(head)
  const args = words.slice(1).map(wordValue)
  const classified = await classifiedWords(
    name,
    args,
    session,
    registry,
    words.slice(1).map(wordLiteral),
    namespace,
    asProgram,
  )
  const readWords = [...words.slice(1), ...redirectWords]
  const kinds = [
    ...classified.slice(1),
    ...redirectWords.map((w) => classifyBarePath(wordValue(w), registry, session.cwd)),
  ]
  const unread = unreadPaths(readWords, kinds, session.cwd, lost && !wholeLine)
  const redirects = redirectPaths(redirectWords, registry, session.cwd)
  const [ctx, asked, answers] = await gate(
    name,
    args,
    classified.slice(1),
    session,
    registry,
    namespace,
    stdin,
    redirects,
    intrinsic,
    unread,
    mode === JudgmentMode.EXPLAIN || mode === JudgmentMode.EXPLAIN_WHOLE_LINE,
    mode === JudgmentMode.PREPASS,
    occurrence.source,
    false,
    undefined,
    asProgram,
  )
  // After a lost cd, a relative path names no file the pass can place.
  // Mirage's shell judges a trap's action when it fires.
  const inners =
    runsFunction(name, session, registry, asProgram) || (name === 'trap' && !wholeLine)
      ? []
      : lost && !name.startsWith('/')
        ? innerLines(name, words.slice(1))
        : programLines(
            words,
            session,
            registry,
            namespace === null ? null : namespace.sessionLinks(session),
            open,
            asProgram,
          )
  const coded =
    wholeLine && (await registry.policies.wantsFor('preCommand', session.sessionId, true))
  const refused =
    wholeLine && asked?.kind !== 'deny'
      ? lineDecision(
          name,
          args,
          [head, ...readWords],
          classified.slice(1),
          redirects,
          inners,
          rules,
          coded,
          open,
          lost,
          session.cwd,
        )
      : null
  if (refused !== null) {
    yield {
      judgment: { ...denied(name, refused), words: ctx.words ?? [] },
      occurrence,
      stated: literal,
      intrinsic,
      unread,
      placed,
    }
    return
  }
  yield {
    judgment: { ...(await explained(ctx, registry, asked, answers)), words: ctx.words ?? [] },
    occurrence,
    stated: literal,
    intrinsic,
    unread,
    ctx,
    session,
    placed,
    namespace,
  }
  // env's command runs in the environment env builds for it, and a nested
  // shell's line in a new shell started from this one.
  const child = name === 'env' && inners.length > 0 ? envChild(args, session) : null
  const named = name === 'command' || name.includes('/') ? inners[0]?.argv[0] : undefined
  const masked = named === undefined ? undefined : wordValue(named)
  let innerSession = session
  if (child !== null && typeof child !== 'string') {
    innerSession = session.fork()
    innerSession.vars = envVars(session, child[1])
  } else if ((name === 'sh' || name === 'bash') && inners.length > 0) {
    innerSession = session.newShell()
  } else if (masked !== undefined) {
    innerSession = session.fork()
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete innerSession.functions[masked]
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete innerSession.aliases[masked]
  }
  const pipeline =
    item.pipeline === undefined || name === 'sh' || name === 'bash'
      ? undefined
      : { ...item.pipeline }
  for (const inner of inners) {
    if (!innerReadable(inner)) continue
    if (inner.line !== null) {
      for await (const one of judgeLine(
        reparse(inner.line),
        innerSession,
        registry,
        namespace,
        reparse,
        lineFrame(inner.line, occurrence),
        mode,
        {
          stated: literal && !inner.open,
          lost,
          open: inner.open,
          pipeline,
          asProgram: innerSession === session ? asProgram : undefined,
        },
      )) {
        yield placed ? one : { ...one, placed: false }
      }
    } else {
      const within = wholeOccurrence(argvFrame(inner.argv.map(wordValue), occurrence))
      // `env -C` runs its command where `cd` would have gone.
      const [place, moved] =
        inner.chdir === undefined || inner.chdir === null
          ? [innerSession, lost]
          : afterCd([{ raw: 'cd', text: 'cd' }, inner.chdir], innerSession, lost, [])
      for await (const one of judgeWords(
        {
          words: inner.argv,
          redirects: [],
          occurrence: within,
          session: place,
          stated: literal && !inner.open,
          lost: moved,
          open: inner.open,
          pipeline,
          asProgram: place === session ? asProgram : undefined,
        },
        mode,
        registry,
        namespace,
        reparse,
      )) {
        yield placed ? one : { ...one, placed: false }
      }
    }
  }
}

/**
 * Whether an explanation refuses the command outright, rather than
 * reporting a line that would run or a question the host has not
 * answered.
 */
export function refuses(expl: Judgment): boolean {
  return expl.exitCode !== 0 && !isPending(expl.decision)
}

/**
 * Every command of a line judged, in the order the gate reads them, each
 * with its place on the line, one at a time as `judgeWords` yields them.
 * Nested lines can start with an unknown cwd, or with words or operands
 * the runtime will complete where they run.
 */
export async function* judgeLine(
  root: TSNodeLike,
  session: SessionState,
  registry: MountRegistry,
  namespace: Namespace | null,
  reparse: (line: string) => TSNodeLike,
  frame: Frame,
  mode: JudgmentMode,
  {
    stated = true,
    lost = false,
    open = false,
    pipeline = pipelineWalk(takesWholeLine(mode)),
    asProgram,
  }: {
    stated?: boolean
    lost?: boolean
    open?: boolean
    pipeline?: PipelineWalk | undefined
    asProgram?: boolean | undefined
  } = {},
): AsyncGenerator<Judged> {
  const judged = (item: Walked, place: SessionState): AsyncGenerator<Judged> =>
    judgeWords(
      {
        ...item,
        session: place,
        stated: stated && item.stated !== false,
        open,
        asProgram: place === session ? asProgram : undefined,
      },
      mode,
      registry,
      namespace,
      reparse,
    )
  // What the machine's shell runs on its own: a hook set on the line, or one
  // the session's environment hands it.
  const hooked = takesWholeLine(mode) ? written(root, HOOK_VARS) : null
  const carried = takesWholeLine(mode)
    ? (Object.keys(envSnapshot(session)).find(isHook) ?? null)
    : null
  if (
    (hooked !== null || carried !== null) &&
    (hasRules(session.commands) ||
      (await registry.policies.wantsFor('preCommand', session.sessionId, true)))
  ) {
    const [node, name] = hooked ?? [root, carried ?? '']
    yield {
      judgment: denied(name, UNREADABLE_LINES),
      occurrence: occurrenceIn(node, frame),
      stated: false,
    }
    return
  }
  let homes = tildeHomes(session)
  if (
    takesWholeLine(mode) &&
    (written(root, HOME_VAR) !== null ||
      written(typedLine(root, frame, reparse), HOME_VAR) !== null)
  ) {
    // The machine's shell expands a later `~` with the HOME it was set.
    homes = Object.fromEntries(Object.entries(homes).filter(([name]) => name !== ''))
  }
  for (const item of walkedLine(root, session, reparse, frame, lost, false, pipeline, homes)) {
    const elsewhere = item.elsewhere ?? []
    if (!takesWholeLine(mode) || elsewhere.length === 0) {
      yield* judged(item, item.session)
      continue
    }
    const places: Judged[][] = []
    for (const place of [item.session, ...elsewhere]) {
      const one: Judged[] = []
      for await (const judgment of judged(item, place)) one.push(judgment)
      places.push(one)
    }
    yield* strictest(places)
  }
}

/**
 * The parse of the line a frame's text was typed in: `root` itself for a typed
 * line, else the outermost line it was evaluated from.
 */
function typedLine(
  root: TSNodeLike,
  frame: Frame,
  reparse: (line: string) => TSNodeLike,
): TSNodeLike {
  let at = frame.parent
  if (at === null) return root
  while (at.parent !== null) at = at.parent
  return reparse(at.source)
}

/**
 * A word as a whole line's gate reads it: a leading `~` the gate left
 * unexpanded (a user it does not know, `~+`, or `~` once the line set HOME)
 * names what only the machine's shell can say.
 */
function machineWord(word: Word): Word {
  if (word.text === null) return word
  if ((word.raw.startsWith('~') && word.text.startsWith('~')) || _ASSIGNED_TILDE.test(word.raw)) {
    return { ...word, text: null }
  }
  return word
}

/**
 * What a command is judged to do where it may stand, the strictest first: a
 * place where it is refused, then one where it asks, then where the walk
 * predicts it stands.
 */
function strictest(places: readonly Judged[][]): Judged[] {
  const first = places.map((judged) => judged.find((one) => one.judgment.exitCode !== 0))
  for (const refused of [true, false]) {
    const index = first.findIndex((one) => one !== undefined && refuses(one.judgment) === refused)
    if (index >= 0) return places[index] ?? []
  }
  return places[0] ?? []
}
