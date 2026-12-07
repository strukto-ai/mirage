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

import { activateSyncDriver } from '@struktoai/mirage-core/machine/sync/validation'
import { describe, expect, it } from 'vitest'
import { ObjectStorage } from '../tests/object_storage.ts'
import {
  D1SqlDriver,
  DurableObjectSqlDriver,
  type D1DatabaseLike,
  type DurableObjectStorageLike,
  type DurableObjectSyncStorageLike,
} from './sql.ts'

describe('Cloudflare SQL driver contracts', () => {
  it('accepts legacy and confirmable storages on DurableObjectSqlDriver and keeps it out of sync activation', async () => {
    const legacy: DurableObjectStorageLike = new ObjectStorage()
    const legacyDriver = new DurableObjectSqlDriver(legacy)
    expect(legacyDriver.exclusive).toBe(true)
    expect('sync' in legacyDriver).toBe(false)
    await expect(activateSyncDriver('/work', legacyDriver)).rejects.toThrow('sync() confirmation')

    const confirmable: DurableObjectSyncStorageLike = Object.assign(new ObjectStorage(), {
      sync: () => Promise.resolve(),
    })
    const directDriver = new DurableObjectSqlDriver(confirmable)
    expect('sync' in directDriver).toBe(false)
    await expect(activateSyncDriver('/work', directDriver)).rejects.toThrow('sync() confirmation')
  })

  it('keeps D1SqlDriver non-exclusive and out of sync activation', async () => {
    const db: D1DatabaseLike = {
      prepare: () => ({
        bind() {
          return this
        },
        all: () => Promise.resolve({ results: [] }),
      }),
      batch: () => Promise.resolve([]),
    }
    const driver = new D1SqlDriver(db)
    expect(driver.exclusive).toBe(false)
    expect('sync' in driver).toBe(false)
    await expect(activateSyncDriver('/work', driver)).rejects.toThrow('sync() confirmation')
  })
})
