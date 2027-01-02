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

import * as z from 'zod'
import type { ConfigOf } from '../../vfs/secrets.ts'
import { parseConfigWithSchema } from '../../vfs/secrets.ts'
import { HTTPConfig } from '../api/config.ts'

/** A GraphQL API whose baseUrl is the full endpoint for every operation. */
export const GraphQLConfig = HTTPConfig.safeExtend({
  /** The API's schema, read from its endpoint when absent. */
  schemaSdl: z.string().nullish(),
  /** The operations to keep, by command or by their own names; every one when absent. */
  operations: z.array(z.string()).readonly().nullish(),
})
export type GraphQLConfig = ConfigOf<typeof GraphQLConfig>

/** `config` checked against GraphQLConfig, as every config is parsed; ZodError for one it refuses. */
export function parseGraphQLConfig(config: Record<string, unknown>): GraphQLConfig {
  return parseConfigWithSchema(GraphQLConfig, config)
}
