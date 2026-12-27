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
import { StoredValues } from '@struktoai/mirage-core/runtime/stored'
import { describe, expect, it } from 'vitest'
import { ObjectStorage } from '../tests/object_storage.ts'
import {
  D1SqlDriver,
  DurableSessions,
  SqlWorkspaceStateStore,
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

  it('isolates durable values and charges restored entries before writing', async () => {
    let storage = new ObjectStorage()
    const table = (scope: string, workspace: string) => {
      const driver = new DurableObjectSqlDriver(storage)
      const sessions = new SqlWorkspaceStateStore(driver, { scope }).sessions(workspace)
      if (!(sessions instanceof DurableSessions)) throw new Error('expected durable sessions')
      return sessions
    }
    const open = (scope = 'one/', workspace = 'w') =>
      new StoredValues(9, table(scope, workspace).backing('s'))
    open().store('x', '🦊')
    expect(open('two/').load('x')).toBeNull()
    expect(open('one/', 'other').load('x')).toBeNull()
    storage = storage.restarted()
    const after = open()
    expect(() => {
      after.store('y', 0)
    }).toThrow(RangeError)
    expect(after.load('x')).toBe('🦊')
    after.store('x', 0)
    after.store('y', 1)
    storage.writesLeft = 0
    expect(() => {
      after.store('y', 2)
    }).toThrow('refused a write')
    expect(after.load('y')).toBe(1)
    expect(open().load('y')).toBe(1)
    storage.writesLeft = null
    await table('one/', 'w').replaceAll(new Map())
    expect(open().has('x')).toBe(false)
    open().store('x', null)
    expect(open().has('x')).toBe(true)
    await table('one/', 'w').clear()
    expect(open().has('x')).toBe(false)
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
