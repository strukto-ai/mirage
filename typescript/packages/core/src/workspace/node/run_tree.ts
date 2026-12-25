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

import { guardOutput } from '../../commands/builtin/utils/limit.ts'
import type { RedirectResult } from '../../context/session_context.ts'
import { setAdmission } from '../../context/session_context.ts'
import { CommandTimeoutError } from '../../errors/types.ts'
import type { ByteSource } from '../../io/types.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { LineSelection, postExecuteGate, decisionOf, renderDeny } from '../../policy/index.ts'
import type { Claimant, RouteContext } from '../../policy/types.ts'
import { applyBarrier, BarrierPolicy } from '../../shell/barrier.ts'
import { encodeText } from '../../shell/bytes.ts'
import type { CallStack } from '../../shell/call_stack.ts'
import { Channel, Terminal } from '../../shell/console/index.ts'
import { inputSubstitutionRedirect } from '../../shell/helpers.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { Limit, PathSpec } from '../../types.ts'
import { mergeSignals } from '../../utils/abort.ts'
import { concat } from '../../utils/bytes.ts'
import type { EvaluationContext } from '../evaluation.ts'
import { toScope } from '../executor/builtins/scope.ts'
import { handleRedirect } from '../executor/redirect.ts'
import { expandRedirect } from '../expand/redirects.ts'
import type { ExecuteFn } from '../expand/types.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { ExecutionNode } from '../types.ts'
import { isControlFlowError } from '../workspace/failure.ts'
import { admit, Admitted } from './admission.ts'
import type { ExecuteNodeDeps } from '../executor/deps.ts'
import { executeNode } from './execute_node.ts'
import { claimantFor } from './occurrence.ts'

export async function runCommandTree(
  deps: ExecuteNodeDeps,
  node: TSNodeLike,
  context: EvaluationContext,
  stdin: ByteSource | null = null,
  commandSubstitution = false,
  // The frames of the caller the tree runs in place of (`eval`), null for
  // a line of its own.
  callStack: CallStack | null = null,
  // The words the shell expanding the substitution expanded the lone input
  // redirect's file name to, glob marks kept; null expands the redirect's own.
  read: readonly string[] | null = null,
): Promise<RedirectResult> {
  const redirect = commandSubstitution ? inputSubstitutionRedirect(node) : null
  let result: RedirectResult
  if (redirect === null) {
    result = await executeNode(deps, node, context, stdin, callStack)
  } else {
    const { signal, lineHandle } = deps
    const executeFn: ExecuteFn = (cmd, opts) => {
      const merged = mergeSignals(signal, opts.signal)
      return deps.executeFn(cmd, {
        ...(lineHandle !== undefined ? { lineHandle } : {}),
        ...opts,
        ...(merged !== undefined ? { signal: merged } : {}),
      })
    }
    const expanded = await expandRedirect(
      redirect,
      context,
      executeFn,
      deps.registry,
      null,
      false,
      deps.namespace.sessionLinks(context.session),
      read,
    )
    // Bash's implicit read uses cat's policy identity without invoking
    // a shadowing function/alias or expanding the filename a second time.
    const target = expanded.target
    const paths =
      target instanceof PathSpec ? [target] : typeof target === 'string' ? [toScope(target)] : []
    const verdict = await admit(
      'cat',
      [],
      [],
      context.session,
      deps.registry,
      deps.namespace,
      null,
      paths,
      deps.signal,
      claimantFor(node, deps.handed),
      true,
    )
    if (!(verdict instanceof Admitted)) {
      result = [
        null,
        new IOResult({
          exitCode: verdict.exitCode,
          stderr: verdict.stderr,
          decision: verdict.decision,
        }),
        new ExecutionNode({
          command: 'cat',
          exitCode: verdict.exitCode,
          stderr: verdict.stderr,
          refused: true,
        }),
      ]
    } else {
      result = await setAdmission(verdict, () =>
        handleRedirect(
          (inner, current, input, stack) => executeNode(deps, inner, current, input, stack),
          deps.dispatch,
          null,
          [expanded],
          context,
          stdin,
          null,
          true,
          deps.sink,
        ),
      )
    }
  }
  const [stdout, io, execNode] = result
  let materialized: ByteSource | null
  try {
    materialized = await applyBarrier(stdout, io, BarrierPolicy.VALUE)
  } catch (err) {
    if (isControlFlowError(err) || err instanceof CommandTimeoutError) throw err
    // Lazy reads can fail on the first pull (e.g. a backend size guard);
    // surface that as a failed command, not a crash.
    const msg = err instanceof Error ? err.message : String(err)
    const existing = await materialize(io.stderr)
    const added = encodeText(`${msg}\n`)
    io.stderr = concat([existing, added])
    io.exitCode = 1
    execNode.exitCode = 1
    materialized = null
  }
  if (deps.sink instanceof Terminal && deps.sink.reader === null) {
    // A line written to a terminal (a typed line's, a substitution's) answers
    // with what reached it, its jobs' output included.
    await deps.sink.emit(Channel.STDERR, await materialize(io.stderr))
    await deps.sink.emit(Channel.STDOUT, await materialize(materialized))
    materialized = null
    io.stderr = null
  }
  return [materialized, io, execNode]
}

/**
 * Put what a line printed to its `postExecute` policies and answer with what
 * they let through. Mirrors Python's `judge_line`.
 *
 * The boundary consultation, the one way a line's output leaves under such a
 * policy: what preExecute saw, the envelope's producer facts, the output and
 * each command's result become the postExecute context; the policies answer
 * with Limits (tightest merged), enforced by guardOutput. A Deny or an Ask the
 * host has not approved drops the output; an Ask is claimed on the line's
 * hand-off as a preExecute one is. The line's own result is left as it was, so
 * an answer that comes too late changes nothing.
 *
 * @param registry the workspace's policies and decisions.
 * @param route what `preExecute` saw of the line.
 * @param io how the line ended and what it printed.
 * @param execNode what each command of it returned.
 * @param claimant the line on its hand-off, where an approval is claimed.
 * @param signal the run's kill channel.
 * @param limit the output bound the line has besides the policies' (a line a
 *   runtime runs whole).
 * @param selects whether the line is one command on its session's own
 *   terminal, whose lines a policy may select.
 * @param timeout the line's deadline in seconds, a selection's too.
 * @param budgetStart when that deadline began (`performance.now()`).
 */
export async function judgeLine(
  registry: MountRegistry,
  route: RouteContext,
  io: IOResult,
  execNode: ExecutionNode,
  claimant: Claimant | null = null,
  signal?: AbortSignal,
  limit: Limit | null = null,
  selects = false,
  timeout: number | null = null,
  budgetStart?: number,
): Promise<IOResult> {
  const producer = io.producer ?? { command: '', prefixes: [], declared: null }
  const output = await io.materializeStdout()
  const judged = {
    ...route,
    producer,
    exitCode: io.exitCode,
    output,
    results: execNode.toDict(),
  }
  const selection = LineSelection.forResult(judged, selects)
  const [decision, bound] = await postExecuteGate(
    registry.policies,
    selection === null
      ? judged
      : { ...judged, output: new Uint8Array(output), selectLines: selection.register },
    claimant,
    signal,
  )
  let refused = decision
  let stdout: Uint8Array = new Uint8Array()
  let stderr = io.stderr
  let exitCode = io.exitCode
  if (refused === null) {
    const [guarded, guardedErr, guardedCode] = await guardOutput(
      output,
      stderr,
      exitCode,
      Limit.aggr([limit, bound]),
    )
    stdout = await materialize(guarded)
    stderr = guardedErr
    exitCode = guardedCode
    if (selection !== null && exitCode === 0 && stdout.byteLength > 0) {
      const selected = await selection.apply(stdout, timeout, budgetStart)
      if (selected instanceof Uint8Array) stdout = selected
      else refused = selected
    }
  }
  if (refused === null) {
    return new IOResult({
      stdout,
      stderr,
      exitCode,
      producer: io.producer,
      decision: io.decision,
    })
  }
  const [denied, code] = renderDeny(producer.command || 'line', refused)
  return new IOResult({
    stderr: concat([await materialize(stderr), denied]),
    exitCode: code,
    producer: io.producer,
    decision: decisionOf(refused),
  })
}
