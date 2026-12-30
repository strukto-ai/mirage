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

import { crossingReason } from '../../core/machine/place.ts'
import type { PipeWriter } from '../frame.ts'
import { shellVoice } from '../../shell/voice.ts'
import { Relay } from '../../commands/builtin/general/interpreter.ts'
import { checkMemory } from '../../io/memory.ts'
import { guardIO } from '../../commands/builtin/utils/limit.ts'
import { isSearchCommand } from '../../commands/spec/builtins.ts'
import { missingProgram } from '../../context/session_context.ts'
import type { Stage } from '../../cache/staged/stage.ts'
import { isAborting, isFsError, strerrorOf } from '../../errors/fs.ts'
import {
  type Caller,
  currentCaller,
  isProgramInvocation,
  noteDecision,
  redirectPathsFor,
  redirectRunnerFor,
  redirectSyntaxFor,
  bindCaller,
  callerSignal,
  setProgramInvocation,
  setRedirectPaths,
  sessionAccess,
  syntaxHead,
} from '../../context/session_context.ts'
import { withFlagsOf } from '../../io/stream.ts'
import { type ByteSource, type OutputState, IOResult, materialize } from '../../io/types.ts'
import { commandRecords } from '../../observe/context.ts'
import type { OpRecord } from '../../observe/record.ts'
import {
  type Claimant,
  type Deny,
  type HandOff,
  PolicyDenied,
  postCommandGate,
  decisionOf,
  renderDeny,
  resolveProducer,
  type Route,
} from '../../policy/index.ts'
import { closedByDefault } from '../../policy/match/reads.ts'
import { agreed } from '../../policy/policies.ts'
import type { EntryGate } from '../../policy/types.ts'
import { RouteError } from '../../runtime/routing/index.ts'
import { routed } from '../../runtime/table.ts'
import type { Runtime } from '../../runtime/base.ts'
import type { DispatchFn, RouteDecision } from '../../runtime/types.ts'
import { decodeText, encodeText, utf8Locale } from '../../shell/bytes.ts'
import { CallStack } from '../../shell/call_stack.ts'
import { Channel, type JobConsole } from '../../shell/console/index.ts'
import { CANNOT_EXECUTE_STATUS } from '../../shell/constants.ts'
import { Recorder, outputTarget } from '../../shell/descriptors.ts'
import { ArithError, DiscardSignal, ExitSignal, TooManyMatches } from '../../shell/errors.ts'
import { getCommandName, getParts, getText, readRow, splitEnvPrefix } from '../../shell/helpers.ts'
import type { MachineName } from '../../execution/types.ts'
import { ALIAS_WORD_TYPES, WORD_BREAKS } from '../../shell/parse/constants.ts'
import { syntaxRefusal } from '../../shell/parse/index.ts'
import type { ParseScope } from '../../shell/parse/scope.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { NodeType as NT, type Redirect, RedirectKind } from '../../shell/types.ts'
import { makeVar, type ShellVar, VarAttr } from '../../shell/variable.ts'
import { traceCommand } from '../../shell/xtrace.ts'
import { PathSpec, wordText } from '../../types.ts'
import { mergeSignals } from '../../utils/abort.ts'
import { concat } from '../../utils/bytes.ts'
import { globPattern, unmarkGlobs } from '../../utils/glob_walk.ts'
import { globPrefixMatch, parent, resolvePath } from '../../utils/path.ts'
import { stripSlash } from '../../utils/slash.ts'
import { guardDispatch } from '../abort.ts'
import type { CLIInstall } from '../tools/types.ts'
import type { EvaluationContext } from '../evaluation.ts'
import { aliasCommandText, aliasMark, expandingAliases } from '../executor/builtins/alias/index.ts'
import { divertedFile } from '../executor/builtins/exec/index.ts'
import { dropsJobs, forks, outsideOf } from '../executor/statement.ts'
import { flagHelp } from '../executor/builtins/help/index.ts'
import {
  acceptsLine,
  handleChgrp,
  handleChmod,
  handleChown,
  handleDf,
  handleExecPath,
  handleGetfattr,
  handleLn,
  handleMount,
  handleReadlink,
  handleSetfattr,
  handleTouch,
  handleWrapper,
  operandFollow,
  prepareMv,
  stripLinkOperands,
} from '../executor/builtins/index.ts'
import type { LinkPlan, LnFlags } from '../executor/builtins/links/ln.ts'
import { BUILTINS } from '../executor/builtins/table.ts'
import {
  commandWorker,
  fillTreeEnv,
  handleCommand,
  madeByCommand,
} from '../executor/command/command.ts'
import {
  NAMESPACE_PROGRAMS,
  NamespaceProgram,
  type ResolvedCommand,
} from '../executor/command/resolved.ts'
import { runExternal } from '../executor/command/external.ts'
import { argumentListTooLong } from '../executor/command/handler.ts'
import type { ExecuteNodeOpts } from '../executor/command/types.ts'
import type { ExecuteNodeDeps } from '../executor/deps.ts'
import { Argv, expandArgv, type PathSearch } from '../expand/argv.ts'
import { scriptError } from '../executor/builtins/script/index.ts'
import { onPath, statBy } from '../lookup/search.ts'
import { expandBoundaryGlobs, globOptions, resolveGlobs } from '../expand/globs.ts'
import { expandAssignment } from '../expand/node.ts'
import type { ExecuteFn } from '../expand/types.ts'
import { Consumer, deniesByCommand, runtimeRefused, UNSUPPORTED_BUILTINS } from '../lookup/index.ts'
import { OffPath, type ExternalTarget } from '../lookup/types.ts'
import {
  EXEC_WRAPPERS,
  MACHINE_ANSWERED,
  MACHINE_ONLY_BUILTINS,
  PROGRAM_WRAPPERS,
} from '../lookup/constants.ts'
import {
  externalTarget,
  programHead,
  programRuntime,
  resolveTarget,
  runsAs,
  runsPrograms,
  runsWrapper,
} from '../lookup/lookup.ts'
import { binProgram } from '../lookup/machine/answers.ts'
import { factMachine } from '../lookup/machine/about.ts'
import { operandMachine } from '../lookup/machine/command.ts'
import { linkMachine } from '../lookup/machine/links.ts'
import { machineNames, severalMachines } from '../lookup/machine/mounts.ts'
import { asksMachines, pipeWriterMachine, preferredMachine } from '../lookup/machine/preferred.ts'
import { programMachine } from '../lookup/machine/program.ts'
import { boundTo, configPins, isSearched, searchedMachine } from '../lookup/machine/search.ts'
import type { NamespaceReader } from '../dispatcher/reader.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { checkEnv, entryBytes } from '../session/budget.ts'
import type { SessionState } from '../session/session.ts'
import {
  bindLastWord,
  deref,
  ensureVarVisible,
  envIsReadonly,
  seedVar,
  visibleEnv,
} from '../session/state.ts'
import { ExecutionNode } from '../types.ts'
import { admit, Admitted, admitRedirect, classifiedWords, type Refused } from './admission.ts'
import { speak } from './diagnostics.ts'
import { UNREADABLE_LINES } from './constants.ts'
import { programLines, runsFunction, type Word, wordLiteral, wordValue } from './inner_lines.ts'
import { argvFrame, claimantFor, evaluatedFrom, wholeOccurrence } from './occurrence.ts'
import type { ExpandedWords } from './types.ts'
import { getLogger } from '../../utils/log.ts'
import { CycleError } from '../../utils/errors.ts'
import type { RedirectResult, RedirectRunner } from '../../context/types.ts'

const logger = getLogger('mirage.workspace.node.command_dispatch')

/**
 * Await an expansion of the command's own words; an `ExitSignal` it raises
 * names the command, whose redirects bash had not applied. Mirrors Python's
 * _own_words.
 */
async function ownWords<T>(node: TSNodeLike, pending: Promise<T>): Promise<T> {
  try {
    return await pending
  } catch (err) {
    if (err instanceof ExitSignal) err.expanding = node.id ?? null
    throw err
  }
}

/**
 * The aliases the parser takes for a line an alias rewrote. An alias is no
 * alias inside the text its own expansion produced, so a name spelling a
 * reserved word is that word there (`alias fi='if :; then :; fi'` closes its
 * own `if`). The parser takes one set for the line, so a name that stands in
 * its own text leaves it. Mirrors Python's parser_aliases.
 */
export function parserAliases(
  line: string,
  aliases: ReadonlySet<string>,
  owners: readonly ReadonlySet<string>[],
): ReadonlySet<string> {
  return new Set([...aliases].filter((name) => !ownedWord(line, name, owners)))
}

/** Whether `name` stands as a word of `line` inside text its own expansion produced. */
function ownedWord(line: string, name: string, owners: readonly ReadonlySet<string>[]): boolean {
  for (let at = line.indexOf(name); at >= 0; at = line.indexOf(name, at + 1)) {
    const end = at + name.length
    if (
      (at === 0 || WORD_BREAKS.has(line[at - 1] ?? '')) &&
      (end === line.length || WORD_BREAKS.has(line[end] ?? '')) &&
      owners[at]?.has(name) === true
    )
      return true
  }
  return false
}

/**
 * Run a command whose head word is an alias, null when it is not. Mirrors
 * Python's _run_alias.
 *
 * bash rewrites the head word of a simple command before any other
 * expansion, textually, and reads the result as a fresh line: an alias
 * holding a pipe is a pipe. Only an unquoted plain word qualifies, and
 * `aliasValue` applies the rest of bash's rules (expand_aliases, the
 * same-line mark, the guards on inserted text). The rewritten line
 * runs through the same executor with the same call stack, so `$1`
 * inside a function still means the function's argument. A line run as a
 * program (`exec`, `env`, `find -exec`) is an argv, which no alias
 * rewrites.
 */
async function runAlias(
  recurse: (
    n: TSNodeLike,
    s: EvaluationContext,
    i: ByteSource | null,
    cs: CallStack | null,
    opts?: ExecuteNodeOpts,
  ) => Promise<RedirectResult>,
  registry: MountRegistry,
  node: TSNodeLike,
  nonPrefixParts: readonly TSNodeLike[],
  context: EvaluationContext,
  stdinIn: ByteSource | null,
  callStack: CallStack | null,
  parser: ParseScope | undefined,
  handed: HandOff | undefined,
  sink: JobConsole | undefined,
): Promise<RedirectResult | null> {
  const session = context.session
  const headNode = nonPrefixParts[0]
  if (
    parser !== undefined &&
    (Object.keys(session.aliasView ?? session.aliases).length > 0 || session.aliasMarks.size > 0) &&
    !isProgramInvocation(session) &&
    headNode?.type === NT.COMMAND_NAME &&
    ALIAS_WORD_TYPES.has(headNode.namedChildren[0]?.type ?? '')
  ) {
    const head = getText(headNode)
    const rewrite = aliasCommandText(session, node, headNode, aliasMark(session, readRow(node)))
    if (rewrite !== null) {
      const [line, owners] = rewrite
      const names = new Set(owners.flatMap((names) => [...names]))
      const previous = session.aliasExpansion
      const scope = parser.fork()
      try {
        const aliases = new Set([...expandingAliases(session), ...names])
        const ast = scope.parse(
          line,
          parserAliases(line, aliases, owners),
          session.shopts.extglob ?? false,
        )
        const io = syntaxRefusal(
          ast,
          syntaxHead(session),
          session.lineNumber,
          utf8Locale(visibleEnv(session)),
        )
        if (io !== null) {
          const bad = io.stderr instanceof Uint8Array ? io.stderr : new Uint8Array()
          return [
            null,
            io,
            new ExecutionNode({ command: head, exitCode: io.exitCode, stderr: bad }),
          ]
        }
        const mapped = [...owners, new Set<string>()]
        session.aliasExpansion = {
          root: ast.id,
          owners:
            ast.offsets === undefined
              ? mapped
              : Array.from(ast.offsets, (i) => {
                  const owner = mapped[i]
                  if (owner === undefined) throw new Error('alias source offset is out of bounds')
                  return owner
                }),
          names,
        }
        // The rewritten line is read from this node, so it runs as a line
        // of its own under the word that named it: each invocation of one
        // alias is a place of its own on the line (`c && c` asks twice, as
        // its spelled-out form does), and what its gates claim is the
        // line's again at its end. Run on the line's own hand-off, both
        // reads stood at the same offsets of the same text and the second
        // ran on the first's nod.
        const expansion = handed === undefined ? null : evaluatedFrom(node, handed)
        try {
          return await setRedirectPaths(
            ast,
            [],
            () =>
              recurse(ast, context, stdinIn, callStack ?? new CallStack(), {
                ...(expansion === null ? {} : { handed: expansion }),
                ...(sink === undefined ? {} : { sink }),
              }),
            null,
            redirectSyntaxFor(node),
          )
        } finally {
          session.aliasExpansion = previous
          if (expansion !== null) registry.decisions.handUp(session.sessionId, expansion)
        }
      } finally {
        scope.release()
      }
    }
  }
  return null
}

/** Run a program that lives above the mounts. Mirrors Python's _run_namespace_program. */
async function runNamespaceProgram(
  operation: NamespaceProgram,
  namespace: Namespace,
  made: DispatchFn,
  registry: MountRegistry,
  session: SessionState,
  operands: (string | PathSpec)[],
  stdin: ByteSource | null,
  // Runs a whole `ln` where its links land, null to keep it here.
  linksElsewhere:
    | ((plans: LinkPlan[], flags: LnFlags) => Promise<RedirectResult | null>)
    | null = null,
): Promise<RedirectResult> {
  switch (operation) {
    case NamespaceProgram.LN:
      return handleLn(namespace, made, session, operands, linksElsewhere)
    case NamespaceProgram.READLINK:
      return handleReadlink(namespace, made, session, operands, stdin)

    // Extended attributes: the dispatcher's node table and the backend's own
    // facts; they read -h themselves.
    case NamespaceProgram.GETFATTR:
      return handleGetfattr(namespace, made, session, operands)
    case NamespaceProgram.SETFATTR:
      return handleSetfattr(made, session, operands, stdin)

    // Metadata commands (namespace-routed: resolve-then-setattr with
    // overlay fallback; they run their own link follow).
    case NamespaceProgram.CHMOD:
      return handleChmod(namespace, made, session, operands)
    case NamespaceProgram.CHOWN:
      return handleChown(namespace, made, session, operands)
    case NamespaceProgram.CHGRP:
      return handleChgrp(namespace, made, session, operands)
    case NamespaceProgram.TOUCH:
      return handleTouch(namespace, made, session, operands)

    // Capacity (registry-routed: enumerates mounts, reports per-mount capacity;
    // never fabricates numbers).
    case NamespaceProgram.DF:
      return handleDf(registry, session, made, operands)
    case NamespaceProgram.MOUNT:
      return handleMount(registry, session, operands)
  }
}

/** Act on the link operands `rm`, `unlink` and `mv` name: the operands left, the refused links' lines, and the answer when no operand is left for the command. Mirrors Python's _strip_links. */
async function stripLinks(
  name: string,
  argv: Argv,
  given: (string | PathSpec)[],
  dispatch: DispatchFn,
  namespace: Namespace,
  session: SessionState,
): Promise<[(string | PathSpec)[], string[], RedirectResult | null]> {
  let operands = given
  let linkErrors: string[] = []
  try {
    // Both remove the link entry itself, which no backend can see;
    // unlink(1) is rm(1) restricted to one non-directory. Gated on the
    // line being one the command layer accepts, because this removal
    // happens before that layer parses and it cannot be taken back
    // (GNU refuses `rm --bogus dlink` and `unlink dlink other` with
    // the link still there).
    if (
      (name === 'rm' || name === 'unlink') &&
      acceptsLine(name, argv.args, operands, session.cwd)
    ) {
      const [rest, handled, stripErrors] = await stripLinkOperands(
        name,
        dispatch,
        namespace.sessionLinks(session),
        operands,
        argv.args,
        session.cwd,
      )
      operands = rest
      linkErrors = stripErrors
      if (handled > 0 && !rest.some((a) => a instanceof PathSpec)) {
        if (linkErrors.length === 0) {
          return [
            operands,
            linkErrors,
            [null, new IOResult(), new ExecutionNode({ command: name, exitCode: 0 })],
          ]
        }
        const err = encodeText(linkErrors.join(''))
        return [
          operands,
          linkErrors,
          [
            null,
            new IOResult({ exitCode: 1, stderr: err }),
            new ExecutionNode({ command: name, exitCode: 1, stderr: err }),
          ],
        ]
      }
    } else if (name === 'mv') {
      const [prepared, early] = await prepareMv(
        namespace.sessionLinks(session),
        dispatch,
        operands,
        argv.args,
        session.cwd,
      )
      operands = prepared
      if (early !== null) return [operands, linkErrors, early]
    }
  } catch (err) {
    if (err instanceof CycleError) {
      const errBytes = encodeText(`${name}: ${err.path}: Too many levels of symbolic links\n`)
      return [
        operands,
        linkErrors,
        [
          null,
          new IOResult({ exitCode: 1, stderr: errBytes }),
          new ExecutionNode({ command: name, exitCode: 1, stderr: errBytes }),
        ],
      ]
    }
    throw err
  }
  return [operands, linkErrors, null]
}

/**
 * Drop the node meta of what `rm` removed. Mirrors Python's _purge_removed.
 *
 * A removed path takes its node meta (overlay attrs) with it; a
 * removed dir purges everything underneath. Glob operands reach
 * here unexpanded (backend wrappers expand them), so the node
 * table matches the pattern itself. A name the session cannot see
 * was never removed: rm met it as absent (-f silenced that), so its
 * node stays.
 */
async function purgeRemoved(
  namespace: Namespace,
  operands: readonly (string | PathSpec)[],
  unseen: { kept: Map<string, Set<string>>; hidden: Set<string> },
): Promise<void> {
  for (const item of operands) {
    if (!(item instanceof PathSpec)) continue
    // The walk refused it, so rm removed nothing there (-f only
    // silenced the refusal), and the empty name's `virtual` is the
    // working directory: purging under it dropped every link the
    // directory held.
    if (item.walkError !== null) continue
    // A trailing slash asked for the directory, and rm refused (or -f
    // silenced the refusal). Nothing was removed, so nothing may be
    // purged: dropping the node here deleted the very link the slash
    // protects (GNU keeps it through `rm -rf dlink/`).
    if (item.rawPath.endsWith('/')) continue
    if (item.pattern !== null) {
      // A quoted metacharacter is a literal here too, so the node
      // table is matched with the same pattern the backend resolved
      // with.
      const pattern = globPattern(item.virtual)
      await namespace.unlinkGlob(pattern, unseen.kept.get(pattern))
    } else if (!unseen.hidden.has(item.virtual)) {
      await namespace.unlink(item.virtual)
      await namespace.purgeUnder(item.virtual)
    }
  }
}

export async function executeCommand(
  deps: ExecuteNodeDeps,
  recurse: (
    n: TSNodeLike,
    s: EvaluationContext,
    i: ByteSource | null,
    cs: CallStack | null,
    opts?: ExecuteNodeOpts,
  ) => Promise<RedirectResult>,
  node: TSNodeLike,
  context: EvaluationContext,
  stdinIn: ByteSource | null,
  callStack: CallStack | null,
  // Filled with the words the command expanded to, so the caller knows what
  // the head ran as.
  expanded?: ExpandedWords,
): Promise<RedirectResult> {
  const session = context.session
  const { registry, executeFn, parser, handed, sink } = deps
  const name = getCommandName(node)
  const [assignmentNodes, nonPrefixParts] = splitEnvPrefix(getParts(node))

  const aliased = await runAlias(
    recurse,
    registry,
    node,
    nonPrefixParts,
    context,
    stdinIn,
    callStack,
    parser,
    handed,
    sink,
  )
  if (aliased !== null) return aliased

  const prefixAssignments: [string, string][] = []
  // A readonly name before a command is refused before its value expands,
  // on the shell's own stderr, and the command runs without it; with no
  // command it is a plain assignment, refused once its value expands
  // (below), and the line is discarded.
  let refused = ''
  for (const p of assignmentNodes) {
    const atext = getText(p)
    const eq = atext.indexOf('=')
    if (eq < 0) continue
    const key = atext.slice(0, eq)
    if (name !== '' && envIsReadonly(session, key, true)) {
      refused += `${shellVoice()}${key}: readonly variable\n`
      continue
    }
    const rawVal = atext.slice(eq + 1)
    const valNodes = p.namedChildren.filter((c) => c.type !== NT.VARIABLE_NAME)
    const firstVal = valNodes[0]
    const v =
      firstVal !== undefined
        ? await ownWords(node, expandAssignment(firstVal, context, executeFn, callStack))
        : rawVal
    prefixAssignments.push([key, v])
  }

  for (const [given] of prefixAssignments) {
    // Each check is of the name the write lands on, a reference's target
    // (`r=new cmd` over `declare -n r=T` writes T).
    const k = deref(session, given)
    // The hidden check runs first, as in setVar: calling a hidden name
    // "readonly" would leak that it exists. Both branches below write
    // through `seedVar`, past the writer's checks (an `export` inside a
    // function keeps its prefix past the call), so this loop is the only
    // place a narrowed session is kept from clobbering the host's value.
    try {
      ensureVarVisible(session, k)
    } catch (err) {
      if (!(err instanceof PolicyDenied)) throw err
      return writeRefused(err, name !== '' ? name : k)
    }
    if (session.readonlyVars.has(k)) {
      throw new DiscardSignal(encodeText(`${shellVoice()}${given}: readonly variable\n`))
    }
  }

  // The saved records of arrays declared and never assigned, which a record
  // put back as a table entry no longer says.
  const unassigned = new Map<string, ShellVar>()
  const restore = (saved: ReadonlyMap<string, ShellVar | null>): void => {
    for (const [k, prev] of saved) {
      if (prev === null) session.vars.delete(k)
      else {
        session.vars.set(k, prev)
        if (unassigned.get(k) === prev) session.vars.shell.unassigned(k)
      }
    }
    session.prefixSaves = session.prefixSaves.filter((s) => s !== saved)
  }

  if (prefixAssignments.length > 0 && name === '') {
    for (const [k, v] of prefixAssignments) seedVar(session, k, v)
    const cmdLabel = prefixAssignments.map(([k, v]) => `${k}=${v}`).join(' ')
    const landed: [null, IOResult, ExecutionNode] = [
      null,
      new IOResult(),
      new ExecutionNode({ command: cmdLabel, exitCode: 0 }),
    ]
    // Redirects among the assignments (`x=1 > f y=2`) still open their
    // files, and one that fails fails the line; the assignments stand
    // either way.
    const runner = redirectRunnerFor(node)
    if (runner === null) return landed
    return runner(() => Promise.resolve(landed), undefined, '', [])
  }

  const savedEnvOverrides = new Map<string, ShellVar | null>()
  // A function's prefix is its temporary environment, a scope the shell
  // keeps under the function's locals: `unset` inside reveals the caller's
  // value and `export` keeps the name.
  let temp = null as number | null
  // Seeded once the command's words are expanded, since bash expands them
  // with the values from before the assignment: `x=new echo $x` prints the
  // old x and `IFS=, cmd $v` splits on the old IFS.
  const seedPrefix = (command: string): void => {
    const shell = session.vars.shell
    if (session.functions[command] !== undefined) temp = shell.openTemp()
    // A function's prefix scope keeps the records it saves, and the shell
    // counts them against max_env itself.
    if (temp === null) session.prefixSaves.push(savedEnvOverrides)
    for (const [given, v] of prefixAssignments) {
      // A reference's temporary is its target's (`N=5 cmd` over
      // `declare -n N=T` sets T).
      const k = deref(session, given)
      // A first write's old record stays held; a repeat drops the earlier value.
      const old = savedEnvOverrides.has(k) ? session.vars.get(k) : undefined
      checkEnv(session, old === undefined ? 0 : entryBytes(k, old.value), entryBytes(k, v))
      if (!savedEnvOverrides.has(k)) {
        const held = session.vars.get(k) ?? null
        savedEnvOverrides.set(k, held)
        if (held !== null && shell.isUnassigned(k)) unassigned.set(k, held)
      }
      if (temp !== null) shell.saveTemp(temp, k)
      // Exported for the duration, which is the whole point of the form:
      // `TOKEN=x printenv TOKEN` prints `x` because bash puts a prefix
      // assignment in the *command's environment*, not merely in the
      // shell. Seeding it plain left it invisible to every reader of
      // `envSnapshot` (the command's own env, an installed CLI, a guest
      // runtime) once that view narrowed to the exported set. The temporary
      // carries that mark alone, as bash's does: `declare -i n; n=1+2 cmd`
      // hands cmd `1+2` and `declare -p n` there prints `declare -x`. The
      // saved record is put back below, so neither outlives the command.
      session.vars.set(k, makeVar(v, new Set([VarAttr.Export])))
    }
  }

  if (refused !== '' && sink !== undefined) {
    await sink.emit(Channel.STDERR, encodeText(refused))
    refused = ''
  }
  let settling: OutputState | null = null
  try {
    const [stdout, io, execNode] = await runCommandBody(
      deps,
      recurse,
      node,
      nonPrefixParts,
      context,
      stdinIn,
      callStack,
      seedPrefix,
      expanded,
      new Set(prefixAssignments.map(([k]) => k)),
      new Map(prefixAssignments.map(([given, v]) => [deref(session, given), v])).get('PATH') ??
        null,
    )
    if (refused !== '') io.stderr = concat([encodeText(refused), await materialize(io.stderr)])
    // A run that starts as its output is read still runs under the prefix,
    // so the lines it shells out see it: the prefix ends as that output
    // settles.
    if (prefixAssignments.length > 0 && io.output?.settled === false) settling = io.output
    return [stdout, io, execNode]
  } catch (err) {
    if (!(err instanceof TooManyMatches)) throw err
    // The command a glob was given to does not run, as exec(2) refuses an
    // argument list too long; the line goes on.
    const stderr = argumentListTooLong(name, err.reason)
    return [
      null,
      new IOResult({ exitCode: CANNOT_EXECUTE_STATUS, stderr }),
      new ExecutionNode({ command: name, exitCode: CANNOT_EXECUTE_STATUS, stderr }),
    ]
  } finally {
    let saved: ReadonlyMap<string, ShellVar | null> = savedEnvOverrides
    if (temp !== null) {
      // The scope closes now and puts back what it saved, which a name
      // `export` let outlive the call no longer is; a run still settling
      // keeps the prefix until it settles.
      const names = [...savedEnvOverrides.keys()]
      const running = new Map(names.map((k) => [k, session.vars.get(k) ?? null]))
      session.vars.shell.closeTemp(temp)
      saved = new Map(names.map((k) => [k, session.vars.get(k) ?? null]))
      if (settling !== null) restore(running)
    }
    if (settling !== null) {
      const later = saved
      settling.callbacks.push(() => {
        restore(later)
      })
    } else if (temp === null) {
      restore(saved)
    }
  }
}

/**
 * The node entries a glob `rm` never removed: those whose name the pattern
 * matched is one the session cannot see, which the backend's expansion met as
 * absent. Empty for a session that hides nothing. Mirrors Python's _unmet.
 */
function unmet(namespace: Namespace, session: SessionState, pattern: string): Set<string> {
  const links = namespace.sessionLinks(session)
  if (!links.hidesUnder('/')) return new Set()
  const depth = stripSlash(pattern).split('/').length
  const kept = new Set<string>()
  for (const path of namespace.nodes.keys()) {
    if (!globPrefixMatch(path, pattern)) continue
    if (!links.visible(`/${stripSlash(path).split('/').slice(0, depth).join('/')}`)) kept.add(path)
  }
  return kept
}

/**
 * What `rm` meets as absent, read before it runs: per glob operand the node
 * entries it never removes (`unmet`), and the literal operands the session
 * cannot see. Read afterwards, a link hidden only because its walk passed
 * through a directory the line removed reads as a visible dangling link, and
 * its node would go. Mirrors Python's _rm_unseen.
 */
function rmUnseen(
  namespace: Namespace,
  session: SessionState,
  operands: readonly (string | PathSpec)[],
): { kept: Map<string, Set<string>>; hidden: Set<string> } {
  const links = namespace.sessionLinks(session)
  const kept = new Map<string, Set<string>>()
  const hidden = new Set<string>()
  for (const item of operands) {
    if (!(item instanceof PathSpec)) continue
    if (item.pattern !== null) {
      const pattern = globPattern(item.virtual)
      kept.set(pattern, unmet(namespace, session, pattern))
    } else if (!links.visible(item.virtual)) {
      hidden.add(item.virtual)
    }
  }
  return { kept, hidden }
}

/** A prefix assignment to a hidden name: bash's line, exit 1. */
function writeRefused(err: PolicyDenied, command: string): RedirectResult {
  const stderr = encodeText(`${shellVoice()}${err.message}\n`)
  return [
    null,
    new IOResult({ exitCode: 1, stderr }),
    new ExecutionNode({ command, exitCode: 1, stderr }),
  ]
}

async function runCommandBody(
  deps: ExecuteNodeDeps,
  recurse: (
    n: TSNodeLike,
    s: EvaluationContext,
    i: ByteSource | null,
    cs: CallStack | null,
  ) => Promise<RedirectResult>,
  node: TSNodeLike,
  parts: TSNodeLike[],
  context: EvaluationContext,
  stdinIn: ByteSource | null,
  callStack: CallStack | null,
  seedPrefix?: (command: string) => void,
  expanded?: ExpandedWords,
  assigned: ReadonlySet<string> = new Set(),
  prefixPath: string | null = null,
): Promise<RedirectResult> {
  const session = context.session
  const stdin = stdinIn
  const { registry, namespace, sink } = deps
  // A background job's kill channel rides the session; fold it in so
  // builtins (sleep) and the mount layer observe the kill.
  const signal = mergeSignals(deps.signal, context.frame.abortSignal)
  // The command's place on the line, as the pass computed it, and the
  // entry point its nested evaluations re-enter through: a word that runs a
  // line (eval, source, xargs) is bound to this node, and a substitution
  // names its own node when it calls, so every nested line stands under
  // the node its text came from.
  const claimant = claimantFor(node, deps.handed)
  const executeFn: ExecuteFn = (cmd, opts) => deps.executeFn(cmd, { node, ...opts })
  const argvDeps: ExecuteNodeDeps = { ...deps, executeFn }
  if (signal !== undefined) argvDeps.signal = signal

  const search: PathSearch = (name, routing) =>
    onPath(name, session, registry, statBy(deps.dispatch), namespace.sessionLinks(session), {
      routing,
      prefixPath,
    })
  const argv = await ownWords(
    node,
    expandArgv(
      parts,
      context,
      executeFn,
      callStack,
      registry,
      namespace.sessionLinks(session),
      search,
    ),
  )
  const words = [argv.name, ...argv.args]
  if (expanded !== undefined) expanded.words = words
  const { stageJobs } = context.frame
  if (stageJobs !== null && dropsJobs(node, session, words))
    stageJobs.parent = context.frame.stageJobs = null
  if (context.frame.diagnostics.length > 0) await speak(context)

  // Capture xtrace before the body runs so `set -x` itself is not
  // traced (bash enables tracing only for the following commands). A body
  // that writes as it runs is traced before it starts.
  let xtrace = session.shellOptions.xtrace === true && argv.name !== ''
  if (xtrace && sink !== undefined) {
    await sink.emit(Channel.STDERR, traceCommand([argv.name, ...argv.args]))
    xtrace = false
  }
  const piped = sink?.pipeFor(Channel.STDOUT) ?? null
  if (piped !== null && forks(node, session, words)) await piped.readersFirst(signal)
  const [ranStdout, io, execNode] = await runArgv(
    argvDeps,
    recurse,
    argv,
    context,
    stdin,
    callStack,
    readRow(node),
    redirectPathsFor(node),
    claimant,
    redirectRunnerFor(node),
    seedPrefix,
    assigned,
    prefixPath,
  )
  bindLastWord(session, argv.name !== '' ? [argv.name, ...argv.args] : [])
  let stdout = ranStdout
  if (io.producer === null && argv.name !== '') {
    // Builtins and other non-mount routes return no rider; stamp the
    // expanded name here so postExecute policies keyed on a command
    // (echo, printf, ...) still see it.
    io.producer = { command: argv.name, prefixes: [], declared: null }
  }
  if (!io.outputFinalized) {
    io.outputFinalized = true
    if (
      session.terminalOutput &&
      (session.execStdout === null || session.execStdout === '&1') &&
      io.producer !== null
    ) {
      const bound = resolveProducer(
        io.producer,
        (prefix) => registry.limitMount(prefix),
        registry.commandLimits,
        session.commandLimits,
      )
      stdout = guardIO(stdout, io, bound, io.producer.command)
      execNode.exitCode = io.exitCode
    }
  }
  if (xtrace) {
    const existing = await materialize(io.stderr)
    io.stderr = concat([traceCommand([argv.name, ...argv.args]), existing])
  }
  return [stdout, io, execNode]
}

async function runArgv(
  deps: ExecuteNodeDeps,
  recurse: (
    n: TSNodeLike,
    s: EvaluationContext,
    i: ByteSource | null,
    cs: CallStack | null,
  ) => Promise<RedirectResult>,
  argv: Argv,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  // The row the shell began reading the command on within its parse
  // (`readRow`), which only `alias`, `unalias` and `shopt` read: the
  // commands of one read keep the aliases it began with.
  row = 0,
  // The agent the line is attributed to, which an approval request names.
  // The statement's expanded redirect targets, judged with the line
  // because their I/O runs on the shell's own fds outside the admitted
  // command's gate window.
  redirects: readonly PathSpec[] = [],
  // The line's hand-off, which its gate claims on and runs on.
  claimant: Claimant | null = null,
  // Applies ordered redirects after command word expansion.
  runner: RedirectRunner | null = null,
  seedPrefix?: (name: string) => void,
  assigned: ReadonlySet<string> = new Set(),
  // The PATH the command's prefix sets (`PATH=/opt/bin tool`), which its
  // program is looked up on; null when it sets none.
  prefixPath: string | null = null,
): Promise<RedirectResult> {
  const session = context.session
  if (argv.found !== null && argv.found !== OffPath.MISSING) {
    // bash execs the file its search found, so the command goes on as that
    // file's path typed would: its gate judges a file run, not a tool, and
    // the loader or the machine holding it reads it, as $0 names it.
    argv = new Argv(argv.found.path, argv.args, argv.operands, [argv.found.path], argv.found)
  }
  const name = argv.name
  const { dispatch, registry, namespace, executeFn, signal, sink } = deps

  // A glob whose directory holds a child mount cannot be pushed down to
  // one backend: the mount root is a child of that directory but its keys
  // live in another VFS, so the backend reports "no such file" for a
  // name its own listing shows. Expanding such a word here lets the
  // matches route per mount. It has to happen before the admission
  // policies below, not just before the follow policy: a word left
  // unexpanded reaches preCommand as the literal pattern, and
  // MountRootPolicy cannot recognize a mount root inside one, so
  // `tar -cf out.tar /base/*` would archive a whole backend the same
  // operand typed by hand is refused for.
  const refusedExternal = runtimeRefused(name, session, registry, context.frame.routing)
  const boundary =
    refusedExternal || deniesByCommand(name, session, registry)
      ? [...argv.operands]
      : await expandBoundaryGlobs(
          argv.operands,
          registry,
          namespace.sessionLinks(session),
          sessionAccess(session),
        )
  const expandedWords = boundary.map(wordText)
  // Compared as words, not as a count: a glob that matches exactly one
  // name (`du /base/i*` where only the mount root matches) is still an
  // expansion, and dropping it routes the pattern to a backend that
  // cannot serve the child mount's keys.
  const typedWords = argv.operands.map(wordText)
  if (
    expandedWords.length !== typedWords.length ||
    expandedWords.some((w, i) => w !== typedWords[i])
  ) {
    argv = new Argv(argv.name, expandedWords, boundary, argv.prefix, argv.found, argv.searchGrammar)
  }
  // Ahead of every admission of the command: the gate walks a mount's tree
  // under the managed values its run reads. A first fetch changes how the
  // words read (an env-filled required option lets the walk reach the leaf,
  // whose files are paths), so they are classified again. The words are
  // expanded already: only one the first reading left a pattern still holds
  // a live glob character.
  if (name !== '' && (await fillTreeEnv(name, argv.args, session, registry, assigned))) {
    const literal = argv.operands.map(
      (word) => !(word instanceof PathSpec && word.pattern !== null && word.pattern !== ''),
    )
    const words = await classifiedWords(name, argv.args, session, registry, literal, namespace)
    argv = new Argv(argv.name, argv.args, words.slice(1), argv.prefix, argv.found)
  }

  let admitted: Admitted | null = null
  // What the last admission was asked about: the redirect layer admits
  // each target before it opens it, and then the run admits the whole
  // statement, so the policies are asked again only for a target they
  // have not seen.
  let asked: string | null = null
  const guard = async (
    paths: readonly PathSpec[],
    given: ByteSource | null,
    opening: Redirect | null = null,
  ): Promise<RedirectResult | null> => {
    const key = [String(given === null), ...paths.map((p) => p.virtual)].join('\0')
    if (admitted !== null && asked === key) return null
    if (opening !== null && runsFunction(name, context.session, registry)) {
      // A function is no tool, so no tree root judges its call; its
      // redirects open whatever its body does, and each is judged as it
      // opens, as a redirect no command owns: the opener passes every
      // target so far, and only the last is new.
      const opened = await admitRedirect(
        paths.slice(-1),
        context.session,
        registry,
        namespace,
        opening.targetNode as TSNodeLike | null,
      )
      if (opened !== null) return refused([name, ...argv.args].join(' '), opened)
    }
    if (name !== '') {
      asked = key
      const verdict = await admit(
        name,
        [...argv.args],
        [...argv.operands],
        context.session,
        registry,
        namespace,
        given,
        paths,
        signal,
        claimant,
        false,
        new Set(),
        false,
        context.frame.takeDryGate([name, ...argv.args], claimant),
        argv.searchGrammar?.spec,
      )
      if (!(verdict instanceof Admitted)) return refused([name, ...argv.args].join(' '), verdict)
      admitted = verdict
    }
    return null
  }
  const runRedirected = async (
    given: ByteSource | null,
    output: JobConsole | undefined,
    paths: readonly PathSpec[],
  ): Promise<RedirectResult> => {
    seedPrefix?.(name)
    const decision = await guard(paths, given)
    if (decision !== null) return decision
    // The admitted command's gate is bound for its run and handed back
    // after, so its own I/O can ask about the entries the gate did not see
    // and a nested line binds its own (see `Admitted`). The workspace's
    // policies bind in the same window, whether or not a gate judged the
    // line, so the command tier's policy guard can fire preVfs for the
    // backend I/O a handler performs.
    let forwarded: Uint8Array[] | undefined
    const run = async (nested: ExecuteFn = executeFn) => {
      const routedDeps = {
        ...deps,
        executeFn: nested,
        dispatch: guardDispatch(dispatch, mergeSignals(signal, context.frame.abortSignal)),
      }
      if (output === undefined) delete routedDeps.sink
      else routedDeps.sink = output
      let releaseInstall: (() => void) | undefined
      try {
        const command = await bindCommand(argv, routedDeps, context, given, (install) => {
          releaseInstall = install.activity.acquire()
        })
        const crossed = pipeCrossing(
          name,
          argv,
          command.target.kind === 'wrapper' ? machine : targetMachine(command.target),
          context.frame.pipeWriterOf(given),
          registry,
          routedByPolicy() ||
            (unplaced !== undefined &&
              configPins([name, ...argv.args], session, registry, unplaced)),
        )
        if (crossed !== null) return crossed
        // find sends -exec diagnostics to the live sink in order.
        // Keep them for the policies without replaying them on io.
        if (watched && output !== undefined && name === 'find' && command.target.kind === 'mount') {
          const chunks: Uint8Array[] = []
          forwarded = chunks
          let held = 0
          routedDeps.sink = new Relay(
            (chunk) => output.emit(Channel.STDOUT, chunk),
            (chunk) => {
              held += chunk.byteLength
              checkMemory(held)
              chunks.push(chunk)
              return output.emit(Channel.STDERR, chunk)
            },
            outsideOf(session, output),
          )
        }
        return await runResolved(
          routedDeps,
          recurse,
          command,
          context,
          given,
          callStack,
          row,
          admitted,
        )
      } finally {
        releaseInstall?.()
      }
    }
    // A preCommand route places this command, and what it runs, over the
    // line's placement for its run alone: the lines it runs (`eval`) keep
    // the command's placement, not the line's.
    const route = async (): Promise<RedirectResult> => {
      const line = context.frame.routing
      let nested = executeFn
      const place = (answer: Route | null): void => {
        const here = searched !== null && unplaced !== undefined ? unplaced : context.frame.routing
        if (answer === null || here === undefined) return
        let routing: RouteDecision<Runtime>
        try {
          routing = routed(registry.runtimeEntries, here.bindings, answer.machine, here.machine)
        } catch (caught) {
          throw new RouteError(caught instanceof Error ? caught.message : String(caught), {
            cause: caught,
          })
        }
        context.frame.routing = routing
        nested = (cmd, opts) => executeFn(cmd, { ...opts, routingDecision: routing })
      }
      try {
        place(admitted?.route ?? null)
        // A wrapper a machine takes by name starts its program there, where
        // Mirage never runs it, so the program is judged here, and where a
        // policy places it the wrapper goes with it. One process runs them
        // all, so every route answering for them has to agree.
        const gate = admitted
        const placedLine = context.frame.routing
        if (
          gate !== null &&
          PROGRAM_WRAPPERS.has(name) &&
          placedLine !== undefined &&
          Object.hasOwn(placedLine.bindings, name)
        ) {
          const verdict = await wrappedVerdict(
            [name, ...argv.args].map((w) => ({ raw: w, text: w })),
            session,
            registry,
            namespace,
            given,
            signal,
            claimant,
          )
          if (!Array.isArray(verdict)) return refused([name, ...argv.args].join(' '), verdict)
          const answer = agreed(gate.route === null ? verdict : [gate.route, ...verdict])
          if (answer?.kind === 'deny') {
            const [stderr, exitCode] = renderDeny(name, answer)
            return refused([name, ...argv.args].join(' '), {
              stderr,
              exitCode,
              decision: decisionOf(answer),
            })
          }
          place(answer)
        }
        return await run(nested)
      } finally {
        if (line !== undefined) context.frame.routing = line
      }
    }
    // A post method reads what the command did: its file records, gathered
    // as it runs and as its output drains, and its result node, settled
    // once the output has drained.
    const gated = admitted
    const policies = registry.policies
    const sessionId = context.session.sessionId
    const judging = gated !== null && (await policies.wantsFor('postCommand', sessionId))
    const watched = judging || (await policies.wantsFor('postExecute', sessionId))
    let mine: OpRecord[] = []
    // The command's own layer of the caller: once admitted, its gate, and
    // no declared limit until its mount binds its own, so a command a
    // registered one runs keeps none of that one's.
    const outer = currentCaller()
    const result = await bindCaller(
      {
        ...outer,
        gate: gated ?? outer.gate,
        command: argv.name,
        invocation: gated?.ctx ?? null,
        declared: null,
        outputFile:
          output instanceof Recorder ? outputTarget(divertedFile(context.session, output)) : null,
      },
      () =>
        commandRecords((records) => {
          mine = records
          return route()
        }, true),
    )
    if (!watched) return result
    const [stdout, io, node] = result
    const early = io.stderr ?? new Uint8Array()
    const saved = node.stderr
    // postCommand judges the command once its result is final: a streamed
    // output settles its exit code and the stderr it adds as it drains
    // (unless the command saved that itself, as an external one does), so the
    // method is asked when the stream ends or its reader stops, and at once
    // for output already whole. A refusal leaves what was sent as sent: exit
    // 126, the refusal line on stderr, the decision record.
    const settle = async (): Promise<void> => {
      // A function hands back its last command's node, which keeps the
      // records that command made.
      node.exitCode = io.exitCode
      for (const item of mine) node.records.push(item)
      const late = io.stderr ?? new Uint8Array()
      const said = io.stderrPieces ?? []
      if (
        node.stderr === saved &&
        early instanceof Uint8Array &&
        late instanceof Uint8Array &&
        (late.byteLength > early.byteLength || said.length > 0) &&
        early.every((byte, i) => late[i] === byte)
      )
        node.stderr = concat([node.stderr, late.subarray(early.byteLength), ...said])
      if (forwarded?.length) node.stderr = concat([...forwarded, node.stderr])
      if (!judging) return
      const ctx = gated.ctx
      const stderr = await materialize(io.stderr)
      io.stderr = stderr
      const action = await postCommandGate(
        policies,
        {
          ...ctx,
          exitCode: io.exitCode,
          stderr: new TextDecoder().decode(
            forwarded?.length ? node.stderr : concat([stderr, ...said]),
          ),
          records: mine.map((r) => r.toDict()),
        },
        claimant,
        signal,
      )
      if (action === null) return
      const [err, code] = renderDeny(ctx.command, action)
      io.addStderr(err)
      io.exitCode = code
      node.exitCode = code
      node.stderr = concat([node.stderr, err])
      io.decision = decisionOf(action)
      if (io.decision !== null) noteDecision(io.decision)
    }
    if (stdout === null || stdout instanceof Uint8Array) {
      await settle()
      return result
    }
    const pulled = stdout[Symbol.asyncIterator]()
    const drained = async function* (): AsyncIterable<Uint8Array> {
      let done = false
      try {
        for (;;) {
          // Each pull runs the command's lazy reads; they are its own,
          // whoever is reading.
          const next = await commandRecords(async (more) => {
            try {
              return await pulled.next()
            } finally {
              for (const item of more) mine.push(item)
            }
          }, true)
          if (next.done === true) {
            done = true
            return
          }
          yield next.value
        }
      } finally {
        if (!done) await pulled.return?.()
        await settle()
      }
    }
    return [withFlagsOf(stdout, drained()), io, node]
  }
  const run = (): Promise<RedirectResult> =>
    runner !== null
      ? runner(runRedirected, guard, name, argv.args)
      : runRedirected(stdin, sink, redirects)
  // A name the command's redirects make lands on the machine its program
  // runs on (`python gen.py > /tmp/out`), or the machine a program named by
  // its path runs on because the file is that machine's
  // (`/tmp/tool > /tmp/out`), which matters only over several machines, so
  // only then is it asked before the redirects open, once the command is
  // admitted: a refused one never reaches a machine. A command of Mirage's
  // own that a machine runs whole (`cat > /tmp/out`) is no program of that
  // machine: what it writes goes where Mirage's own writes go. Search order,
  // the holder of a program file and the machine a command prefers each ask
  // the machines, so the command is admitted once, before any of them.
  const unplaced = context.frame.routing
  // The machine the command's program runs on, placed below before the
  // redirects open; the pipe check reads it for a wrapper.
  let machine: MachineName | null = null
  const searched = searchedProgram(
    name,
    argv.args,
    session,
    registry,
    unplaced,
    namespace.sessionLinks(session),
  )
  const placedFirst = (runner !== null || redirects.length > 0) && severalMachines(registry)
  const byPath = name.includes('/') && placedFirst
  const handed =
    placedFirst &&
    !name.includes('/') &&
    !inputRedirected(runner) &&
    mayRunOnMachine(name, argv, session, registry, unplaced)
  if (
    searched !== null ||
    byPath ||
    handed ||
    asksMachines(
      session,
      registry,
      unplaced,
      context.frame.stdinWriter,
      context.frame.folderHolders,
    )
  ) {
    const denied = await guard([], stdin)
    if (denied !== null) return denied
  }
  const routedByPolicy = (): boolean => (admitted?.route ?? null) !== null
  try {
    const fedBy = context.frame.stdinWriter
    if (searched !== null && unplaced !== undefined && !routedByPolicy()) {
      const writer =
        fedBy !== null && unplaced.machine === undefined
          ? await pipeWriterMachine(
              fedBy,
              session,
              registry,
              unplaced,
              deps.namespace,
              deps.dispatch,
            )
          : null
      context.frame.routing = await searchedRouting(
        searched,
        argv,
        session,
        registry,
        unplaced,
        prefixPath,
        writer,
      )
    }
    machine = runningMachine(name, argv.args, session, registry, context.frame.routing)
    const preferred = await preferredMachine(
      session,
      registry,
      context.frame.routing,
      fedBy,
      deps.namespace,
      deps.dispatch,
      context.frame.folderHolders,
    )
    const outer = currentCaller()
    if (byPath || handed) {
      const [held] =
        preferred === outer.preferredMachine
          ? await heldMachine(argv, deps, context, stdin)
          : await bindCaller({ ...outer, preferredMachine: preferred }, () =>
              heldMachine(argv, deps, context, stdin),
            )
      if (held?.runtime) machine = held.runtime.machine
    }
    // The command and its redirects are one unit: what they write on a staged
    // mount is held until its result settles, then lands together.
    const stage = registry.openStage()
    const placed =
      (machine?.toString() ?? null) === (outer.machine?.toString() ?? null) &&
      preferred === outer.preferredMachine
    if (stage === null) {
      return placed
        ? await run()
        : await bindCaller({ ...outer, machine, preferredMachine: preferred }, run)
    }
    const unit: Caller = { ...outer, machine, preferredMachine: preferred, stage }
    let result: RedirectResult
    try {
      result = await bindCaller(unit, run)
    } catch (err) {
      if (isAborting(err)) stage.drop()
      else await landFailed(registry, stage, unit)
      throw err
    }
    return await landed(registry, stage, unit, result)
  } finally {
    if (unplaced !== undefined) context.frame.routing = unplaced
  }
}

/**
 * The program a command runs that search order places (`isSearched`),
 * through the wrappers Mirage runs (`nice gen`) and by the `/usr/bin` path a
 * lookup prints for it (`binProgram`), which names the program past a
 * function of its name; null for any other command.
 * It is placed before the command's redirects open, since what they make
 * lands on its machine, and once the command is admitted: a refused one
 * never reaches a machine. Mirrors Python's `_searched_program`.
 */
function searchedProgram(
  name: string,
  args: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  routing: RouteDecision<Runtime> | undefined,
  links: NamespaceReader,
): string | null {
  if (name === '' || routing === undefined || routing.machine !== undefined) return null
  const typed = programHead(registry, [name, ...args], session, routing)
  const byPath = typed.includes('/')
  const head = byPath ? (binProgram(typed, session, registry, links, routing) ?? typed) : typed
  return isSearched(head, session, registry, routing, byPath) ? head : null
}

/**
 * A line's placement with a program on the machine search order picks for it
 * (`searchedMachine`), for the command's run alone; the placement as it is
 * where no machine has the program. The program is one `searchedProgram`
 * already found search order places, so a function of its name no longer
 * counts. Mirrors Python's `_searched_routing`.
 */
async function searchedRouting(
  program: string,
  argv: Argv,
  session: SessionState,
  registry: MountRegistry,
  routing: RouteDecision<Runtime>,
  prefixPath: string | null = null,
  writer: string | null = null,
): Promise<RouteDecision<Runtime>> {
  const paths = argv.operands
    .filter((w): w is PathSpec => w instanceof PathSpec)
    .map((w) => unmarkGlobs(w.virtual))
  const found = await searchedMachine(
    program,
    paths,
    session,
    registry,
    routing,
    null,
    prefixPath,
    true,
    writer,
  )
  return found === null ? routing : boundTo(routing, program, found)
}

/**
 * Whether the command's own redirects give it the input it reads (`< f`, a
 * here-document, `<&3`), which decides whether a machine may run it whole
 * (`operandMachine` keeps a command anything is piped into) only once the
 * redirects open. Mirrors Python's `_input_redirected`.
 */
function inputRedirected(runner: RedirectRunner | null): boolean {
  const bound = currentCaller().redirects
  if (runner === null || bound?.[2] !== runner) return false
  return bound[3].some((r) => r.fd === 0 && INPUT_REDIRECTS.has(r.kind))
}

/**
 * Whether a command is one of Mirage's own that a machine may run whole
 * (`heldMachine`): a mount command, or a namespace command a machine
 * answers. Asked from its words alone, before any machine. Mirrors Python's
 * `_may_run_on_machine`.
 */
function mayRunOnMachine(
  name: string,
  argv: Argv,
  session: SessionState,
  registry: MountRegistry,
  routing: RouteDecision<Runtime> | undefined,
): boolean {
  if (routing === undefined) return false
  const consumer = resolveTarget(name, argv.args, session, registry, routing).kind
  return (
    consumer === Consumer.MOUNT || (consumer === Consumer.NAMESPACE && MACHINE_ANSWERED.has(name))
  )
}

/** The redirects that give a command the input it reads on descriptor 0. */
const INPUT_REDIRECTS: ReadonlySet<string> = new Set([
  RedirectKind.STDIN,
  RedirectKind.READWRITE,
  RedirectKind.HEREDOC,
  RedirectKind.HERESTRING,
  RedirectKind.DUP_INPUT,
])

/**
 * The machine a bound command's program runs on: its runtime's, or for a
 * program named by a path no machine holds, its fallback's; null for a
 * command Mirage runs itself. Mirrors Python's `_target_machine`.
 */
function targetMachine(target: ResolvedCommand['target']): MachineName | null {
  const external = target.kind === 'path' ? target.fallback : target
  if (external?.kind !== Consumer.EXTERNAL) return null
  const runtime = external.runtime
  if (runtime === null || runtime.reach === 'workspace') return null
  return runtime.machine
}

/**
 * The refusal of a program that would read, on one machine, the pipe a
 * program on another machine writes, where Mirage picked the machine of
 * either (`gen | sink`, `sink` on another machine alone): bytes go between a machine and
 * a store, never from one machine to another. bash's `<name>: Permission
 * denied` at 126, the reason on the decision record. Null for any other
 * command: one Mirage runs itself, one on its writer's machine, a pipe
 * Mirage writes, a writer not placed (the line names a machine), and a pipe
 * between two programs whose machines the config names (`configPins`),
 * which streams. `pinned` says the config, or a policy's route, names the
 * program's machine. Mirrors Python's `_pipe_crossing`.
 */
function pipeCrossing(
  name: string,
  argv: Argv,
  machine: MachineName | null,
  fedBy: PipeWriter | null,
  registry: MountRegistry,
  pinned: boolean,
): RedirectResult | null {
  if (machine === null || fedBy?.machine == null) return null
  if (pinned && fedBy.pinned) return null
  if (fedBy.machine === machine.name || !machineNames(registry).has(machine.name)) return null
  const deny: Deny = { kind: 'deny', reason: crossingReason(fedBy.machine, machine.name) }
  const [stderr, exitCode] = renderDeny(name, deny)
  return refused([name, ...argv.args].join(' '), { stderr, exitCode, decision: decisionOf(deny) })
}

/**
 * The machine a command's program runs on; null for a command Mirage runs
 * itself. Mirrors Python's `_running_machine`.
 */
function runningMachine(
  name: string,
  args: readonly string[],
  session: SessionState,
  registry: MountRegistry,
  routing: RouteDecision<Runtime> | undefined,
): MachineName | null {
  if (name === '' || routing === undefined) return null
  const runtime = programRuntime(registry, [name, ...args], session, routing)
  if (runtime === null || runtime === undefined || runtime.reach === 'workspace') return null
  return runtime.machine
}

/**
 * `argv` with each glob pattern its matches, as bash hands a program its
 * words: a mount command keeps patterns for its backend, and a program
 * running it elsewhere gets none. Mirrors Python's `_matched`.
 */
async function matched(
  argv: Argv,
  session: SessionState,
  registry: MountRegistry,
  namespace: Namespace,
): Promise<Argv> {
  if (!argv.operands.some((w) => w instanceof PathSpec && w.pattern !== null)) return argv
  const words = await resolveGlobs(
    argv.operands,
    registry,
    false,
    namespace.sessionLinks(session),
    globOptions(session),
  )
  return new Argv(
    argv.name,
    words.map((w) => unmarkGlobs(wordText(w))),
    words,
    argv.prefix,
    argv.found,
  )
}

/**
 * The machine a command runs on whole because its files are that machine's
 * own, with the words it runs with there: a program named by a path the
 * machine holds, or a mount command (or a namespace program the machine
 * answers) whose every path, each glob match included, is the machine's,
 * and the folder it runs from there. Null, with `argv`, for a command Mirage
 * keeps. Mirrors Python's `_held_machine`.
 */
async function heldMachine(
  argv: Argv,
  deps: ExecuteNodeDeps,
  context: EvaluationContext,
  stdin: ByteSource | null,
  selected?: Consumer,
): Promise<[ExternalTarget | null, Argv]> {
  const { name } = argv
  const { session } = context
  const placed = context.frame.routing
  const { registry, namespace, dispatch } = deps
  if (placed === undefined) return [null, argv]
  if (name.includes('/')) {
    const held = await programMachine(
      name,
      session,
      registry,
      namespace.sessionLinks(session),
      dispatch,
      stdin,
      placed.machine ?? null,
      argv.operands
        .filter((w): w is PathSpec => w instanceof PathSpec)
        .map((w) => unmarkGlobs(w.virtual)),
    )
    return [held === null ? null : { kind: Consumer.EXTERNAL, runtime: held }, argv]
  }
  const consumer = selected ?? resolveTarget(name, argv.args, session, registry, placed).kind
  if (
    !(
      consumer === Consumer.MOUNT ||
      (consumer === Consumer.NAMESPACE && MACHINE_ANSWERED.has(name))
    )
  )
    return [null, argv]
  const links = namespace.sessionLinks(session)
  let machine = await operandMachine(argv, session, registry, links, stdin)
  if (machine === null)
    return [
      await factMachine(argv, session, registry, links, placed, stdin, context.frame.folderHolders),
      argv,
    ]
  const words = await matched(argv, session, registry, namespace)
  if (words !== argv) machine = await operandMachine(words, session, registry, links, stdin)
  return [machine, words]
}

/**
 * The shell's line for a unit whose held writes could not land, naming the
 * file at fault as a redirect's failure names its target. Mirrors Python's
 * `_unlanded_line`.
 */
function unlandedLine(err: unknown): Uint8Array {
  const path = (err as { virtualPath?: unknown }).virtualPath
  const where = typeof path === 'string' && path !== '' ? `${path}: ` : ''
  return encodeText(`${shellVoice()}${where}${strerrorOf(err)}\n`)
}

/**
 * A command's result once the writes it held have landed: at once for output
 * already whole, else as its output drains or its reader stops. Writes that
 * cannot land (a file changed since the session read it) land none, and the
 * command exits 1 with the shell's line for it; a command cancelled first
 * lands nothing, and so does one whose reader is aborted while its output
 * waits. Mirrors Python's `_landed`.
 */
export async function landed(
  registry: MountRegistry,
  stage: Stage,
  unit: Caller,
  result: RedirectResult,
): Promise<RedirectResult> {
  const [stdout, io, node] = result
  const land = async (): Promise<void> => {
    try {
      await registry.writeOut(stage, unit)
    } catch (err) {
      if (!isFsError(err)) throw err
      const line = unlandedLine(err)
      io.stderr = concat([await materialize(io.stderr), line])
      node.stderr = concat([node.stderr, line])
      if (io.exitCode === 0) io.exitCode = 1
      if (node.exitCode === 0) node.exitCode = 1
    }
  }
  if (stdout === null || stdout instanceof Uint8Array) {
    await land()
    return result
  }
  const pulled = stdout[Symbol.asyncIterator]()
  const drained = async function* (): AsyncIterable<Uint8Array> {
    let done = false
    try {
      for (;;) {
        const next = await pulled.next()
        if (next.done === true) {
          done = true
          break
        }
        yield next.value
      }
    } catch (err) {
      if (isAborting(err)) stage.drop()
      throw err
    } finally {
      if (!done) await pulled.return?.()
      if (stage.open) {
        if (!done && cancelling()) stage.drop()
        else await land()
      }
    }
  }
  return [withFlagsOf(stdout, drained()), io, node]
}

/**
 * Whether the running call is being cancelled: a reader aborted while a
 * command's output waits closes it, which is no early stop. An `OutputStream`
 * closes in its closer's own call, so this is the reader's signal. Mirrors
 * Python's `_cancelling`, which reads the reader's task, since a Python
 * `OutputStream` closes in a task of its own.
 */
function cancelling(): boolean {
  return callerSignal()?.aborted === true
}

/**
 * Land what a command that threw had held, as the writes it made before it
 * failed stay made; the failure it threw is the one the line reports, so one
 * of landing is only logged. Mirrors Python's `_land_failed`.
 */
async function landFailed(registry: MountRegistry, stage: Stage, unit: Caller): Promise<void> {
  try {
    await registry.writeOut(stage, unit)
  } catch (err) {
    if (!isFsError(err)) throw err
    logger.debug?.(`a failed command's held writes did not land: ${String(err)}`)
  }
}

// Drop the refusal lines the command tier already wrote.
//
// A mount-mode refusal names the mount, not the operand, so the line the
// node table wrote for a refused link is the very line Mount.runCommand
// writes for the backend operands beside it on the same mount, and
// `rm dlink file` would say it twice. Compared on the trimmed text, so a
// trailing-newline difference between the two renderers cannot defeat
// it. Mirrors Python's unsaid.
export function unsaid(lines: readonly string[], said: Uint8Array): string[] {
  if (said.byteLength === 0) return [...lines]
  const spoken = new Set(
    decodeText(said)
      .split('\n')
      .map((t) => t.trim()),
  )
  return lines.filter((line) => !spoken.has(line.trim()))
}

/** A command the gate refused, as its run answers it. */
function refused(command: string, verdict: Refused): RedirectResult {
  return [
    null,
    new IOResult({
      exitCode: verdict.exitCode,
      stderr: verdict.stderr,
      decision: verdict.decision,
    }),
    new ExecutionNode({
      command,
      stderr: verdict.stderr,
      exitCode: verdict.exitCode,
      refused: true,
    }),
  ]
}

/**
 * A closed profile's refusal of what only the machine can resolve (a path,
 * a line run under the box): a tree that denies by default names only what
 * the gate can read. Null under any other profile.
 */
function unreadable(name: string, session: SessionState): Refused | null {
  if (!closedByDefault(session.commands)) return null
  const deny: Deny = { kind: 'deny', reason: UNREADABLE_LINES }
  const [stderr, exitCode] = renderDeny(name, deny)
  return { stderr, exitCode, decision: decisionOf(deny) }
}

/**
 * The gate's answer on the programs a wrapper runs where Mirage cannot see
 * them run (`nohup python3` on a machine). What the words run is followed as
 * the line's pass follows it (`programLines`): each program is admitted as
 * `env` and `timeout` have theirs admitted, at the place the pass judged it,
 * and a line the gate cannot read (`nohup /opt/bin/env`) is refused under a
 * closed tree. The machine runs the program itself, so a function of its name
 * does not stand in for it. A program spelled by its `/usr/bin` path is
 * admitted under its name too, as the plain path admits it. Returns the first refusal, else every route a
 * policy answered for them.
 */
async function wrappedVerdict(
  words: readonly Word[],
  session: SessionState,
  registry: MountRegistry,
  namespace: Namespace,
  stdin: ByteSource | null,
  signal: AbortSignal | undefined,
  claimant: Claimant | null,
): Promise<Refused | Route[]> {
  const [first] = words
  if (first === undefined) return []
  const head = wordValue(first)
  const routes: Route[] = []
  const links = namespace.sessionLinks(session)
  for (const inner of programLines(words, session, registry, links)) {
    if (inner.argv.length === 0) {
      // shortcut: a line run under the box (`time sh -c`) is not judged.
      const unread = unreadable(head, session)
      if (unread !== null) return unread
      continue
    }
    const [name, ...args] = inner.argv.map(wordValue) as [string, ...string[]]
    const place =
      claimant === null
        ? null
        : {
            line: claimant.line,
            occurrence: wholeOccurrence(argvFrame([name, ...args], claimant.occurrence)),
          }
    let view = session
    if (Object.hasOwn(session.functions, name)) {
      view = session.fork()
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete view.functions[name]
    }
    const operands = await classifiedWords(
      name,
      args,
      view,
      registry,
      inner.argv.slice(1).map(wordLiteral),
      namespace,
    )
    const verdict = await admit(
      name,
      args,
      operands.slice(1),
      session,
      registry,
      namespace,
      stdin,
      [],
      signal,
      place,
      true,
    )
    if (!(verdict instanceof Admitted)) return verdict
    if (verdict.route !== null) routes.push(verdict.route)
    const deeper = await wrappedVerdict(
      inner.argv,
      session,
      registry,
      namespace,
      stdin,
      signal,
      place,
    )
    if (!Array.isArray(deeper)) return deeper
    routes.push(...deeper)
  }
  return routes
}

async function bindCommand(
  argv: Argv,
  deps: ExecuteNodeDeps,
  context: EvaluationContext,
  stdin: ByteSource | null,
  retainCli: (install: CLIInstall) => void,
): Promise<ResolvedCommand> {
  const { name, args } = argv
  const { session } = context
  const { registry } = deps
  const routing = context.frame.routing
  const invoked = registry.tools.invokedName
  if (invoked !== undefined) {
    const install = registry.tools.get(invoked)
    if (install === null || invoked !== name)
      return {
        argv,
        target: { kind: 'result', result: scriptError(invoked, 'tool unavailable', 127) },
      }
    retainCli(install)
    return { argv, target: { kind: Consumer.CLI, install } }
  }
  const found = argv.found !== null && argv.found !== OffPath.MISSING ? argv.found : null
  if (name.includes('/') || found !== null) {
    const [held] = await heldMachine(argv, deps, context, stdin)
    if (held !== null) {
      if (found === null) return { argv, target: held }
      // bash execs the found file under the word typed, which a program names
      // itself by (`xargs: nosuch: ...`); the machine's own search over the
      // PATH the run carries finds the same file. The search takes only a
      // word without a slash, so the found path ends in it.
      const typed = found.path.slice(found.path.lastIndexOf('/') + 1)
      return { argv: new Argv(typed, args, argv.operands, [typed], found), target: held }
    }
    const target =
      routing !== undefined && name.startsWith('/')
        ? resolveTarget(name, args, session, registry, routing)
        : null
    const fallback = target?.kind === Consumer.EXTERNAL && target.runtime !== null ? target : null
    return { argv, target: { kind: 'path', fallback, found } }
  }
  if (argv.found === OffPath.MISSING) return { argv, target: { kind: 'unknown' } }
  if (UNSUPPORTED_BUILTINS.has(name)) {
    const answer = args[0] === '--help' ? flagHelp(name) : null
    if (answer !== null) return { argv, target: { kind: 'result', result: answer } }
    return { argv, target: { kind: 'unsupported' } }
  }
  const target = resolveTarget(name, args, session, registry, routing)
  if (runsWrapper(name, args, session, registry, routing, target.kind)) {
    return { argv, target: { kind: 'wrapper' } }
  }

  if (target.kind === Consumer.EXTERNAL) {
    if (routing === undefined) throw new Error(`${name}: run outside a routed line`)
    return { argv, target }
  }
  if (target.kind === Consumer.FUNCTION) return { argv, target }
  // A CLI is selected and retained without yielding to its uninstaller.
  if (target.kind !== Consumer.CLI) {
    const [held, words] = await heldMachine(argv, deps, context, stdin, target.kind)
    if (held !== null) return { argv: words, target: held }
  }
  if (args[0] === '--help' && !isProgramInvocation(session)) {
    const answer = flagHelp(name)
    if (answer !== null) return { argv, target: { kind: 'result', result: answer } }
  }
  const builtin = BUILTINS.get(name)
  if (builtin !== undefined) return { argv, target: { kind: 'builtin', handler: builtin } }
  const operation = NAMESPACE_PROGRAMS.get(name)
  if (operation !== undefined) return { argv, target: { kind: 'namespace', operation } }
  const handler = commandWorker(argv, routing?.bindings ?? registry.runtimeBindings)
  if (handler !== undefined) return { argv, target: { kind: 'worker', handler } }

  if (target.kind === Consumer.CLI) {
    retainCli(target.install)
    return { argv, target }
  }
  // A machine-only builtin visible at install time still tries the mount
  // implementation when placement takes away the last machine.
  if (
    target.kind === Consumer.UNKNOWN &&
    !(MACHINE_ONLY_BUILTINS.has(name) && runsPrograms(registry.runtimeBindings))
  ) {
    return { argv, target: { kind: 'unknown' } }
  }
  const wrapper = runsAs(name, registry) === name ? null : (EXEC_WRAPPERS.get(name) ?? null)
  return { argv, target: { kind: 'mount', wrapper } }
}

async function runResolved(
  deps: ExecuteNodeDeps,
  recurse: (
    n: TSNodeLike,
    s: EvaluationContext,
    i: ByteSource | null,
    cs: CallStack | null,
  ) => Promise<RedirectResult>,
  command: ResolvedCommand,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  row: number,
  admission: EntryGate | null = null,
): Promise<RedirectResult> {
  const session = context.session
  const { registry, namespace, executeFn, jobTable, dispatch, signal, sink, parser } = deps
  let { argv } = command
  const { target } = command
  const name = argv.name
  const routing = context.frame.routing
  let operands = [...argv.operands]

  if (target.kind === Consumer.EXTERNAL) {
    const unread = name.includes('/') ? unreadable(name, session) : null
    if (unread !== null) return refused([name, ...argv.args].join(' '), unread)
    return runExternal(argv, stdin, session, registry, target.runtime, signal, sink, target.cwd)
  }
  if (target.kind === 'path') {
    const refusedFile = target.found
    if (refusedFile != null && !refusedFile.executable) {
      // In the shell's voice, named by its path; in the words of a program
      // that execs it (`env: 't'`) where one does.
      const [lead, , fileLead] = missingProgram(refusedFile.path)
      return scriptError(
        fileLead !== '' ? `${fileLead}${refusedFile.path}` : lead,
        'Permission denied',
        CANNOT_EXECUTE_STATUS,
        name,
      )
    }
    const absent = target.fallback
    const onTheRuntime =
      absent !== null && routing !== undefined
        ? async (): Promise<RedirectResult> => {
            const unread = unreadable(name, session)
            if (unread !== null) return refused([name, ...argv.args].join(' '), unread)
            const program = binProgram(
              name,
              session,
              registry,
              namespace.sessionLinks(session),
              routing,
            )
            if (program === null) {
              return runExternal(argv, stdin, session, registry, absent.runtime, signal, sink)
            }
            return setProgramInvocation(
              session,
              () =>
                runExternal(
                  new Argv(program, argv.args, argv.operands),
                  stdin,
                  session,
                  registry,
                  externalTarget(program, routing.bindings).runtime,
                  signal,
                  sink,
                ),
              `${shellVoice()}${name}`,
            )
          }
        : undefined
    return handleExecPath(deps, name, [...argv.args], context, stdin, callStack, onTheRuntime)
  }

  if (target.kind === 'result') return target.result
  if (target.kind === 'unsupported') {
    const noControl = name === 'bg' || name === 'fg'
    const code = noControl ? 1 : 2
    const why = noControl ? 'no job control' : 'not supported'
    const stderr = encodeText(`${shellVoice()}${name}: ${why}\n`)
    return [
      null,
      new IOResult({ exitCode: code, stderr }),
      new ExecutionNode({ command: name, exitCode: code, stderr }),
    ]
  }
  if (target.kind === 'wrapper') {
    return await handleWrapper(
      executeFn,
      name,
      argv.args,
      session,
      registry,
      stdin,
      context.frame.routing,
      sink,
      statBy(dispatch),
      namespace.sessionLinks(session),
    )
  }

  if (target.kind === 'builtin') {
    try {
      return await target.handler({
        argv,
        context,
        stdin,
        callStack,
        signal,
        row,
        dispatch,
        registry,
        namespace,
        executeFn,
        ...(parser === undefined ? {} : { parser }),
        ...(sink === undefined ? {} : { sink }),
        jobTable,
      })
    } catch (err) {
      // A value a builtin stores into an `-i` name did not evaluate: bash
      // discards the line in that builtin's voice (`bash: getopts: ?:
      // syntax error: ...`).
      if (err instanceof ArithError) throw err.signal(name, true)
      throw err
    }
  }

  // Pathname resolution (POSIX, `operandFollow`), ahead of every handler
  // below because the kernel resolves a path before the syscall, not inside
  // it. An operand a link loop stands in comes back refused (`walkError`)
  // rather than failing the line: the command meets ELOOP at its op and
  // words it per operand.
  let operandOrigin: ((path: PathSpec) => PathSpec | undefined) | undefined
  if (namespace.nodes.size > 0 && operands.length > 0) {
    const original = operands
    operands = await operandFollow(
      namespace.sessionLinks(session),
      dispatch,
      name,
      argv.words,
      session.cwd,
    )(operands)
    if (isSearchCommand(name)) {
      // The classified names still own policy when dispatch selects a
      // handler through the followed paths.
      const origins = new Map<PathSpec, PathSpec>()
      for (const [index, effective] of operands.entries()) {
        const before = original[index]
        if (
          before instanceof PathSpec &&
          effective instanceof PathSpec &&
          before.virtual !== effective.virtual
        )
          origins.set(effective, before)
      }
      if (origins.size > 0) operandOrigin = (path) => origins.get(path)
    }
    argv = argv.withOperands(operands)
  }

  // The programs below run here rather than on a mount, and every op one
  // issues is the program's, as a mount command's is: a rule scoped to it
  // reaches what `chmod -R` walks into, not only its operands.
  if (target.kind === 'namespace') {
    // Links landing in one machine's own folder are made there, so its
    // programs follow them.
    const lnOnMachine = async (
      plans: LinkPlan[],
      flags: LnFlags,
    ): Promise<RedirectResult | null> => {
      if (routing === undefined) return null
      const onMachine = await linkMachine(
        plans.map((plan) => [
          plan.linkAbs,
          resolvePath(wordText(plan.source), flags.symbolic ? parent(plan.linkAbs) : session.cwd),
        ]),
        flags.symbolic,
        session,
        registry,
        namespace.sessionLinks(session),
        plans.every(
          (plan) =>
            plan.linkTyped.startsWith('/') &&
            (flags.symbolic || wordText(plan.source).startsWith('/')),
        ),
      )
      if (onMachine === null) return null
      return runExternal(
        argv,
        null,
        session,
        registry,
        onMachine.runtime,
        signal,
        sink,
        onMachine.cwd,
      )
    }

    return runNamespaceProgram(
      target.operation,
      namespace,
      madeByCommand(dispatch, admission, session, sink ?? null),
      registry,
      session,
      operands,
      stdin,
      lnOnMachine,
    )
  }

  // Symlink-aware dispatch: reads follow links (open(2)); rm/mv act on
  // the link entry itself (lstat semantics).
  let linkErrors: string[] = []
  if (namespace.nodes.size > 0) {
    const [rest, errors, early] = await stripLinks(
      name,
      argv,
      operands,
      dispatch,
      namespace,
      session,
    )
    if (early !== null) return early
    operands = rest
    linkErrors = errors
    argv = argv.withOperands(operands)
  }

  // What rm's bookkeeping may drop is read before rm runs: removing a
  // directory can leave a hidden link dangling, which the session would see
  // afterwards, though rm met it as absent.
  const unseen =
    name === 'rm' && namespace.nodes.size > 0
      ? rmUnseen(namespace, session, operands)
      : { kept: new Map<string, Set<string>>(), hidden: new Set<string>() }

  const [source, io, execNode] = await handleCommand(
    deps,
    recurse,
    { argv, target, ...(operandOrigin === undefined ? {} : { operandOrigin }) },
    context,
    stdin,
    callStack,
    admission,
  )

  const stdout = linkErrors.length > 0 ? await materialize(source) : source

  if (io.exitCode === 0 && namespace.nodes.size > 0) {
    if (name === 'rm') {
      await purgeRemoved(namespace, operands, unseen)
    }
  }
  if (linkErrors.length > 0) {
    // A refused link operand fails the line the way a refused backend
    // operand does: its lines lead (they were reported first) and any
    // success stays a partial one. Merged after the bookkeeping above
    // so the operands the backend did remove still shed their node
    // meta.
    const tail = io.stderr instanceof Uint8Array ? io.stderr : new Uint8Array(0)
    io.stderr = concat([encodeText(unsaid(linkErrors, tail).join('')), tail])
    if (io.exitCode === 0) io.exitCode = 1
    const nodeTail = execNode.stderr
    execNode.stderr = concat([encodeText(unsaid(linkErrors, nodeTail).join('')), nodeTail])
    if (execNode.exitCode === 0) execNode.exitCode = 1
  }
  return [stdout, io, execNode]
}
