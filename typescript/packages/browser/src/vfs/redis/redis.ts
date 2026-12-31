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

import { RedisVFS as CoreRedisVFS } from '@struktoai/mirage-core/vfs/redis/redis'
import { UpstashRedisStore, type UpstashRedisStoreOptions } from './upstash.ts'

export type { RedisVFSState } from '@struktoai/mirage-core/vfs/redis/redis'

export type RedisVFSOptions = UpstashRedisStoreOptions & {
  /** The most bytes the mount's files may hold: a size like `100MB` or a count
   * of bytes. */
  capacity?: number | string | null
}

/**
 * The browser redis mount: the shared VFS over Upstash's REST api.
 *
 * A page cannot open a socket, so the store speaks HTTP to Upstash, or to
 * serverless-redis-http in front of any redis. It takes the redis url the
 * node and python mounts take, and the keyspace is the one they use, so one
 * configuration and one database serve all three.
 */
export class RedisVFS extends CoreRedisVFS {
  declare readonly store: UpstashRedisStore

  constructor(options: RedisVFSOptions) {
    super(new UpstashRedisStore(options), options.capacity ?? null)
  }
}
