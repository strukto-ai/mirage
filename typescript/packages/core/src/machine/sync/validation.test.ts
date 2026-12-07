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

import { describe, expect, expectTypeOf, it } from 'vitest'
import { SqlVFS } from '../../vfs/sql/sql.ts'
import { SqlDialect, type SqlDriver, type SyncSqlDriver } from '../../vfs/sql/types.ts'
import { checkMountSync } from './config.ts'
import {
  activateSyncDriver,
  validateMountedSync,
  validateSyncBackings,
  validateSyncStorage,
} from './validation.ts'

function fakeDriver(overrides: Partial<SqlDriver> & { sync?: () => unknown } = {}): SqlDriver {
  return {
    location: '/tmp/work.db',
    dialect: SqlDialect.SQLITE,
    exclusive: true,
    query: () => Promise.resolve([]),
    batch: () => Promise.resolve(),
    close: () => Promise.resolve(),
    ...overrides,
  }
}

describe('sync SQL storage, activation, and backing validation', () => {
  it('rejects SQL subroots and non-SQLite dialects in storage and mount validation', () => {
    expect(() => {
      validateSyncStorage('/work', { path: 'work.db', root: '/sub' })
    }).toThrow("sync requires SQL storage rooted at '/'")
    expect(() => {
      validateSyncStorage('/work', { path: 'work.db', root: '/' })
    }).not.toThrow()
    expect(() => {
      validateSyncStorage('/work', { path: 'work.db', root: { from: 'env', ref: 'ROOT' } })
    }).not.toThrow()

    expect(() => {
      validateMountedSync('/work', new SqlVFS(fakeDriver(), { root: '/nested' }))
    }).toThrow("sync requires SQL storage rooted at '/'")
    expect(() => {
      validateMountedSync('/work', new SqlVFS(fakeDriver(), { root: '/' }))
    }).not.toThrow()

    const postgres = fakeDriver({
      location: 'postgresql://127.0.0.1:5432/app',
      dialect: SqlDialect.POSTGRES,
      exclusive: false,
    })
    expect(() => {
      validateSyncStorage('/work', { driver: postgres })
    }).toThrow('sync requires SQLite storage')
    expect(() => {
      validateMountedSync('/work', new SqlVFS(postgres))
    }).toThrow('sync requires SQLite storage')
  })

  it('enforces SQLite dialect, persistence, async sync() barrier, and post-sync exclusivity at activation', async () => {
    await expect(
      activateSyncDriver(
        '/work',
        fakeDriver({ dialect: undefined as unknown as SqlDialect, sync: () => Promise.resolve() }),
      ),
    ).rejects.toThrow('sync requires SQLite storage')

    await expect(
      activateSyncDriver(
        '/work',
        fakeDriver({ location: ':memory:#1', sync: () => Promise.resolve() }),
      ),
    ).rejects.toThrow('persistent SQL storage')

    await expect(activateSyncDriver('/work', fakeDriver())).rejects.toThrow('sync() confirmation')

    await expect(
      activateSyncDriver('/work', fakeDriver({ sync: () => undefined })),
    ).rejects.toThrow('must return a Promise')

    await expect(
      activateSyncDriver('/work', fakeDriver({ exclusive: false, sync: () => Promise.resolve() })),
    ).rejects.toThrow('exclusive SQLite driver')

    let exclusive = false
    const lazyOwner: SqlDriver & { sync(): Promise<void> } = {
      location: '/tmp/owner.db',
      dialect: SqlDialect.SQLITE,
      get exclusive() {
        return exclusive
      },
      query: () => Promise.resolve([]),
      batch: () => Promise.resolve(),
      sync: () => {
        exclusive = true
        return Promise.resolve()
      },
      close: () => Promise.resolve(),
    }
    const activated = await activateSyncDriver('/work', lazyOwner)
    expect(activated).toBe(lazyOwner)
    expectTypeOf(activated).toEqualTypeOf<SyncSqlDriver>()
    expectTypeOf(activated.sync()).toEqualTypeOf<Promise<void>>()
  })

  it('rejects duplicate backing identities across synced and unsynced SQL mounts', () => {
    const shared = fakeDriver({ location: '/tmp/shared.db' })
    const other = fakeDriver({ location: '/tmp/other.db' })
    const alias = fakeDriver({ location: '/tmp/shared.db' })
    const lifecycle = checkMountSync('lifecycle')

    expect(() => {
      validateSyncBackings(
        new Map([
          ['/work', new SqlVFS(shared)],
          ['/data', new SqlVFS(other)],
        ]),
        new Map([['/work', lifecycle]]),
      )
    }).not.toThrow()

    expect(() => {
      validateSyncBackings(
        new Map([
          ['/a', new SqlVFS(shared)],
          ['/b', new SqlVFS(alias)],
        ]),
        new Map([
          ['/a', lifecycle],
          ['/b', lifecycle],
        ]),
      )
    }).toThrow('share a synced SQL database backing')

    expect(() => {
      validateSyncBackings(
        new Map([
          ['/work', new SqlVFS(shared)],
          ['/alias', new SqlVFS(alias, { root: '/sub' })],
        ]),
        new Map([['/work', lifecycle]]),
      )
    }).toThrow("shares a SQL database backing with synced mount '/work'")

    // A delegating wrapper exposing the same location without backingId still collides.
    const ownerWithBacking = { ...shared, backingId: 'inode:1:42' }
    expect(() => {
      validateSyncBackings(
        new Map([
          ['/work', new SqlVFS(ownerWithBacking)],
          ['/wrapper', new SqlVFS(alias)],
        ]),
        new Map([['/work', lifecycle]]),
      )
    }).toThrow("shares a SQL database backing with synced mount '/work'")

    // Two distinct databases that happen to share a lexical location (e.g. symlink/..) are allowed.
    const otherBacking = { ...alias, backingId: 'inode:1:99' }
    expect(() => {
      validateSyncBackings(
        new Map([
          ['/work', new SqlVFS(ownerWithBacking)],
          ['/other', new SqlVFS(otherBacking)],
        ]),
        new Map([
          ['/work', lifecycle],
          ['/other', lifecycle],
        ]),
      )
    }).not.toThrow()
  })
})
