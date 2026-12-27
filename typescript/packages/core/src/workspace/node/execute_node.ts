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

import { caseHead, loopHead } from '../../shell/printer.ts'
import { shellVoice } from '../../shell/voice.ts'
import { traceLine } from '../../shell/xtrace.ts'
import { commandScope } from '../../cache/index/scope.ts'
import type { RedirectGuard, RedirectResult } from '../../context/session_context.ts'
import {
  currentCaller,
  isProgramInvocation,
  redirectPathsFor,
  type RedirectRunner,
  redirectRunnerFor,
  redirectSyntaxFor,
  runsInPlace,
  setProgramInvocation,
  setCurrentEvaluation,
  setRedirectPaths,
} from '../../context/session_context.ts'
import { newLineId } from '../../execution/context.ts'
import { share } from '../../io/async_line_iterator.ts'
import { type ByteSource, IOResult } from '../../io/types.ts'
import { PolicyDenied } from '../../policy/errors.ts'
import type { Claimant, HandOff } from '../../policy/types.ts'
import type { ProcessHandle } from '../../execution/process/handle.ts'
import type { ProcessTable } from '../../execution/process/table.ts'
import { applyBarrier, BarrierPolicy } from '../../shell/barrier.ts'
import { encodeText } from '../../shell/bytes.ts'
import { CallStack } from '../../shell/call_stack.ts'
import { Channel, type JobConsole } from '../../shell/console/index.ts'
import { SIGPIPE, SIGPIPE_STATUS } from '../../shell/constants.ts'
import { ArithError, ExitSignal, ReadonlyVariableError } from '../../shell/errors.ts'
import { PipeClosed } from '../../io/errors.ts'
import {
  commandRedirects,
  getCaseItems,
  getCaseWord,
  getCforParts,
  getForParts,
  getFunctionName,
  getFunctionBody,
  getFunctionSource,
  getIfBranches,
  getListParts,
  getNegatedCommand,
  getPipelineStages,
  getRedirects,
  getText,
  maySubstitute,
  getWhileParts,
  readRow,
  withOwnRedirects,
} from '../../shell/helpers.ts'
import {
  NodeKind,
  nodeKind,
  pipelineTransparent,
  ScopeKind,
  scopeKind,
} from '../../shell/node_kind.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { NodeType as NT, type PipelineStages, Redirect, RedirectKind } from '../../shell/types.ts'
import { makeAbortError, mergeSignals } from '../../utils/abort.ts'
import { concat } from '../../utils/bytes.ts'
import { childContext, type EvaluationContext } from '../evaluation.ts'
import { LineHandle } from '../../execution/line/handle.ts'
import { aliasMark, aliasView } from '../executor/builtins/alias/index.ts'
import { installExecRedirects, shareHolds } from '../executor/builtins/exec/index.ts'
import { handleTest, handleUnset } from '../executor/builtins/index.ts'
import { brokenPipe } from '../executor/broken_pipe.ts'
import { fail, isValidName, result } from '../executor/builtins/shared.ts'
import type { ExecuteNodeOpts } from '../executor/command/types.ts'
import { type ExecuteNodeDeps, withOpts } from '../executor/deps.ts'
import {
  type BodyRun,
  executeBody,
  handleCase,
  handleCfor,
  handleFor,
  handleIf,
  handleLine,
  handleSelect,
  handleWhile,
  isUnwinding,
  LoopSignal,
  type CommandAdmit,
} from '../executor/control.ts'
import {
  drained,
  inPlace,
  reportJobs,
  reportReaped,
  startShell,
  tell,
} from '../executor/background.ts'
import { forkedStatement, handleConnection, handlePipe, handleSubshell } from '../executor/pipes.ts'
import { handleRedirect } from '../executor/redirect.ts'
import {
  assignmentStatus,
  forks,
  ignoringErrexit,
  nestedShell,
  recordStatus,
  redirectedBody,
} from '../executor/statement.ts'
import { endShell } from '../executor/traps.ts'
import { globOptions, resolveGlobs } from '../expand/globs.ts'
import { expandArith, expandNode } from '../expand/node.ts'
import { expandAndClassify } from '../expand/parts.ts'
import { expandRedirect } from '../expand/redirects.ts'
import type { ExecuteFn } from '../expand/types.ts'
import type { Consumer } from '../lookup/types.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { sessionEntry, type SessionState } from '../session/session.ts'
import { bindLastWord, positionalParams, sessionArith } from '../session/state.ts'
import { ExecutionNode } from '../types.ts'
import {
  type Admitted,
  admitRedirect,
  admitTest,
  isBareExec,
  loopCommandGate,
  loopCommandHeld,
} from './admission.ts'
import { executeAssignment } from './assignment.ts'
import { executeCommand } from './command_dispatch.ts'
import { executeDeclaration, unsetWords } from './declaration.ts'
import { diagnosticStderr } from './diagnostics.ts'
import { claimantFor, definedAt } from './occurrence.ts'
import { ProcessSubScope } from './process_sub.ts'
import { executeProgram } from './program.ts'
import { expandDoubleBracket } from './test_expr.ts'
import { timedBy, timingReport } from './timing.ts'
import type { ExpandedWords } from './types.ts'
import { checkEnv, entryBytes } from '../session/budget.ts'
import { siteLines } from '../session/functions.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.node.execute_node')

const STREAMING_KINDS: ReadonlySet<NodeKind> = new Set([
  NodeKind.PROGRAM,
  NodeKind.COMPOUND,
  NodeKind.LIST,
  NodeKind.SUBSHELL,
  NodeKind.IF,
  NodeKind.FOR,
  NodeKind.CFOR,
  NodeKind.SELECT,
  NodeKind.WHILE,
  NodeKind.UNTIL,
  NodeKind.CASE,
  NodeKind.NEGATED,
])
type Recurse = (
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  opts?: ExecuteNodeOpts,
) => Promise<RedirectResult>

/** The empty command a redirect with no command name runs under. */
function noCommand(): Promise<RedirectResult> {
  return Promise.resolve([null, new IOResult(), new ExecutionNode({ command: '', exitCode: 0 })])
}

/**
 * Recurse wrapper for a re-associated trailing redirect: the list's right
 * operand runs under the hoisted redirects, bound by the same rule in turn
 * (`runRedirected`), so a pipeline there hands them to its last command
 * and a nested list to its own right operand; targets expand only at that
 * point (after the left side ran, so cwd changes apply). Every other node
 * recurses normally.
 */
async function recurseReassociated(
  deps: ExecuteNodeDeps,
  recurse: Recurse,
  redirects: readonly Redirect[],
  right: TSNodeLike,
  processes: ProcessTable | undefined,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  opts?: ExecuteNodeOpts,
): Promise<RedirectResult> {
  const bound = opts?.sink === undefined ? deps : { ...deps, sink: opts.sink }
  if (node.id !== right.id) {
    const through = bound.sink === undefined ? opts : { ...opts, sink: bound.sink }
    return recurse(node, context, stdin, callStack, through)
  }
  return runRedirected(
    bound,
    recurse,
    right,
    withOwnRedirects(right, redirects),
    processes,
    context,
    stdin,
    callStack,
  )
}

/**
 * Recurse wrapper for a list the parse pulled into a pipeline's first
 * stage: the list's right operand, where the pipeline starts, runs the
 * pipeline; every other node recurses normally.
 */
async function recurseLifted(
  deps: ExecuteNodeDeps,
  recurse: Recurse,
  stages: PipelineStages,
  right: TSNodeLike,
  processes: ProcessTable | undefined,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  opts?: ExecuteNodeOpts,
): Promise<RedirectResult> {
  if (node !== right) return recurse(node, context, stdin, callStack, opts)
  return runPipeline(
    opts?.sink === undefined ? deps : { ...deps, sink: opts.sink },
    recurse,
    stages,
    context,
    stdin,
    callStack,
    processes,
  )
}

/**
 * Recurse wrapper for one pipeline stage. A stage the parse hoisted
 * redirects off runs under them, with the `2>&1` of a `|&` after it
 * applied last, as bash applies it after the command's own redirections;
 * a stage holding its own redirects gets that `2>&1` from
 * `recursePipeStderr`. A job table in `opts` is the stage's own.
 */
async function recurseStage(
  deps: ExecuteNodeDeps,
  recurse: Recurse,
  stages: PipelineStages,
  targets: readonly TSNodeLike[],
  processes: ProcessTable | undefined,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  opts?: ExecuteNodeOpts,
): Promise<RedirectResult> {
  const { jobTable } = opts ?? {}
  if (jobTable !== undefined) {
    deps = withOpts(deps, { jobTable })
    const walk = recurse
    recurse = (n, s, i, cs, o) => walk(n, s, i, cs, { jobTable, ...o })
  }
  const index = stages.commands.indexOf(node)
  const hoisted = index < 0 ? [] : (stages.redirects[index] ?? [])
  if (hoisted.length === 0) {
    return recursePipeStderr(deps, recurse, targets, node, context, stdin, callStack, opts)
  }
  const bound = [...hoisted]
  if (targets.includes(node)) {
    bound.push(new Redirect({ fd: 2, target: 1, kind: RedirectKind.STDERR_TO_STDOUT }))
  }
  return runRedirected(
    opts?.sink === undefined ? deps : { ...deps, sink: opts.sink },
    recurse,
    node,
    bound,
    processes,
    context,
    stdin,
    callStack,
  )
}

/**
 * Run a pipeline as bash reads it (`getPipelineStages`). A list the parse
 * pulled into the first stage runs as the list it is, its right operand
 * standing for the pipeline, so the pipeline runs only when the list's
 * operator says it does and its status is the list's. A leading `!`
 * negates the whole pipeline's status.
 */
async function runPipeline(
  deps: ExecuteNodeDeps,
  recurse: Recurse,
  stages: PipelineStages,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  processes?: ProcessTable,
): Promise<RedirectResult> {
  const session = context.session
  let bare = deps
  if (deps.sink !== undefined) {
    bare = { ...deps }
    delete bare.sink
  }
  if (stages.lead !== null) {
    const [left, op, right] = stages.lead
    const wrapped = recurseLifted.bind(
      null,
      bare,
      recurse,
      { ...stages, lead: null },
      right,
      processes,
    )
    return handleConnection(
      wrapped,
      left,
      op,
      right,
      context,
      stdin,
      callStack,
      deps.executeFn,
      deps.sink ?? null,
    )
  }
  const targets = stages.commands.filter((_, i) => stages.stderrFlags[i] === true)
  const pipeRecurse = recurseStage.bind(null, bare, recurse, stages, targets, processes)
  const piped = (): Promise<RedirectResult> =>
    handlePipe(
      pipeRecurse,
      stages.commands,
      stages.stderrFlags,
      context,
      deps.dispatch,
      stdin,
      callStack,
      deps.signal,
      deps.jobTable,
      deps.executeFn,
      deps.registry.io.bufferBytes,
      deps.sink,
    )
  const [stdout, io, execNode] = stages.negated
    ? await ignoringErrexit(context.session, piped)
    : await piped()
  if (!stages.negated) return [stdout, io, execNode]
  const flipped = new IOResult({
    exitCode: io.exitCode !== 0 ? 0 : 1,
    stderr: io.stderr,
    decision: io.decision,
  })
  execNode.exitCode = flipped.exitCode
  session.errexitImmune = true
  return [stdout, flipped, execNode]
}

/** What `!` makes of the statement it wraps once that has run. */
async function negated(
  rawStdout: ByteSource | null,
  io: IOResult,
  execNode: ExecutionNode,
  context: EvaluationContext,
  inner: TSNodeLike,
): Promise<RedirectResult> {
  const session = context.session
  // Lazy exit codes (grep's) must be final before
  // inverting, or `! grep miss f` negates the provisional 0.
  const stdout = await applyBarrier(rawStdout, io, BarrierPolicy.VALUE)
  // bash reports the negated pipeline's own statuses in PIPESTATUS
  // (`! false` leaves `1`), so what `!` wraps is closed as a statement
  // of its own before `$?` inverts.
  recordStatus(session, io.exitCode, pipelineTransparent(inner))
  const flipped = new IOResult({
    exitCode: io.exitCode !== 0 ? 0 : 1,
    stderr: io.stderr,
    decision: io.decision,
  })
  execNode.exitCode = flipped.exitCode
  session.errexitImmune = true
  return [stdout, flipped, execNode]
}

/**
 * Run a redirected statement: the command under its redirects.
 *
 * The parse hoists a trailing redirect over whatever precedes it, so the
 * redirects are bound where bash binds them first: past a list to its
 * right operand, past a pipeline to its last stage, and inside a `!` to
 * the command it negates, recursively, until they reach the command they
 * follow.
 */
async function runRedirected(
  deps: ExecuteNodeDeps,
  recurse: Recurse,
  command: TSNodeLike | null,
  redirects: Redirect[],
  processes: ProcessTable | undefined,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
): Promise<RedirectResult> {
  const session = context.session
  const { dispatch, executeFn, registry, namespace, sink } = deps
  if (command !== null && command.type === NT.REDIRECTED_STATEMENT) {
    const [inner, own] = getRedirects(command)
    return runRedirected(
      deps,
      recurse,
      inner,
      [...own, ...redirects],
      processes,
      context,
      stdin,
      callStack,
    )
  }
  if (command !== null && command.type === NT.FUNCTION_DEFINITION) {
    // The redirects belong to the function, applied at each call
    // (getFunctionBody), not to the definition.
    return recurse(command, context, stdin, callStack)
  }
  if (command !== null && command.type === NT.LIST) {
    // the parser hoists a trailing redirect over the whole &&/||
    // list; bash binds it to the last command:
    //   redirected(list(L, op, R), r) == list(L, op, redirected(R, r))
    // Re-associate and defer target expansion until R runs, so
    // `cd /x && echo hi > f` writes under /x. R is bound by this same
    // rule, so `a && b | c < f` reaches `c`, not the pipeline. Compound
    // and subshell bodies keep the whole-body redirect (bash group
    // semantics).
    const [left, op, right] = getListParts(command)
    const wrapped = recurseReassociated.bind(null, deps, recurse, redirects, right, processes)
    return handleConnection(
      wrapped,
      left,
      op,
      right,
      context,
      stdin,
      callStack,
      executeFn,
      deps.sink ?? null,
    )
  }
  if (command !== null && command.type === NT.PIPELINE) {
    return runPipeline(
      deps,
      recurse,
      getPipelineStages(command, redirects),
      context,
      stdin,
      callStack,
      processes,
    )
  }
  if (command !== null && command.type === NT.NEGATED_COMMAND) {
    // `! cmd < f` parses as redirected(negated(cmd), < f), but the
    // redirect is the command's: bash negates what `cmd < f` returns, a
    // redirect that failed to open included.
    const inner = getNegatedCommand(command)
    const [stdout, io, execNode] = await ignoringErrexit(context.session, () =>
      runRedirected(
        deps,
        recurse,
        inner,
        inner === null ? redirects : withOwnRedirects(inner, redirects),
        processes,
        context,
        stdin,
        callStack,
      ),
    )
    return negated(stdout, io, execNode, context, inner ?? command)
  }
  const forked = forks(command, context.session)
  const expandAs =
    (forkedNow: boolean) =>
    (redirect: Redirect): Promise<Redirect> =>
      expandRedirect(
        redirect,
        context,
        executeFn,
        registry,
        callStack,
        forkedNow,
        namespace.sessionLinks(context.session),
      )
  const expand = expandAs(forked)
  // The targets and a simple command's words expand before the redirects.
  if (
    stdin !== null &&
    (redirects.some((r) => typeof r.target === 'string' && maySubstitute(r.target)) ||
      (command !== null && maySubstitute(getText(command))))
  )
    stdin = share(stdin)
  context.frame.fd0 = stdin
  if (isBareExec(command)) {
    if (
      redirects.some((r) => {
        const target = r.targetNode as TSNodeLike | null
        return r.kind === RedirectKind.READWRITE && target !== null && namesProcessSub(target)
      })
    ) {
      // bash opens the pipe both ways, so its reader waits on itself for an
      // end that never comes (`exec 3<> <(cmd)`).
      const err = encodeText(
        `${shellVoice()}exec: a process substitution opened for reading and writing: not supported\n`,
      )
      return [
        null,
        new IOResult({ exitCode: 2, stderr: err }),
        new ExecutionNode({ command: 'exec', exitCode: 2, stderr: err }),
      ]
    }
    return await installExecRedirects(
      dispatch,
      session,
      redirects,
      stdin,
      expand,
      redirectGate(context, registry, namespace),
      (path) => namespace.sessionLinks(context.session).follow(path),
    )
  }
  // A heredoc's operator line reads the routed stdout, so then it is
  // returned rather than written. A simple command expands its words
  // before its redirects apply, so what that printed (a substitution's
  // stderr) goes around them; a compound body expands inside them.
  const simple =
    command !== null &&
    (command.type === NT.COMMAND ||
      command.type === NT.DECLARATION_COMMAND ||
      command.type === NT.VARIABLE_ASSIGNMENT ||
      command.type === NT.VARIABLE_ASSIGNMENTS)
  const outer = context.frame.diagnostics
  if (simple) context.frame.diagnostics = []
  const links = namespace.sessionLinks(context.session)
  const followLinks = (path: string): string => links.follow(path)
  let stdout: ByteSource | null
  let io: IOResult
  let execNode: ExecutionNode
  try {
    if (command !== null && command.type === NT.COMMAND) {
      const underRedirects: RedirectRunner = (run, guard, name, args) => {
        // What the head ran as decides whether bash forks: `$cmd` naming a
        // builtin is the shell's own.
        const ranForked = forks(command, context.session, [name, ...args])
        return handleRedirect(
          (_node, _current, given, _stack, options) =>
            run(given, options?.sink, redirectPathsFor(command)),
          dispatch,
          command,
          redirects,
          context,
          stdin,
          callStack,
          false,
          sink,
          expandAs(ranForked),
          guard,
          name,
          args,
          ranForked,
          followLinks,
        )
      }
      ;[stdout, io, execNode] = await setRedirectPaths(
        command,
        [],
        () =>
          recurse(command, context, stdin, callStack, {
            ...(sink ? { sink } : {}),
            ownDiagnostics: false,
          }),
        underRedirects,
        redirects,
      )
    } else {
      ;[stdout, io, execNode] = await handleRedirect(
        simple
          ? (n, s, i, cs, opts) => recurse(n, s, i, cs, { ...opts, ownDiagnostics: false })
          : recurse,
        dispatch,
        command,
        redirects,
        context,
        stdin,
        callStack,
        false,
        sink,
        expand,
        undefined,
        '',
        [],
        forked,
        followLinks,
        redirectGate(context, registry, namespace),
      )
    }
    if (simple && context.frame.diagnostics.length > 0) {
      const err = diagnosticStderr(command, context)
      io.stderr = concat([err, await io.materializeStderr()])
      execNode.stderr = concat([err, execNode.stderr])
    }
  } catch (err) {
    if (simple && err instanceof ExitSignal) {
      err.stderr = concat([diagnosticStderr(command, context), err.stderr])
    }
    throw err
  } finally {
    context.frame.diagnostics = outer
  }
  return [stdout, io, execNode]
}

/**
 * The gate of a redirect no command owns (a compound's, a bare one,
 * `exec`'s): the session's trees judge each target before it opens
 * (`admitRedirect`), and a refusal replaces the statement's run as a
 * failed open does. The opener passes every target so far; only the last
 * is new, and one already judged is not asked again. Each target is
 * judged at the redirect that opens it, so two opens on one line each need
 * a nod of their own. Mirrors Python's _redirect_gate.
 */
function redirectGate(
  context: EvaluationContext,
  registry: MountRegistry,
  namespace: Namespace,
): RedirectGuard {
  return async (paths, _stdin, opening) => {
    const refused = await admitRedirect(
      paths.slice(-1),
      context.session,
      registry,
      namespace,
      (opening?.targetNode ?? null) as TSNodeLike | null,
    )
    if (refused === null) return null
    const io = new IOResult({
      exitCode: refused.exitCode,
      stderr: refused.stderr,
      decision: refused.decision,
    })
    const node = new ExecutionNode({
      command: 'redirect',
      exitCode: refused.exitCode,
      stderr: refused.stderr,
      refused: true,
      unopened: true,
    })
    return [null, io, node]
  }
}

async function recursePipeStderr(
  deps: ExecuteNodeDeps,
  recurse: Recurse,
  targets: readonly TSNodeLike[],
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  opts?: ExecuteNodeOpts,
): Promise<RedirectResult> {
  if (!targets.includes(node) || nodeKind(node) !== NodeKind.REDIRECT) {
    return recurse(node, context, stdin, callStack, opts)
  }
  const [command, redirects] = getRedirects(node)
  redirects.push(new Redirect({ fd: 2, target: 1, kind: RedirectKind.STDERR_TO_STDOUT }))
  const bare: ExecuteNodeDeps = { ...deps }
  delete bare.signal
  delete bare.sink
  if (opts?.sink !== undefined) bare.sink = opts.sink
  return runRedirected(bare, recurse, command, redirects, undefined, context, stdin, callStack)
}

/**
 * Whether a redirect target names a process substitution of its own, alone or
 * in a longer word; one inside a command substitution is done with before the
 * target is spelled (`exec >"$(cat <(echo f))"`). Mirrors Python's
 * _names_process_sub.
 */
function namesProcessSub(word: TSNodeLike): boolean {
  if (word.type === NT.PROCESS_SUBSTITUTION) return true
  if (scopeKind(word) === ScopeKind.SUBSTITUTION) return false
  return word.children.some((child) => namesProcessSub(child))
}

export async function executeNode(
  deps: ExecuteNodeDeps,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null = null,
  callStack: CallStack | null = null,
  // What expanding the node printed (a substitution's stderr) goes out with
  // the node's own stderr, unless its caller collects it: a simple
  // command's words expand before its redirects apply.
  ownDiagnostics = true,
  // The node is the whole of a child shell (a background job), which runs
  // its EXIT action when the node ends, its evaluator bound the way
  // `executeNodeBody` binds it for the node's own lines.
  endsShell = false,
): Promise<RedirectResult> {
  const session = context.session
  if (endsShell) {
    if (node.type === NT.REDIRECTED_STATEMENT)
      context.frame.ending = getRedirects(node)[0]?.id ?? null
    const { signal, lineHandle } = deps
    const executeFn: ExecuteFn = (cmd, opts) =>
      deps.executeFn(cmd, {
        context,
        ...(signal !== undefined ? { signal } : {}),
        ...(lineHandle !== undefined ? { lineHandle } : {}),
        ...opts,
      })
    const run = (sink?: JobConsole): Promise<RedirectResult> =>
      executeNode(
        sink === undefined ? deps : withOpts(deps, { sink }),
        node,
        context,
        stdin,
        callStack,
        ownDiagnostics,
      )
    return endShell(executeFn, session, stdin, callStack, () =>
      deps.sink === undefined ? run() : forkedStatement(run, session, deps.dispatch, deps.sink),
    )
  }
  const lineHandle =
    deps.lineHandle ??
    new LineHandle(newLineId(deps.registry.ids), context.session.sessionId, getText(node))
  await lineHandle.checkpoint(deps.signal ?? context.frame.abortSignal ?? undefined)
  // The node's own `<(...)` files go when it ends, so a command still
  // reading one is read out first.
  const processSubs = new ProcessSubScope(
    context,
    deps.registry,
    deps.jobTable,
    deps.dispatch,
    deps.signal,
    deps.sink,
  )
  const previous = context.frame.processSub
  context.frame.processSub = processSubs.open
  const writers = context.frame.writers
  context.frame.writers = writers.filter(([path]) => path !== null)
  // A construct's statements and a word's substitutions share one input.
  if (stdin !== null && (STREAMING_KINDS.has(nodeKind(node)) || maySubstitute(getText(node))))
    stdin = share(stdin)
  const fd0 = context.frame.fd0
  // A redirect's own command keeps what `runRedirected` set.
  if (ownDiagnostics) context.frame.fd0 = stdin
  try {
    if (!ownDiagnostics) {
      const [stdout, io, execNode] = await executeNodeBody(
        deps,
        node,
        context,
        stdin,
        callStack,
        lineHandle,
        false,
      )
      if (deps.signal?.aborted === true || context.frame.abortSignal?.aborted === true) {
        throw makeAbortError(
          deps.signal?.aborted === true ? deps.signal : (context.frame.abortSignal ?? undefined),
        )
      }
      return [processSubs.own(stdout), io, execNode]
    }
    const { diagnostics: outer, reports: outerReports, errors, spoken } = context.frame
    context.frame.diagnostics = []
    context.frame.reports = []
    context.frame.errors = deps.sink === undefined ? null : [node, deps.sink]
    context.frame.spoken = []
    try {
      const [stdout, io, execNode] = await executeNodeBody(
        deps,
        node,
        context,
        stdin,
        callStack,
        lineHandle,
      )
      // A statement that settles after the caller aborted is an orphan: its
      // status must not reach the shell the caller was already released from.
      if (deps.signal?.aborted === true || context.frame.abortSignal?.aborted === true) {
        throw makeAbortError(
          deps.signal?.aborted === true ? deps.signal : (context.frame.abortSignal ?? undefined),
        )
      }
      if (context.frame.diagnostics.length > 0) {
        const err = diagnosticStderr(node, context)
        if (deps.sink === undefined) io.stderr = concat([err, await io.materializeStderr()])
        else await deps.sink.emit(Channel.STDERR, err)
        context.frame.spoken.push(err)
      }
      if (context.frame.spoken.length > 0)
        execNode.stderr = concat([...context.frame.spoken, execNode.stderr])
      // A child it reaped is told of after its stderr, with the jobs a signal
      // ended meanwhile, as bash tells once it reaped one.
      const reports = context.frame.reports
      if (reports.length > 0 && redirectedBody(node)) {
        outerReports.push(...reports)
      } else if (reports.length > 0) {
        const report = concat([...reports, reportJobs(context, deps.jobTable)])
        if (report.length > 0) await tell(report, io, execNode, deps.sink ?? null)
      }
      return [processSubs.own(stdout), io, execNode]
    } catch (err) {
      if (err instanceof ExitSignal) {
        const extra = diagnosticStderr(node, context)
        const merged = new Uint8Array(extra.length + err.stderr.length)
        merged.set(extra)
        merged.set(err.stderr, extra.length)
        err.stderr = merged
      }
      throw err
    } finally {
      context.frame.diagnostics = outer
      context.frame.reports = outerReports
      context.frame.errors = errors
      context.frame.spoken = spoken
    }
  } catch (err) {
    // `exit`, `return` or `break` ends the node as its last command did:
    // output consumers finish, rather than being cut off.
    await processSubs.close(!isUnwinding(err))
    throw err
  } finally {
    context.frame.processSub = previous
    context.frame.writers = writers
    context.frame.fd0 = fd0
  }
}

/** Run a `time` pipeline and report how long it took. Mirrors Python's `_run_timed`. */
async function runTimed(
  stream: Recurse,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack,
  // Where the statement writes: the pipeline writes there as it runs, and the
  // report follows what it wrote before the next statement runs. Unset
  // returns the report on the result.
  sink?: JobConsole,
): Promise<RedirectResult> {
  const session = context.session
  const started = performance.now()
  const portable = timedBy(node)
  const reported = (stderr: Uint8Array, timed: boolean): Uint8Array => {
    const elapsed = (performance.now() - started) / 1000
    const report = timingReport(elapsed, timed, session.env.TIMEFORMAT)
    const merged = new Uint8Array(stderr.length + report.length)
    merged.set(stderr)
    merged.set(report, stderr.length)
    return merged
  }
  const inner = node.namedChildren[0]
  let ran: readonly [ByteSource | null, IOResult, ExecutionNode]
  try {
    ran =
      inner === undefined
        ? [null, new IOResult(), new ExecutionNode({ command: '', exitCode: 0 })]
        : await stream(inner, context, stdin, callStack).then(
            async ([body, out, ranNode]) =>
              [await applyBarrier(body, out, BarrierPolicy.VALUE), out, ranNode] as const,
          )
  } catch (err) {
    // bash reports the time of a pipeline that `exit`, `break`, `continue`
    // or an error discarding the line leaves, though not of one `return`
    // leaves.
    if (portable !== null) {
      if (err instanceof ExitSignal) err.stderr = reported(err.stderr, portable)
      else if (err instanceof LoopSignal)
        err.io.stderr = reported(await err.io.materializeStderr(), portable)
    }
    throw err
  }
  const [stdout, io, execNode] = ran
  if (portable !== null) io.stderr = reported(await io.materializeStderr(), portable)
  if (sink !== undefined) return drained(sink, stdout, io, execNode)
  return [stdout, io, execNode]
}

/**
 * Run a command of assignments and redirects with no command name. Mirrors
 * Python's `_assign_then_open`.
 */
async function assignThenOpen(
  recurse: Recurse,
  redirected: (
    command: TSNodeLike | null,
    redirects: Redirect[],
    to: JobConsole | undefined,
  ) => Promise<RedirectResult>,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack,
): Promise<RedirectResult> {
  const session = context.session
  // Assignments with redirects among them and no command name
  // (`a=1 > f b=$a`): bash assigns in order, as an assignment statement
  // does, then opens the redirects with no command; one that fails fails
  // the line, the assignments standing, and else the status is the last
  // substitution's, a redirect's included.
  const subSeq = context.frame.cmdsubSeq
  let mergedIo = new IOResult()
  for (const child of node.namedChildren) {
    if (child.type !== NT.VARIABLE_ASSIGNMENT) continue
    const [, io] = await recurse(child, context, stdin, callStack, { ownDiagnostics: false })
    mergedIo = await mergedIo.merge(io)
  }
  const runner = redirectRunnerFor(node)
  const [, opened] =
    runner === null
      ? await redirected(null, commandRedirects(node), undefined)
      : await runner(noCommand, undefined, '', [])
  mergedIo = await mergedIo.merge(opened)
  mergedIo.exitCode =
    opened.exitCode !== 0 ? opened.exitCode : assignmentStatus(context.frame, subSeq)
  bindLastWord(session, [])
  return [
    null,
    mergedIo,
    new ExecutionNode({ command: getText(node), exitCode: mergedIo.exitCode }),
  ]
}

/** Run a subshell, its own shell, as bash forks one. Mirrors Python's `_fork_subshell`. */
async function forkSubshell(
  deps: ExecuteNodeDeps,
  sink: JobConsole | undefined,
  executeFn: ExecuteFn,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack,
): Promise<RedirectResult> {
  const session = context.session
  const { jobTable } = deps
  // A subshell is its own shell: background jobs started inside live
  // in a private job table (`$!`/`wait`/`kill` in the body see them;
  // the parent's table never does), mirroring bash's forked process.
  const subTable = jobTable.child()
  const abort = new AbortController()
  const subSignal =
    deps.signal === undefined ? abort.signal : AbortSignal.any([deps.signal, abort.signal])
  const subDeps = withOpts({ ...deps, signal: subSignal }, { jobTable: subTable })
  // The opts parameter is load-bearing, not decoration: a job started
  // inside the subshell body hands `handleBackground` its own console
  // and abort signal through it. Dropping it (a 4-parameter closure
  // still satisfies ExecuteNodeFn, since function parameters are
  // bivariant) would run the nested job against the enclosing job's
  // sink and signal instead.
  const subRecurse = (
    n: TSNodeLike,
    s: EvaluationContext,
    inp: ByteSource | null,
    cs: CallStack | null,
    opts?: ExecuteNodeOpts,
  ): Promise<RedirectResult> =>
    executeNode(
      withOpts(subDeps, opts),
      n,
      s,
      inp,
      cs,
      opts?.ownDiagnostics !== false,
      opts?.endsShell === true,
    )
  const subshellDeps = withOpts(
    {
      ...deps,
      // Its EXIT action runs as the subshell, which a stop ends.
      executeFn: (cmd, opts) =>
        executeFn(cmd, {
          ...opts,
          signal: opts.signal === undefined ? subSignal : AbortSignal.any([opts.signal, subSignal]),
        }),
    },
    { jobTable: subTable },
  )
  if (sink !== undefined) subshellDeps.sink = sink
  const child = childContext(context, null, stdin)
  const asProgram = isProgramInvocation(session)
  let subshellRan: RedirectResult | undefined
  // A body that is one nested shell (`( sh -c ... )`) is the subshell
  // itself, as bash execs it there.
  const statements = node.namedChildren.filter((c) => c.type !== NT.COMMENT)
  const execs =
    statements.length === 1 && statements[0] !== undefined && nestedShell(statements[0], session)
  const forked = (process: ProcessHandle): void => {
    child.session.processId = process.record.id.pid
    child.frame.shell = execs ? null : process
  }
  const run = async (): Promise<number> => {
    const body = () =>
      handleSubshell(subshellDeps, subRecurse, node.children, child, stdin, callStack)
    try {
      subshellRan = await setCurrentEvaluation(child, () =>
        asProgram ? setProgramInvocation(child.session, body) : body(),
      )
    } finally {
      await child.session.closeInputs()
    }
    return subshellRan[1].exitCode
  }
  if (session.holds.length > 0 && inPlace(node, session)) shareHolds(session, child.session)
  const owner = currentCaller().process
  if (context.frame.shell === null && owner !== null) {
    // The whole of what its runner runs (`( sleep 3; echo x ) &`) is the
    // runner itself, as bash forks a job's subshell once: it keeps the INT
    // its job ignores, and the captures it holds.
    shareHolds(session, child.session)
    forked(owner)
    const code = await run()
    return subshellRan ?? result(getText(node), { exitCode: code })
  }
  const process = startShell(
    subTable.processes,
    session,
    node.text,
    run,
    session.processId,
    () => {
      abort.abort()
    },
    forked,
  )
  const code = await process.reap(mergeSignals(deps.signal, context.frame.abortSignal) ?? null)
  reportReaped(context, [[process, code, node]])
  return subshellRan ?? result(getText(node), { exitCode: code })
}

/** Run a `((...))` command. Mirrors Python's `_run_arith`. */
async function runArith(
  node: TSNodeLike,
  context: EvaluationContext,
  executeFn: ExecuteFn,
  callStack: CallStack,
): Promise<RedirectResult> {
  const session = context.session
  const text = getText(node)
  const expr = await expandArith(node, context, executeFn, callStack)
  if (session.shellOptions.xtrace === true)
    context.frame.diagnostics.push(traceLine(`(( ${expr} ))`))
  let value: bigint
  try {
    value = await sessionArith(session, expr, callStack)
  } catch (err) {
    if (err instanceof PolicyDenied) return fail(text, `${shellVoice()}${err.message}\n`)
    if (!(err instanceof ArithError || err instanceof ReadonlyVariableError)) throw err
    if (err.inSubscript) throw err.signal()
    return fail(text, `${shellVoice()}${err instanceof ArithError ? '((: ' : ''}${err.message}\n`)
  }
  return result(text, { exitCode: value !== 0n ? 0 : 1 })
}

/**
 * Whether a command a construct runs on the shell itself may run there, as
 * the line's placement reads it: the gate answers nothing about it, or no
 * policy watches it at all, which the second answer says. One the gate
 * answers goes to the host with that answer, which its own gate reads rather
 * than asking again; one of a function body the construct runs (`node`
 * null) goes to the host whenever a policy watches it. `claimants` holds
 * each command's claimant by its statement's span, found once for the
 * construct, and `consumer` is what the name must resolve to: the shell's
 * own builtin, or a function the construct calls. Mirrors Python's
 * `_loop_command_admitted`.
 */
async function loopCommandAdmitted(
  deps: ExecuteNodeDeps,
  context: EvaluationContext,
  claimants: Map<string, Claimant | null>,
  name: string,
  words: readonly string[],
  node: TSNodeLike | null,
  consumer: Consumer,
): Promise<[boolean, boolean]> {
  const session = context.session
  const registry = deps.registry
  if (await loopCommandHeld(name, session, registry, context.frame.routing, consumer)) {
    return [false, true]
  }
  if (!(await registry.policies.watchesCommand(name, session.sessionId))) {
    return [true, false]
  }
  if (node === null) return [false, true]
  const span = `${String(node.startIndex)}:${String(node.endIndex)}`
  let claimant = claimants.get(span)
  if (claimant === undefined) {
    claimant = claimantFor(node, deps.handed)
    claimants.set(span, claimant)
  }
  const answer = await loopCommandGate(name, words, session, registry, deps.namespace, claimant)
  const [, asked, answers] = answer
  if (asked === null && answers.length === 0) return [true, true]
  context.frame.dryGate = { command: [name, ...words], claimant, answer }
  return [false, true]
}

/**
 * Run a line's statements on the session's shell (`handleLine`), writing
 * where the line's loop gives. Mirrors Python's _walk_line.
 */
async function walkLine(
  deps: ExecuteNodeDeps,
  context: EvaluationContext,
  callStack: CallStack,
  statements: readonly TSNodeLike[],
  stdin: ByteSource | null,
  sink: JobConsole,
): Promise<[ByteSource | null, IOResult, ExecutionNode, number | null]> {
  const called: ExecuteNodeDeps = { ...deps, sink }
  const stream = (
    n: TSNodeLike,
    s: EvaluationContext,
    i: ByteSource | null,
    cs: CallStack | null,
    opts?: ExecuteNodeOpts,
  ): Promise<RedirectResult> =>
    executeNode(
      withOpts(called, opts),
      n,
      s,
      i,
      cs,
      opts?.ownDiagnostics !== false,
      opts?.endsShell === true,
    )
  const run: BodyRun = (nodes, bound, leading, wrote) =>
    executeBody(called, stream, nodes, context, stdin, callStack, bound, leading, wrote)
  const claimants = new Map<string, Claimant | null>()
  const admit: CommandAdmit = (name, words, statement, consumer) =>
    loopCommandAdmitted(called, context, claimants, name, words, statement, consumer)
  return handleLine(run, statements, context, called.executeFn, callStack, admit, stdin)
}

/** Run a `for` or `select` over its expanded words. Mirrors Python's `_run_for`. */
async function runFor(
  deps: ExecuteNodeDeps,
  kind: NodeKind,
  node: TSNodeLike,
  run: BodyRun,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack,
  executeFn: ExecuteFn,
  sink: JobConsole | undefined,
): Promise<RedirectResult> {
  const session = context.session
  const registry = deps.registry
  const [variable, values, body] = getForParts(node)
  if (!isValidName(variable))
    return fail(kind, `${shellVoice()}\`${variable}': not a valid identifier\n`)
  const resolved =
    values === null
      ? positionalParams(session, callStack)
      : await commandScope(async () => {
          const classified = await expandAndClassify(
            values,
            context,
            executeFn,
            registry,
            session.cwd,
            callStack,
          )
          // The loop word list is consumed by the shell (WordPolicy.SHELL):
          // globs resolve to matches before iteration starts.
          return resolveGlobs(
            classified,
            registry,
            session.shellOptions.noglob === true,
            deps.namespace.sessionLinks(session),
            globOptions(session),
          )
        })
  const head = loopHead(node)
  if (kind === NodeKind.SELECT) {
    const signal = mergeSignals(deps.signal, context.frame.abortSignal)
    return callStack.loop(() =>
      handleSelect(run, variable, resolved, head, body, context, stdin, signal, sink),
    )
  }
  const claimants = new Map<string, Claimant | null>()
  const admit: CommandAdmit = (name, words, statement, consumer) =>
    loopCommandAdmitted(deps, context, claimants, name, words, statement, consumer)
  return callStack.loop(() =>
    handleFor(run, variable, resolved, head, body, context, executeFn, callStack, admit, stdin),
  )
}

/** Store a function definition on the session. Mirrors Python's `_define_function`. */
function defineFunction(
  node: TSNodeLike,
  session: SessionState,
  handed: HandOff | null,
): RedirectResult {
  const name = getFunctionName(node)
  if (session.readonlyFunctions.has(name)) {
    // `readonly -f f` froze the body: either definition syntax refuses
    // with `f: readonly function`, exit 1, and the old body stays,
    // pinned on 5.2.37.
    return fail(`function ${name}`, `${shellVoice()}${name}: readonly function\n`)
  }
  const source = getFunctionSource(node)
  const held = sessionEntry(session.functions, name)
  checkEnv(session, held === undefined ? 0 : entryBytes(name, held), entryBytes(name, source))
  session.functions[name] = source
  const row = session.lineNumber - 1
  session.functionSites.set(name, {
    source,
    mark: aliasMark(session, node.startPosition?.row ?? 0),
    origin: definedAt(node, handed),
    aliases: aliasView(session, node, aliasMark(session, readRow(node))),
    name: session.parseName ?? 'environment',
    row,
    lines:
      session.lineRows === null
        ? null
        : siteLines(session.lineRows, row - session.lineRow, getFunctionBody(node) ?? []),
  })
  return result(`function ${name}`)
}

/** Run an assignment statement's assignments in order. Mirrors Python's `_assign_all`. */
async function assignAll(
  recurse: Recurse,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack,
): Promise<RedirectResult> {
  const subSeq = context.frame.cmdsubSeq
  let mergedIo = new IOResult()
  for (const child of node.namedChildren) {
    if (child.type !== NT.VARIABLE_ASSIGNMENT) continue
    const [, io] = await recurse(child, context, stdin, callStack, { ownDiagnostics: false })
    mergedIo = await mergedIo.merge(io)
  }
  // The statement's status follows the last command substitution
  // performed across ALL its assignments, not the last child's.
  const code = assignmentStatus(context.frame, subSeq)
  mergedIo.exitCode = code
  return [null, mergedIo, new ExecutionNode({ command: getText(node), exitCode: code })]
}

/**
 * Walk one node. The scope and signal it runs under are bound into
 * `executeFn`, so a `$(...)` in a background job never dies of the caller's
 * abort. `set -n` stops every node at any depth, as GNU answers `if true;
 * then set -n; echo BAD; fi` with nothing; the program loop's own stop is
 * what silences `set -v` for the lines it never reads. `ownDiagnostics`:
 * whether a node drained into the sink flushes its own diagnostics; a
 * redirect's simple command leaves them for the redirect to put outside it.
 */
async function executeNodeBody(
  deps: ExecuteNodeDeps,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null,
  callStack: CallStack | null,
  lineHandle: LineHandle,
  ownDiagnostics = true,
): Promise<RedirectResult> {
  const session = context.session
  const inner = deps.executeFn
  const signal = deps.signal
  deps = {
    ...deps,
    lineHandle,
    executeFn: (cmd, opts) => {
      if (opts.lineHandle !== undefined) return inner(cmd, opts)
      const merged = mergeSignals(signal, opts.signal)
      return inner(cmd, {
        ...opts,
        lineHandle,
        ...(merged !== undefined ? { signal: merged } : {}),
      })
    },
  }
  const { sink, ...captureDeps } = deps
  const recurse = (
    n: TSNodeLike,
    s: EvaluationContext,
    i: ByteSource | null,
    cs: CallStack | null,
    opts?: ExecuteNodeOpts,
  ): Promise<RedirectResult> =>
    executeNode(
      withOpts(captureDeps, opts),
      n,
      s,
      i,
      cs,
      opts?.ownDiagnostics !== false,
      opts?.endsShell === true,
    )
  const stream =
    sink === undefined
      ? recurse
      : (
          n: TSNodeLike,
          s: EvaluationContext,
          i: ByteSource | null,
          cs: CallStack | null,
          opts?: ExecuteNodeOpts,
        ): Promise<RedirectResult> =>
          executeNode(
            withOpts(deps, opts),
            n,
            s,
            i,
            cs,
            opts?.ownDiagnostics !== false,
            opts?.endsShell === true,
          )

  const { dispatch, registry, jobTable } = deps
  // Capture the walker's session before any await; a concurrent line's
  // ambient frame cannot identify this node's nested evaluations.
  const executeFn: ExecuteFn = (cmd, opts) => deps.executeFn(cmd, { context, ...opts })
  const kind = nodeKind(node)
  const scope = scopeKind(node, kind)
  // A root run on a caller's frames is the caller's own line (eval,
  // source, an alias, `$( )`); one given none is a shell of its own.
  const inline = callStack !== null
  callStack ??= new CallStack(session.shellNesting)

  if (session.shellOptions.noexec === true) {
    return [null, new IOResult(), new ExecutionNode({ command: '', exitCode: 0 })]
  }
  if (deps.signal?.aborted === true || context.frame.abortSignal?.aborted === true) {
    throw makeAbortError(
      deps.signal?.aborted === true ? deps.signal : (context.frame.abortSignal ?? undefined),
    )
  }
  session.errexitImmune = false
  // The command whose line bash numbers diagnostics and `$LINENO` by.
  if (node.type !== NT.PROGRAM) session.lineNode = node

  // A sink turns this walk from "return your output" into "write your
  // output". Sequencing constructs pass it to their children so each
  // statement lands as it finishes, a pipeline streams its last stage
  // and a timed one writes before its report; everything else runs
  // unchanged and has its result drained here. Only these kinds inherit
  // a sink, so capture sites keep receiving their output as a value.
  if (
    sink !== undefined &&
    !STREAMING_KINDS.has(kind) &&
    kind !== NodeKind.COMMAND &&
    kind !== NodeKind.PIPELINE &&
    kind !== NodeKind.TIMED &&
    kind !== NodeKind.REDIRECT &&
    kind !== NodeKind.VAR_ASSIGN &&
    kind !== NodeKind.VAR_ASSIGNS
  ) {
    return drained(sink, ...(await recurse(node, context, stdin, callStack, { ownDiagnostics })))
  }

  const captured: ExecuteNodeDeps = { ...captureDeps, executeFn }
  const called: ExecuteNodeDeps = sink === undefined ? captured : { ...captured, sink }
  const redirected = (
    command: TSNodeLike | null,
    redirects: Redirect[],
    to: JobConsole | undefined,
  ): Promise<RedirectResult> =>
    runRedirected(
      to === sink ? called : to === undefined ? captured : { ...captured, sink: to },
      recurse,
      command,
      redirects,
      jobTable.processes,
      context,
      stdin,
      callStack,
    )

  if (kind === NodeKind.TIMED) {
    return runTimed(stream, node, context, stdin, callStack, sink)
  }

  if (kind === NodeKind.COMMENT) {
    return [null, new IOResult(), new ExecutionNode({ command: '', exitCode: 0 })]
  }

  if (kind === NodeKind.PROGRAM) {
    const pending = redirectSyntaxFor(node)
    const statements = node.namedChildren.filter((child) => child.type !== NT.COMMENT)
    const last = statements.at(-1)
    if (pending.length > 0 && last === undefined) {
      return redirected(null, [...pending], sink)
    }
    const programRecurse: Recurse =
      pending.length > 0 && last !== undefined
        ? (child, current, given, stack, options) =>
            recurseReassociated(
              captured,
              recurse,
              pending,
              last,
              jobTable.processes,
              child,
              current,
              given,
              stack,
              options,
            )
        : recurse
    return executeProgram(
      called,
      programRecurse,
      node,
      context,
      stdin,
      callStack,
      inline,
      pending.length > 0
        ? null
        : (body, given, to) => walkLine(captured, context, callStack, body, given, to),
    )
  }

  if (kind === NodeKind.COMMAND && !node.children.some((c) => c.type === NT.COMMAND_NAME)) {
    const ran = await assignThenOpen(recurse, redirected, node, context, stdin, callStack)
    return sink === undefined ? ran : drained(sink, ...ran)
  }

  const own =
    kind === NodeKind.COMMAND && redirectRunnerFor(node) === null ? commandRedirects(node) : []
  if (own.length > 0) {
    const ran = await redirected(node, own, sink)
    return sink === undefined ? ran : drained(sink, ...ran)
  }

  if (kind === NodeKind.COMMAND) {
    const expanded: ExpandedWords = { words: null }
    let made: ExecutionNode | null = null
    try {
      const ran = await commandScope(() =>
        executeCommand(called, recurse, node, context, stdin, callStack, expanded),
      )
      made = ran[2]
      return sink === undefined ? ran : await drained(sink, ...ran)
    } catch (err) {
      // SIGPIPE ends a program alone; a builtin or a function writes as the
      // shell, which dies. When the shell ignores PIPE the write fails
      // instead: a builtin says so as the shell and ends with 1, a program
      // in its own words with its own status (`brokenPipe`), and the shell
      // goes on. What the head expanded to decides (`$cmd` naming printf is
      // the shell's); a command that never expanded (an alias) leaves it to
      // its caller.
      if (!(err instanceof PipeClosed) || expanded.words === null) throw err
      const said = made?.stderr ?? new Uint8Array()
      const program = forks(node, session, expanded.words)
      const broken = brokenPipe(expanded.words, session, program)
      if (broken === null) {
        if (!program) throw err
        // The signal ends the process the program runs as, when it is the
        // shell's own (`xargs`'s child, `exec`) or one a runtime took for it
        // (`ProcessHandle.take`).
        const runner = currentCaller().process
        if (runner !== null && (runner.record.program || runsInPlace(runner, session, node))) {
          runner.programSignaled(SIGPIPE)
        }
        return [
          null,
          new IOResult({ exitCode: SIGPIPE_STATUS }),
          new ExecutionNode({ command: getText(node), exitCode: SIGPIPE_STATUS, stderr: said }),
        ]
      }
      const [stderr, status] = broken
      const failed: [ByteSource | null, IOResult, ExecutionNode] = [
        null,
        new IOResult({ exitCode: status, stderr: stderr.byteLength > 0 ? stderr : null }),
        new ExecutionNode({
          command: getText(node),
          exitCode: status,
          stderr: concat([said, stderr]),
        }),
      ]
      if (sink === undefined) return failed
      try {
        return await drained(sink, ...failed)
      } catch (error) {
        if (!(error instanceof PipeClosed)) throw error
        // Its stderr is the closed pipe too (`{ echo; } 2>&1`): the message
        // is lost, as bash's is.
        logger.debug?.(`${expanded.words[0] ?? ''}: its stderr is the closed pipe`)
        return [null, new IOResult({ exitCode: status }), failed[2]]
      }
    }
  }

  if (scope === ScopeKind.PIPELINE) {
    // `! a | b` parses as pipeline(negated_command(a), b), and a redirect
    // followed by `|` closes over everything to its left, so the stages
    // are read the way bash reads them rather than as the parse nested
    // them (see getPipelineStages).
    const ran = await runPipeline(
      called,
      recurse,
      getPipelineStages(node),
      context,
      stdin,
      callStack,
      jobTable.processes,
    )
    return sink === undefined ? ran : drained(sink, ...ran)
  }

  if (kind === NodeKind.LIST) {
    const [left, op, right] = getListParts(node)
    return handleConnection(
      stream,
      left,
      op,
      right,
      context,
      stdin,
      callStack,
      executeFn,
      sink ?? null,
    )
  }

  if (kind === NodeKind.REDIRECT) {
    const [command, redirects] = getRedirects(node)
    let ran: RedirectResult
    try {
      ran = await redirected(command, redirects, sink)
    } finally {
      // A line of redirects alone clears `$_` once they are opened, so a
      // target may still name it (`>"$_"`).
      if (command === null) bindLastWord(session, [])
    }
    return sink === undefined ? ran : drained(sink, ...ran)
  }

  if (scope === ScopeKind.FORK) {
    return forkSubshell(captureDeps, sink, executeFn, node, context, stdin, callStack)
  }

  if (kind === NodeKind.ARITH) {
    return runArith(node, context, executeFn, callStack)
  }

  const run: BodyRun = (nodes, bound, leading, wrote) =>
    executeBody(called, stream, nodes, context, stdin, callStack, bound, leading, wrote)

  if (kind === NodeKind.COMPOUND) return run(node.namedChildren)

  const claimants = new Map<string, Claimant | null>()
  const admit: CommandAdmit = (name, words, statement, consumer) =>
    loopCommandAdmitted(deps, context, claimants, name, words, statement, consumer)

  if (kind === NodeKind.IF) {
    const [branches, elseBody] = getIfBranches(node)
    return handleIf(run, branches, elseBody, context, executeFn, callStack, admit)
  }

  if (scope === ScopeKind.REPEATED) {
    if (kind === NodeKind.CFOR) {
      const [exprs, body] = getCforParts(node)
      return callStack.loop(() =>
        handleCfor(run, exprs, body, context, executeFn, callStack, admit, stdin),
      )
    }
    if (kind === NodeKind.FOR || kind === NodeKind.SELECT) {
      return runFor(deps, kind, node, run, context, stdin, callStack, executeFn, sink)
    }
    const [test, body] = getWhileParts(node)
    return callStack.loop(() =>
      handleWhile(
        run,
        test,
        body,
        context,
        executeFn,
        callStack,
        kind === NodeKind.UNTIL,
        admit,
        stdin,
      ),
    )
  }

  if (kind === NodeKind.CASE) {
    if (session.shellOptions.xtrace === true)
      context.frame.diagnostics.push(traceLine(caseHead(node)))
    const word = await expandNode(getCaseWord(node), context, executeFn, callStack)
    return handleCase(run, word, getCaseItems(node), context, executeFn, callStack, admit, stdin)
  }

  if (scope === ScopeKind.DEFERRED) {
    return defineFunction(node, session, deps.handed ?? null)
  }

  if (kind === NodeKind.DECLARATION) {
    const declared: ExpandedWords = { words: null }
    const ran = await commandScope(() =>
      executeDeclaration(node, context, executeFn, registry, deps.namespace, callStack, declared),
    )
    bindLastWord(session, declared.words ?? [])
    return ran
  }

  if (kind === NodeKind.UNSET) {
    return commandScope(async () => {
      const args = await unsetWords(node, context, executeFn, registry, deps.namespace, callStack)
      const unset = await handleUnset(args, context, executeFn, callStack)
      bindLastWord(session, ['unset', ...args])
      return unset
    })
  }

  if (kind === NodeKind.TEST) {
    // The shell's own `[[`, which no command gate admits: it is admitted by
    // its own name on what it tests.
    const signal = mergeSignals(deps.signal, context.frame.abortSignal)
    const claimant = claimantFor(node, deps.handed)
    const admitted = (words: string[]): Promise<Admitted> =>
      admitTest('[[', words, session, registry, deps.namespace, signal, claimant)
    const tree = await expandDoubleBracket(node, context, executeFn, callStack)
    return handleTest(
      dispatch,
      deps.namespace,
      tree,
      session,
      '[[',
      admitted,
      signal,
      undefined,
      stdin,
    )
  }

  if (kind === NodeKind.NEGATED) {
    const inner = getNegatedCommand(node)
    // A bare `!` negates the empty command, which succeeds.
    if (inner === null)
      return negated(
        null,
        new IOResult(),
        new ExecutionNode({ command: '', exitCode: 0 }),
        context,
        node,
      )
    const [stdout, io, execNode] = await ignoringErrexit(context.session, () =>
      stream(inner, context, stdin, callStack),
    )
    return negated(stdout, io, execNode, context, inner)
  }

  if (kind === NodeKind.VAR_ASSIGN) {
    const assigned = await executeAssignment(
      node,
      context,
      executeFn,
      registry,
      deps.namespace,
      callStack,
    )
    bindLastWord(session, [])
    return assigned
  }

  if (kind === NodeKind.VAR_ASSIGNS) {
    return assignAll(recurse, node, context, stdin, callStack)
  }

  // Constructs the parser accepts but the executor cannot honor
  // (future grammar additions).
  return fail(node.text, `${shellVoice()}${node.type}: not supported\n`, 2)
}
