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
import type { ResponseCache } from './responses.ts'
import type { NotionTransport } from '../core/notion/client.ts'
import type { NotionConfig } from '../core/notion/config.ts'

/** The transport, plus the account config behind it; a mount over MCP has none. */
export class NotionAccessor<T extends NotionTransport = NotionTransport> extends Accessor {
  constructor(
    public readonly transport: T,
    readonly config?: NotionConfig,
  ) {
    super()
  }

  override caches(): readonly ResponseCache<unknown, unknown>[] {
    return this.transport.answers === undefined ? [] : [this.transport.answers]
  }
}
