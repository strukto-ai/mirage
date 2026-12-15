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
  activateSyncDriver,
  validateSyncBackings,
} from '@struktoai/mirage-core/machine/sync/validation'
import { checkMountSync } from '@struktoai/mirage-core/machine/sync/config'
import { MountMode, PathSpec } from '@struktoai/mirage-core/types'
import { SqlVFS } from '@struktoai/mirage-core/vfs/sql/sql'
import { SqlWorkspaceStateStore } from '@struktoai/mirage-core/workspace/store/sql'
import { Workspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ObjectStorage, sqliteWasm } from '../../tests/object_storage.ts'
import type { DurableObjectSyncStorageLike } from '../sql.ts'
import { DurableObjectPagedSqlDriver, type PagedSqlOptions } from './driver.ts'

const wasm = sqliteWasm()
const decoder = new TextDecoder()

function open(
  storage: DurableObjectSyncStorageLike,
  options?: PagedSqlOptions,
): Promise<DurableObjectPagedSqlDriver & { sync(): Promise<void> }>
function open(
  storage: ObjectStorage,
  options?: PagedSqlOptions,
): Promise<DurableObjectPagedSqlDriver>
function open(
  storage: ObjectStorage | DurableObjectSyncStorageLike,
  options: PagedSqlOptions = {},
): Promise<DurableObjectPagedSqlDriver> {
  return DurableObjectPagedSqlDriver.open(storage, { wasm, ...options })
}

// A workspace whose files and sessions live in `driver`, as a host builds one.
async function lines(driver: DurableObjectPagedSqlDriver, run: readonly string[]): Promise<string> {
  const ws = new Workspace(
    { '/s': new SqlVFS(driver) },
    {
      mode: MountMode.EXEC,
      workspaceId: 'paged',
      store: new SqlWorkspaceStateStore(driver, { scope: 'paged' }),
      ownsStore: true,
    },
  )
  try {
    let out = ''
    for (const line of run) {
      const result = await ws.shell(line)
      out += decoder.decode(result.stdout) + decoder.decode(result.stderr)
    }
    return out
  } finally {
    await ws.close()
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('the paged sql driver of a Durable Object', () => {
  it('walks a file once across stats and a read until another mount or host writes', async () => {
    const driver = await open(new ObjectStorage())
    try {
      const root = new SqlVFS(driver)
      const folder = new SqlVFS(driver, { root: '/src' })
      const path = PathSpec.fromStrPath('/src/f')
      await root.mkdir(path.parent)
      await root.write(path, new Uint8Array([1, 2]))
      const query = vi.spyOn(driver, 'query')
      expect((await root.stat(path)).size).toBe(2)
      expect((await root.stat(path)).size).toBe(2)
      expect(query).toHaveBeenCalledTimes(1)
      expect(await root.read(path, undefined, 0, 2)).toEqual(new Uint8Array([1, 2]))
      expect(query).toHaveBeenCalledTimes(2)

      await folder.write(PathSpec.fromStrPath('/f'), new Uint8Array([3, 4, 5]))
      expect((await root.stat(path)).size).toBe(3)
      expect(() =>
        driver.sql.exec(
          'SELECT 1; UPDATE fs_inode SET size = 1 WHERE size = 3; SELECT * FROM missing',
        ),
      ).toThrow('no such table: missing')
      expect((await root.stat(path)).size).toBe(1)
      await driver.query(
        'WITH files AS (SELECT ino FROM fs_dentry WHERE name = ?) ' +
          'UPDATE fs_inode SET size = 2 WHERE ino IN files',
        ['f'],
      )
      expect((await root.stat(path)).size).toBe(2)

      driver.sql.exec("UPDATE fs_dentry SET name = 'moved' WHERE name = 'src'")
      await expect(root.stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      expect((await root.stat(PathSpec.fromStrPath('/moved/f'))).size).toBe(2)
    } finally {
      await driver.close()
    }
  })

  it('discards a walk that overlaps a write before the driver returns its rows', async () => {
    const driver = await open(new ObjectStorage())
    try {
      const vfs = new SqlVFS(driver)
      const path = PathSpec.fromStrPath('/f')
      await vfs.write(path, new Uint8Array([1, 2]))
      const query = driver.query.bind(driver)
      vi.spyOn(driver, 'query').mockImplementationOnce((sql, params) => {
        const rows = query(sql, params)
        driver.sql.exec('UPDATE fs_inode SET size = 1 WHERE size = 2')
        return rows
      })
      await vfs.stat(path)
      expect((await vfs.stat(path)).size).toBe(1)
    } finally {
      await driver.close()
    }
  })

  it('retires reads made inside a rolled-back transaction and before close', async () => {
    const driver = await open(new ObjectStorage())
    let inside = driver.readVersion
    try {
      driver.sql.exec('CREATE TABLE t (k INTEGER)')
      const before = driver.readVersion
      expect(() =>
        driver.transactionSync(() => {
          driver.sql.exec('INSERT INTO t VALUES (1)')
          inside = driver.readVersion
          expect(inside).toBeGreaterThan(before)
          expect(driver.sql.exec('SELECT k FROM t').toArray()).toEqual([{ k: 1 }])
          expect(driver.readVersion).toBe(inside)
          throw new Error('undo')
        }),
      ).toThrow('undo')
      expect(driver.readVersion).toBeGreaterThan(inside)
      expect(await driver.query('SELECT k FROM t')).toEqual([])
      inside = driver.readVersion
    } finally {
      await driver.close()
    }
    expect(driver.readVersion).toBeGreaterThan(inside)
  })

  it('keeps what was flushed across a reopen, and nothing written after', async () => {
    const storage = new ObjectStorage()
    const first = await open(storage)
    await lines(first, ['mkdir -p /s/p && cd /s/p && printf "b\\na\\n" > f'])
    first.flush()
    await lines(first, ['printf lost > /s/p/g'])
    const second = await open(storage.restarted())
    expect(await lines(second, ['pwd && sort f', 'ls /s/p'])).toBe('/s/p\na\nb\nf\n')
  })

  it('writes a few rows of the storage for many of the mount', async () => {
    const storage = new ObjectStorage()
    const driver = await open(storage)
    await lines(driver, [
      'mkdir /s/d && for i in $(seq 1 300); do head -c 6000 /dev/zero > /s/d/f$i; done',
    ])
    const [files] = await driver.query('SELECT count(*) AS n FROM fs_data')
    expect(Number(files?.n)).toBeGreaterThanOrEqual(600)
    expect(driver.flush()).toBeLessThanOrEqual(3)
    expect(storage.rowsWritten).toBeLessThanOrEqual(3)
    expect(driver.flush()).toBe(0)
    await driver.close()
    expect(await lines(await open(storage), ['ls /s/d | wc -l', 'wc -c < /s/d/f300'])).toBe(
      '300\n6000\n',
    )
  })

  it('gives the storage back the pages a delete freed', async () => {
    const storage = new ObjectStorage()
    const driver = await open(storage)
    await lines(driver, [
      'printf kept > /s/a',
      'mkdir /s/d && for i in $(seq 1 30); do head -c 2000000 /dev/zero > /s/d/f$i; done',
    ])
    driver.flush()
    const full = storage.bytes()
    expect(full).toBeGreaterThan(60_000_000)
    await lines(driver, ['rm -r /s/d'])
    // The flush that commits the delete gives them back. What stays is the
    // few emptied rows the log keeps to write into next.
    driver.flush()
    expect(storage.bytes()).toBeLessThan(full / 4)
    await driver.close()
    const again = await open(storage.restarted())
    expect(await lines(again, ['ls /s', 'cat /s/a'])).toBe('a\nkept')
    const [check] = await again.query('PRAGMA integrity_check')
    expect(check?.integrity_check).toBe('ok')
  })

  it('gives them back to a storage with no room to move a page in, and writes into them again', async () => {
    const storage = new ObjectStorage()
    const driver = await open(storage)
    await lines(driver, [
      'mkdir /s/d /s/k',
      'for i in $(seq 1 15); do head -c 2000000 /dev/zero > /s/d/f$i; done',
      'for i in $(seq 1 15); do seq 1 300000 > /s/k/f$i; done',
    ])
    driver.flush()
    const full = storage.bytes()
    const kept = await lines(driver, ['cat /s/k/* | md5sum'])
    // The files kept were written after the ones deleted, and the storage
    // takes 2 MB more: a delete that moved them to give pages back would fail.
    storage.room(2 << 20)
    await lines(driver, ['rm -r /s/d'])
    driver.flush()
    expect(storage.bytes()).toBeLessThan(full - 16_000_000)
    await lines(driver, ['seq 1 500000 > /s/n'])
    await driver.close()
    const again = await open(storage.restarted())
    expect(await lines(again, ['cat /s/k/* | md5sum', 'wc -l < /s/n'])).toBe(kept + '500000\n')
    const [check] = await again.query('PRAGMA integrity_check')
    expect(check?.integrity_check).toBe('ok')
  })

  it('keeps the last flush when the storage fails in the middle of the next', async () => {
    const storage = new ObjectStorage()
    const driver = await open(storage)
    await lines(driver, ['printf kept > /s/a'])
    driver.flush()
    await lines(driver, ['head -c 3000000 /dev/zero > /s/big'])
    storage.writesLeft = 1
    expect(() => driver.flush()).toThrow('the storage refused a write')
    const again = await open(storage.restarted())
    expect(await lines(again, ['ls /s', 'cat /s/a'])).toBe('a\nkept')
  })

  it('fails the statement when the storage refuses a row written ahead of a flush', async () => {
    const storage = new ObjectStorage()
    const driver = await open(storage, { spillBytes: 65536 })
    await driver.query('CREATE TABLE t (a INTEGER PRIMARY KEY, b BLOB)')
    driver.flush()
    storage.writesLeft = 0
    const insert = async (): Promise<void> => {
      await driver.query('INSERT INTO t (a, b) VALUES (?, ?)', [1, new Uint8Array(3 << 20)])
    }
    await expect(insert).rejects.toThrow('INSERT INTO t (a, b) VALUES (?, ?): the storage refused')
    await expect(async () => {
      await driver.query('SELECT count(*) AS n FROM t')
    }).rejects.toThrow('the storage refused a write')
    const again = await open(storage.restarted())
    expect(await again.query('SELECT count(*) AS n FROM t')).toEqual([{ n: 0 }])
  })

  it('holds a storage alone until it is closed', async () => {
    const storage = new ObjectStorage()
    const driver = await open(storage)
    await expect(open(storage)).rejects.toThrow('already open on this storage')
    await driver.query('CREATE TABLE t (a INTEGER PRIMARY KEY)')
    await driver.close()
    await expect(async () => {
      await driver.query('SELECT 1')
    }).rejects.toThrow('the paged database is closed')
    const next = await open(storage)
    expect(await next.query('SELECT count(*) AS n FROM t')).toEqual([{ n: 0 }])
    await driver.close()
    await expect(open(storage)).rejects.toThrow('already open on this storage')
  })

  it('binds a statement run again with fewer parameters to NULL, not to the last values', async () => {
    const driver = await open(new ObjectStorage())
    driver.sql.exec('CREATE TABLE t (a INTEGER PRIMARY KEY, b BLOB)')
    driver.sql.exec('INSERT INTO t (a, b) VALUES (?, ?)', 1, new Uint8Array([7]))
    driver.sql.exec('INSERT INTO t (a, b) VALUES (?, ?)', 2)
    expect(driver.sql.exec('SELECT a, b FROM t ORDER BY a').toArray()).toEqual([
      { a: 1, b: new Uint8Array([7]) },
      { a: 2, b: null },
    ])
  })

  it("runs a host's own tables in the database inside", async () => {
    const storage = new ObjectStorage()
    const driver = await open(storage)
    driver.sql.exec('CREATE TABLE usage (id INTEGER PRIMARY KEY, bytes INTEGER, body BLOB)')
    driver.transactionSync(() => {
      driver.sql.exec('INSERT INTO usage (bytes, body) VALUES (?, ?)', 7, new Uint8Array([1, 2]))
      driver.sql.exec('INSERT INTO usage (bytes, body) VALUES (?, ?)', 2 ** 40, null)
    })
    expect(() =>
      driver.transactionSync(() => {
        driver.sql.exec('DELETE FROM usage')
        throw new Error('undone')
      }),
    ).toThrow('undone')
    await driver.close()
    const rows = (await open(storage)).sql.exec('SELECT bytes, body FROM usage ORDER BY id')
    expect(rows.toArray()).toEqual([
      { bytes: 7, body: new Uint8Array([1, 2]) },
      { bytes: 2 ** 40, body: null },
    ])
    expect(
      storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'usage'").toArray(),
    ).toEqual([])
  })

  it('runs a script one statement at a time, its last one taking the parameters', async () => {
    const driver = await open(new ObjectStorage())
    const rows = driver.sql.exec(
      'CREATE TABLE t (a INTEGER, b TEXT); INSERT INTO t VALUES (1, NULL);; -- the last\n' +
        'SELECT a FROM t WHERE a = ? /* and no more */ ;\n',
      1,
    )
    expect(rows.toArray()).toEqual([{ a: 1 }])
    driver.sql.exec('INSERT INTO t VALUES (?, ?); ', 2, 'x')
    driver.sql.exec('INSERT INTO t VALUES (?, ?); ', 3, 'y')
    expect(driver.sql.exec('SELECT a, b FROM t ORDER BY a').toArray()).toEqual([
      { a: 1, b: null },
      { a: 2, b: 'x' },
      { a: 3, b: 'y' },
    ])
    expect(driver.sql.exec('SELECT ? AS v;\ufeff', 7).toArray()).toEqual([{ v: 7 }])
    expect(() => driver.sql.exec('INSERT INTO t VALUES (?, NULL); SELECT 1', 5)).toThrow(
      'only the last statement of a script takes parameters',
    )
    expect(driver.sql.exec('SELECT count(*) AS n FROM t').toArray()).toEqual([{ n: 3 }])
    expect(() => driver.sql.exec('DELETE FROM t; SELECT * FROM missing')).toThrow(
      'no such table: missing',
    )
    expect(driver.sql.exec('SELECT count(*) AS n FROM t').toArray()).toEqual([{ n: 0 }])
  })

  it('answers a text as it was bound, a NUL in it and a byte order mark before it too', async () => {
    const driver = await open(new ObjectStorage())
    driver.sql.exec('CREATE TABLE t (k INTEGER PRIMARY KEY, a TEXT)')
    const long = `${'x'.repeat(40)}\0y`
    const texts = ['a\0b', 'é😀', 'ab\udc80cd', long, '\ufeffmarked']
    texts.forEach((text, k) => driver.sql.exec('INSERT INTO t VALUES (?, ?)', k, text))
    const rows = driver.sql.exec('SELECT a FROM t ORDER BY k').toArray()
    expect(rows.map((row) => row.a)).toEqual(['a\0b', 'é😀', 'ab\ufffdcd', long, '\ufeffmarked'])
    expect(driver.sql.exec("SELECT 'é😀' AS a").toArray()).toEqual([{ a: 'é😀' }])
  })

  it('opens no database file beside its own', async () => {
    const driver = await open(new ObjectStorage())
    driver.sql.exec('CREATE TABLE t (a INTEGER)')
    expect(() => driver.sql.exec("ATTACH 'other.db' AS other")).toThrow('unable to open database')
    expect(() => driver.sql.exec("ATTACH 'main.db' AS again")).toThrow('unable to open database')
    driver.sql.exec("ATTACH ':memory:' AS scratch")
    driver.sql.exec('CREATE TABLE scratch.t (a INTEGER)')
    expect(driver.sql.exec('SELECT count(*) AS n FROM scratch.t').toArray()).toEqual([{ n: 0 }])
  })

  it('throws what failed a transaction SQLite rolled back by itself', async () => {
    const storage = new ObjectStorage()
    const driver = await open(storage, { spillBytes: 65536 })
    driver.sql.exec('CREATE TABLE t (a INTEGER PRIMARY KEY, b BLOB)')
    driver.sql.exec('INSERT INTO t (a) VALUES (1)')
    expect(() => {
      driver.transactionSync(() => {
        driver.sql.exec('INSERT OR ROLLBACK INTO t (a) VALUES (1)')
      })
    }).toThrow('UNIQUE constraint failed: t.a')
    driver.flush()
    storage.writesLeft = 0
    await expect(async () => {
      await driver.batch([
        { sql: 'INSERT INTO t (a, b) VALUES (?, ?)', params: [2, new Uint8Array(3 << 20)] },
      ])
    }).rejects.toThrow('COMMIT: the storage refused a write')
  })

  it('lets the event loop turn as statements carry file data, on one timer at a time', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(0)
    const driver = await open(new ObjectStorage())
    await driver.query('CREATE TABLE t (a INTEGER PRIMARY KEY, b BLOB)')
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const blob = new Uint8Array(40000)
    const burst = Array.from({ length: 20000 }, (_, a) =>
      driver.query('INSERT INTO t (a, b) VALUES (?, ?)', [a, a % 100 === 0 ? blob : null]),
    )
    await Promise.all(burst)
    expect(timers).toHaveBeenCalledTimes(1)
    timers.mockClear()
    for (let a = 0; a < 100; a++) await driver.query('SELECT a FROM t WHERE a = ?', [a])
    expect(timers).toHaveBeenCalledTimes(2)
    timers.mockClear()
    for (let a = 0; a < 400; a += 100) await driver.query('SELECT b FROM t WHERE a = ?', [a])
    expect(timers).toHaveBeenCalledTimes(2)
  })

  it('turns after every statement while the stretches between turns run long', async () => {
    let now = 0
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const driver = await open(new ObjectStorage())
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const select = async (): Promise<void> => {
      const answer = driver.query('SELECT 1')
      now += 400
      await answer
    }
    for (let n = 0; n < 50; n++) await select()
    expect(timers).toHaveBeenCalledTimes(1)
    timers.mockClear()
    for (let n = 0; n < 5; n++) await select()
    expect(timers).toHaveBeenCalledTimes(5)
    timers.mockClear()
    for (let n = 0; n < 200; n++) await driver.query('SELECT 1')
    expect(timers.mock.calls.length).toBeLessThan(20)
  })

  it('names the statement SQLite refused', async () => {
    const driver = await open(new ObjectStorage())
    await expect(async () => {
      await driver.query('SELECT * FROM missing')
    }).rejects.toThrow('SELECT * FROM missing: no such table: missing')
    await driver.query('CREATE TABLE t (a INTEGER PRIMARY KEY)')
    await expect(async () => {
      await driver.batch([
        { sql: 'INSERT INTO t (a) VALUES (?)', params: [1] },
        { sql: 'INSERT INTO t (a) VALUES (?)', params: [1] },
      ])
    }).rejects.toThrow('UNIQUE constraint failed: t.a')
    expect(await driver.query('SELECT count(*) AS n FROM t')).toEqual([{ n: 0 }])
  })

  it('keeps older DurableObjectStorageLike callers compiling and omits sync() without a callable storage.sync', async () => {
    const legacy = new ObjectStorage()
    const driver = await open(legacy)
    try {
      await driver.query('CREATE TABLE t (a INTEGER PRIMARY KEY)')
      await driver.batch([{ sql: 'INSERT INTO t VALUES (1)' }])
      // Legacy storage without sync() fails activation immediately and does not flush.
      expect(driver.sync).toBeUndefined()
      await expect(activateSyncDriver('/work', driver)).rejects.toThrow('sync() confirmation')
      expect(legacy.rowsWritten).toBe(0)
      // Legacy flush() continues to work synchronously.
      expect(driver.flush()).toBeGreaterThan(0)
    } finally {
      await driver.close()
    }

    const nullSync = Object.assign(new ObjectStorage(), { sync: null })
    const nullDriver = await open(nullSync as unknown as ObjectStorage)
    try {
      await nullDriver.query('CREATE TABLE t (a INTEGER PRIMARY KEY)')
      await nullDriver.batch([{ sql: 'INSERT INTO t VALUES (1)' }])
      expect(nullDriver.sync).toBeUndefined()
      await expect(activateSyncDriver('/work', nullDriver)).rejects.toThrow('sync() confirmation')
      expect(nullSync.rowsWritten).toBe(0)
    } finally {
      await nullDriver.close()
    }

    // A callable storage.sync() that returns non-Promise (e.g. undefined) must fail activation.
    const badSync = Object.assign(new ObjectStorage(), {
      sync: () => undefined as unknown as Promise<void>,
    })
    const badDriver = await open(badSync)
    try {
      await expect(activateSyncDriver('/work', badDriver)).rejects.toThrow(
        'storage.sync() must return a Promise',
      )
    } finally {
      await badDriver.close()
    }
  })

  it('orders flush() before outer storage.sync(), gates ACK on pending confirmation, and propagates failures', async () => {
    const base = new ObjectStorage()
    const observedRows: number[] = []
    let failSync = false
    let holdNext = false
    let releasePending: (() => void) | null = null
    const confirmable: ObjectStorage & DurableObjectSyncStorageLike = Object.assign(base, {
      sync(this: ObjectStorage): Promise<void> {
        if (this !== confirmable) {
          return Promise.reject(new Error('storage.sync called without storage receiver'))
        }
        observedRows.push(this.rowsWritten)
        if (holdNext) {
          holdNext = false
          return new Promise<void>((resolve) => {
            releasePending = resolve
          })
        }
        if (failSync) return Promise.reject(new Error('outer confirmation failed'))
        return Promise.resolve()
      },
    })

    const driver = await open(confirmable)
    try {
      await activateSyncDriver('/work', driver)
      observedRows.length = 0

      // Flush writes dirty pages to DO storage before outer storage.sync() runs.
      await lines(driver, ['printf confirmed > /s/f'])
      await driver.sync()
      expect(observedRows).toEqual([1])

      // Pending outer confirmation blocks ACK until storage.sync() resolves.
      await lines(driver, ['printf gated > /s/gate'])
      let acked = 0
      holdNext = true
      const syncPromise = driver.sync().then(() => {
        acked += 1
      })
      await Promise.resolve()
      expect(acked).toBe(0)
      expect(observedRows).toEqual([1, 2])
      ;(releasePending as (() => void) | null)?.()
      await syncPromise
      expect(acked).toBe(1)

      // Calling sync() with 0 dirty pages still calls outer storage.sync().
      observedRows.length = 0
      await driver.sync()
      expect(observedRows).toEqual([2])

      // A rejected outer confirmation stops ACK, and retry confirms cleanly.
      await lines(driver, ['printf second > /s/g'])
      failSync = true
      observedRows.length = 0
      let ackedOnFailure = false
      await expect(
        driver.sync().then(() => {
          ackedOnFailure = true
        }),
      ).rejects.toThrow('outer confirmation failed')
      expect(ackedOnFailure).toBe(false)
      expect(observedRows).toEqual([3])

      // Retry after outer confirmation recovers still invokes storage.sync() even with 0 dirty pages.
      failSync = false
      observedRows.length = 0
      await driver.sync()
      expect(observedRows).toEqual([3])

      // If flush fails (e.g. storage refuses write), storage.sync() must not run.
      await lines(driver, ['head -c 2000000 /dev/zero > /s/big'])
      confirmable.writesLeft = 0
      observedRows.length = 0
      await expect(driver.sync()).rejects.toThrow('the storage refused a write')
      expect(observedRows).toEqual([])
    } finally {
      confirmable.writesLeft = null
      try {
        await driver.close()
      } catch {
        // Expected: PageLog stays broken after a storage write refusal.
      }
    }

    await expect(driver.sync()).rejects.toThrow('the paged database is closed')
    expect(driver.exclusive).toBe(false)

    // Closing while storage.sync() is pending causes activateSyncDriver() to reject.
    let releaseCloseGate: (() => void) | null = null
    const closeRaceStorage: ObjectStorage & DurableObjectSyncStorageLike = Object.assign(
      new ObjectStorage(),
      {
        sync(): Promise<void> {
          return new Promise<void>((resolve) => {
            releaseCloseGate = resolve
          })
        },
      },
    )
    const closingDriver = await open(closeRaceStorage, { namespace: '/close-race' })
    const activating = activateSyncDriver('/close-race', closingDriver)
    await Promise.resolve()
    await closingDriver.close()
    ;(releaseCloseGate as (() => void) | null)?.()
    await expect(activating).rejects.toThrow('exclusive SQLite driver')
  })

  it('snapshots namespace options before awaiting open and rejects lone surrogates before touching storage', async () => {
    const storage = new ObjectStorage()
    await expect(open(storage, { namespace: '\ud800' })).rejects.toThrow('well-formed Unicode')
    expect(
      storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table'").toArray(),
    ).toEqual([])

    let nsReads = 0
    const protoOpts = Object.create({
      get wasm() {
        return wasm
      },
      get namespace() {
        nsReads += 1
        return nsReads === 1 ? '/proto' : undefined
      },
    }) as PagedSqlOptions
    const protoDriver = await DurableObjectPagedSqlDriver.open(storage, protoOpts)
    try {
      expect(nsReads).toBe(1)
      expect(protoDriver.location).toContain('_ns_')
    } finally {
      await protoDriver.close()
    }

    const mutable: { wasm: WebAssembly.Module; namespace: string } = { wasm, namespace: '/a' }
    const opening = DurableObjectPagedSqlDriver.open(storage, mutable)
    // Mutating caller options mid-open must not redirect the opened database to another namespace.
    mutable.namespace = '/b'
    const first = await opening
    const second = await open(storage, { namespace: '/b' })
    try {
      expect(first.location).not.toBe(second.location)
      await lines(first, ['printf a > /s/f'])
      await lines(second, ['printf b > /s/f'])
      first.flush()
      second.flush()
    } finally {
      await first.close()
      await second.close()
    }
    const checkA = await open(storage.restarted(), { namespace: '/a' })
    const checkB = await open(storage.restarted(), { namespace: '/b' })
    try {
      expect(await lines(checkA, ['cat /s/f'])).toBe('a')
      expect(await lines(checkB, ['cat /s/f'])).toBe('b')
    } finally {
      await checkA.close()
      await checkB.close()
    }
  })

  it('isolates multiple per-prefix namespaces on one Durable Object storage', async () => {
    const storage = new ObjectStorage()
    const syncCalls: number[] = []
    const confirmable: ObjectStorage & DurableObjectSyncStorageLike = Object.assign(storage, {
      sync(): Promise<void> {
        syncCalls.push(storage.rowsWritten)
        return Promise.resolve()
      },
    })

    await expect(open(confirmable, { namespace: '' })).rejects.toThrow(
      'namespace must not be empty',
    )
    await expect(open(confirmable, { namespace: 'x'.repeat(257) })).rejects.toThrow(
      'exceeds 256 UTF-8 bytes',
    )

    const rootDb = await open(confirmable)
    const workDb = await open(confirmable, { namespace: '/work' })
    const dataDb = await open(confirmable, { namespace: '/data' })

    try {
      // Every namespace gets a distinct location and passes sync backing uniqueness checks.
      expect(new Set([rootDb.location, workDb.location, dataDb.location]).size).toBe(3)
      validateSyncBackings(
        new Map([
          ['/work', new SqlVFS(workDb)],
          ['/data', new SqlVFS(dataDb)],
        ]),
        new Map([
          ['/work', checkMountSync('lifecycle')],
          ['/data', checkMountSync('lifecycle')],
        ]),
      )

      await expect(open(confirmable)).rejects.toThrow('already open on this storage')
      await expect(open(confirmable, { namespace: '/work' })).rejects.toThrow(
        'already open on this storage',
      )
      // Two storage facades over the same storage.sql share the same open guard.
      await expect(
        DurableObjectPagedSqlDriver.open(
          {
            sql: confirmable.sql,
            transactionSync: <T>(fn: () => T) => confirmable.transactionSync(fn),
          },
          { wasm, namespace: '/work' },
        ),
      ).rejects.toThrow('already open on this storage')

      // A storage whose `sql` getter returns a fresh wrapper on every access still guards `storage`.
      const backing = new ObjectStorage()
      const getterStorage = {
        get sql() {
          return {
            exec: (query: string, ...bindings: unknown[]) => backing.sql.exec(query, ...bindings),
          }
        },
        transactionSync: <T>(fn: () => T) => backing.transactionSync(fn),
      }
      const getterDriver = await DurableObjectPagedSqlDriver.open(getterStorage, {
        wasm,
        namespace: '/getter',
      })
      try {
        await expect(
          DurableObjectPagedSqlDriver.open(getterStorage, { wasm, namespace: '/getter' }),
        ).rejects.toThrow('already open on this storage')
      } finally {
        await getterDriver.close()
      }

      // Writes in each namespace stay isolated and can be flushed/synced independently.
      await lines(rootDb, ['printf default > /s/file'])
      await lines(workDb, ['printf work-data > /s/file'])
      await lines(dataDb, ['printf data-only > /s/file'])

      await workDb.sync()
      await dataDb.sync()
      await rootDb.sync()
      expect(syncCalls.length).toBe(3)

      // Closing one namespace releases only that namespace's open guard.
      const workLocation = workDb.location
      await workDb.close()
      await expect(open(confirmable, { namespace: '/data' })).rejects.toThrow(
        'already open on this storage',
      )
      const reopenedWork = await open(confirmable, { namespace: '/work' })
      try {
        expect(reopenedWork.location).toBe(workLocation)
        expect(await lines(reopenedWork, ['cat /s/file'])).toBe('work-data')
      } finally {
        await reopenedWork.close()
      }
    } finally {
      await rootDb.close()
      await workDb.close()
      await dataDb.close()
    }

    // Reopening after DO restart preserves each namespace independently.
    const restarted = confirmable.restarted()
    const rRoot = await open(restarted)
    const rWork = await open(restarted, { namespace: '/work' })
    const rData = await open(restarted, { namespace: '/data' })
    try {
      expect(await lines(rRoot, ['cat /s/file'])).toBe('default')
      expect(await lines(rWork, ['cat /s/file'])).toBe('work-data')
      expect(await lines(rData, ['cat /s/file'])).toBe('data-only')
    } finally {
      await rRoot.close()
      await rWork.close()
      await rData.close()
    }
  })
})
