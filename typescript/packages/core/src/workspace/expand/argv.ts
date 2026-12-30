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

import type { EvaluationContext } from '../evaluation.ts'
import { sessionAccess } from '../../context/session_context.ts'
import type { NamespaceReader } from '../dispatcher/reader.ts'
import { scopesPaths } from '../../policy/match/reads.ts'
import type { CallStack } from '../../shell/call_stack.ts'
import { DiscardSignal } from '../../shell/errors.ts'
import { PathSpec, wordText } from '../../types.ts'
import { hasGlob, literalWord, markGlobs, unmarkGlobs } from '../../utils/glob_walk.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { INTERPRETER_NAMES } from '../lookup/constants.ts'
import { OffPath, type FoundFile } from '../lookup/types.ts'
import type { Runtime } from '../../runtime/base.ts'
import type { RouteDecision } from '../../runtime/types.ts'
import { assignmentWords } from '../executor/builtins/alias/operands.ts'
import { fileOperands } from '../executor/builtins/condition/operands.ts'
import { commandTree } from '../executor/command/routing.ts'
import { envSnapshot } from '../session/state.ts'
import {
  Consumer,
  WordPolicy,
  endOptionsAfterProgram,
  runsAs,
  deniesByCommand,
  runtimeRefused,
  wordPolicy,
} from '../lookup/index.ts'
import { routedConsumer, runsWrapper } from '../lookup/lookup.ts'

import { classifyParts } from './classify/index.ts'
import { expandBoundaryGlobs, globOptions, resolveGlobs } from './globs.ts'
import type { ExecuteFn } from './types.ts'
import { expandWords } from './parts.ts'
import { type CommandSpec, type ValueType } from '../../commands/spec/types.ts'
import { BUILTIN_HELP_SPECS, isSearchCommand } from '../../commands/spec/builtins.ts'
import {
  searchTargets,
  specForCommand,
  specWordBases,
  specWordKinds,
  type CommandGrammar,
} from './spec_hints.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { TEST_NAMES } from '../executor/builtins/condition/constants.ts'

/**
 * One command's expanded argument vector.
 *
 * `expandArgv` is the only place allowed to know that word zero of an
 * expanded command is its name; every consumer reads named views
 * instead of slicing word lists.
 *
 * `args` and `operands` are two views of the same final word list and
 * always have equal length; they differ only in element type. Glob
 * words are resolved by whoever consumes them, exactly once: shell
 * consumers get shell-resolved words in both views, mount commands
 * keep pattern PathSpecs for backend pushdown.
 */
export class Argv {
  /** Expanded command name. */
  readonly name: string
  /** Text view (what builtins consume). */
  readonly args: readonly string[]
  /** Classified view (what mount dispatch, test, and ln consume). */
  readonly operands: readonly (string | PathSpec)[]
  /** Original words forming the matched name. */
  readonly prefix: readonly string[]
  /**
   * What bash's command search found for the name: a file in the workspace,
   * which runs as its path would, `OffPath.MISSING` for one of Mirage's own
   * programs PATH does not reach, null where Mirage's layers decide.
   */
  readonly found: FoundFile | OffPath | null

  constructor(
    name: string,
    args: readonly string[],
    operands: readonly (string | PathSpec)[],
    prefix: readonly string[] = [name],
    found: FoundFile | OffPath | null = null,
    readonly searchGrammar: Exclude<CommandGrammar, { kind: 'ordinary' }> | null = null,
  ) {
    this.name = name
    this.args = args
    this.operands = operands
    this.prefix = prefix
    this.found = found
    Object.freeze(this)
  }

  /** Native argv, preserving word boundaries within a matched name. */
  get tokens(): [string, ...string[]] {
    const [head = this.name, ...tail] = this.prefix
    return [head, ...tail, ...this.args]
  }

  /** Full classified word list, name included. */
  get words(): (string | PathSpec)[] {
    if (this.name === '' && this.operands.length === 0) return []
    return [this.name, ...this.operands]
  }

  /** Copy with the classified view replaced (e.g. after symlink rewriting). */
  withOperands(operands: readonly (string | PathSpec)[]): Argv {
    return new Argv(
      this.name,
      this.args,
      [...operands],
      this.prefix,
      this.found,
      this.searchGrammar,
    )
  }
}

/**
 * Bash's command search on PATH for a command word under the line's
 * placement (`onPath`).
 */
export type PathSearch = (
  name: string,
  routing: RouteDecision<Runtime> | undefined,
) => Promise<FoundFile | OffPath | null>

/**
 * Expand, classify, and glob-resolve a command's word nodes.
 *
 * Uses the cwd mount's CommandSpec (when it has one for the command) to
 * decide which words are TEXT (skip classification) and which are PATH
 * (classify even bare filenames). A program's line (a native capture,
 * or an interpreter run in-process) is globbed whatever the slots, as
 * bash globs it, and its words are then classified for the slots the
 * expanded words fill.
 */
export async function expandArgv(
  parts: TSNodeLike[],
  context: EvaluationContext,
  executeFn: ExecuteFn,
  callStack: CallStack | null,
  registry: MountRegistry,
  links: NamespaceReader | null = null,
  search: PathSearch | null = null,
): Promise<Argv> {
  const session = context.session
  let expanded = await expandWords(parts, context, executeFn, callStack, assignmentWords(parts))
  if (expanded.length === 0) return new Argv('', [], [])
  // `set -f` turns pathname expansion off, which is the same word for
  // word as every glob character having been quoted.
  if (session.shellOptions.noglob === true) expanded = expanded.map((w) => markGlobs(w))
  // A command name may span several leading words (git-style, e.g.
  // `gws docs documents get`); the registry says how many.
  const consumed = registry.matchCommandPrefix(expanded, sessionAccess(session))
  const name = unmarkGlobs(expanded.slice(0, consumed).join(' '))
  // Before anything reads the line: an option carrying a program hands
  // the words after it to that program, and POSIX's own `--` is how that
  // handoff is spelled. Only when the interpreter is what runs, though:
  // a shell function of the same name takes the line instead (bash's own
  // rule), and it must receive the words as typed rather than a marker
  // meant for a parser it does not have. `command python3` masks the
  // function for its inner run, which is exactly when the rewrite
  // applies again. A CLI cannot reach here at all, since registerCli
  // refuses a shell builtin's name.
  const typed = expanded.slice(consumed).map(unmarkGlobs)
  const [routed, routing] = routedConsumer(name, typed, session, registry, context.frame.routing)
  const wrapped = runsWrapper(name, typed, session, registry, routing, routed)
    ? Consumer.EXTERNAL
    : routed
  const found = search !== null && consumed === 1 ? await search(name, routing) : null
  const consumer = found === OffPath.MISSING ? Consumer.UNKNOWN : wrapped
  // A file runs as a program bash execs, which gets every unquoted glob
  // expanded: one named by its path, or one PATH found.
  const runsFile = name.includes('/') || (found !== null && found !== OffPath.MISSING)
  const refused = runtimeRefused(name, session, registry, routing)
  const shadowed = Object.hasOwn(session.functions, name) || consumer === Consumer.EXTERNAL
  const line = expanded.slice(consumed)
  const tail = shadowed || runsFile ? line : endOptionsAfterProgram(name, line)
  const lineWords = [...expanded.slice(0, consumed), ...tail]

  const policy = runsFile ? WordPolicy.SHELL : wordPolicy(consumer)
  // A native program gets its words the way bash hands them over, with
  // every unquoted glob already expanded, whatever slot the word fills.
  const native = consumer === Consumer.EXTERNAL && !refused
  // So does an interpreter run in-process. The words after its program
  // are that program's argv, handed over as typed, and only its script is
  // a file it opens: the spec's script slot makes that one word a path, so
  // a rule protecting `secret.py` reads `python3 secret.py` however the
  // script is spelled, while `python3 s.py data/in.csv` hands the script
  // `data/in.csv` and a `/tmp/q.txt` beside a script on /workspace names
  // no second mount.
  const inProcess = consumer === Consumer.SESSION && INTERPRETER_NAMES.has(name)
  // And so does a command tree a mount serves, as the same tree installed
  // as a CLI does: no backend takes its patterns.
  const tree =
    consumer === Consumer.MOUNT &&
    commandTree(registry, name, session.cwd, lineWords.slice(consumed), sessionAccess(session)) !==
      null
  const program = native || inProcess || tree || runsFile
  const denied = refused || (!runsFile && deniesByCommand(name, session, registry))
  const access = sessionAccess(session)
  const globOpts = globOptions(session)
  const shellGlobs =
    policy === WordPolicy.SHELL ||
    tree ||
    Boolean(globOpts.ignore?.length) ||
    globOpts.nullglob ||
    globOpts.failglob ||
    globOpts.globstar ||
    globOpts.extglob ||
    scopesPaths(session.commands, name)
  const searchGlobs = new Map<number, PathSpec[]>()
  const refusedGlobs = new Map<number, DiscardSignal>()
  let searchGrammar: Argv['searchGrammar'] = null
  let spec: CommandSpec | null = null
  let wordKinds: (ValueType | null)[] | null = null
  let wordBases: (string | null)[] | null = null
  // Native captures and interpreters still need the spec's path roles
  // for admission.
  if (policy === WordPolicy.MOUNT || consumer === Consumer.EXTERNAL || inProcess) {
    // A wrapper's words are the program's it runs.
    const runs = runsAs(name, registry)
    const flatSearch = !shadowed && consumer === Consumer.MOUNT && !tree && isSearchCommand(runs)
    const args = lineWords.slice(consumed)
    const builtin = BUILTIN_HELP_SPECS[runs]
    if (
      flatSearch &&
      !denied &&
      builtin !== undefined &&
      args.some((word) => hasGlob(word, access))
    ) {
      for (const [slot, path] of searchTargets(
        runs,
        builtin,
        args,
        registry,
        session.cwd,
        access,
      )) {
        if (path.pattern === null) continue
        try {
          const expandedHere = shellGlobs || path.dotted !== null
          const expansion = expandedHere
            ? await resolveGlobs([path], registry, false, links, globOpts)
            : await expandBoundaryGlobs([path], registry, links, access)
          if (!expandedHere && expansion.length === 1 && expansion[0] === path) continue
          searchGlobs.set(
            slot,
            expansion.filter((part): part is PathSpec => part instanceof PathSpec),
          )
        } catch (err) {
          if (!(err instanceof DiscardSignal)) throw err
          // A candidate could still be text under the local grammar.
          refusedGlobs.set(slot, err)
          searchGlobs.set(slot, [])
        }
      }
    }
    const grammar = specForCommand(
      runs,
      registry,
      session.cwd,
      args,
      access,
      flatSearch ? (links ?? undefined) : undefined,
      searchGlobs,
    )
    spec = grammar.spec
    if (grammar.kind !== 'ordinary') searchGrammar = grammar
    if (spec !== null) {
      const extra: (ValueType | null)[] = new Array<ValueType | null>(consumed - 1).fill('str')
      wordKinds = [
        ...extra,
        ...specWordKinds(spec, lineWords.slice(consumed), runs, envSnapshot(session)),
      ]
      const bases = specWordBases(
        spec,
        lineWords.slice(consumed),
        session.cwd,
        runs,
        envSnapshot(session),
      )
      if (bases !== null) {
        wordBases = [...new Array<string | null>(consumed - 1).fill(null), ...bases]
      }
    }
  } else if (TEST_NAMES.has(name)) {
    // test reads its own words: the operand of a file operator is a file
    // however it is spelled, as the gate reads it.
    const leading: (ValueType | null)[] = new Array<ValueType | null>(consumed - 1).fill('str')
    wordKinds = [...leading, ...fileOperands(name, lineWords.slice(consumed))]
  }
  if (program) {
    // bash globs every unquoted word before the program reads any of
    // them, whatever slot it fills and whatever it looks like:
    // `python3 s.py *.txt` gets the matches, `.*.txt` the dotfiles and
    // `x=*` a file named `x=1`, and a glob that matches nothing stays the
    // word as typed. So a word carrying a live glob character is a
    // pattern here, spec or no spec, rather than a shell word the shape
    // rules read. A quoted one carries marks rather than glob characters,
    // so it stays text.
    const tail = lineWords.slice(consumed)
    const own = wordKinds !== null ? wordKinds.slice(consumed - 1) : tail.map(() => null)
    wordKinds = [
      ...new Array<ValueType | null>(consumed - 1).fill('str'),
      ...tail.map((word, i): ValueType | null =>
        hasGlob(word, globOpts.access) ? 'path' : (own[i] ?? null),
      ),
    ]
    // The shell searches the working directory: an option that bases the
    // program's operands (`-C dir`) bases what matched, which programWords
    // reads under it, never where the glob looks.
    if (wordBases !== null) {
      const words = lineWords.slice(1)
      wordBases = wordBases.map((base, i) =>
        hasGlob(words[i] ?? '', globOpts.access) ? null : base,
      )
    }
  }

  const classified = await classifyParts(
    lineWords,
    registry,
    session.cwd,
    wordKinds,
    wordBases,
    globOpts.access,
  )
  // A glob word is resolved by whoever consumes it, exactly once:
  // WordPolicy.SHELL words get matches here; mount commands keep
  // patterns for backend pushdown; unknown names fail without
  // touching backends. A backend speaks bash's defaults only, so a session
  // that turned on nullglob, failglob, globstar or extglob has them here.
  // So does a command a path-scoped rule names: the admission gate reads
  // the words before the backend would resolve them, and a pattern that
  // only later matches under the rule's path would pass a gate its
  // matches fail. And so does a pattern that walks a `.` or `..`, which no
  // backend key holds.
  const resolve =
    !denied &&
    (shellGlobs ||
      classified.some((w) => w instanceof PathSpec && w.pattern !== null && w.dotted !== null))
  const finish = (
    words: (string | PathSpec)[],
  ): Promise<(string | PathSpec)[]> | (string | PathSpec)[] =>
    resolve
      ? resolveGlobs(words, registry, false, links, globOpts)
      : words.map((word) =>
          word instanceof PathSpec && word.pattern !== null ? word : literalWord(word),
        )
  let words: (string | PathSpec)[] = []
  if (searchGlobs.size === 0) {
    words = await finish(classified)
  } else {
    for (const [index, word] of classified.entries()) {
      const slot = index - consumed
      const base = wordBases?.[index - 1] ?? session.cwd
      const prior =
        word instanceof PathSpec && base === session.cwd ? searchGlobs.get(slot) : undefined
      if (prior === undefined) {
        words.push(...(await finish([word])))
        continue
      }
      const error = refusedGlobs.get(slot)
      if (error !== undefined) throw error
      words.push(...prior)
    }
  }
  if (program && spec !== null) {
    words = await programWords(
      words,
      spec,
      name,
      consumed,
      registry,
      session.cwd,
      envSnapshot(session),
    )
  }
  // The text view renders words as typed (rawPath): bash hands
  // programs their words unchanged, so `echo sub/file.txt` prints the
  // relative form, not the resolved absolute path. Quote removal is part
  // of "as typed": a word never reaches a command marked.
  const textView = words.map((w) => unmarkGlobs(wordText(w)))
  return new Argv(
    name,
    textView.slice(consumed),
    words.slice(consumed),
    expanded.slice(0, consumed).map(unmarkGlobs),
    found,
    searchGrammar,
  )
}

/**
 * Classify a program's words for the argv it receives.
 *
 * bash expands every glob before the program parses its argv, so a
 * match can fill a slot of another kind than the word it came from:
 * `grep *.txt` hands grep its pattern and its files out of one word, and
 * a glob's extra matches push every later word into a later slot. The
 * spec therefore reads the expanded words, which are literal from here
 * on, and each word is classified for the slot it now fills. Admission
 * then judges the paths the program opens, and a match in a text slot is
 * text, exactly like the same word typed by hand. A glob that matched
 * nothing keeps the pattern spec the resolver left in a path slot, and is
 * its typed text in a text slot.
 */
async function programWords(
  words: readonly (string | PathSpec)[],
  spec: CommandSpec,
  name: string,
  consumed: number,
  registry: MountRegistry,
  cwd: string,
  env: Readonly<Record<string, string>>,
): Promise<(string | PathSpec)[]> {
  const literal = words.map((w) => markGlobs(wordText(w)))
  const kinds: (ValueType | null)[] = [
    ...new Array<ValueType | null>(consumed - 1).fill('str'),
    ...specWordKinds(spec, literal.slice(consumed), name, env),
  ]
  const bases = specWordBases(spec, literal.slice(consumed), cwd, name, env)
  const reread = await classifyParts(
    literal,
    registry,
    cwd,
    kinds,
    bases === null ? null : [...new Array<string | null>(consumed - 1).fill(null), ...bases],
  )
  const out: (string | PathSpec)[] = [words[0] ?? '']
  for (let i = 1; i < words.length; i++) {
    const word = words[i] ?? ''
    const kind = kinds[i - 1] ?? null
    if (!(word instanceof PathSpec && word.pattern !== null)) {
      out.push(literalWord(reread[i] ?? ''))
    } else if (kind === null || kind === 'path') {
      out.push(based(word, reread[i] ?? ''))
    } else {
      out.push(literalWord(wordText(word)))
    }
  }
  return out
}

/**
 * A glob word that matched nothing, under the program's own base.
 *
 * The shell searched the working directory and left the word as typed, so
 * the program reads it where it reads a match: under `-C dir` when the spec
 * bases its operands. It stays a pattern, which a push-down reads as no
 * entity name.
 */
function based(word: PathSpec, fresh: string | PathSpec): PathSpec {
  const spec = literalWord(fresh)
  if (!(spec instanceof PathSpec) || spec.virtual === word.virtual) return word
  return new PathSpec({
    virtual: spec.virtual,
    directory: spec.directory,
    vfsPath: spec.vfsPath,
    rawPath: spec.rawPath,
    dotted: spec.dotted,
    walkError: spec.walkError,
    pattern: word.pattern,
    resolved: word.resolved,
  })
}
