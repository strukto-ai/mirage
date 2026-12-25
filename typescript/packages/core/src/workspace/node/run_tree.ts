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
import type { RouteContext } from '../../policy/types.ts'
import { applyBarrier, BarrierPolicy } from '../../shell/barrier.ts'
import { encodeText } from '../../shell/bytes.ts'
import type { CallStack } from '../../shell/call_stack.ts'
import { Terminal } from '../../shell/console/index.ts'
import { inputSubstitutionRedirect } from '../../shell/helpers.ts'
import { isTerminalCommand } from '../../shell/parse/names.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { PathSpec } from '../../types.ts'
import { mergeSignals } from '../../utils/abort.ts'
import { concat } from '../../utils/bytes.ts'
import type { EvaluationContext } from '../evaluation.ts'
import { toScope } from '../executor/builtins/scope.ts'
import { handleRedirect } from '../executor/redirect.ts'
import { expandRedirect } from '../expand/redirects.ts'
import type { ExecuteFn } from '../expand/types.ts'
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
  // What `preExecute` saw of the line, which `postExecute` sees with what
  // came back; null when no policy reads `postExecute`.
  route: RouteContext | null = null,
  // The words the shell expanding the substitution expanded the lone input
  // redirect's file name to, glob marks kept; null expands the redirect's own.
  read: readonly string[] | null = null,
  budgetStart?: number,
): Promise<RedirectResult> {
  const session = context.session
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
      deps.namespace.sessionLinks(session),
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
    const merged = new Uint8Array(existing.byteLength + added.byteLength)
    merged.set(existing, 0)
    merged.set(added, existing.byteLength)
    io.stderr = merged
    io.exitCode = 1
    materialized = null
    execNode.exitCode = 1
    return [materialized, io, execNode]
  }
  // A line written to a terminal (a typed line's, a substitution's) is
  // bounded as what reached it, its jobs' output included, and what the
  // bound leaves goes back ahead of anything later.
  const screen = deps.sink instanceof Terminal && deps.sink.reader === null ? deps.sink : null
  const selectable =
    route !== null &&
    screen !== null &&
    session.terminalOutput &&
    !commandSubstitution &&
    !screen.hasJobStdout
  if (screen !== null) {
    const [out, err] = screen.drain()
    materialized = concat([out, await materialize(materialized)])
    const stderr = concat([err, await materialize(io.stderr)])
    io.stderr = stderr.byteLength > 0 ? stderr : null
  }
  // The boundary consultation: what preExecute saw, the envelope's
  // producer facts, the output and each command's result become the
  // postExecute context; the built-in cap and any user policies answer
  // with Limits (tightest merged), enforced by guardOutput. A Deny or an
  // Ask the host has not approved drops the output; an Ask is claimed on
  // the line's hand-off as a preExecute one is.
  const producer = io.producer ?? { command: '', prefixes: [], declared: null }
  const judged =
    route === null
      ? null
      : {
          ...route,
          producer,
          exitCode: io.exitCode,
          output: await materialize(materialized),
          results: execNode.toDict(),
        }
  const selection =
    judged !== null && selectable ? LineSelection.forResult(judged, isTerminalCommand(node)) : null
  const [decision, bound] =
    judged === null
      ? [null, null]
      : await postExecuteGate(
          deps.registry.policies,
          selection === null
            ? judged
            : { ...judged, output: new Uint8Array(judged.output), selectLines: selection.register },
          claimantFor(node, deps.handed),
          deps.signal,
        )
  let refused = decision
  if (refused === null) {
    const [guarded, guardedErr, guardedCode] = await guardOutput(
      materialized,
      io.stderr,
      io.exitCode,
      bound,
    )
    materialized = guarded !== null ? await materialize(guarded) : null
    io.stderr = guardedErr
    io.exitCode = guardedCode
    if (selection !== null && guardedCode === 0 && materialized?.length) {
      try {
        const selected = await selection.apply(materialized, context.frame.lineTimeout, budgetStart)
        if (selected instanceof Uint8Array) materialized = selected
        else refused = selected
      } catch (error) {
        if (guardedErr instanceof Uint8Array) screen?.putBack(new Uint8Array(), guardedErr)
        throw error
      }
    }
  }
  if (refused !== null) {
    const existingErr = await materialize(io.stderr)
    const subject = producer.command || 'line'
    const [denyBytes, exitCode] = renderDeny(subject, refused)
    const mergedErr = new Uint8Array(existingErr.byteLength + denyBytes.byteLength)
    mergedErr.set(existingErr, 0)
    mergedErr.set(denyBytes, existingErr.byteLength)
    io.stderr = mergedErr
    io.exitCode = exitCode
    io.decision = decisionOf(refused)
    execNode.exitCode = io.exitCode
    if (screen !== null) {
      screen.putBack(new Uint8Array(), mergedErr)
      io.stderr = null
    }
    return [null, io, execNode]
  }
  if (screen !== null) {
    screen.putBack(await materialize(materialized), await materialize(io.stderr))
    materialized = null
    io.stderr = null
  }
  return [materialized, io, execNode]
}
