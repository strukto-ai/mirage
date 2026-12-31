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

import { LangfuseClient } from '../../../src/core/langfuse/client.ts'
import type { HttpLangfuseTransport } from '../../../src/core/langfuse/transport.ts'
import type { LangfuseConfig } from '../../../src/vfs/langfuse/config.ts'

/** What stands in for the API: answers each request by its path and query. */
export type FakeApi = Pick<HttpLangfuseTransport, 'request'>

/** A client whose requests `api` answers. */
export function answering(api: FakeApi, config: Partial<LangfuseConfig> = {}): LangfuseClient {
  const client = new LangfuseClient({ publicKey: 'pk', secretKey: 'sk', ...config })
  client.transport.request = api.request.bind(api)
  return client
}
