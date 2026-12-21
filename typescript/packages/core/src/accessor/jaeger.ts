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
import { ResponseCache } from './responses.ts'
import { LISTING_TRUST_WINDOW } from '../cache/index/constants.ts'
import type { JaegerTransport } from '../core/jaeger/client.ts'
import type { JaegerConfig } from '../vfs/jaeger/config.ts'

export interface ServiceListing {
  readonly names: string[]
  readonly operations: Map<string, Uint8Array>
}

export class JaegerAccessor extends Accessor {
  readonly services = new ResponseCache<number, ServiceListing>(LISTING_TRUST_WINDOW)
  servicesStarted: number | null = null

  constructor(
    public readonly transport: JaegerTransport,
    public readonly config: JaegerConfig = {},
  ) {
    super()
  }

  override caches(): readonly ResponseCache<unknown, unknown>[] {
    return [this.services]
  }
}
