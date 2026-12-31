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

import { shellVoice } from '../../../shell/voice.ts'
import type { JobConsole } from '../../../shell/console/index.ts'
import { DISPATCH_BUILDERS } from '../../../commands/builtin/generic/crossmount/constants.ts'
import { messagesSilenced } from '../../../commands/builtin/generic/rg.ts'
import type { WalkScopeCharge } from '../../../commands/types.ts'
import type { WalkFileCharge } from '../../planner/types.ts'
import type { OperandOrigin } from '../../../commands/builtin/generic/crossmount/types.ts'
import { runDispatch } from '../../../commands/builtin/generic_bind/dispatch.ts'
import { IncompatibleSearchGrammar, UsageError } from '../../../commands/errors.ts'
import { isStdin } from '../../../commands/builtin/utils/stream.ts'
import { specOf } from '../../../commands/spec/builtins.ts'
import { FlagView } from '../../../commands/spec/flag_view.ts'
import type { CommandSpec, FlagValue } from '../../../commands/spec/types.ts'
import {
  failureExitCode,
  inputFailExitCode,
  readFailExitCode,
} from '../../../commands/spec/usage.ts'
import { clearProgramInvocation, sessionAccess } from '../../../context/session_context.ts'
import { enoent, isWalkError, walkRefusal } from '../../../errors/fs.ts'
import { formatFsError } from '../../../errors/render.ts'
import { CommandTimeoutError, WalkLimitError } from '../../../errors/types.ts'
import { PipeClosed } from '../../../io/errors.ts'
import { PROCESS_DEPTH_LIMIT } from '../../../execution/constants.ts'
import type { ProcessTable } from '../../../execution/process/table.ts'
import { type ByteSource, IOResult } from '../../../io/types.ts'
import { SyncModeNotImplementedError } from '../../../machine/sync/errors.ts'
import type { EntryGate } from '../../../policy/types.ts'
import { configuredWalkBound, walkBound } from '../../../policy/builtin/output_cap.ts'
import type { FindExpr } from '../../../rs/find.ts'
import type { Runtime } from '../../../runtime/base.ts'
import { ProgramBudget } from '../../code_mode/limits.ts'
import { boundFunctions } from '../../tools/functions.ts'
import type { CLIShell } from '../../tools/types.ts'
import { CODE_MODE_RUNTIME, isCodeModeRuntime } from '../../../runtime/mixin.ts'
import { StoredValues } from '../../../runtime/stored.ts'
import type { DispatchFn, RouteDecision, ShellFn } from '../../../runtime/types.ts'
import { WorkspaceRuntime } from '../../../runtime/workspace.ts'
import { encodeText } from '../../../shell/bytes.ts'
import { CANNOT_EXECUTE_STATUS, NOT_FOUND_STATUS } from '../../../shell/constants.ts'
import { type Limit, PathSpec } from '../../../types.ts'
import type { FollowOperands } from '../../../view/types.ts'
import type { EvaluationContext } from '../../evaluation.ts'
import type { ExecuteFn } from '../../expand/types.ts'
import { Files } from '../../files.ts'
import { MountCommandAmbiguous, MountCommandUnsupported } from '../../mount/errors.ts'
import type { MountEntry } from '../../mount/mount.ts'
import type { Namespace } from '../../mount/namespace/namespace.ts'
import type { MountRegistry } from '../../mount/registry.ts'
import { ownRecord, type SessionState } from '../../session/session.ts'
import { envSnapshot, sessionView } from '../../session/state.ts'
import { ExecutionNode } from '../../types.ts'
import { parseFlags } from './flags.ts'
import { respelled } from './grammar.ts'
import type { ProgramInput } from './types.ts'
import { makeAbortError, mergeSignals } from '../../../stdlib/asyncio.ts'

export interface RunOnMountCtx {
  admission: EntryGate | null
  registry: MountRegistry
  context: EvaluationContext
  dispatch: DispatchFn
  namespace?: Namespace
  signal?: AbortSignal
  executeFn?: ExecuteFn
  // The line's operand resolution, for the command's globs.
  follow?: FollowOperands
  operandOrigin?: OperandOrigin
  // Where the command's statement writes; an `-exec` run's stderr goes there in order.
  sink?: JobConsole
  // The workspace's processes, which each `-exec` run of a find joins.
  processes?: ProcessTable
}

/**
 * The entry point a command handler runs a nested line through (`opts.shell`):
 * the line runs in the calling command's own session, under its signal,
 * reading the input it is handed. It is the shell's own line, as `sh -c` runs
 * one, so a failure in it is not reported in the words of the program that
 * started the handler (`nohup`, `env`). Mirrors Python's `nested_shell`.
 */
export function nestedShell(
  executeFn: ExecuteFn,
  session: SessionState,
  signal: AbortSignal | undefined,
): ShellFn {
  return (line: string, stdin: ByteSource | null = null) =>
    clearProgramInvocation(() =>
      executeFn(line, {
        sessionId: session.sessionId,
        session,
        stdin,
        ...(signal !== undefined ? { signal } : {}),
      }),
    )
}

/**
 * The entry point a program's function calls run their lines through: the
 * program's session one process deeper, so a call that starts a program of
 * its own (a functions file's `python3`) runs as the caller's child and never
 * waits for the worker the caller holds. A call past `PROCESS_DEPTH_LIMIT`
 * fails, as a spawn there does, so a function that calls itself cannot
 * start programs without end. Mirrors Python's `call_shell`.
 *
 * @param executeFn runs a line in a session.
 * @param session the session the calling program runs in.
 * @param signal stops the calls with the program.
 */
export function callShell(
  executeFn: ExecuteFn,
  session: SessionState,
  signal: AbortSignal | undefined,
): CLIShell {
  return (line, cliCall, child) => {
    if (session.processDepth >= PROCESS_DEPTH_LIMIT) {
      const said = `process nesting limit (${String(PROCESS_DEPTH_LIMIT)}) reached\n`
      return Promise.resolve(new IOResult({ exitCode: 1, stderr: encodeText(said) }))
    }
    const stop = mergeSignals(signal, child)
    return executeFn(line, {
      sessionId: session.sessionId,
      session: session.fork({ processDepth: session.processDepth + 1 }),
      ...(cliCall ? { cliCall } : {}),
      ...(stop !== undefined ? { signal: stop } : {}),
    })
  }
}

/**
 * find's start points: the path operands typed before its expression.
 * The expression's start is mirage-rs's, so a word inside it (an `-exec`
 * command word, a `-newer` reference) is never a start point even when
 * the rest slot's PATH kind would have read it as one. Only the head is
 * parsed against the spec, so what it yields as path operands is exactly
 * the start points.
 */
export function findStartPoints(
  argv: readonly (string | PathSpec)[],
  start: number,
  spec: CommandSpec | null,
  cwd: string,
): PathSpec[] {
  const head = argv.slice(0, start)
  return parseFlags(head, spec, 'find', cwd).paths
}

/**
 * Build the recorded execution node, materializing any streamed stderr.
 *
 * The node is a recorded artifact, so the live lazy stderr is materialized
 * to concrete bytes here, and the bytes stay on `io` so the caller still
 * reads them. A result whose fields fill in as its output drains (a
 * runtime's run) brings the node up to date once they have. Mirrors
 * Python's `exec_node`.
 *
 * @param command original command text for the record.
 * @param io the command's result, whose stderr and status the node carries.
 * @param paths the classified path operands.
 */
export async function execNode(
  command: string,
  io: IOResult,
  paths: PathSpec[] = [],
): Promise<ExecutionNode> {
  const node = new ExecutionNode({
    command,
    stderr: await io.materializeStderr(),
    exitCode: io.exitCode,
    paths,
  })
  const state = io.output
  if (state !== null && !state.settled) {
    state.callbacks.push(() => {
      settled(node, io)
    })
  }
  return node
}

/** Record what a result settled as its output drained. Mirrors Python's `_settled`. */
function settled(node: ExecutionNode, io: IOResult): void {
  node.exitCode = io.exitCode
  if (io.stderr instanceof Uint8Array) node.stderr = io.stderr
}

/** The 126 result for a command no runtime accepted. */
export function admissionDenial(cmdName: string): IOResult {
  const msg = `${cmdName}: no runtime accepted this line\n`
  return new IOResult({ exitCode: CANNOT_EXECUTE_STATUS, stderr: encodeText(msg) })
}

/**
 * Resolve a command against the line's routing decision: its binding,
 * or the decision's fallback when no entry captures it. A resolved
 * WorkspaceRuntime means the executor serves the command itself (the
 * workspace runtime has no interpreter entry point); null means no runtime
 * accepted it: exit 126, "no runtime accepted this line", like a shell
 * refusing to exec.
 */
function lineRuntimeFor(
  cmdName: string,
  routingDecision: RouteDecision<Runtime>,
): [Runtime | undefined, IOResult | null] {
  const runtime = Object.hasOwn(routingDecision.bindings, cmdName)
    ? routingDecision.bindings[cmdName]
    : routingDecision.fallback
  if (runtime === null || runtime === undefined) return [undefined, admissionDenial(cmdName)]
  if (runtime instanceof WorkspaceRuntime) return [undefined, null]
  return [runtime, null]
}

// Run one already-parsed command on the mount that owns its paths. The shared
// single-mount execution tail: mount resolution, session-mode checks, runCommand,
// filesystem-error formatting, ls/find post-processing, and read/write key
// prefixing. handleCommand uses it for the normal path, and passes it (bound)
// to the cross-mount runners so each operand executes natively on its owning
// mount. `resolveHint` names the path whose mount runs the command, ahead of
// the first of `paths`: a stream command in stdin mode has none, and awk over
// operands on several mounts runs where its first file lives. A pre-resolved
// `mount` skips resolution and session-mode checks, which the caller already
// performed.
export async function runOnMount(
  ctx: RunOnMountCtx,
  cmdName: string,
  paths: PathSpec[],
  texts: string[],
  flagKwargs: Record<string, FlagValue>,
  opts: {
    signal?: AbortSignal
    stdin?: ByteSource | null
    resolveHint?: PathSpec | null
    mount?: MountEntry | null
    // The words after the command name, as the line spelled them; absent for
    // a run split out of a line.
    argv?: readonly string[]
    // find's expression, parsed once for the line, which its handler reads in
    // place of `texts`.
    find?: FindExpr
    // The operand whose walk a run split out of a cross-mount search carries on.
    walkRoot?: string
    chargeWalkRead?: WalkScopeCharge
    chargeWalkFile?: WalkFileCharge
    builtinSearch?: boolean
    // The flags go by the builtin's names, as those of a line over several
    // mounts do; a mount whose own command declares them otherwise is handed
    // them by its names (`respelled`).
    builtinFlags?: boolean
    beforeProgram?: ProgramInput | undefined
    env?: Record<string, string>
  } = {},
): Promise<[ByteSource | null, IOResult]> {
  const { registry, context, dispatch, namespace } = ctx
  const session = context.session
  const hint = opts.resolveHint ?? null
  let mount = opts.mount ?? null
  const first = paths[0]
  let noMessages = false
  if (opts.builtinSearch === true) {
    const view = new FlagView(flagKwargs, specOf(cmdName))
    noMessages = cmdName === 'rg' ? messagesSilenced(view) : view.asBool('no_messages')
  }
  if (opts.builtinSearch === true && first !== undefined && !isStdin(first)) {
    const error =
      first.walkError !== null
        ? walkRefusal(first)
        : namespace?.sessionLinks(session).visible(first) === false
          ? enoent(first)
          : null
    if (error !== null) {
      return [
        null,
        new IOResult({
          exitCode: inputFailExitCode(cmdName, error),
          stderr: noMessages ? null : formatFsError(cmdName, error, paths),
        }),
      ]
    }
  }
  const stdinSearch = opts.builtinSearch === true && first !== undefined && isStdin(first)
  if (mount === null && !stdinSearch) {
    const resolvePaths = hint !== null ? [hint] : paths
    try {
      mount = await registry.resolveMount(
        cmdName,
        resolvePaths,
        session.cwd,
        opts.argv,
        sessionAccess(session),
      )
    } catch (err) {
      if (err instanceof MountCommandUnsupported || err instanceof MountCommandAmbiguous) {
        const errBytes = encodeText(`${err.message}\n`)
        return [null, new IOResult({ exitCode: failureExitCode(cmdName), stderr: errBytes })]
      }
      throw err
    }
    if (mount === null) {
      const errBytes = encodeText(`${shellVoice()}${cmdName}: command not found`)
      return [null, new IOResult({ exitCode: NOT_FOUND_STATUS, stderr: errBytes })]
    }
  }

  const routing = context.frame.routing
  if (routing === undefined) throw new Error(`${cmdName}: run outside a routed line`)
  const [lineRuntime, denial] = lineRuntimeFor(cmdName, routing)
  if (denial !== null) return [null, denial]

  const signal = mergeSignals(mergeSignals(ctx.signal, ctx.context.frame.abortSignal), opts.signal)
  // A leaf that resumes here after the caller aborted must not reach a
  // mount handler: eager write handlers do not read the signal, and a
  // cancelled `rm` must not run.
  if (signal?.aborted === true) throw makeAbortError(signal)
  const access = sessionAccess(session)
  const vfs = new Files(
    dispatch,
    namespace === undefined ? null : namespace.readers(() => session.visibility),
    null,
    { follow: ctx.follow ?? null, logOps: false },
  )
  try {
    // A composed stdin operand has no mount and no backend handler. Keep
    // its builtin flags with the builtin handler even from a private cwd.
    const own =
      opts.builtinSearch === true || opts.builtinFlags === true
        ? (mount?.ownGrammar(cmdName) ?? null)
        : null
    // Neither a merged input nor a hidden path belongs to this handler.
    const merged = own !== null && opts.stdin != null && (first === undefined || isStdin(first))
    const hidden =
      own !== null && paths.some((path) => namespace?.sessionLinks(session).visible(path) === false)
    if (stdinSearch || merged || hidden) {
      const builder = DISPATCH_BUILDERS.get(cmdName)
      if (builder === undefined) throw new Error(`No dispatch builder for ${cmdName}`)
      return await runDispatch(
        stdinSearch || merged ? { ...builder, streams: true } : builder,
        paths,
        texts,
        flagKwargs,
        dispatch,
        session.cwd,
        vfs,
        opts.stdin ?? null,
        signal,
        [],
        ctx.follow,
        registry.ids,
        undefined,
        opts.env === undefined ? envSnapshot(session) : ownRecord(opts.env),
        ctx.executeFn === undefined ? undefined : nestedShell(ctx.executeFn, session, signal),
      )
    }
    if (mount === null) throw new Error(`Missing mount for ${cmdName}`)
    if (own !== null) {
      if (opts.builtinSearch === true && hint !== null && first !== undefined && paths.length === 1)
        // It opens the file a link leads to by its own key, and names it as the
        // link.
        paths = [
          new PathSpec({
            virtual: hint.virtual,
            directory: hint.directory,
            vfsPath: hint.vfsPath,
            rawPath: first.rawPath,
          }),
        ]
      // A search with no operand names its files from the cwd, which is how a
      // command of the mount's own is told it has none.
      paths = paths.filter((path) => path.rawPath !== '')
      const said = respelled(
        cmdName,
        own,
        flagKwargs,
        texts,
        paths,
        session.cwd,
        opts.beforeProgram?.flags,
      )
      if (said === null) {
        const refused = new IncompatibleSearchGrammar(cmdName, paths[0]?.rawPath ?? mount.prefix)
        if (opts.builtinSearch === true) throw refused
        const stderr = encodeText(`${refused.message}\n`)
        return [null, new IOResult({ exitCode: failureExitCode(cmdName), stderr })]
      }
      texts = said.texts
      flagKwargs = said.flagKwargs
    }
    const target = mount
    const charge = opts.chargeWalkFile
    const chargeRead = opts.chargeWalkRead
    const limit = (declared: Limit | null): number =>
      walkBound(target, cmdName, declared, registry.commandLimits, session.commandLimits)
    const ownerLimit =
      charge === undefined && chargeRead === undefined
        ? -1
        : configuredWalkBound(target, cmdName, registry.commandLimits, session.commandLimits)
    if (ownerLimit >= 0 && charge?.checkOwner(ownerLimit) === false)
      return [null, new IOResult({ exitCode: 2 })]
    const stored =
      registry.stored.get(session.sessionId) ??
      new StoredValues(registry.maxEnv, registry.storedBacking?.(session.sessionId))
    registry.stored.set(session.sessionId, stored)
    return await mount.runCommand(
      cmdName,
      paths,
      texts,
      flagKwargs,
      {
        admission: ctx.admission,
        ids: registry.ids,
        stdin: (own === null ? null : opts.beforeProgram?.stdin?.slice()) ?? opts.stdin ?? null,
        cwd: PathSpec.fromStrPath(session.cwd),
        vfs,
        env: opts.env === undefined ? envSnapshot(session) : ownRecord(opts.env),
        session: sessionView(session, context.frame.diagnostics),
        ...(registry.sessionProcesses === undefined
          ? {}
          : { processes: registry.sessionProcesses(session) }),
        runtime: {
          execAllowed: registry.isExecAllowed(access),
          execPathAllowed: (virtual: string) => registry.execAllowedAt(virtual, access),
          ...(lineRuntime !== undefined
            ? { bound: lineRuntime, settle: () => registry.settle(lineRuntime) }
            : {}),
          ...(lineRuntime !== undefined && isCodeModeRuntime(lineRuntime)
            ? { budget: new ProgramBudget(registry.codeModeLimits, context.frame.codeControl) }
            : {}),
          ...(context.frame.codeControl ? { codeControl: context.frame.codeControl } : {}),
          ...(lineRuntime !== undefined &&
          isCodeModeRuntime(lineRuntime) &&
          ctx.executeFn !== undefined
            ? boundFunctions(
                registry,
                session,
                callShell(ctx.executeFn, session, signal),
                isCodeModeRuntime(lineRuntime) && lineRuntime[CODE_MODE_RUNTIME] === 'monty',
              )
            : {}),
          codeMode: registry.codeMode,
          stored,
        },
        ...(signal !== undefined ? { signal } : {}),
        ...(ctx.executeFn !== undefined
          ? { shell: nestedShell(ctx.executeFn, session, signal) }
          : {}),
        ...(opts.argv !== undefined ? { argv: opts.argv } : {}),
        ...(opts.find !== undefined ? { find: opts.find } : {}),
        ...(opts.walkRoot !== undefined ? { walkRoot: opts.walkRoot } : {}),
        ...(chargeRead === undefined
          ? {}
          : {
              chargeWalkRead: (scope, limit, read, separate) => {
                chargeRead(scope, limit, read, ownerLimit >= 0, separate)
              },
            }),
      },
      opts.builtinSearch === true && own === null,
      opts.builtinSearch === true ? hint : null,
      charge === undefined
        ? undefined
        : (declared) => charge.chargeHandler(ownerLimit >= 0 ? ownerLimit : limit(declared)),
    )
  } catch (err) {
    if (opts.builtinSearch === true && err instanceof WalkLimitError) {
      return [
        null,
        new IOResult({
          exitCode: 2,
          stderr: noMessages ? null : encodeText(`${cmdName}: ${err.message}\n`),
        }),
      ]
    }
    // Command-owned usage errors (extra operands, missing patterns) become
    // this command's IOResult so the rest of the line keeps running, like a
    // real shell (#452).
    if (err instanceof UsageError) {
      return [
        null,
        new IOResult({
          exitCode: err.exitCode,
          stderr: encodeText(`${err.message}\n`),
        }),
      ]
    }
    // A limit timeout is not a filesystem failure: let it reach the
    // workspace-level handler that answers with exit 124. A write into a
    // pipe whose reader has gone is SIGPIPE, which the executor answers for
    // the writer.
    if (
      err instanceof CommandTimeoutError ||
      err instanceof IncompatibleSearchGrammar ||
      err instanceof PipeClosed ||
      err instanceof SyncModeNotImplementedError ||
      (err instanceof Error && err.name === 'AbortError')
    )
      throw err
    return [
      null,
      new IOResult({
        exitCode:
          opts.builtinSearch === true
            ? inputFailExitCode(cmdName, err)
            : readFailExitCode(cmdName, err),
        stderr: noMessages && isWalkError(err) ? null : formatFsError(cmdName, err, paths),
      }),
    ]
  }
}
