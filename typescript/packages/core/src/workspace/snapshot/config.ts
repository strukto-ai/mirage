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

import type { CacheConfig } from '../../cache/file/config.ts'
import { IndexType, type IndexConfig, type RedisIndexConfig } from '../../cache/index/config.ts'
import type { ToolRegistration } from '../tools/types.ts'
import type { IOConfig } from '../../io/config.ts'
import type { NetworkSetting } from '../../io/network.ts'
import type { SessionProfile } from '../../policy/profile.ts'
import type { ProcessPermissions } from '../../execution/process/config.ts'
import type { CodeMode } from '../../runtime/types.ts'
import type { CodeModeLimits } from '../code_mode/config.ts'
import type { Limit, WritePolicy } from '../../types.ts'
import { hasRedactedSecret, REDACTED_SECRET } from '../../vfs/secrets.ts'
import type { Mount } from '../mount/spec.ts'

export interface MountArgs {
  tools?: Record<string, ToolRegistration>
  mountArgs: Record<string, Mount>
  defaultSessionId: string
  writeDefault: WritePolicy
  // The saved scratch root is among the mounts, to be marked once built.
  anchored?: boolean
  io: IOConfig
  commandLimits: Record<string, Limit>
  // The profile table every session ran under, and its default.
  profiles: Record<string, SessionProfile>
  profile: string | null
  // The workspace's processes block, as stated; null when it states none.
  processes: Partial<ProcessPermissions> | null
  // The workspace's max_memory in bytes, null for no cap.
  maxMemory: number | null
  maxBodyBytes: number
  // The workspace's max_env in bytes, null for no cap.
  maxEnv: number | null
  // The workspace's network setting, as written.
  network: NetworkSetting
  // The workspace's system_time, as written; null for the host's time.
  systemTime: string | null
  // Whose code mode a program's functions answer as.
  codeMode: CodeMode
  codeModeLimits: CodeModeLimits
  // The file cache to rebuild in memory; null for none.
  cache: CacheConfig | null
}

export interface IndexConfigSnapshot {
  type: IndexType
  ttl: number
  url?: string
  key_prefix?: string | null
}

export function indexConfigDump(
  config: IndexConfig | undefined,
  reveal = false,
): IndexConfigSnapshot | null {
  if (config === undefined) return null
  const data: IndexConfigSnapshot = { type: config.type ?? IndexType.RAM, ttl: config.ttl ?? 600 }
  if (data.type === IndexType.REDIS) {
    const redis = config as RedisIndexConfig
    data.url = redis.url ?? 'redis://localhost:6379/0'
    data.key_prefix = redis.keyPrefix ?? null
    const url = new URL(data.url)
    if (!reveal && (url.username !== '' || url.password !== '')) data.url = REDACTED_SECRET
  }
  return data
}

export function restoreIndexConfig(
  data: IndexConfigSnapshot | null | undefined,
  override: IndexConfig | undefined,
  prefix: string,
): IndexConfig | undefined {
  if (override !== undefined) return override
  if (data == null) return undefined
  if (hasRedactedSecret(data)) {
    throw new Error(
      `Workspace.load: mount '${prefix}' needs a Mount override with fresh index credentials`,
    )
  }
  const config: RedisIndexConfig = { type: data.type, ttl: data.ttl }
  if (data.url !== undefined) config.url = data.url
  if (data.key_prefix != null) config.keyPrefix = data.key_prefix
  return config
}
