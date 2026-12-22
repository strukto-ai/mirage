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

import { Accessor } from './base.ts'
import { ListingBodies, ResponseCache } from './responses.ts'
import { LISTING_TRUST_WINDOW } from '../cache/index/constants.ts'
import { TimeRange } from '../core/time_range.ts'
import { NodeSlackTransport, type SlackTransport } from '../core/slack/client.ts'
import type { SlackConfig } from '../core/slack/config.ts'

export class SlackAccessor extends Accessor {
  readonly timeRange: TimeRange
  readonly bodies = new ListingBodies()
  // The words of the workspace's names and the channels search covers while a
  // search fetches them, so the patterns of one grep share one users.list and
  // one channel listing.
  searchFacts: Promise<[ReadonlySet<string>, ReadonlySet<string> | null]> | null = null
  // The thread a command's stat read for its size, kept for the read of it
  // that follows in the same command, and which thread that is.
  readonly sizedThread = new ResponseCache<string, Uint8Array>(LISTING_TRUST_WINDOW)
  sizedThreadKey: string | null = null
  constructor(
    public readonly transport: SlackTransport,
    config: { startTime?: string | null; endTime?: string | null } = {},
  ) {
    super()
    this.timeRange = new TimeRange(config.startTime, config.endTime)
  }

  override caches(): readonly ResponseCache<unknown, unknown>[] {
    return [this.sizedThread, this.bodies]
  }
}

/**
 * The `slack` CLI's accessor factory: the registry builds one per install
 * from its validated config, so every verb of that install rides one
 * transport. Python passes `SlackAccessor` itself.
 */
export function slackAccessor(config: unknown): SlackAccessor {
  const cfg = config as SlackConfig
  return new SlackAccessor(
    new NodeSlackTransport(cfg.token, cfg.searchToken, cfg.baseUrl, cfg.timeout),
  )
}
