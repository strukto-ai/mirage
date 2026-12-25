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

import type { ShellVars } from '../../rs/session.ts'
import type { EvaluationContext } from '../evaluation.ts'
import type { CLIInvocation } from '../tools/types.ts'
import type { SessionState } from '../session/session.ts'
import type { LineHandle } from '../../execution/line/handle.ts'
import type { ByteSource, IOResult } from '../../io/types.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import type { HandOff } from '../../policy/types.ts'
import type { JobConsole } from '../../shell/console/index.ts'
import type { CallStack } from '../../shell/call_stack.ts'
import type { JobTable } from '../../execution/job/index.ts'
import type { ProcessHandle } from '../../execution/process/handle.ts'
import type { Runtime } from '../../runtime/base.ts'
import type { RouteDecision } from '../../runtime/types.ts'
/**
 * The executor's entry point for a nested line. `node` is the node whose text
 * the line is: the command running it (bound by the dispatcher for
 * every word that runs a line) or the substitution being expanded,
 * which names itself. The inner line's commands stand under it, where
 * the judging pass placed them. `handed` is the hand-off of the subtree
 * that runs the evaluation, bound by the walker (`withHandOff`): the
 * line's own for a command in the foreground, a job's own for a command
 * inside a background job. The inner line runs on a hand-off made under
 * it, so a line a job evaluates after the typed line has ended still
 * stands under the hand-off holding the job's grants.
 */
export type ExecuteFn = (
  command: string,
  opts: {
    sessionId: string
    cliCall?: CLIInvocation
    lineHandle?: LineHandle
    context?: EvaluationContext
    session?: SessionState
    stdin?: ByteSource | null
    signal?: AbortSignal
    node?: TSNodeLike | undefined
    span?: readonly [number, number]
    handed?: HandOff
    substitution?: boolean
    // The most bytes a substitution's value may hold, for one that goes whole
    // into a variable (`Capture`).
    limit?: number | null
    records?: ShellVars
    read?: readonly string[]
    sink?: JobConsole
    callStack?: CallStack
    jobTable?: JobTable
    routingDecision?: RouteDecision<Runtime>
    started?: (process: ProcessHandle, session: SessionState) => void
  },
) => Promise<IOResult>

/** A builtin's subscript given as text, expanded as one typed in `${a[...]}` is. */
export type SubscriptFn = (text: string) => Promise<string>
