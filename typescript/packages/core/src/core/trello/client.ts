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
import type { TrelloTransport } from './transport.ts'

/** The CLI account and its visibility filters. */
export class TrelloClient extends BackendClient {
  readonly transport: TrelloTransport
  readonly workspaceId: string | null
  readonly boardIds: readonly string[] | null

  constructor(
    transport: TrelloTransport,
    options: { workspaceId?: string; boardIds?: readonly string[] } = {},
  ) {
    super()
    this.transport = transport
    this.workspaceId = options.workspaceId ?? null
    this.boardIds = options.boardIds ?? null
  }

  override caches(): readonly ResponseCache<unknown, unknown>[] {
    return this.transport.answers === undefined ? [] : [this.transport.answers]
  }
}
