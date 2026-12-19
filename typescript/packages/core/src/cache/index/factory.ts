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

import { IndexType, type IndexConfig, type RedisIndexConfig } from './config.ts'
import { DEFAULT_KEY_PREFIX, MEMORY_SHARE, ROW_BYTES } from './constants.ts'
import { RAMIndexCacheStore } from './ram.ts'
import { RedisIndexCacheStore } from './redis.ts'
import type { IndexCacheStore } from './store.ts'
import type { Clock } from '../../utils/clock.ts'
import type { IdSource } from '../../utils/ids.ts'

/**
 * The index store a mount runs its driver under.
 *
 * A mount builds one when it is placed, from the workspace or mount
 * `index` config when there is one and from the driver's own `indexTtl`
 * otherwise. Mirrors Python `cache/index/factory.py`.
 *
 * @param config the configured store, or undefined for a RAM store at the driver's TTL
 * @param ttl the driver's `indexTtl`, read when `config` is undefined
 * @param clock the clock the store's listings expire on; undefined means the real one
 * @param workspaceId scopes a redis store whose config names no prefix, so
 *   two workspaces on one server never read each other's listings; undefined
 *   keeps the shared default
 * @param ids the workspace's id source, which a redis store draws its
 *   generation and lease tokens from; undefined means the system source
 * @param rows the most rows a RAM store holds before it sheds folders
 *   (`rowLimit`); null for no bound
 */
export function buildIndex(
  config: IndexConfig | undefined,
  ttl: number,
  clock?: Clock,
  workspaceId?: string,
  ids?: IdSource,
  rows: number | null = null,
): IndexCacheStore {
  const timed = clock === undefined ? {} : { clock }
  if (config === undefined) return new RAMIndexCacheStore({ ttl, ...timed, rows })
  if (config.type === IndexType.REDIS) {
    const redis = config as RedisIndexConfig
    return new RedisIndexCacheStore({
      ttl: redis.ttl ?? 600,
      ...timed,
      ...(ids !== undefined ? { ids } : {}),
      ...(redis.url !== undefined ? { url: redis.url } : {}),
      keyPrefix:
        redis.keyPrefix ??
        (workspaceId === undefined ? DEFAULT_KEY_PREFIX : `${DEFAULT_KEY_PREFIX}${workspaceId}:`),
    })
  }
  return new RAMIndexCacheStore({ ttl: config.ttl ?? 600, ...timed, rows })
}

/**
 * The rows a RAM index holds under a workspace's max_memory: a
 * `MEMORY_SHARE` of it at `ROW_BYTES` a row. Shedding a folder changes no
 * answer, only which ones the backend is asked again. Mirrors Python's
 * `row_limit`.
 *
 * @param maxMemory the workspace's limit in bytes, null for no cap
 */
export function rowLimit(maxMemory: number | null): number | null {
  return maxMemory === null ? null : Math.floor(maxMemory / MEMORY_SHARE / ROW_BYTES)
}
