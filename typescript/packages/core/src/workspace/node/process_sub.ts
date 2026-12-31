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

import type { JobTable } from '../../execution/job/table.ts'
import type { Hold } from '../../execution/job/waits.ts'
import { DevicePipe } from '../../core/dev/pipe.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { FD_STDOUT } from '../../shell/constants.ts'
import type { BytePipe } from '../../io/pipe.ts'
import { PipeClosed } from '../../io/errors.ts'
import { materialize, type ByteSource } from '../../io/types.ts'
import { Channel, JobConsole } from '../../shell/console/index.ts'
import { retainPrograms } from '../../shell/parse/program.ts'
import { getProcessSubBody, getProcessSubDirection } from '../../shell/helpers.ts'
import { ProcessSubDirection, type TSNodeLike } from '../../shell/types.ts'
import { runCancellable } from '../../utils/abort.ts'
import { DevVFS } from '../../vfs/dev/dev.ts'
import type { EvaluationContext } from '../evaluation.ts'
import { captureHold, handedStreams, JobCopy } from '../executor/background.ts'
import { ForkRoute } from '../executor/builtins/exec/index.ts'
import type { ProcessSubLine } from '../frame.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { closeReaders, type SessionState } from '../session/session.ts'
import type { Substitution } from './types.ts'
import { getLogger } from '../../utils/log.ts'
import { mergeSignals } from '../../stdlib/asyncio.ts'

const logger = getLogger('mirage.workspace.node.process_sub')

class SubstitutionConsole extends JobConsole {
  constructor(
    private readonly endpoint: DevicePipe,
    private readonly target: JobConsole,
    private readonly abort: AbortController,
  ) {
    super()
  }

  override pipeFor(channel: Channel): BytePipe | null {
    return channel === Channel.STDOUT && this.endpoint.readable
      ? this.endpoint.pipe
      : this.target.pipeFor(channel)
  }

  override unread(channel: Channel): boolean {
    return channel === Channel.STDOUT && this.endpoint.readable
      ? this.endpoint.pipe.closedReader
      : this.target.unread(channel)
  }

  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    if (this.abort.signal.aborted) return
    if (channel === Channel.STDOUT && this.endpoint.readable) {
      await this.endpoint.pipe.write(data)
    } else await this.target.emit(channel, data)
  }
}

/**
 * Own the virtual descriptors and auxiliary children of one command node. A
 * `<( )` the node reads feeds the pipe of `sink`, where the node writes, while
 * the node runs (`BytePipe.feeders`), and every pipe made while it runs
 * (`ExecutionFrame.substitutionPipes`). Mirrors Python's ProcessSubScope.
 */
export class ProcessSubScope {
  private readonly held: Substitution[] = []
  private readonly fed: [BytePipe, BytePipe][] = []
  private closing: Promise<void> | undefined

  constructor(
    private readonly context: EvaluationContext,
    private readonly registry: MountRegistry,
    private readonly jobs: JobTable,
    private readonly dispatch: DispatchFn,
    private readonly signal?: AbortSignal,
    private readonly sink?: JobConsole,
  ) {}

  open = async (node: TSNodeLike, executeLine: ProcessSubLine): Promise<string> => {
    const [root] = this.registry.resolve('/dev/null')
    if (!(root instanceof DevVFS)) throw new Error('missing device filesystem')
    const dev = root.forSession(this.context.session.sessionId)
    const endpoint = new DevicePipe(getProcessSubDirection(node) !== ProcessSubDirection.OUTPUT)
    const [path, allocation] = dev.allocateInput(endpoint)
    const fed = endpoint.readable ? (this.sink?.pipeFor(Channel.STDOUT) ?? null) : null
    if (fed !== null) {
      fed.feeders.push(endpoint.pipe)
      this.fed.push([fed, endpoint.pipe])
    }
    const abort = new AbortController()
    const signal =
      mergeSignals(this.signal ?? this.context.frame.abortSignal ?? undefined, abort.signal) ??
      abort.signal
    const child: Substitution = {
      path,
      endpoint,
      release: () => {
        dev.releaseInput(path, allocation)
      },
      abort,
      signal,
      task: Promise.resolve(),
      begun: Promise.resolve(),
      done: false,
      readers: [],
      holds: 0,
      letGo: false,
    }
    const session = this.context.session
    // A producer is a child of the shell, as bash forks it: what it writes
    // past its pipe goes where that shell's jobs write, into the statement
    // running then or, once that has ended, on out.
    const jobs = new ForkRoute(session.jobOutput ?? session.tty.jobs, session, this.dispatch)
    const output = new SubstitutionConsole(endpoint, new JobCopy(jobs, abort.signal), abort)
    const writers = this.context.frame.writers
    const holds: Hold[] = []
    const shells: SessionState[] = []
    let begin = (): void => undefined
    const begun = new Promise<void>((resolve) => {
      begin = resolve
    })
    child.begun = begun
    const release = retainPrograms([node])
    // The line starts once the command naming it has, as bash's forked child
    // does and Python's task does: a consumer that reads nothing must not
    // close its pipe before the command's first write lands.
    child.task = new Promise<void>((resolve) => setTimeout(resolve, 0))
      .then(() =>
        executeLine(getProcessSubBody(node), {
          sink: output,
          signal,
          ...(endpoint.readable ? {} : { stdin: endpoint.pipe.stream() }),
          started: (process, shell) => {
            session.holdSubstitutions(shell)
            shells.push(shell)
            const pid = process.record.id.pid
            if (endpoint.readable) writers.push([path, pid])
            session.lastBgJobId = pid
            this.jobs.trackSubstitution(process, child.task)
            shell.holds.push(...holds)
            begin()
          },
        }),
      )
      .then(async (io) => {
        await output.emit(Channel.STDOUT, await materialize(io.stdout))
        await output.emit(Channel.STDERR, await materialize(io.stderr))
      })
      .catch((error: unknown) => {
        // Closing the command's reader intentionally interrupts its producer.
        if (signal.aborted && error instanceof Error && error.name === 'AbortError') return
        if (error instanceof PipeClosed && endpoint.pipe.closedReader) return
        child.failure = error instanceof Error ? error : new Error(String(error), { cause: error })
        logger.debug?.(`process substitution failed ${String(child.failure)}`)
      })
      .finally(() => {
        child.done = true
        begin()
        release()
        for (const shell of shells) shell.letGoOfHeld()
        if (endpoint.readable) endpoint.pipe.end(child.failure)
        else endpoint.pipe.closeReader()
      })
    this.held.push(child)
    if (endpoint.readable) this.context.frame.substitutionPipes.push(endpoint.pipe)
    // Like a job, it holds open a capture (`$( )`, a pipe stage) one of its
    // streams leads into, which waits for it until it ends or its shell
    // points them elsewhere.
    const streams = handedStreams(session)
    if (endpoint.readable) streams.delete(FD_STDOUT)
    if (session.jobWaits !== null)
      holds.push(...captureHold(session.jobWaits, jobs, streams.values(), () => child.task))
    // A `<( )` the command reads has started before the command does, as bash
    // forks it, so the command's program knows the process writing the path.
    if (endpoint.readable) await begun
    if (child.failure !== undefined) throw child.failure
    return path
  }

  close(failed = false): Promise<void> {
    this.closing ??= this.finish(failed)
    return this.closing
  }

  private async finish(failed: boolean): Promise<void> {
    for (const [fed, pipe] of this.fed) fed.feeders.splice(fed.feeders.indexOf(pipe), 1)
    const opened = this.context.frame.substitutionPipes
    for (const child of this.held) {
      if (child.endpoint.readable) opened.splice(opened.indexOf(child.endpoint.pipe), 1)
    }
    const session = this.context.session
    const named = failed ? new Set<string>() : session.namedPipes()
    const ending = this.held.filter((child) => !named.has(child.path))
    // A pipe a descriptor of the shell still names (`exec 3< <(cmd)`, `exec >
    // >(tee log)`, `exec 3<"$1"` in a function given one) goes on with the
    // shell, which ends it once no descriptor names it. It has started by
    // then, as bash forks it, so `$!` and `wait` know it.
    for (const child of this.held) {
      if (!named.has(child.path)) continue
      session.keepSubstitution(child)
      await child.begun
    }
    for (const child of ending) {
      if (failed || child.endpoint.readable) {
        child.endpoint.pipe.closeReader()
        if (failed) child.abort.abort()
      } else child.endpoint.pipe.end()
    }
    try {
      await Promise.all(
        ending
          .filter((child) => failed || !child.endpoint.readable)
          .map(async (child) => {
            try {
              await runCancellable(child.task, child.signal)
            } catch (error) {
              // A join the caller cut short leaves the child to settle on its
              // own; its late output must not reach a console the caller left.
              child.abort.abort()
              if (!child.signal.aborted) throw error
            }
            if (child.failure !== undefined) throw child.failure
          }),
      )
    } finally {
      for (const child of ending) {
        await closeReaders(child.endpoint)
        child.release()
      }
    }
  }

  own(stdout: ByteSource | null): ByteSource | null {
    return this.held.length === 0 ? stdout : this.output(stdout)
  }

  private async *output(stdout: ByteSource | null): AsyncGenerator<Uint8Array> {
    let completed = false
    try {
      if (stdout instanceof Uint8Array) {
        if (stdout.byteLength > 0) yield stdout
      } else if (stdout !== null) yield* stdout
      completed = true
    } finally {
      await this.close(!completed)
    }
  }
}
