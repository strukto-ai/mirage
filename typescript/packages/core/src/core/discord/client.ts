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
import type { ResponseCache } from '../api/responses.ts'
import { TimeRange } from '../time_range.ts'
import { NodeDiscordTransport, type DiscordTransport } from './transport.ts'
import type { DiscordConfig } from './config.ts'

export class DiscordClient extends BackendClient {
  readonly timeRange: TimeRange
  readonly timeout: number | undefined
  constructor(
    public readonly transport: DiscordTransport,
    config: { startTime?: string | null; endTime?: string | null; timeout?: number } = {},
  ) {
    super()
    this.timeRange = new TimeRange(config.startTime, config.endTime)
    this.timeout = config.timeout
  }

  override caches(): readonly ResponseCache<unknown, unknown>[] {
    return this.transport.answers === undefined ? [] : [this.transport.answers]
  }
}

/**
 * The `discord` CLI's client factory: the registry builds one per install
 * from its validated config, so every verb of that install rides one
 * transport. Python passes `DiscordClient` itself.
 */
export function discordClient(config: unknown): DiscordClient {
  const cfg = config as DiscordConfig
  return new DiscordClient(new NodeDiscordTransport(cfg.token, cfg.baseUrl, cfg.timeout))
}
