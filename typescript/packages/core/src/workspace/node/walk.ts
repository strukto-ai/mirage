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

import { type Word, readWord, wordValue, readsOfTest } from './inner_lines.ts'
import type { SessionState } from '../session/session.ts'
import type { Occurrence } from '../../policy/types.ts'
import { type TSNodeLike, NodeType } from '../../shell/types.ts'
import {
  splitEnvPrefix,
  getParts,
  getText,
  inputSubstitutionRedirect,
  literalWord,
  getFunctionName,
  isBackgrounded,
} from '../../shell/helpers.ts'
import { assignmentWords } from '../executor/builtins/alias/operands.ts'
import { envIsReadonly, seedVar, setAttr } from '../session/state.ts'
import { VarAttr } from '../../shell/variable.ts'
import { scanOptions } from '../executor/builtins/getopt.ts'
import { parseOptionWord } from '../../shell/options.ts'
import { currentCaller } from '../../context/session_context.ts'
import {
  pipelineStageForks,
  scopeKind,
  ScopeKind,
  backgroundPipeline,
} from '../../shell/node_kind.ts'
import {
  type Frame,
  occurrenceIn,
  definitionFrame,
  segmentFrames,
  bodyFrame,
  rootFrame,
} from './occurrence.ts'
import { OPENERS, PLACES_LIMIT, CWD_MOVERS } from './constants.ts'
import { openedBy, statementRedirects, statementStdin } from './admission.ts'
import { resolvePath } from '../../utils/path.ts'
import { tildeHomes } from '../session/shell_dirs.ts'

/**
 * One command of a walked line, as both readers of the line see it: its
 * words, the redirect targets of its statement, the session it is
 * judged in, and where it stands. Mirrors the Python Walked. `lost`
 * says a `cd` the walk could not follow ran before the command, so the
 * session's cwd is not where it stands. `stated` (true when absent) says
 * whether the gate admits the command on these words once each is literal
 * (`TestRead.stated`). `elsewhere` holds the other places the command may
 * stand, where a `cd` before it was skipped or failed. `deferred` says the
 * command stands in a function body, which runs where the function is
 * called, not where the walk reads the definition. `asProgram` says how the
 * line of `session` runs, as a caller settled it; absent, the search asks.
 */
export interface Walked {
  readonly words: readonly Word[]
  readonly redirects: readonly Word[]
  readonly session: SessionState
  readonly occurrence: Occurrence
  readonly intrinsic?: boolean
  readonly lost?: boolean
  readonly stdin?: Uint8Array | null
  readonly stated?: boolean
  readonly elsewhere?: readonly SessionState[]
  readonly open?: boolean
  readonly pipeline?: PipelineWalk | undefined
  readonly deferred?: boolean
  readonly asProgram?: boolean | undefined
}

/**
 * Where a scope leaves the shell: the session, whether a `cd` the walk could
 * not follow lost the cwd, and the other places a `cd` that may have been
 * skipped or failed leaves it.
 */
type Stand = [SessionState, boolean, readonly SessionState[]]

/**
 * A walk yields each command and returns where its scope ends. That is how
 * a `cd` reaches the commands after it without escaping the child shell it
 * ran in.
 */
type Walk = Generator<Walked, Stand>

/** One command node's words, name first, the env prefix dropped. */
export function wordsOf(node: TSNodeLike, homes: Readonly<Record<string, string>> | null): Word[] {
  const [, parts] = splitEnvPrefix(getParts(node))
  const assignments = assignmentWords(parts)
  return parts.map((part, at) => readWord(part, homes, true, assignments[at] === true))
}

/**
 * The session a command runs in: `session` with the command's own
 * `NAME=value` prefix exported, as the executor seeds it before the
 * command's gate, so `preExecute` reads the environment `preCommand`
 * will. A value only the run expands is read as typed, as the command's
 * words are, and a readonly name is left as it is.
 */
function seeded(
  node: TSNodeLike,
  session: SessionState,
  homes: Readonly<Record<string, string>> | null,
): SessionState {
  const [assigned] = splitEnvPrefix(getParts(node))
  if (assigned.length === 0) return session
  const forked = session.fork()
  for (const part of assigned) {
    const text = getText(part)
    const eq = text.indexOf('=')
    if (eq < 0) continue
    const key = text.slice(0, eq)
    if (envIsReadonly(forked, key, false)) continue
    const value = part.namedChildren.find((c) => c.type !== NodeType.VARIABLE_NAME)
    seedVar(
      forked,
      key,
      value !== undefined ? wordValue(readWord(value, homes)) : text.slice(eq + 1),
    )
    setAttr(forked, key, VarAttr.Export)
  }
  return forked
}

export interface PipelineWalk {
  readonly wholeLine: boolean
  readonly background: boolean
  optionsMayChange: boolean
  functions: ReadonlySet<string>
}

/** Detect option edits the walk cannot assume ran, or successfully changed the shell. */
export function changesPipelineOptions(
  words: readonly Word[],
  session: SessionState,
  pipeline: PipelineWalk,
): boolean {
  const first = words[0]
  if (first === undefined) return false
  const name = first.text
  if (
    name === null ||
    first.glob === true ||
    pipeline.functions.has(name) ||
    Object.hasOwn(session.functions, name)
  )
    return true
  let index = 0
  while (words[index]?.text === 'builtin' || words[index]?.text === 'command') {
    index += words[index + 1]?.text === '--' ? 2 : 1
  }
  const head = words[index]?.text
  if (head === null || words[index]?.glob === true) return true
  if (head !== 'shopt' && head !== 'set') return false
  const operands = words.slice(index + 1)
  if (operands.some((word) => word.text === null || word.glob === true)) return true
  const args = operands.map(wordValue)
  if (head === 'shopt') {
    const scan = scanOptions(args, 'pqosu')
    const option = scan.letters.includes('o') ? 'monitor' : 'lastpipe'
    return (
      scan.bad === null &&
      scan.letters.includes('s') !== scan.letters.includes('u') &&
      scan.operands.includes(option)
    )
  }
  for (let i = 0; i < args.length;) {
    const arg = args[i]
    if (arg === undefined) break
    const word = parseOptionWord(arg, args[i + 1] ?? null)
    if (word === null) break
    if (word.settings.some(([option]) => option === 'monitor')) return true
    i += word.consumed
  }
  return false
}

export function pipelineWalk(wholeLine = false): PipelineWalk {
  return {
    wholeLine,
    background: !wholeLine && currentCaller().process?.pipeline === true,
    // A runtime taking a raw line does not receive the workspace shell's options.
    optionsMayChange: wholeLine,
    functions: new Set(),
  }
}

export function stageForks(
  last: boolean,
  session: SessionState,
  pipeline: PipelineWalk,
  possible = false,
): boolean {
  return pipelineStageForks(last, {
    lastpipe: pipeline.optionsMayChange ? possible : session.shopts.lastpipe === true,
    monitor: pipeline.optionsMayChange ? !possible : session.shellOptions.monitor === true,
    backgroundPipeline: pipeline.background,
  })
}

/**
 * Every command under one node, in source order, each with the session
 * it is judged in; returns the session the node leaves behind.
 *
 * A `cd` reaches the commands after it, and how far is the whole
 * question. Pinned against bash: `( )`, `$( )` and `<( )` run their
 * contents in a child shell, so a `cd` inside one applies to the rest of
 * that child and is gone when it exits; a pipeline forks its stages,
 * except for a last stage running in the caller through `lastpipe`.
 * A job runs in a fork, while a brace group or `if` body shares its shell. Reading a subshell
 * as "no `cd` applies" rather than "no `cd` escapes" judged
 * `(cd d && tar -c ..)` at the wrong directory, which made `..` read as
 * a mount root.
 *
 * The session is returned rather than carried down because that is what
 * "escapes" means, and because `&` is not a wrapper node: it is a token
 * following its command, visible only to whoever holds the sibling list.
 */
function* walkSubstitution(
  tree: TSNodeLike,
  session: SessionState,
  homes: Readonly<Record<string, string>> | null,
  frame: Frame,
  reparse: (line: string) => TSNodeLike,
  pipeline: PipelineWalk,
  lost: boolean,
  elsewhere: readonly SessionState[],
): Walk {
  const redirect = inputSubstitutionRedirect(tree)
  if (redirect === null) {
    return yield* walkNode(tree, session, homes, frame, reparse, pipeline, lost, elsewhere)
  }
  const target = redirect.targetNode as TSNodeLike
  yield {
    words: [{ raw: 'cat', text: 'cat' }],
    redirects: [{ raw: getText(target), text: literalWord(target, homes) }],
    session,
    occurrence: occurrenceIn(tree, frame),
    intrinsic: true,
    lost,
    elsewhere,
    pipeline,
  }
  yield* walkNode(target, session, homes, frame, reparse, pipeline, lost, elsewhere)
  return [session, lost, elsewhere]
}

function* walkNode(
  node: TSNodeLike,
  session: SessionState,
  homes: Readonly<Record<string, string>> | null,
  frame: Frame,
  reparse: (line: string) => TSNodeLike,
  pipeline: PipelineWalk,
  lost = false,
  elsewhere: readonly SessionState[] = [],
): Walk {
  const scope = scopeKind(node)
  if (scope === ScopeKind.DEFERRED) {
    frame = definitionFrame(node, frame)
    pipeline.functions = new Set([...pipeline.functions, getFunctionName(node)])
    pipeline = { ...pipeline }
  }
  const opened =
    OPENERS.has(node.type) || (node.type === NodeType.COMMAND && getText(node).startsWith('exec'))
      ? openedBy(node, homes)
      : []
  if (opened.length > 0) {
    // The files the shell opens for no command as it reaches the node,
    // where it stands: no command's words, so only a walk that asks for
    // them sees them (`walkedLine`).
    yield {
      words: [],
      redirects: opened,
      session,
      occurrence: occurrenceIn(node, frame),
      lost,
      elsewhere,
      pipeline,
    }
  }
  if (node.type === NodeType.TEST_COMMAND) {
    // The shell's own test, judged as a command of its own name, a test at
    // a time as the gate admits it.
    for (const test of readsOfTest(node, homes)) {
      yield {
        words: test.words,
        redirects: statementRedirects(node, homes),
        stdin: statementStdin(node),
        session,
        occurrence: occurrenceIn(node, frame),
        intrinsic: true,
        lost,
        stated: test.stated,
        elsewhere,
        pipeline,
      }
    }
    for (const child of node.children) {
      yield* walkNode(child, session, homes, frame, reparse, pipeline, lost, elsewhere)
    }
    return [session, lost, elsewhere]
  }
  if (node.type === NodeType.COMMAND) {
    let walked: Stand = [session, lost, elsewhere]
    const words = wordsOf(node, homes)
    if (words.length > 0) {
      yield {
        words,
        redirects: statementRedirects(node, homes),
        stdin: statementStdin(node),
        session: seeded(node, session, homes),
        occurrence: occurrenceIn(node, frame),
        lost,
        elsewhere: elsewhere.map((e) => seeded(node, e, homes)),
        pipeline,
      }
      walked = afterCd(words, session, lost, elsewhere)
    }
    // A substitution among the words runs in its own shell.
    for (const child of node.children) {
      yield* walkNode(child, session, homes, frame, reparse, pipeline, lost, elsewhere)
    }
    if (!pipeline.optionsMayChange) {
      pipeline.optionsMayChange = changesPipelineOptions(words, session, pipeline)
    }
    return walked
  }
  if (scope === ScopeKind.FORK || scope === ScopeKind.SUBSTITUTION) {
    const childPipeline = { ...pipeline, background: false }
    // A substitution's body is walked in a frame of its own: the nested
    // line that evaluates it parses the body alone, under the
    // substitution's node, and the commands in it have to be placed
    // here exactly where that line will place them.
    const segments = segmentFrames(node, frame)
    if (segments.length > 0) {
      // A backtick region is read as the evaluator runs it: its body
      // parsed again once its backslashes are gone, because the node's
      // subtree is not what runs.
      for (const inner of segments) {
        yield* walkSubstitution(
          reparse(inner.text),
          session,
          homes,
          inner,
          reparse,
          childPipeline,
          lost,
          elsewhere,
        )
      }
      return [session, lost, elsewhere]
    }
    const inner = bodyFrame(node, frame)
    if (node.type === NodeType.COMMAND_SUBSTITUTION && inner !== null) {
      const body = { ...inner, base: 0 }
      yield* walkSubstitution(
        reparse(inner.text),
        session,
        homes,
        body,
        reparse,
        childPipeline,
        lost,
        elsewhere,
      )
      return [session, lost, elsewhere]
    }
    yield* walkChildren(
      node,
      session,
      homes,
      inner ?? frame,
      reparse,
      childPipeline,
      lost,
      elsewhere,
    )
    return [session, lost, elsewhere]
  }
  if (scope === ScopeKind.PIPELINE) {
    const stages = node.namedChildren
    let ended: Stand = [session, lost, elsewhere]
    for (const [index, child] of stages.entries()) {
      const last = index === stages.length - 1
      const forked = stageForks(last, session, pipeline)
      const childPipeline = forked ? { ...pipeline, background: false } : pipeline
      const after = yield* walkNode(
        child,
        session,
        homes,
        frame,
        reparse,
        childPipeline,
        lost,
        elsewhere,
      )
      if (!forked) {
        ended = after
      } else if (
        pipeline.optionsMayChange &&
        !stageForks(last, session, pipeline, true) &&
        (pipeline.wholeLine || after[0] !== session || after[1] !== lost)
      ) {
        // The final stage may change the caller's cwd. The workspace has a
        // live command gate. For a whole line, judge every cwd we can place.
        if (pipeline.wholeLine && !after[1]) {
          const places = new Map<string, SessionState>()
          for (const place of [...elsewhere, after[0], ...after[2]]) {
            if (place.cwd !== session.cwd && !places.has(place.cwd)) places.set(place.cwd, place)
          }
          ended =
            places.size <= PLACES_LIMIT
              ? [session, lost, [...places.values()]]
              : [session, true, elsewhere]
        } else {
          ended = [session, true, elsewhere]
        }
      }
    }
    return ended
  }
  if (
    (scope === ScopeKind.REPEATED || scope === ScopeKind.DEFERRED) &&
    moves(node, session, homes, pipeline)
  ) {
    lost = true
  }
  const walk = walkChildren(node, session, homes, frame, reparse, pipeline, lost, elsewhere)
  return yield* scope === ScopeKind.DEFERRED ? deferred(walk) : walk
}

/**
 * A function body's walk, each command marked as standing in it
 * (`Walked.deferred`). Mirrors the Python `_deferred`.
 */
function* deferred(walk: Walk): Walk {
  for (;;) {
    const next = walk.next()
    if (next.done === true) return next.value
    yield { ...next.value, deferred: true }
  }
}

/**
 * Whether a command in a scope may move the shell's cwd, outside the child
 * shells it forks (a subshell, a substitution, a pipeline's stages, a job sent
 * to the background), as `walkNode` reads them: what a loop or a function
 * body carries into its next run. Read off the tree, so a nested scope costs
 * one more scan, not another walk.
 */
function moves(
  node: TSNodeLike,
  session: SessionState,
  homes: Readonly<Record<string, string>> | null,
  pipeline: PipelineWalk,
): boolean {
  const stack: [TSNodeLike, boolean][] = [[node, false]]
  let movedInLastStage = false
  let changesOptions = false
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const [current, needsLastpipe] = entry
    const scope = scopeKind(current)
    if (scope === ScopeKind.FORK || scope === ScopeKind.SUBSTITUTION) continue
    if (scope === ScopeKind.PIPELINE) {
      const last = current.namedChildren.at(-1)
      if (last !== undefined && !pipeline.background) {
        stack.push([last, needsLastpipe || stageForks(true, session, pipeline, true)])
      }
      continue
    }
    if (current.type === NodeType.COMMAND) {
      const words = wordsOf(current, homes)
      if (words.length > 0) {
        changesOptions ||= changesPipelineOptions(words, session, pipeline)
        const [moved, lost] = afterCd(words, session, false, [])
        if (lost || moved !== session) {
          if (!needsLastpipe) return true
          movedInLastStage = true
        }
      }
    }
    for (const child of current.children) {
      if (!isBackgrounded(child)) stack.push([child, needsLastpipe])
    }
  }
  return movedInLastStage && changesOptions
}

/**
 * Walk nested AND-OR lists in source order within one shell scope.
 * Keep the original operands so redirects and policy locations still
 * resolve against their parents. The enclosing scope handles a trailing &.
 */
function* listChildren(node: TSNodeLike): Generator<TSNodeLike> {
  const pending = [node]
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (current.type !== NodeType.LIST) {
      yield current
      continue
    }
    const children = current.children
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]
      if (child !== undefined) pending.push(child)
    }
  }
}

/**
 * One scope's children in order, threading the cwd between them; returns
 * where the scope ends.
 */
function* walkChildren(
  node: TSNodeLike,
  session: SessionState,
  homes: Readonly<Record<string, string>> | null,
  frame: Frame,
  reparse: (line: string) => TSNodeLike,
  pipeline: PipelineWalk,
  lost: boolean,
  elsewhere: readonly SessionState[],
): Walk {
  let walked: Stand = [session, lost, elsewhere]
  const children = node.type === NodeType.LIST ? listChildren(node) : node.children
  for (const child of children) {
    const background = isBackgrounded(child)
    const childPipeline = background
      ? { ...pipeline, background: backgroundPipeline(child) }
      : pipeline
    const ended = yield* walkNode(
      child,
      walked[0],
      homes,
      frame,
      reparse,
      childPipeline,
      walked[1],
      walked[2],
    )
    if (!background) walked = ended
  }
  return walked
}

/**
 * Where the next command of a line stands, which differs from this one only
 * when this command moved the shell.
 *
 * `cd /repo && git commit` is judged before the line runs, so without this
 * the rule about `/repo` reads the cwd the session happened to be in and
 * answers about the wrong directory. A `cd` may also be skipped
 * (`false && cd d`) or fail, so the shell may still stand anywhere it stood
 * before: those places ride along, and a runtime that takes the line whole
 * admits a command only where every one of them does. A `cd` the walk
 * cannot follow (`cd "$d"`, `cd -`, any once the cwd is lost, since it too
 * may fail), a line run in this shell (`eval`, `source`) or the directory
 * stack loses the cwd, and what the commands after it name relative to it
 * is the per-command gate's to judge, in the real one: judged in the cwd the
 * walk last knew, `cd "$d" && rm x` refused a line that removes an allowed
 * file.
 */
export function afterCd(
  words: readonly Word[],
  session: SessionState,
  lost: boolean,
  elsewhere: readonly SessionState[],
): Stand {
  const head = words[0]
  if (head === undefined) return [session, lost, elsewhere]
  const name = wordValue(head)
  if ((name === 'command' || name === 'builtin') && words.length > 1) {
    return afterCd(words.slice(1), session, lost, elsewhere)
  }
  if (CWD_MOVERS.has(name)) return [session, true, elsewhere]
  if (name !== 'cd') return [session, lost, elsewhere]
  const target = words.length === 2 ? (words[1]?.text ?? null) : null
  if (lost || target === null || target.startsWith('-')) return [session, true, elsewhere]
  const predicted = session.fork({ cwd: resolvePath(target, session.cwd) })
  const places = new Map<string, SessionState>()
  for (const place of [
    session,
    ...elsewhere,
    ...elsewhere.map((e) => e.fork({ cwd: resolvePath(target, e.cwd) })),
  ]) {
    if (place.cwd !== predicted.cwd && !places.has(place.cwd)) places.set(place.cwd, place)
  }
  if (places.size > PLACES_LIMIT) return [session, true, elsewhere]
  return [predicted, false, [...places.values()]]
}

/**
 * Every command of a line with the session it is judged in.
 *
 * The cwd is the one fact that moves as a line runs, and both readers
 * of a line need the same answer about it: a host asking what a line
 * would do and the pass deciding whether to let it run cannot differ,
 * or `explain` would report an allow the run then refuses. The redirects
 * ride along for the same reason: they are read here so both readers
 * judge the file the shell opens, not just the operands. With `opens`, each
 * statement's redirects no command owns come too, as an item with no
 * words, where the statement stands (`explainRedirects`).
 */
export function* walkedLine(
  root: TSNodeLike,
  session: SessionState,
  reparse: (line: string) => TSNodeLike,
  frame: Frame | null = null,
  lost = false,
  opens = false,
  pipeline = pipelineWalk(),
  homes: Readonly<Record<string, string>> = tildeHomes(session),
): Generator<Walked> {
  for (const item of walkNode(
    root,
    session,
    homes,
    frame ?? rootFrame(root, null),
    reparse,
    pipeline,
    lost,
  )) {
    if (item.words.length > 0 || opens) yield item
  }
}
