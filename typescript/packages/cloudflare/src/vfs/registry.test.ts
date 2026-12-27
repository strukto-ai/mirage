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

import { expect, it } from 'vitest'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { registerVfs } from '@struktoai/mirage-core/vfs/registry'
import { RedisVFS } from './redis/redis.ts'
import { buildVfs, knownVfsNames } from './registry.ts'

it('sees new core plugins without shadowing Worker builtins', async () => {
  const plugin = new RAMVFS()
  registerVfs('custom', () => Promise.resolve(plugin))
  registerVfs('redis', () => Promise.resolve(plugin))
  expect(knownVfsNames()).toContain('custom')
  expect(knownVfsNames().filter((name) => name === 'redis')).toEqual(['redis'])
  expect(await buildVfs('custom')).toBe(plugin)
  const redis = await buildVfs('redis', { url: 'redis://cache.example' })
  try {
    expect(redis).toBeInstanceOf(RedisVFS)
  } finally {
    await redis.close()
    await plugin.close()
  }
})
