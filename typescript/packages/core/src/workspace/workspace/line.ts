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
import { chunks } from '../../io/cooperative.ts'
import { guardIO, runWithTimeout } from '../../commands/builtin/utils/limit.ts'
import type { Context } from '../../commands/config.ts'
import { CommandTimeoutError } from '../../errors/types.ts'
import type { ByteSource } from '../../io/types.ts'
import { IOResult, materialize } from '../../io/types.ts'
import { PipeClosed } from '../../io/errors.ts'
import { LINE_NAME } from '../../policy/builtin/output_cap.ts'
import type { RouteContext } from '../../policy/types.ts'
import type { Runtime } from '../../runtime/base.ts'
import type { LineExecutorMixin } from '../../runtime/mixin.ts'
import type { OutputFn, RunResult } from '../../runtime/types.ts'
import { encodeText } from '../../shell/bytes.ts'
import { Channel, type JobConsole } from '../../shell/console/index.ts'
import { TIMEOUT_STATUS } from '../../shell/constants.ts'
import { isTerminalCommand } from '../../shell/parse/names.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { type Limit, PathSpec } from '../../types.ts'
import { hasAborted, makeAbortError } from '../../utils/abort.ts'
import { concat } from '../../utils/bytes.ts'
import { pump } from '../executor/background.ts'
import type { MountRegistry } from '../mount/registry.ts'
import type { SessionState } from '../session/session.ts'
import { envSnapshot } from '../session/state.ts'
import { isControlFlowError } from './failure.ts'
import { commandName } from './utils.ts'

/**
 * Hand the raw line to one runtime instead of walking its tree.
 * Mirrors the Python `run_whole_line` in `workspace/line.py`.
 *
 * A whole line is a command like any other, so its deadline answers 124 and
 * `maxBytes`/`maxLines` cap the output. `registry` holds the workspace's
 * mounts, every one of which the line may span (a whole-line runtime sees the
 * full workspace); it settles the line when it ends (`MountRegistry.settle`).
 * Its output is handed over as the runtime writes it (`runOutput`): into
 * `sink` as it comes, and back in the result without one.
 */
export async function runWholeLine(
  runtime: Runtime & LineExecutorMixin,
  command: string,
  rootNode: TSNodeLike,
  stdin: ByteSource | null,
  session: SessionState,
  registry: MountRegistry,
  signal?: AbortSignal,
  // What bounds its output as it writes it; null for no bound, or for one its
  // policies judge whole first (`judgeLine`), which that applies.
  limit: Limit | null = null,
  // What `preExecute` saw of the line when its policies judge it, which names
  // the command it ran; null when no policy reads `postExecute`.
  route: RouteContext | null = null,
  // Where the line writes; absent returns its output in the result.
  sink?: JobConsole,
  // The line's deadline in seconds; null for a line nested in one that
  // holds it.
  timeout: number | null = null,
  // When the line's budget began (`performance.now()`).
  start = performance.now(),
): Promise<IOResult> {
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
    command: admitted ?? commandName(command),
    prefixes: registry.allMounts().map((m) => m.prefix),
    declared: null,
  }
  // A runtime may go on past its stop, where a cancelled Python task ends, and
  // what the line's terminal takes from then on is the next line's.
  let over = false
  const live = async function* (source: ByteSource): AsyncGenerator<Uint8Array> {
    for await (const chunk of chunks(source)) {
      if (hasAborted(signal)) return
      yield chunk
    }
  }
  const [stdout, io] = runOutput(
    run,
    producer,
    sink === undefined
      ? undefined
      : (chunk) =>
          over || hasAborted(signal)
            ? Promise.reject(new PipeClosed())
            : sink.emit(Channel.STDERR, chunk),
    stdin,
    signal,
  )
  let data: Uint8Array | null = null
  try {
    const out = guardIO(stdout, io, limit)
    if (sink === undefined) data = await materialize(out)
    else if (out !== null) await pump(sink, Channel.STDOUT, live(out))
  } catch (err) {
    if (signal?.aborted) throw makeAbortError()
    // A failed run is still a result, after the stderr it had written; one its
    // policies judge is failed where they are asked (`runJudged`).
    if (route !== null || isControlFlowError(err)) throw err
    const said = await materialize(io.stderr)
    if (err instanceof CommandTimeoutError) {
      io.stderr = concat([said, encodeText(`${err.message}\n`)])
      io.exitCode = TIMEOUT_STATUS
    } else {
      io.stderr = concat([said, encodeText(err instanceof Error ? err.message : String(err))])
      io.exitCode = 1
    }
  } finally {
    over = true
  }
  const stderr = await io.materializeStderr()
  return new IOResult({
    stdout: data,
    stderr: stderr.byteLength > 0 ? stderr : null,
    exitCode: io.exitCode,
    producer,
  })
}
