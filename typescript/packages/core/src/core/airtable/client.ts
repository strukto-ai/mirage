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

import { BackendClient } from '../api/base.ts'
import { CommandAnswers, type ResponseCache } from '../api/responses.ts'
import type { AirtableConfig } from './config.ts'
import { RateLimiter } from '../api/rate_limit.ts'
import type { Clock } from '../../utils/clock.ts'

/**
 * The account, its bounds with defaults applied, and the per-base pacing
 * every call rides. `fetchFn` keeps the transport's injection seam.
 */
export class AirtableClient extends BackendClient {
  readonly config: AirtableConfig
  readonly baseUrl: string
  readonly baseIds: readonly string[] | null
  readonly maxReadRecords: number
  readonly limiter: RateLimiter
  readonly fetchFn: typeof fetch | undefined
  readonly answers = new CommandAnswers()

  constructor(config: AirtableConfig, options: { fetchFn?: typeof fetch } = {}) {
    super()
    this.config = config
    this.baseUrl = config.baseUrl ?? 'https://api.airtable.com/v0'
    this.baseIds = config.baseIds ?? null
    this.maxReadRecords = config.maxReadRecords ?? 10_000
    this.limiter = new RateLimiter(config.requestsPerSecond ?? 5)
    this.fetchFn = options.fetchFn
  }

  override caches(): readonly ResponseCache<unknown, unknown>[] {
    return [this.answers]
  }

  /**
   * Pace each base's calls on the workspace's clock.
   *
   * @param owner who holds it, released by the same key.
   * @throws Error when a workspace on another clock mounts it.
   */
  override bindClock(clock: Clock, owner: unknown): void {
    this.limiter.bindClock(clock, owner)
  }

  /** Let `owner` go. */
  override releaseClock(owner: unknown): void {
    this.limiter.releaseClock(owner)
  }
}
