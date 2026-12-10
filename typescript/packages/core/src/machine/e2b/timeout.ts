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

import type { MachineName } from '../../execution/types.ts'
import { BUSY_REFRESH_SECONDS, BUSY_TIMEOUT_SECONDS, IDLE_MARGIN_SECONDS } from './constants.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.machine.e2b.timeout')

/**
 * The E2B timeout of a sandbox Mirage started, which says when it pauses.
 *
 * While Mirage has work there the timeout is `BUSY_TIMEOUT_SECONDS`, pushed
 * out again every `BUSY_REFRESH_SECONDS`; once the work ends it is `idle`
 * seconds, after which E2B pauses the sandbox itself, and the next work
 * resumes it. Mirrors Python's `SandboxTimeout`.
 */
export class SandboxTimeout {
  // When Mirage's last work here ended, in ms since the epoch; null while it has work or had none.
  private idleAt: number | null = null
  // Whether work came while the idle timeout ran, its busy timeout not landed
  // yet: the sandbox may have paused first.
  private landing = false
  // Pushes the busy timeout out again while Mirage's work here lasts.
  private refresher: ReturnType<typeof setInterval> | null = null
  // The timeout, in seconds, still to send E2B, and the sending under way.
  private wanted: number | null = null
  private pushing: Promise<void> | null = null
  // Whether the last timeout sent failed to arrive.
  private missed = false
  // Whether work that came out of idle found its busy timeout missed: the
  // sandbox may have paused first, so the next connect reaches it anew.
  private asleep = false

  /**
   * @param machine the sandbox's machine, named in the log.
   * @param idle seconds the sandbox stays up once Mirage's work there ends.
   * @param sandbox the id of the sandbox Mirage started; null before it
   *   starts one.
   * @param send sets a sandbox's E2B timeout, in seconds from now.
   */
  constructor(
    private readonly machine: MachineName,
    private readonly idle: number,
    private readonly sandbox: () => string | null,
    private readonly send: (sandboxId: string, seconds: number) => Promise<void>,
  ) {}

  /**
   * Keep the sandbox up while Mirage has work there: its timeout goes to
   * `BUSY_TIMEOUT_SECONDS`, pushed out again every `BUSY_REFRESH_SECONDS`,
   * from before any wait here. One whose idle timeout has passed has
   * paused, and gets its timeout as the work's connect resumes it
   * (`stale`). Work that comes while the idle timeout runs waits for the
   * busy one to land, or the sandbox could pause under it; when it misses,
   * the sandbox may have paused first, and the work's connect reaches it
   * anew.
   */
  async becameBusy(): Promise<void> {
    if (this.refresher === null) {
      this.refresher = setInterval(() => {
        this.push(BUSY_TIMEOUT_SECONDS)
      }, BUSY_REFRESH_SECONDS * 1000)
      ;(this.refresher as { unref?: () => void }).unref?.()
    }
    if (this.lapsed()) return
    const waking = this.idleAt !== null
    this.idleAt = null
    this.push(BUSY_TIMEOUT_SECONDS)
    if (waking && this.pushing !== null) {
      this.landing = true
      try {
        await this.pushing
      } finally {
        this.landing = false
      }
      if (this.missed) this.asleep = true
    }
  }

  /** Let the sandbox pause itself `idle` seconds after Mirage's work there ends. */
  becameIdle(): void {
    this.idleAt = Date.now()
    this.stopRefresher()
    this.push(this.idle)
  }

  /**
   * Whether the sandbox has paused since its last work, its idle timeout
   * passed or its busy one missed: the next connect resumes it. It is told
   * once.
   */
  stale(): boolean {
    if (!this.asleep && !this.lapsed()) return false
    this.asleep = false
    this.idleAt = null
    return true
  }

  /** Whether the sandbox is paused, or may be, for no work of Mirage's. */
  sleeps(): boolean {
    return this.idleAt !== null || this.landing || this.asleep
  }

  /** Whether the idle timeout has passed since Mirage's last work ended. */
  lapsed(): boolean {
    return (
      this.idleAt !== null && Date.now() - this.idleAt >= (this.idle - IDLE_MARGIN_SECONDS) * 1000
    )
  }

  /**
   * Wait out a timeout still on its way to E2B, so that what is set next is
   * the last to apply: a connect sets the sandbox's timeout, and an idle one
   * landing after it would replace it.
   */
  async landed(): Promise<void> {
    if (this.pushing !== null) await this.pushing
  }

  /** Push the busy timeout out no more. */
  stopRefresher(): void {
    if (this.refresher === null) return
    clearInterval(this.refresher)
    this.refresher = null
  }

  /**
   * Set the started sandbox's E2B timeout to `seconds` from now, without
   * holding the work up. The timeouts go out one at a time, the newest
   * asked replacing any not yet sent; a sandbox not started yet gets its
   * timeout as it starts, and one that fails to arrive leaves the sandbox
   * on the timeout it had.
   *
   * @param seconds the timeout from now.
   */
  push(seconds: number): void {
    if (this.sandbox() === null) return
    this.wanted = seconds
    this.pushing ??= this.sendTimeouts()
  }

  private async sendTimeouts(): Promise<void> {
    // Yield first: `push` sets `pushing` to this before its end clears it.
    await Promise.resolve()
    try {
      while (this.wanted !== null) {
        const seconds = this.wanted
        this.wanted = null
        const id = this.sandbox()
        if (id === null) continue
        try {
          await this.send(id, seconds)
          this.missed = false
        } catch (error) {
          this.missed = true
          logger.debug?.(`${this.machine.toString()}: timeout not set: ${String(error)}`)
        }
      }
    } finally {
      this.pushing = null
    }
  }
}
