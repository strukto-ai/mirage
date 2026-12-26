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

import { currentCaller, setCurrentEvaluation } from '../../context/session_context.ts'
import type { ProcessHandle } from '../../execution/process/handle.ts'
import type { ProcessTable } from '../../execution/process/table.ts'
import { SHELL_IGNORED_SIGNALS, SIGKILL } from '../../shell/constants.ts'
import { PathSpec } from '../../types.ts'
import { mergeSignals, SignalStop } from '../../utils/abort.ts'
import type { EvaluationContext } from '../evaluation.ts'
import { ignoredSignals } from './traps.ts'

/**
 * Run one command as a process a program forks for it (xargs's command,
 * find's `-exec`): a child of the program's own, on a fork of the program's
 * session, which the command's program then is, as the child execs it, so a
 * nested shell's `$$` is that process's pid and a signal to it ends the
 * command alone. `run` runs the command on the fork's evaluation under the
 * signal that stops it, and answers its status; `inPlace` says the command is
 * a shell that runs as the process itself (a nested shell, a subshell), not a
 * program it execs; `waiter` is the program's own abort, which stops the
 * command with it. Answers the status and the signal that ended the command,
 * null for one that exited; a session already holding as many processes as it
 * may throws EAGAIN. Mirrors Python's `fork_command`.
 */
export async function forkCommand(
  context: EvaluationContext,
  processes: ProcessTable,
  command: string,
  run: (evaluation: EvaluationContext, signal: AbortSignal) => Promise<number>,
  inPlace: boolean,
  waiter: AbortSignal | null = null,
): Promise<[number, number | null]> {
  const session = context.session
  const owner = currentCaller().process
  // The program runs on as itself, so the process is not the command's to
  // take.
  if (owner != null) owner.oneCommand = false
  const evaluation = context.fork()
  const abort = new AbortController()
  const signal = mergeSignals(waiter, abort.signal) ?? abort.signal
  const process: ProcessHandle = processes.start({
    sessionId: session.sessionId,
    command,
    cwd: PathSpec.fromStrPath(session.cwd),
    parent: owner?.record.id.pid ?? session.processId,
    cancel: () => {
      abort.abort(new SignalStop(process.signal ?? SIGKILL))
    },
    limit: session.processes.max,
    started: (forked) => {
      evaluation.session.processId = forked.record.id.pid
      evaluation.frame.shell = inPlace ? null : forked
    },
    ignores: new Set([...SHELL_IGNORED_SIGNALS, ...ignoredSignals(session)]),
    programIgnores: ignoredSignals(session),
    oneCommand: true,
    awaited: true,
    traits: currentCaller().traits,
    run: () => setCurrentEvaluation(evaluation, () => run(evaluation, signal)),
  })
  const code = await process.reap(waiter)
  return [code, process.endedBy]
}
