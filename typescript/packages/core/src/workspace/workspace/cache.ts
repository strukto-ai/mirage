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

import {
  CacheType,
  normalizeCacheConfig,
  type CacheConfig,
  type RedisCacheConfig,
} from '../../cache/file/config.ts'
import { DEFAULT_KEY_PREFIX } from '../../cache/file/constants.ts'
import type { FileCacheMixin } from '../../cache/file/mixin.ts'
import { RAMFileCacheStore } from '../../cache/file/ram.ts'
import type { Clock } from '../../utils/clock.ts'
import type { BaseVFS } from '../../vfs/base.ts'

export type FileCacheStore = FileCacheMixin & BaseVFS
export type FileCacheFactory = (config: RedisCacheConfig) => FileCacheStore

const FACTORIES = new Map<CacheType, FileCacheFactory>()

/**
 * Register the store that backs a `type:` in {@link buildFileCache}.
 *
 * The redis store extends a node-only VFS, and core cannot import
 * node, so `@struktoai/mirage-node` registers it on import — the same
 * seam `registerRuntime` uses for the runtimes it owns. Python needs no
 * equivalent: there, redis is an optional extra of one package, so
 * `build_file_cache` imports it when a redis cache is built.
 */
export function registerFileCacheStore(type: CacheType, factory: FileCacheFactory): void {
  FACTORIES.set(type, factory)
}

/**
 * Build the workspace's file cache from its config.
 *
 * Mirrors Python `build_file_cache` (`workspace/workspace/cache.py`),
 * including its failure mode: asking for a store whose package has not
 * been loaded names the package rather than silently degrading to RAM.
 *
 * @param cache the cache config; undefined builds a RAM store that keeps
 *   nothing, so a workspace caches reads only where its options ask for
 *   a cache.
 * @param clock the clock the RAM store ages entries on. A registered
 *   store takes none: redis expires its keys server-side.
 * @param workspaceId scopes a redis store whose config names no prefix, so
 *   two workspaces on one server never read each other's files; undefined
 *   keeps the shared default.
 */
export function buildFileCache(
  cache: CacheConfig | undefined,
  clock?: Clock,
  workspaceId?: string,
): FileCacheStore {
  // Every CacheConfig field is optional, so a built store is
  // structurally assignable to it and would slip through to the RAM
  // branch below — silently replaced by a cache that never sees a read.
  // Structural typing cannot refuse this; say so instead.
  if (cache !== undefined && typeof (cache as Partial<FileCacheMixin>).get === 'function') {
    throw new Error(
      'options.cache takes the config to build a cache from, not a built store; ' +
        'register a factory for its type with registerFileCacheStore(type, ...) ' +
        'and name that type here',
    )
  }
  if (cache === undefined) {
    return new RAMFileCacheStore({ limit: 0, ...(clock === undefined ? {} : { clock }) })
  }
  const normalized = normalizeCacheConfig(cache)
  const type = normalized.type ?? CacheType.RAM
  if (type !== CacheType.RAM) {
    const factory = FACTORIES.get(type)
    if (factory === undefined) {
      throw new Error(
        `no '${type}' file cache is registered; import '@struktoai/mirage-node' ` +
          `(which registers it) or call registerFileCacheStore('${type}', ...)`,
      )
    }
    const redis = normalized as RedisCacheConfig
    return factory({
      ...redis,
      keyPrefix:
        redis.keyPrefix ??
        (workspaceId === undefined ? DEFAULT_KEY_PREFIX : `${DEFAULT_KEY_PREFIX}${workspaceId}:`),
    })
  }
  return new RAMFileCacheStore({
    ...(normalized.limit === undefined ? {} : { limit: normalized.limit }),
    maxDrainBytes: normalized.maxDrainBytes ?? null,
    ...(clock === undefined ? {} : { clock }),
  })
}
