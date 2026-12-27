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
  createVfsRegistry,
  DIRECT_REGISTRY,
  REGISTRY as CORE_REGISTRY,
  type VFSFactory,
} from '@struktoai/mirage-core/vfs/registry'
import { normalizeFields } from '@struktoai/mirage-core/utils/normalize'
import { refuseUnknownKeys } from '@struktoai/mirage-core/vfs/secrets'
import '../xml.ts'
import type { RedisVFSOptions } from './redis/redis.ts'

const CLOUDFLARE_REGISTRY: Record<string, VFSFactory> = {
  ...CORE_REGISTRY,
  ...DIRECT_REGISTRY,
  redis: async (config) => {
    refuseUnknownKeys(config, ['url', 'keyPrefix', 'capacity'] satisfies (keyof RedisVFSOptions)[])
    const { RedisVFS } = await import('./redis/redis.ts')
    return new RedisVFS(normalizeFields(config))
  },
}

export const { buildVfs, knownVfsNames } = createVfsRegistry(CLOUDFLARE_REGISTRY, {
  useCorePlugins: true,
})
