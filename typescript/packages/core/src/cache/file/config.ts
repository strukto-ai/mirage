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
import { parseLimit } from '../../utils/size.ts'
import type { ConfigOf } from '../../vfs/secrets.ts'
import { parseConfigWithSchema, refuseRepeatedFields } from '../../vfs/secrets.ts'

export const CacheType = Object.freeze({
  RAM: 'ram',
  REDIS: 'redis',
} as const)

export type CacheType = (typeof CacheType)[keyof typeof CacheType]

// The type is any registered one: `registerFileCacheStore` takes names
// this module does not list, and the registry names a missing factory.
const CacheConfig = z.object({
  type: z.custom<CacheType>((value) => typeof value === 'string').optional(),
  limit: z.union([z.string(), z.number()]).optional(),
  maxDrainBytes: z.number().nullable().optional(),
  // The bytes the units of the workspace may hold at once on its
  // `write: staged` mounts, outside the read cache's `limit`.
  stagedLimit: z.union([z.string(), z.number()]).optional(),
})

const RedisCacheConfig = CacheConfig.extend({
  url: z.string().optional(),
  // Absent scopes the keys to the workspace; a prefix shares them with
  // every workspace that names it.
  keyPrefix: z.string().optional(),
})

/**
 * Declarative description of the workspace's file cache, the twin of
 * {@link IndexConfig} for the byte cache. Mirrors Python `CacheConfig`.
 */
export type CacheConfig = ConfigOf<typeof CacheConfig>

export type RedisCacheConfig = ConfigOf<typeof RedisCacheConfig>

/**
 * Check a cache config the way python's `CacheConfig` checks one on
 * construction, and camelize its keys.
 *
 * The fields are picked by `type`, where python picks them by class: a
 * RAM cache takes no connection fields, and any other type takes the
 * redis set its registered factory receives. One field named in both
 * spellings is refused, as python refuses the camelCase one.
 *
 * @param config the cache config as the caller passed it.
 * @throws Error when `limit` or `staged_limit` is not a size.
 * @returns the checked config with every key in its camelCase spelling.
 */
export function normalizeCacheConfig(config: CacheConfig): CacheConfig {
  const input = config as Record<string, unknown>
  refuseRepeatedFields(input)
  const parsed: CacheConfig =
    (input.type ?? CacheType.RAM) === CacheType.RAM
      ? parseConfigWithSchema(CacheConfig, input)
      : parseConfigWithSchema(RedisCacheConfig, input)
  if (parsed.limit !== undefined) parseLimit(parsed.limit, 'limit')
  if (parsed.stagedLimit !== undefined) parseLimit(parsed.stagedLimit, 'staged_limit')
  return parsed
}
