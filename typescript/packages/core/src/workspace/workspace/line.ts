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

import { expireCaller } from '../../context/session_context.ts'
import { runOutput } from '../../commands/builtin/general/interpreter.ts'
import { guardIO, guardOutput, runWithTimeout } from '../../commands/builtin/utils/limit.ts'
import type { Context } from '../../commands/config.ts'
import { CommandTimeoutError } from '../../errors/types.ts'
import type { ByteSource } from '../../io/types.ts'
import { materialize } from '../../io/types.ts'
import { LINE_NAME } from '../../policy/builtin/output_cap.ts'
import {
  type Claimant,
  LineSelection,
  postExecuteGate,
  decisionOf,
  renderDeny,
  resolveLimit,
} from '../../policy/index.ts'
import type { RouteContext } from '../../policy/types.ts'
import type { Runtime } from '../../runtime/base.ts'
import type { LineExecutorMixin } from '../../runtime/mixin.ts'
import type { OutputFn, RunResult } from '../../runtime/types.ts'
import { encodeText } from '../../shell/bytes.ts'
import { Channel, type JobConsole, Terminal } from '../../shell/console/index.ts'
import { TIMEOUT_STATUS } from '../../shell/constants.ts'
import { isTerminalCommand } from '../../shell/parse/names.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { Limit, PathSpec } from '../../types.ts'
import { makeAbortError } from '../../utils/abort.ts'
import { concat } from '../../utils/bytes.ts'
import { pump } from '../executor/background.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionState } from '../session/session.ts'
import { envSnapshot } from '../session/state.ts'
import { ExecutionNode } from '../types.ts'
import { isControlFlowError } from './failure.ts'
import { commandName } from './utils.ts'

/**
 * Hand the raw line to one runtime instead of walking its tree.
 * Mirrors the Python `run_whole_line` in `workspace/line.py`.
 *
 * A whole line is a command like any other: the same limit
 * resolution and boundary rule as the tree, so its deadline answers 124
 * and `maxBytes`/`maxLines` cap the output. `registry` holds the
 * workspace's mounts, every one of which the line may span (a whole-line
 * runtime sees the full workspace), its policies and its command
 * defaults; it settles the line when it ends (`MountRegistry.settle`).
 * Its output is handed over as the runtime writes it (`runOutput`): into
 * `sink` as it comes, unless a `postExecute` policy must see it whole
 * before any of it escapes, and back in the result without one.
 */
export async function runWholeLine(
  runtime: Runtime & LineExecutorMixin,
  command: string,
  rootNode: TSNodeLike,
  stdin: ByteSource | null,
  session: SessionState,
  registry: MountRegistry,
  signal?: AbortSignal,
  claimant: Claimant | null = null,
  // What `preExecute` saw of the line, which `postExecute` sees with what
  // came back; null when no policy reads `postExecute`.
  route: RouteContext | null = null,
  // Where the line writes; absent returns its output in the result.
  sink?: JobConsole,
  // The line's deadline in seconds; null for a line nested in one that
  // holds it.
  timeout: number | null = null,
  // When the line's budget began (`performance.now()`).
  start = performance.now(),
) {
  const name = commandName(command)
  const mounts = registry.allMounts()
  const guard = resolveLimit(
    name,
    mounts,
    null,
    null,
    registry.commandLimits,
    session.commandLimits,
  )
  const ctx: Context = {
    flags: { c: command },
    stdin,
    env: envSnapshot(session),
    cwd: PathSpec.fromStrPath(session.cwd),
  }
  const run = async (output: OutputFn, errors: OutputFn, stop: AbortSignal): Promise<RunResult> => {
    const deadline = new AbortController()
    try {
      return await runWithTimeout(
        runtime.execute(
          [],
          [],
          { ...ctx, signal: AbortSignal.any([stop, deadline.signal]) },
          { kind: 'line', output, errors },
        ),
        timeout,
        LINE_NAME,
        start,
      )
    } catch (err) {
      // A run past its deadline is stopped before its runtime settles,
      // which may wait for the run.
      if (err instanceof CommandTimeoutError) {
        expireCaller()
        deadline.abort()
      }
      throw err
    } finally {
      await registry.settle(runtime)
    }
  }
  const admitted =
    route?.commands.length === 1 && isTerminalCommand(rootNode)
      ? route.commands[0]?.command
      : undefined
  const producer = {
    command: admitted ?? name,
    prefixes: mounts.map((m) => m.prefix),
    declared: null,
  }
  const shown = route === null ? sink : undefined
  const [stdout, io] = runOutput(
    run,
    producer,
    shown === undefined ? undefined : (chunk) => shown.emit(Channel.STDERR, chunk),
    stdin,
    signal,
  )
  let data: Uint8Array = new Uint8Array()
  try {
    if (route === null) {
      const out = guardIO(stdout, io, session.terminalOutput ? guard : null)
      if (shown === undefined) data = await materialize(out)
      else await pump(shown, Channel.STDOUT, out)
    } else {
      data = await materialize(stdout)
    }
  } catch (err) {
    if (signal?.aborted) throw makeAbortError()
    if (isControlFlowError(err)) throw err
    // A failed run is still a result, which post_execute sees, after the
    // stderr it had written.
    data = new Uint8Array()
    const said = await materialize(io.stderr)
    if (err instanceof CommandTimeoutError) {
      io.stderr = concat([said, encodeText(`${err.message}\n`)])
      io.exitCode = TIMEOUT_STATUS
    } else {
      io.stderr = concat([said, encodeText(err instanceof Error ? err.message : String(err))])
      io.exitCode = 1
    }
  }
  const stderr = await io.materializeStderr()
  if (route === null) {
    return {
      stdout: data,
      stderr: stderr.length > 0 ? stderr : null,
      exitCode: io.exitCode,
      decision: null,
    }
  }
  const judged = {
    ...route,
    producer,
    exitCode: io.exitCode,
    output: data,
    results: new ExecutionNode({ command, stderr, exitCode: io.exitCode }).toDict(),
  }
  const selection =
    session.terminalOutput && sink instanceof Terminal && sink.reader === null
      ? LineSelection.forResult(judged, admitted !== undefined)
      : null
  const [decision, bound] = await postExecuteGate(
    registry.policies,
    selection === null
      ? judged
      : { ...judged, output: new Uint8Array(data), selectLines: selection.register },
    claimant,
    signal,
  )
  let refused = decision
  let errors = stderr
  if (refused === null) {
    const [capped, cappedErr, cappedCode] = await guardOutput(
      data,
      stderr.length > 0 ? stderr : null,
      io.exitCode,
      Limit.aggr([session.terminalOutput ? guard : null, bound]),
    )
    data = capped !== null ? await materialize(capped) : new Uint8Array()
    const err = cappedErr !== null ? await materialize(cappedErr) : null
    if (selection !== null && cappedCode === 0 && data.length > 0) {
      try {
        const selected = await runWithTimeout(
          selection.apply(data, timeout, start),
          timeout,
          LINE_NAME,
          start,
        )
        if (selected instanceof Uint8Array) data = selected
        else {
          refused = selected
          errors = err ?? new Uint8Array()
        }
      } catch (error) {
        if (!(error instanceof CommandTimeoutError)) throw error
        expireCaller()
        return {
          stdout: new Uint8Array(),
          stderr: concat([err ?? new Uint8Array(), encodeText(`${error.message}\n`)]),
          exitCode: TIMEOUT_STATUS,
          decision: null,
        }
      }
    }
    if (refused === null) {
      return { stdout: data, stderr: err, exitCode: cappedCode, decision: null }
    }
  }
  const [denyBytes, exitCode] = renderDeny(name, refused)
  return {
    stdout: new Uint8Array(),
    stderr: concat([errors, denyBytes]),
    exitCode,
    decision: decisionOf(refused),
  }
}
