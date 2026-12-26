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

import type { ReadSpec } from '../../types.ts'
import type { Clock } from '../../utils/clock.ts'
import type { TokenManager } from '../../auth/oauth/refresh.ts'
import type { ResponseCache } from './responses.ts'

export class BackendClient {
  [key: string]: unknown

  /** Release what this client holds, when it holds anything. */
  close?(): Promise<void>

  /** Share what a peer on the same account holds (the workspace's other clients). */
  join?(peers: readonly BackendClient[]): void

  /**
   * Whether a write through this client may change what `peer` reads. One
   * that does not say may reach anything.
   */
  reaches?(peer: BackendClient): boolean

  /** The answers this client keeps of its own service. */
  caches?(): readonly ResponseCache<unknown, unknown>[]

  /** Keep this client's own answers under a mount's read policy. */
  govern?(read: ReadSpec): void {
    for (const cache of this.caches?.() ?? []) cache.govern(read)
  }

  /** Drop this client's own answers, as its mount drops its caches. */
  forget?(): void {
    for (const cache of this.caches?.() ?? []) cache.clear()
  }

  /**
   * Read time and wait on the clock of a workspace that mounts it; one that
   * does not say reads none.
   */
  bindClock?(clock: Clock, owner: unknown): void

  /**
   * Let `owner` go, as it unmounts the client or closes; one that does not
   * say holds none.
   */
  releaseClock?(owner: unknown): void
}

/**
 * A client whose calls a `TokenManager` signs. The manager reads token
 * expiry and times retry waits on the clock of the workspace that mounts the
 * client. Mirrors Python's `TokenClient`.
 */
export abstract class TokenClient extends BackendClient {
  abstract readonly tokenManager: TokenManager

  /**
   * Read token expiry and retry waits on `clock`.
   *
   * @param owner who holds it, released by the same key.
   * @throws Error when a workspace on another clock mounts it.
   */
  override bindClock(clock: Clock, owner: unknown): void {
    this.tokenManager.bindClock(clock, owner)
  }

  /** Let `owner` go. */
  override releaseClock(owner: unknown): void {
    this.tokenManager.releaseClock(owner)
  }
}

/** Holds validated settings for a mount or tool without a service client. */
export class ConfigClient extends BackendClient {
  constructor(readonly config: unknown = null) {
    super()
  }
}
