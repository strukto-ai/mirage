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

import type { TokenManager } from '../google/client.ts'
import { GoogleApiClient } from '../google/api_client.ts'
import { CommandAnswers, ListingBodies, type ResponseCache } from '../api/responses.ts'
import { GmailClient, type GmailApi } from './api.ts'
import type { GmailConfig } from '../../vfs/gmail/config.ts'

export class GmailServiceClient extends GoogleApiClient {
  readonly config: GmailConfig
  readonly bodies = new ListingBodies()
  readonly answers = new CommandAnswers()
  /**
   * Whether the mount walks under a `walkLimit`, asked when a listing runs,
   * since the mount settles its own once mounted; a listing then keeps each
   * message's text for the search.
   */
  readonly capped: () => boolean

  constructor(opts: { tokenManager: TokenManager; config: GmailConfig; capped?: () => boolean }) {
    super(opts)
    this.config = opts.config
    this.capped = opts.capped ?? (() => true)
  }

  override get gmail(): GmailApi {
    return new GmailClient(this.tokenManager, (question, send) => this.answers.ask(question, send))
  }

  override caches(): readonly ResponseCache<unknown, unknown>[] {
    return [this.bodies, this.answers]
  }
}
