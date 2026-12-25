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

import { CommandTimeoutError } from '../../errors/types.ts'
import { isFsError } from '../../errors/fs.ts'
import { UsageError } from '../../commands/errors.ts'
import { MemoryExhausted, PipeClosed } from '../../io/errors.ts'
import { MachineUnreachableError } from '../../machine/errors.ts'
import { SyncModeNotImplementedError } from '../../machine/sync/errors.ts'
import { missingProgram } from '../../context/session_context.ts'
import { LINE_NAME } from '../../policy/builtin/output_cap.ts'
import { ContentDriftError } from '../snapshot/drift.ts'
import { encodeText } from '../../shell/bytes.ts'
import { decisionOf, renderDeny } from '../../policy/policies.ts'
import type { Deny, Pending } from '../../policy/types.ts'
import { ExecuteResult } from './types.ts'
import { commandName } from './utils.ts'
import {
  CANNOT_EXECUTE_STATUS,
  INTERRUPTED_STATUS,
  SIGPIPE_STATUS,
  TIMEOUT_STATUS,
} from '../../shell/constants.ts'
import { SignalStop } from '../../utils/abort.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.workspace.failure')

/**
 * Caller-visible failures that propagate through the shell execution boundary.
 */
export function isControlFlowError(err: unknown): boolean {
  if (err instanceof ContentDriftError || err instanceof SyncModeNotImplementedError) return true
  return err instanceof DOMException && err.name === 'AbortError'
}

/**
 * The line's result when execution threw. Mirrors the Python
 * `failure_result` in `workspace/failure.py`: a failed line reports
 * like a failed command in bash, a diagnostic on stderr and an exit
 * code, never a throw. Callers re-raise control-flow errors (see
 * `isControlFlowError`), whose result is the line's record. A line whose
 * shell a signal stopped (`kill $$`) has the status the shell answers with.
 *
 * @param command the raw command line, for the diagnostic name.
 */
export function failureResult(
  err: unknown,
  command = '',
): { stderr: Uint8Array; exitCode: number } {
  if (err instanceof PipeClosed) return { stderr: new Uint8Array(), exitCode: SIGPIPE_STATUS }
  if (err instanceof DOMException && err.name === 'AbortError') {
    if (err.cause instanceof SignalStop)
      return { stderr: new Uint8Array(), exitCode: 128 + err.cause.logged() }
    return { stderr: encodeText(`${err.message}\n`), exitCode: INTERRUPTED_STATUS }
  }
  if (err instanceof CommandTimeoutError) {
    return { stderr: encodeText(`${err.message}\n`), exitCode: TIMEOUT_STATUS }
  }
  if (err instanceof UsageError) {
    return { stderr: encodeText(`${err.message}\n`), exitCode: err.exitCode }
  }
  if (err instanceof MemoryExhausted) {
    return { stderr: encodeText(`${LINE_NAME}: ${err.message}\n`), exitCode: 1 }
  }
  if (err instanceof MachineUnreachableError) {
    // Nothing was sent: the lookup ahead of the run could not reach its
    // machine, so the program never ran, as a run that could not connect
    // says too.
    const [lead] = missingProgram(commandName(command) || command)
    return { stderr: encodeText(`${lead}: ${err.message}\n`), exitCode: CANNOT_EXECUTE_STATUS }
  }
  const msg = err instanceof Error ? err.message : String(err)
  if (!isControlFlowError(err) && !isFsError(err)) {
    logger.debug?.(
      `workspace execution failed: ${err instanceof Error ? (err.stack ?? String(err)) : String(err)}`,
    )
  }
  return { stderr: encodeText(`${msg}\n`), exitCode: 1 }
}

/**
 * The line's result when `preExecute` held it back, or `postExecute` what it
 * wrote: a policy refused it, or it waits on the host. A deny is a policy
 * outcome, not a mistake: it folds into the line's result through the outcome
 * table admission renders with, never a throw. The denied party is the
 * command, so the message carries its name like every per-command error, in
 * bash's voice and as the line spells it: which command ran last can tell what
 * one of them read. The reason rides `decision`. Mirrors Python's
 * `line_refused`.
 */
export function lineRefused(action: Deny | Pending, command: string): ExecuteResult {
  const name = commandName(command) || command
  const [stderr, exitCode] = renderDeny(name, action)
  return new ExecuteResult(new Uint8Array(), stderr, exitCode, decisionOf(action))
}
