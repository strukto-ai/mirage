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

import { AsyncLocalStorage } from 'node:async_hooks'
import type { MachineFinding, SleepState } from '@struktoai/mirage-core/execution/machine/types'
import type { ByteSource } from '@struktoai/mirage-core/io/types'
import { checkOnPause, requireId } from '@struktoai/mirage-core/machine/config'
import { MachineUnreachableError } from '@struktoai/mirage-core/machine/errors'
import { logger } from '@struktoai/mirage-core/machine/handle'
import { registerMachine } from '@struktoai/mirage-core/machine/registry'
import type { MachinePipe } from '@struktoai/mirage-core/machine/types'
import type { OutputFn, RunAnswer, RunResult } from '@struktoai/mirage-core/runtime/types'
import type { ConfigFields } from '@struktoai/mirage-core/runtime/config'
import { MicrosandboxConfig } from './config.ts'
import { EXEC_PRELUDE, notRunningHint } from '@struktoai/mirage-core/machine/constants'
import {
  RUNNING_STATE,
  MICROSANDBOX_HINT,
  INSPECT_TIMEOUT_SECONDS,
  ON_PAUSE,
  PAUSED_DETAIL,
  PAUSED_STATE,
  SANDBOX_GONE,
  ownSession,
} from './constants.ts'
import { execArgs, openProgramPipe, reportedState } from '../program.ts'
import { ProgramMachine } from '../transport.ts'

// Set while the doctor runs its line: that line's probe leaves a guest paused
// since the doctor read it running as it is, while a run alongside, in a
// context of its own, still resumes it. Mirrors Python's `_DOCTORING`.
const DOCTORING = new AsyncLocalStorage<boolean>()

/**
 * Run programs in an existing Microsandbox guest through `msb`.
 * The user starts the machine and serves its workspace at the same paths
 * inside the guest. Mirage forwards commands, stdin, environment, and cwd.
 * It pauses the sandbox only when the workspace pauses and its config says
 * `onPause: 'pause'` or the call names it, and the next connect resumes it.
 */
export class MicrosandboxMachine extends ProgramMachine<MicrosandboxConfig> {
  static override readonly configFields: ConfigFields = MicrosandboxConfig
  static override readonly provider = 'microsandbox'
  protected override readonly pauses = true
  override readonly startsOnConnect = true
  protected readonly program = 'msb'
  protected readonly installHint = MICROSANDBOX_HINT

  constructor(name: string, config?: MicrosandboxConfig) {
    super(name, config, MicrosandboxMachine.configFields)
    requireId('microsandbox', 'sandbox', this.config.sandbox)
    checkOnPause('microsandbox', this.config.onPause, ON_PAUSE)
  }

  /** The guest msb runs it in. */
  override get instance(): string {
    return this.config.sandbox
  }

  private closing = false
  // Every exec probes outside the connect latch; close waits for these.
  private readonly probes = new Set<Promise<void>>()

  /**
   * Close as any machine does, once the probes under way have settled, so a
   * resume they started is paused after; the cleanup's probes never resume a
   * sandbox paused meanwhile.
   */
  override async close(): Promise<void> {
    this.closing = true
    try {
      await Promise.allSettled([...this.probes])
      await super.close()
    } finally {
      this.closing = false
    }
  }

  /** Skip the connect-once latch: every exec probes the guest. */
  override ensureConnected(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    return Promise.resolve()
  }

  protected execWords(): readonly [readonly string[], readonly string[]] {
    return [['exec', this.config.sandbox, '--quiet'], ['--']]
  }

  /** Require a running sandbox before executing any commands, resuming a paused one unless the workspace is closing. */
  async connect(signal?: AbortSignal): Promise<void> {
    const probe = this.probe(signal)
    this.probes.add(probe)
    try {
      await probe
    } finally {
      this.probes.delete(probe)
    }
  }

  /**
   * `connect` ahead of an exec: a guest that cannot be asked, or is not
   * running, ran nothing (`MachineUnreachableError`). Mirrors Python's
   * `_reach`.
   */
  private async reach(signal?: AbortSignal): Promise<void> {
    try {
      await this.connect(signal)
    } catch (error) {
      signal?.throwIfAborted()
      throw new MachineUnreachableError(String(this.machine), error)
    }
  }

  /** The guest's state, as `msb status` reports it; asking never resumes it. Mirrors Python's `_state`. */
  private async state(signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    const deadline = AbortSignal.timeout(INSPECT_TIMEOUT_SECONDS * 1000)
    const probeSignal = signal === undefined ? deadline : AbortSignal.any([signal, deadline])
    let status: RunAnswer
    try {
      status = await this.programAnswer(
        ['status', this.config.sandbox, '--format', 'json'],
        probeSignal,
      )
    } catch (error) {
      signal?.throwIfAborted()
      if (deadline.aborted)
        throw new Error(`msb status timed out after ${String(INSPECT_TIMEOUT_SECONDS)} seconds`, {
          cause: error,
        })
      throw error
    }
    return reportedState(status, 'msb status', ['status'])
  }

  /**
   * A paused guest is asleep, since the next exec's probe resumes it, and a
   * running one awake; any other, or one msb cannot report, is unknown, so a
   * call reaches it and says why. Mirrors Python's
   * `MicrosandboxMachine.sleep_state`.
   */
  override async sleepState(): Promise<SleepState> {
    let state: string
    try {
      state = await this.state()
    } catch (error) {
      logger.debug?.(`${this.machine.toString()}: state unread: ${String(error)}`)
      return 'unknown'
    }
    if (state === PAUSED_STATE) return 'asleep'
    if (state === RUNNING_STATE) return 'awake'
    return 'unknown'
  }

  /**
   * `doctor` by the guest's state, which asking never changes: a running
   * guest is checked as any machine is; a paused one is left alone, since
   * reaching it would resume it; any other is not running, and says how to
   * start it. The line's own probe refuses to resume a guest paused after
   * its state was read. Mirrors Python's `MicrosandboxMachine.doctor`.
   */
  override async doctor(): Promise<MachineFinding[]> {
    const sandbox = this.config.sandbox
    let state: string
    try {
      state = await this.state()
    } catch (error) {
      logger.debug?.(`${this.machine.toString()}: doctor: status unread: ${String(error)}`)
      const detail = error instanceof Error ? error.message || error.name : String(error) || 'Error'
      return [{ name: this.machine, check: 'reachable', state: 'failed', detail, fix: null }]
    }
    if (state === PAUSED_STATE) {
      return [
        {
          name: this.machine,
          check: 'reachable',
          state: 'not_checked',
          detail: PAUSED_DETAIL,
          fix: null,
        },
      ]
    }
    if (state !== RUNNING_STATE) {
      return [
        {
          name: this.machine,
          check: 'reachable',
          state: 'failed',
          detail: notRunningHint('sandbox', sandbox, state, {}, 'start it with msb start'),
          fix: null,
        },
      ]
    }
    return DOCTORING.run(true, () => this.doctorLine())
  }

  private async probe(signal?: AbortSignal): Promise<void> {
    const sandbox = this.config.sandbox
    const state = await this.state(signal)
    if (state === PAUSED_STATE && DOCTORING.getStore() === true)
      throw new Error(`sandbox ${sandbox} is ${PAUSED_DETAIL}`)
    if (state === PAUSED_STATE && !this.closing)
      await this.changeState(['resume', sandbox, '--quiet'], null, signal)
    else if (state !== RUNNING_STATE)
      throw new Error(notRunningHint('sandbox', sandbox, state, {}, 'start it with msb start'))
    this.reached = true
  }

  /** Whether the config says `onPause: 'pause'`. */
  override configAsksToPause(): boolean {
    return this.config.onPause === 'pause'
  }

  /** Suspend the sandbox, keeping its memory on the host; the next connect resumes it. */
  protected override async pauseMachine(): Promise<void> {
    await this.changeState(['pause', this.config.sandbox, '--quiet'], SANDBOX_GONE)
  }

  protected override async execArgv(
    argv: readonly string[],
    stdin: ByteSource | null,
    env: Record<string, string>,
    cwd: string,
    output: OutputFn,
    errors: OutputFn,
    signal?: AbortSignal,
  ): Promise<RunResult> {
    // Released msb can still auto-start a guest stopped after this probe.
    signal?.throwIfAborted()
    await this.reach(signal)
    signal?.throwIfAborted()
    // Piped stdin skips --stream: msb fails more runs that close it early.
    // No stdin says --no-stdin, else msb's EOF to a finished guest fails it.
    const [words, tail] = this.execWords()
    const head = stdin === null ? [...words, '--stream', '--no-stdin'] : words
    return this.execProgram(
      execArgs(head, tail, env, null, [
        '/bin/sh',
        '-c',
        EXEC_PRELUDE,
        'sh',
        cwd,
        ...ownSession(argv),
      ]),
      stdin,
      output,
      errors,
      signal,
    )
  }

  override async openPipe(command: string): Promise<MachinePipe> {
    await this.reach()
    const [head, tail] = this.execWords()
    return openProgramPipe(
      this.program,
      execArgs([...head, '--stream'], tail, {}, null, ['/bin/sh', '-c', command]),
    )
  }
}

registerMachine('microsandbox', MicrosandboxMachine)
