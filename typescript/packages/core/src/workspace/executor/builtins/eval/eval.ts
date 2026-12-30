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

import { voiceName } from '../../../../context/session_context.ts'
import type { ByteSource, IOResult } from '../../../../io/types.ts'
import { CallStack } from '../../../../shell/call_stack.ts'
import type { JobConsole } from '../../../../shell/console/index.ts'
import { ExitSignal } from '../../../../shell/errors.ts'
import type { SessionState } from '../../../session/session.ts'
import { ExecutionNode } from '../../../types.ts'
import type { BuiltinCall } from '../types.ts'
import type { ExecuteFn } from '../../../expand/types.ts'
import type { RedirectResult } from '../../../../context/types.ts'

/**
 * Run the words as a line of the caller's own: in its frame, so `$1`,
 * `local`, `shift` and `return` act on the function the caller is in, and
 * a `break`, `continue` or `exit` on its loops and shell. Mirrors Python's
 * handle_eval.
 */
export async function handleEval(
  executeFn: ExecuteFn,
  args: string[],
  session: SessionState,
  stdin: ByteSource | null = null,
  sink?: JobConsole,
  callStack: CallStack = new CallStack(session.shellNesting),
): Promise<RedirectResult> {
  const script = args.join(' ')
  let io: IOResult
  const outerHead = session.parseHead
  session.parseHead = `${voiceName(session)}: eval: `
  try {
    io = await callStack.nested('eval', () =>
      executeFn(script, {
        sessionId: session.sessionId,
        stdin,
        callStack,
        ...(sink === undefined ? {} : { sink }),
      }),
    )
  } catch (err) {
    if (err instanceof ExitSignal) err.sourced = true
    throw err
  } finally {
    session.parseHead = outerHead
  }
  return [io.stdout, io, new ExecutionNode({ command: 'eval', exitCode: io.exitCode })]
}

/** The `eval` arm. */
export async function evalBuiltin(call: BuiltinCall): Promise<RedirectResult> {
  return handleEval(
    call.executeFn,
    [...call.argv.args],
    call.context.session,
    call.stdin,
    call.sink,
    call.callStack ?? undefined,
  )
}
