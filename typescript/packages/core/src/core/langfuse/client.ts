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

import type { LangfuseConfig } from '../../vfs/langfuse/config.ts'
import { BackendClient } from '../api/base.ts'
import { DEFAULT_TRACE_LIMIT } from './constants.ts'
import { HttpLangfuseTransport } from './transport.ts'

export class LangfuseClient extends BackendClient {
  readonly config: LangfuseConfig & { defaultTraceLimit: number }
  readonly transport: HttpLangfuseTransport

  constructor(config: LangfuseConfig) {
    super()
    this.config = { ...config, defaultTraceLimit: config.defaultTraceLimit ?? DEFAULT_TRACE_LIMIT }
    this.transport = new HttpLangfuseTransport(config)
  }
}
