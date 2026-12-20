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

/**
 * Where an API's spec is (an http(s) URL, or in YAML a path), where every
 * request goes (`baseUrl` plus the operation's path; the spec's `servers` are
 * never used), which operations to select, and how requests authenticate.
 */
export const OpenAPIConfig = HTTPConfig.safeExtend({
  spec: z.string(),
  tags: z.array(z.string()).readonly().nullish(),
  operations: z.array(z.string()).readonly().nullish(),
  /** What a selected operation that cannot become a command does: `skip` leaves it out, `refuse` refuses the whole spec. */
  unsupported: z.enum(['skip', 'refuse']).default('skip'),
})

export type OpenAPIConfig = ConfigOf<typeof OpenAPIConfig>

/** `config` checked against OpenAPIConfig, as every config is parsed; ZodError for one it refuses. */
export function parseOpenAPIConfig(config: Record<string, unknown>): OpenAPIConfig {
  return parseConfigWithSchema(OpenAPIConfig, config)
}
