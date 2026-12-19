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

import { describe, expect, it } from 'vitest'

import { IndexType, LookupStatus, type RedisIndexConfig } from './config.ts'
import { buildIndex, rowLimit } from './factory.ts'
import { RAMIndexCacheStore } from './ram.ts'
import { RedisIndexCacheStore } from './redis.ts'
import { FileStat, FileType } from '../../types.ts'
import { ManualClock } from '../../utils/clock.ts'

describe('rowLimit', () => {
  it('holds rows worth a quarter of max_memory', () => {
    expect(rowLimit(96 * 1024 * 1024)).toBe(24576)
    expect(rowLimit(null)).toBeNull()
  })
})

describe('buildIndex', () => {
  it('builds a RAM store that sheds past the row limit it is given', async () => {
    const store = buildIndex(undefined, 60, undefined, undefined, undefined, 2)
    await store.setDir('/a', [])
    for (const key of ['/a/f', '/b/f', '/c/f'])
      await store.put(key, new FileStat({ name: 'f', type: FileType.FILE }))
    expect((await store.listDir('/a')).status).toBe(LookupStatus.NOT_FOUND)
    expect((await store.entries()).size).toBe(2)
  })

  it('builds a RAM store at the driver TTL when no config names one', async () => {
    const store = buildIndex(undefined, -1)
    expect(store).toBeInstanceOf(RAMIndexCacheStore)
    await store.setDir('/listing', [])
    expect((await store.listDir('/listing')).status).toBe(LookupStatus.EXPIRED)
  })

  it("takes the config's TTL over the driver's", async () => {
    const store = buildIndex({ ttl: 3600 }, -1)
    expect(store).toBeInstanceOf(RAMIndexCacheStore)
    await store.setDir('/listing', [])
    expect((await store.listDir('/listing')).status).not.toBe(LookupStatus.EXPIRED)
  })

  it('builds a redis store from a redis config', () => {
    const config: RedisIndexConfig = {
      type: IndexType.REDIS,
      url: 'redis://127.0.0.1:1/0',
      keyPrefix: 't:',
    }
    expect(buildIndex(config, -1)).toBeInstanceOf(RedisIndexCacheStore)
  })

  it.each([undefined, { ttl: 60 }])(
    'expires a RAM store on the given clock (%o)',
    async (config) => {
      const clock = new ManualClock(1000)
      const store = buildIndex(config, 60, clock)
      await store.setDir('/listing', [])
      clock.advance(59)
      expect((await store.listDir('/listing')).status).toBeUndefined()
      clock.advance(1)
      expect((await store.listDir('/listing')).status).toBe(LookupStatus.EXPIRED)
    },
  )
})
