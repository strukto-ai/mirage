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

import { LinearClient } from '../../../src/core/linear/client.ts'
import type { LinearConfig } from '../../../src/core/linear/config.ts'
import type { HttpLinearTransport } from '../../../src/core/linear/graphql.ts'

/** A client whose GraphQL requests `graphql` answers. */
export function answering(
  graphql: HttpLinearTransport['graphql'],
  config: Partial<LinearConfig> = {},
): LinearClient {
  const client = new LinearClient({ apiKey: 'key', ...config })
  client.transport.graphql = graphql
  return client
}
