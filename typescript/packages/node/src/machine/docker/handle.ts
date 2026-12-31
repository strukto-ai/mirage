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

import { checkOnPause, requireId } from '@struktoai/mirage-core/machine/config'
import { registerMachine } from '@struktoai/mirage-core/machine/registry'
import type { MachineFinding } from '@struktoai/mirage-core/execution/machine/types'
import type { ConfigFields } from '@struktoai/mirage-core/runtime/config'
import { DockerConfig } from './config.ts'
import {
  CHECK_WAIT_SECONDS,
  DOCTOR_WAIT_SECONDS,
  RUN_START_WAIT_SECONDS,
  notRunningHint,
} from '@struktoai/mirage-core/machine/constants'
import {
  CONTAINER_GONE,
  DOCKER_HINT,
  ON_PAUSE,
  PAUSED_DETAIL,
  PAUSED_STATE,
  RUNNING_STATE,
} from './constants.ts'
import { reportedState } from '../program.ts'
import { ProgramMachine } from '../transport.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'
import { abortable } from '@struktoai/mirage-core/stdlib/asyncio'

const logger = getLogger('mirage.machine.docker.handle')

/**
 * A container the user runs as a whole-line runtime.
 *
 * You start the container yourself; mirage only connects to it and
 * execs lines. The `docker` program is the transport (Docker Desktop,
 * colima, or a podman alias all work), so there is no SDK dependency
 * and no daemon socket wiring; each line is one `docker exec -i` with
 * the merged environment, the session cwd, real stdin, and separated
 * stderr.
 *
 * The container is yours: Mirage pauses it only when the workspace pauses
 * and its config says `onPause: 'pause'` or the call names it, and the next
 * connect unpauses it.
 */
export class DockerMachine extends ProgramMachine<DockerConfig> {
  static override readonly configFields: ConfigFields = DockerConfig
  static override readonly provider = 'docker'
  protected override readonly pauses = true
  protected readonly program = 'docker'
  protected readonly installHint = DOCKER_HINT

  constructor(name: string, config?: DockerConfig) {
    super(name, config, DockerMachine.configFields)
    requireId('docker', 'container', this.config.container)
    checkOnPause('docker', this.config.onPause, ON_PAUSE)
  }

  /** The container docker runs it in. */
  override get instance(): string {
    return this.config.container
  }

  protected execWords(): readonly [readonly string[], readonly string[]] {
    return [['exec', '-i'], [this.config.container]]
  }

  private async containerState(signal?: AbortSignal): Promise<string> {
    const status = await abortable(
      this.programAnswer(['inspect', '--format', '{{json .State}}', this.config.container], signal),
      signal,
    )
    return reportedState(status, 'docker inspect', ['Status'])
  }

  async connect(): Promise<void> {
    const container = this.config.container
    const signal = AbortSignal.timeout(RUN_START_WAIT_SECONDS * 1000)
    const state = await this.containerState(signal)
    if (state === PAUSED_STATE) {
      await this.changeState(['unpause', container], null, signal)
    } else if (state !== RUNNING_STATE)
      throw new Error(notRunningHint('container', container, state, {}))
    this.reached = true
  }

  private async requireRunning(signal: AbortSignal): Promise<void> {
    const state = await this.containerState(signal)
    const container = this.config.container
    if (state === PAUSED_STATE) throw new Error(`container ${container} is paused`)
    if (state !== RUNNING_STATE) throw new Error(notRunningHint('container', container, state, {}))
  }

  override async check(): Promise<boolean> {
    const signal = AbortSignal.timeout(CHECK_WAIT_SECONDS * 1000)
    await this.requireRunning(signal)
    return this.checkLine(false, signal)
  }

  override async doctor(): Promise<MachineFinding[]> {
    const signal = AbortSignal.timeout(DOCTOR_WAIT_SECONDS * 1000)
    const container = this.config.container
    let state: string
    try {
      state = await this.containerState(signal)
    } catch (error) {
      logger.debug?.(`${this.machine.toString()}: doctor: not reached: ${String(error)}`)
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
          detail: notRunningHint('container', container, state, {}),
          fix: null,
        },
      ]
    }
    return this.doctorLine(false, signal)
  }

  /** Whether the config says `onPause: 'pause'`. */
  override configAsksToPause(): boolean {
    return this.config.onPause === 'pause'
  }

  /** Freeze the container's processes, which frees its CPU and keeps its memory; the next connect unpauses it. */
  protected override async pauseMachine(): Promise<void> {
    await this.changeState(['pause', this.config.container], CONTAINER_GONE)
  }
}

registerMachine('docker', DockerMachine)
