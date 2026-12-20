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

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SqlAccessor } from '../../accessor/sql.ts'
import { MemoryBudget, runWithMemory } from '../../io/memory.ts'
import {
  type ArchiveControl,
  type ArchiveEvent,
  type ArchiveRecord,
  decodeArchive,
  encodeArchive,
} from '../../io/sync_archive.ts'
import { materialize } from '../../io/types.ts'
import { YIELD_INTERVAL } from '../../io/yield_budget.ts'
import { FileType, LINK_TARGET_KEY, PathSpec } from '../../types.ts'
import { ManualClock, runWithSystemClock } from '../../utils/clock.ts'
import { sha256Hex } from '../../utils/hash.ts'
import { SqlVFS } from '../../vfs/sql/sql.ts'
import {
  SqlDialect,
  type SqlRow,
  type SqlStatement,
  type SyncSqlDriver,
} from '../../vfs/sql/types.ts'
import { ARCHIVE_ENTRY_LIMIT } from '../../io/sync_archive.ts'
import { FILE, FLUSH_BYTES, READ_BYTES, SQL, TREE_ENTRY_BYTES } from './constants.ts'
import { mkdir } from './fs/mkdir.ts'
import { pwrite } from './fs/pwrite.ts'
import { read } from './fs/read.ts'
import { readdir, readTree } from './fs/readdir.ts'
import { rename } from './fs/rename.ts'
import { rmR } from './fs/rm.ts'
import { setAttrs } from './fs/set_attrs.ts'
import { stat } from './fs/stat.ts'
import {
  type HostPatch,
  type Publication,
  type Replica,
  type SealProof,
  type SealRecord,
  SqlSync,
  SyncFenced,
  SyncIntegrityError,
} from './sync.ts'
import { write } from './fs/write.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const REPLICA: Replica = { machine: 'm-1', sandboxId: 'sbx-1', incarnation: 'a'.repeat(32) }
const dirs: string[] = []
const databases = new Set<DatabaseSync>()

afterEach(() => {
  for (const db of databases) db.close()
  databases.clear()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A file-backed SQLite driver; `hook` sees each batch before it runs and may change the database or fail it. */
interface TestDriver extends SyncSqlDriver {
  readonly db: DatabaseSync
  readonly seen: string[]
  hook: ((statements: readonly SqlStatement[]) => void) | null
}

function fileDriver(file?: string): TestDriver {
  const path = file ?? join(mkdtempSync(join(tmpdir(), 'mirage-sql-sync-')), 'db.sqlite')
  if (file === undefined) dirs.push(join(path, '..'))
  const db = new DatabaseSync(path)
  databases.add(db)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = FULL')
  const driver: TestDriver = {
    db,
    seen: [],
    hook: null,
    location: path,
    dialect: SqlDialect.SQLITE,
    exclusive: true,
    query: (sql, params = []) => {
      driver.seen.push(sql)
      return Promise.resolve(db.prepare(sql).all(...(params as SQLInputValue[])) as SqlRow[])
    },
    batch: (statements) => {
      for (const s of statements) driver.seen.push(s.sql)
      try {
        driver.hook?.(statements)
      } catch (err) {
        return Promise.reject(err instanceof Error ? err : new Error(String(err)))
      }
      db.exec('BEGIN')
      try {
        for (const s of statements) db.prepare(s.sql).run(...((s.params ?? []) as SQLInputValue[]))
      } catch (err) {
        db.exec('ROLLBACK')
        return Promise.reject(err instanceof Error ? err : new Error(String(err)))
      }
      db.exec('COMMIT')
      return Promise.resolve()
    },
    sync: () => {
      db.exec('PRAGMA wal_checkpoint(FULL)')
      return Promise.resolve()
    },
    close: () => {
      db.close()
      databases.delete(db)
      return Promise.resolve()
    },
  }
  return driver
}

async function gathered(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = []
  for await (const chunk of chunks) parts.push(chunk)
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

async function events(bytes: Uint8Array): Promise<ArchiveEvent[]> {
  const out: ArchiveEvent[] = []
  for await (const event of decodeArchive(bytes)) out.push(event)
  return out
}

/** The host patch the replica needs, decoded. */
async function patchOf(
  sync: SqlSync,
): Promise<{ base: number | null; target: number; events: ArchiveEvent[] }> {
  const patch = await sync.hostPatch(REPLICA)
  if (patch === null) throw new Error('no host patch')
  return {
    base: patch.base,
    target: patch.target,
    events: await events(await gathered(patch.archive)),
  }
}

async function file(
  path: string,
  text: string,
  mode = 0o644,
  mtimeNs = 1_000_000_000n,
): Promise<ArchiveRecord> {
  const body = ENC.encode(text)
  return {
    entry: {
      type: 'file',
      path,
      mode,
      mtimeNs,
      size: body.byteLength,
      sha256: await sha256Hex(body),
    },
    body,
  }
}

function directory(path: string, mode = 0o755, mtimeNs = 1_000_000_000n): ArchiveRecord {
  return { entry: { type: 'directory', path, mode, mtimeNs } }
}

function at(path: string): PathSpec {
  return PathSpec.fromStrPath(path)
}

async function opened(
  driver: TestDriver = fileDriver(),
  capacity: number | null = null,
): Promise<SqlSync> {
  const accessor = new SqlAccessor(driver)
  const sync = new SqlSync(accessor, driver, capacity)
  await sync.activate('root-1', 'command', '{"exclude":[],"include":[]}')
  return sync
}

/** A synced database whose replica was hydrated at the head. */
async function hydrated(
  driver: TestDriver = fileDriver(),
  capacity: number | null = null,
): Promise<SqlSync> {
  const sync = await opened(driver, capacity)
  const hydrate = await sync.hydrateArchive(REPLICA)
  await gathered(hydrate.archive)
  await sync.hydrated(REPLICA, hydrate.target)
  return sync
}

/** Arm run `run` and seal `records` as its capture, as the guest would. */
async function sealed(
  sync: SqlSync,
  run: string,
  records: readonly ArchiveRecord[],
  proof: SealProof = 'empty',
  image = false,
  patch: HostPatch | null = null,
): Promise<{ seal: SealRecord; bytes: Uint8Array }> {
  const state = await sync.arm(REPLICA, run, patch)
  const control: ArchiveControl = {
    type: 'control',
    purpose: image ? 'image' : 'capture',
    root: state.rootId,
    incarnation: REPLICA.incarnation,
    epoch: state.epoch,
    attempt: run,
    base: state.headRev,
    target: null,
  }
  const bytes = await gathered(encodeArchive(control, records))
  return {
    seal: {
      attempt: run,
      epoch: state.epoch,
      base: state.headRev,
      sha256: await sha256Hex(bytes),
      exit: 0,
      proof,
      image,
    },
    bytes,
  }
}

async function listing(sync: SqlSync): Promise<string[]> {
  return [...((await readTree(sync.accessor, at('/')))?.keys() ?? [])].sort()
}

function inodeCount(driver: TestDriver): number {
  return Number((driver.db.prepare('SELECT COUNT(*) AS n FROM fs_inode').get() as SqlRow).n)
}

function failStageCleanup(statements: readonly SqlStatement[]): void {
  if (statements.some((s) => s.sql.startsWith('DELETE FROM fs_data'))) {
    throw new Error('database unavailable during cleanup')
  }
}

function receiptOf(publication: Publication): { revision: number; outcome: string } {
  if (publication.outcome === 'refused') throw new Error(`refused: ${publication.code}`)
  return publication.receipt
}

describe('SqlSync', () => {
  it('activates once per root and refuses a database another root owns', async () => {
    const driver = fileDriver()
    const sync = await opened(driver)
    const again = await sync.activate('root-1', 'command', '{"exclude":[],"include":[]}')
    expect([again.phase, again.headRev, again.epoch]).toEqual(['clean', 0, 0])
    await expect(sync.activate('root-2', 'command', '{}')).rejects.toThrow('belongs to root root-1')
    expect(sync.accessor.synced()).toBe(true)
  })

  it.each(['', 'bad/root', 'root\n', 'é', 'a'.repeat(65)])(
    'refuses activation with an unrepresentable root identifier (%s)',
    async (root) => {
      const driver = fileDriver()
      const accessor = new SqlAccessor(driver)
      const sync = new SqlSync(accessor, driver)
      await expect(sync.activate(root, 'command', '{}')).rejects.toThrow('root identifier')
      expect(accessor.synced()).toBe(false)

      const valid = 'r-_'.padEnd(64, '0')
      expect((await sync.activate(valid, 'command', '{}')).rootId).toBe(valid)
    },
  )

  it('refuses activation for an existing tree with an unrepresentable mtime', async () => {
    const driver = fileDriver()
    const accessor = new SqlAccessor(driver)
    const path = at('/old')
    await write(accessor, path, ENC.encode('old'))
    await setAttrs(accessor, path, { mtime: '1960-01-01T00:00:00Z' })
    const sync = new SqlSync(accessor, driver)
    await expect(sync.activate('root-1', 'command', '{"exclude":[],"include":[]}')).rejects.toThrow(
      'mtime',
    )
    expect(accessor.synced()).toBe(false)
    expect(DEC.decode(await read(accessor, path))).toBe('old')
  })

  it('refuses activation for a tree that names one inode twice', async () => {
    const driver = fileDriver()
    const accessor = new SqlAccessor(driver)
    await write(accessor, at('/a'), ENC.encode('x'))
    driver.db.exec(
      "INSERT INTO fs_dentry (name, parent_ino, ino) SELECT 'b', parent_ino, ino FROM fs_dentry WHERE name = 'a'",
    )
    const sync = new SqlSync(accessor, driver)

    await expect(sync.activate('root-1', 'command', '{}')).rejects.toThrow('names an inode twice')
    expect(accessor.synced()).toBe(false)
  })

  it("refuses a sync driver other than the accessor's own", () => {
    const accessor = new SqlAccessor(fileDriver())
    expect(() => new SqlSync(accessor, fileDriver())).toThrow(SyncIntegrityError)
  })

  it('leaves a database its driver cannot own without sync tables', async () => {
    const owned = fileDriver()
    const driver: TestDriver = {
      ...owned,
      sync: () => Promise.reject(new Error('requires exclusive owner mode')),
    }
    const accessor = new SqlAccessor(driver)
    const sync = new SqlSync(accessor, driver)

    await expect(sync.activate('root-1', 'command', '{}')).rejects.toThrow('exclusive owner')
    expect(accessor.synced()).toBe(false)
    expect(
      owned.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'sync_%'").get(),
    ).toEqual({ n: 0 })
  })

  it('refuses a driver that confirms durability but does not own its database', async () => {
    const owned = fileDriver()
    const driver: TestDriver = { ...owned, exclusive: false }
    const accessor = new SqlAccessor(driver)
    const sync = new SqlSync(accessor, driver)

    await expect(sync.activate('root-1', 'command', '{}')).rejects.toThrow(
      'does not own its database',
    )
    expect(accessor.synced()).toBe(false)
    expect(
      owned.db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'sync_%'").get(),
    ).toEqual({ n: 0 })
  })

  it.each(['', '.', '..', 'a/b', 'a\0b', 'é'.repeat(128)])(
    'refuses activation for invalid dentry name %j',
    async (name) => {
      const driver = fileDriver()
      const accessor = new SqlAccessor(driver)
      await write(accessor, at('/entry'), ENC.encode('x'))
      driver.db.prepare("UPDATE fs_dentry SET name = ? WHERE name = 'entry'").run(name)
      const sync = new SqlSync(accessor, driver, null)

      await expect(sync.activate('root-1', 'command', '{}')).rejects.toThrow('archive path')
      expect(accessor.synced()).toBe(false)
    },
  )

  it.each([
    ['UTF-8', 'x'],
    ['UTF-8', 'é'],
    ['UTF-16le', 'x'],
    ['UTF-16le', 'é'],
  ])('checks the UTF-8 path limit on %s with final character %s', async (encoding, last) => {
    const driver = fileDriver()
    if (encoding === 'UTF-16le') driver.db.exec("PRAGMA encoding = 'UTF-16le'")
    const accessor = new SqlAccessor(driver)
    const parent = Array<string>(16).fill('é'.repeat(127)).join('/')
    const rel = `${parent}/${'é'.repeat(7)}x${last}`
    await mkdir(accessor, at(`/${parent}`), true)
    await write(accessor, at(`/${rel}`), ENC.encode('x'))
    expect(driver.db.prepare('PRAGMA encoding').get()).toEqual({ encoding })
    const sync = new SqlSync(accessor, driver, null)

    if (last === 'é') {
      await expect(sync.activate('root-1', 'command', '{}')).rejects.toThrow('archive path')
      expect(accessor.synced()).toBe(false)
    } else {
      await sync.activate('root-1', 'command', '{}')
      const hydrate = await sync.hydrateArchive(REPLICA)
      const decoded = await events(await gathered(hydrate.archive))
      expect(decoded.filter((e) => e.type === 'file').map((e) => e.path)).toEqual([rel])
    }
  })

  it('refuses host ops that leave a path the archive cannot carry', async () => {
    const driver = fileDriver()
    const accessor = new SqlAccessor(driver)
    const below = [...Array<string>(7).fill('é'.repeat(127)), `${'é'.repeat(107)}x`].join('/')
    await mkdir(accessor, at(`/d/${below.slice(0, below.lastIndexOf('/'))}`), true)
    await write(accessor, at(`/d/${below}`), ENC.encode('x'))
    const sync = new SqlSync(accessor, driver, null)
    await sync.activate('root-1', 'command', '{}')
    const deep = Array<string>(16).fill('é'.repeat(127)).join('/')
    const fits = `${deep}/${'é'.repeat(8)}`
    const name = `${'é'.repeat(127)}x`
    const parent = Array<string>(8).fill('é'.repeat(127)).join('/')

    await mkdir(accessor, at(`/${deep}`), true)
    await mkdir(accessor, at(`/${parent}`), true)
    await write(accessor, at(`/${fits}`), ENC.encode('x'))
    await write(accessor, at(`/${name}`), ENC.encode('x'))
    const refused = [
      () => write(accessor, at(`/${fits}x`), ENC.encode('x')),
      () => mkdir(accessor, at(`/${fits}x`)),
      () => mkdir(accessor, at(`/a/${fits}`), true),
      () => write(accessor, at('/d/a\0b'), ENC.encode('x')),
      () => write(accessor, at(`/${'é'.repeat(128)}`), ENC.encode('x')),
      () => rename(accessor, at(`/${name}`), at(`/${'é'.repeat(128)}`)),
      () => rename(accessor, at('/d'), at(`/${parent}/${'é'.repeat(28)}`)),
    ]
    for (const op of refused) {
      await expect(op()).rejects.toMatchObject({ code: 'EINVAL' })
    }
    await rename(accessor, at('/d'), at(`/${parent}/${'é'.repeat(27)}x`))
    await rename(accessor, at(`/${parent}/${'é'.repeat(27)}x`), at('/e'))

    const hydrate = await sync.hydrateArchive(REPLICA)
    const decoded = await events(await gathered(hydrate.archive))
    expect(
      decoded
        .filter((e) => e.type === 'file')
        .map((e) => e.path)
        .sort(),
    ).toEqual([`e/${below}`, fits, name].sort())
    expect(await accessor.query("SELECT 1 FROM fs_dentry WHERE name = 'a'")).toEqual([])
  })

  it('publishes a delta and moves the lease to clean after an empty group', async () => {
    const sync = await hydrated()
    const { seal, bytes } = await sealed(sync, 'r1', [
      directory('src'),
      await file('src/a.txt', 'alpha'),
    ])
    const receipt = receiptOf(await sync.publish(seal, bytes))
    expect(receipt).toMatchObject({ revision: 1, outcome: 'published' })
    const state = await sync.state()
    expect([state.phase, state.headRev, state.attempt, state.baseRev]).toEqual([
      'clean',
      1,
      null,
      null,
    ])
    expect(await listing(sync)).toEqual(['src', 'src/a.txt'])
    expect(DEC.decode(await read(sync.accessor, at('/src/a.txt')))).toBe('alpha')
  })

  it('moves the lease to dirty in the next epoch after a frozen group', async () => {
    const sync = await hydrated()
    const { seal, bytes } = await sealed(sync, 'r1', [await file('a', 'x')], 'frozen')
    receiptOf(await sync.publish(seal, bytes))
    const state = await sync.state()
    expect([state.phase, state.epoch, state.baseRev, state.attempt]).toEqual(['dirty', 2, 1, null])
    const next = await sealed(sync, 'r2', [await file('b', 'y')])
    expect(next.seal.epoch).toBe(2)
    receiptOf(await sync.publish(next.seal, next.bytes))
    expect((await sync.state()).phase).toBe('clean')
  })

  it('records a no-op receipt without taking a revision', async () => {
    const sync = await hydrated()
    const { seal, bytes } = await sealed(sync, 'r1', [])
    expect(receiptOf(await sync.publish(seal, bytes))).toMatchObject({
      revision: 0,
      outcome: 'noop',
    })
    const state = await sync.state()
    expect([state.headRev, state.phase, state.lastReceipt?.attempt]).toEqual([0, 'clean', 'r1'])
  })

  it('returns the confirmed receipt when a publication is replayed', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver, 1)
    const first = await sealed(sync, 'r1', [await file('a', 'x')])
    expect(receiptOf(await sync.publish(first.seal, first.bytes)).revision).toBe(1)
    const { seal, bytes } = await sealed(sync, 'r2', [await file('a', 'y')])
    const confirm = driver.sync.bind(driver)
    let confirmations = 0
    driver.sync = async () => {
      confirmations += 1
      if (confirmations <= 2) throw new Error('confirmation rejected')
      await confirm()
    }
    for (let retry = 0; retry < 2; retry += 1) {
      await expect(sync.publish(seal, bytes)).rejects.toThrow('confirmation rejected')
    }
    const replayed = await sync.publish(seal, bytes)
    expect(receiptOf(replayed).revision).toBe(2)
    expect(await sync.publish(seal, bytes)).toEqual(replayed)
    expect(confirmations).toBe(4)
    expect((await sync.state()).headRev).toBe(2)
    const mount = new SqlVFS(driver, { capacity: 1 })
    expect(await mount.capacity()).toMatchObject({ used: 1 })
    expect(DEC.decode(await materialize(await mount.read(at('/a'))))).toBe('y')
    await expect(sync.publish({ ...seal, sha256: '0'.repeat(64) }, bytes)).rejects.toThrow(
      'another archive',
    )
  })

  it('preserves a bad capture digest when stage cleanup fails', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const before = inodeCount(driver)
    const { seal, bytes } = await sealed(sync, 'r1', [await file('a', 'x')])

    driver.hook = (statements) => {
      if (statements.some((s) => s.sql.startsWith('DELETE FROM fs_data')))
        throw new Error('database unavailable during cleanup')
    }
    await expect(sync.publish({ ...seal, sha256: '0'.repeat(64) }, bytes)).rejects.toBeInstanceOf(
      SyncIntegrityError,
    )
    expect(await listing(sync)).toEqual([])
    expect((await sync.state()).attempt).toBe('r1')

    driver.hook = null
    await sync.activate('root-1', 'command', '{"exclude":[],"include":[]}')
    expect(inodeCount(driver)).toBe(before)
  })

  it('closes the capture source when the archive control is fenced', async () => {
    const sync = await hydrated()
    const state = await sync.arm(REPLICA, 'r1', null)
    const control: ArchiveControl = {
      type: 'control',
      purpose: 'capture',
      root: 'another-root',
      incarnation: REPLICA.incarnation,
      epoch: state.epoch,
      attempt: 'r1',
      base: state.headRev,
      target: null,
    }
    const bytes = await gathered(encodeArchive(control, []))
    const seal: SealRecord = {
      attempt: 'r1',
      epoch: state.epoch,
      base: state.headRev,
      sha256: await sha256Hex(bytes),
      exit: 0,
      proof: 'empty',
      image: false,
    }
    let closed = false

    async function* stream(): AsyncGenerator<Uint8Array, void> {
      try {
        yield await Promise.resolve(bytes)
        throw new Error('publication pulled past the fenced control')
      } finally {
        closed = true
      }
    }

    const source = stream()
    try {
      await expect(sync.publish(seal, source)).rejects.toBeInstanceOf(SyncFenced)
      expect(closed).toBe(true)
    } finally {
      await source.return(undefined)
    }
  })

  it('fences a batch whose lease moved after it was read, changing nothing', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const before = inodeCount(driver)
    const { seal, bytes } = await sealed(sync, 'r1', [await file('a', 'x')])
    driver.hook = (statements) => {
      if (statements.some((s) => s.sql.includes('last_receipt = ?'))) {
        driver.hook = null
        driver.db.exec('UPDATE sync_state SET epoch = epoch + 1')
      }
    }
    await expect(sync.publish(seal, bytes)).rejects.toBeInstanceOf(SyncFenced)
    expect(await listing(sync)).toEqual([])
    expect((await sync.state()).headRev).toBe(0)
    expect(inodeCount(driver)).toBe(before)
  })

  it('fences a batch whose state row is gone, changing nothing', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const before = inodeCount(driver)
    const { seal, bytes } = await sealed(sync, 'r1', [await file('a', 'x')])
    driver.hook = (statements) => {
      if (statements.some((s) => s.sql.includes('last_receipt = ?'))) {
        driver.hook = null
        driver.db.exec('DELETE FROM sync_state')
      }
    }
    await expect(sync.publish(seal, bytes)).rejects.toBeInstanceOf(SyncFenced)
    expect(await listing(sync)).toEqual([])
    expect(driver.db.prepare('SELECT COUNT(*) AS n FROM sync_token').get()).toEqual({ n: 0 })
    expect(inodeCount(driver)).toBe(before)
  })

  it('reports a batch that committed before it failed by its receipt, not as a fence', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const before = inodeCount(driver)
    const { seal, bytes } = await sealed(sync, 'r1', [await file('a', 'x')])
    driver.hook = (statements) => {
      if (statements.some((s) => s.sql.includes('last_receipt = ?'))) {
        driver.hook = null
        void driver.batch(statements)
        throw new Error('the batch response was lost')
      }
    }
    const publication = await sync.publish(seal, bytes)
    expect(publication).toMatchObject({
      outcome: 'published',
      receipt: { attempt: 'r1', revision: 1 },
    })
    expect(await listing(sync)).toEqual(['a'])
    expect(await sync.state()).toMatchObject({ phase: 'clean', headRev: 1, attempt: null })
    expect(inodeCount(driver)).toBe(before + 1)
    expect(await sync.publish(seal, bytes)).toEqual(publication)
  })

  it('throws a committed batch whose confirmation fails, and confirms it on replay', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const before = inodeCount(driver)
    const { seal, bytes } = await sealed(sync, 'r1', [await file('a', 'x')])
    const durable = driver.sync.bind(driver)
    driver.hook = (statements) => {
      if (statements.some((s) => s.sql.includes('last_receipt = ?'))) {
        driver.hook = null
        void driver.batch(statements)
        driver.sync = () => {
          driver.sync = durable
          return Promise.reject(new Error('the confirmation failed'))
        }
        throw new Error('the batch response was lost')
      }
    }
    await expect(sync.publish(seal, bytes)).rejects.toThrow('the confirmation failed')
    expect(await sync.publish(seal, bytes)).toMatchObject({
      outcome: 'published',
      receipt: { attempt: 'r1', revision: 1 },
    })
    expect(await listing(sync)).toEqual(['a'])
    expect(inodeCount(driver)).toBe(before + 1)
  })

  it('publishes the seal as it was on entry, whatever its caller changes later', async () => {
    const sync = await hydrated()
    const kept = await sealed(sync, 'r1', [directory('keep')])
    receiptOf(await sync.publish(kept.seal, kept.bytes))
    const { seal, bytes } = await sealed(sync, 'r2', [])
    const recorded: { -readonly [K in keyof SealRecord]: SealRecord[K] } = { ...seal }

    async function* stream(): AsyncGenerator<Uint8Array, void> {
      yield await Promise.resolve(bytes)
      recorded.image = true
      recorded.sha256 = '0'.repeat(64)
    }

    const publication = await sync.publish(recorded, stream())
    expect(publication).toMatchObject({
      outcome: 'noop',
      receipt: { attempt: 'r2', image: false, sha256: seal.sha256 },
    })
    expect(await listing(sync)).toEqual(['keep'])
  })

  it.each(
    [false, true].flatMap((image) => [
      { image, reason: 'path', record: () => file('n'.repeat(256), 'x') },
      { image, reason: 'path', record: () => file(`${'é'.repeat(127)}xy`, 'x') },
      {
        image,
        reason: 'field',
        record: (): Promise<ArchiveRecord> =>
          Promise.resolve({ entry: { type: 'symlink', path: 'link', target: '' } }),
      },
      {
        image,
        reason: 'field',
        record: (): Promise<ArchiveRecord> =>
          Promise.resolve({ entry: { type: 'symlink', path: 'link', target: 't'.repeat(4096) } }),
      },
    ]),
  )(
    'refuses a capture (image $image) with an entry no replica holds ($reason), releasing its run',
    async ({ image, reason, record }) => {
      const driver = fileDriver()
      const sync = await hydrated(driver)
      const kept = await sealed(sync, 'r1', [directory('keep')])
      const receipt = receiptOf(await sync.publish(kept.seal, kept.bytes))
      const before = inodeCount(driver)
      const entries = image ? [directory('keep'), await record()] : [await record()]
      const { seal, bytes } = await sealed(sync, 'r2', entries, 'empty', image)

      expect(await sync.publish(seal, bytes)).toEqual({ outcome: 'refused', code: reason })
      const state = await sync.state()
      expect([state.attempt, state.lastReceipt, state.discard]).toEqual([
        null,
        receipt,
        { attempt: 'r2', sha256: seal.sha256, code: reason },
      ])
      expect(await listing(sync)).toEqual(['keep'])
      expect(inodeCount(driver)).toBe(before)
      expect(await sync.publish(seal, bytes)).toEqual({ outcome: 'refused', code: reason })
      expect((await sync.arm(REPLICA, 'r3', null)).attempt).toBe('r3')
    },
  )

  it('keeps the run armed when a bad transfer names an entry no replica holds', async () => {
    const sync = await hydrated()
    const { seal, bytes } = await sealed(sync, 'r1', [await file('ok', 'x')])
    const state = await sync.state()
    const control: ArchiveControl = {
      type: 'control',
      purpose: 'capture',
      root: state.rootId,
      incarnation: REPLICA.incarnation,
      epoch: seal.epoch,
      attempt: 'r1',
      base: seal.base,
      target: null,
    }
    const corrupt = await gathered(encodeArchive(control, [await file('n'.repeat(256), 'x')]))

    await expect(sync.publish(seal, corrupt)).rejects.toThrow(SyncIntegrityError)
    const armed = await sync.state()
    expect([armed.attempt, armed.discard]).toEqual(['r1', null])
    receiptOf(await sync.publish(seal, bytes))
    expect(await listing(sync)).toEqual(['ok'])
  })

  it('accepts a 255-byte name and a 4095-byte link target', async () => {
    const sync = await hydrated()
    const name = `${'é'.repeat(127)}x`
    const { seal, bytes } = await sealed(sync, 'r1', [
      { entry: { type: 'symlink', path: 'link', target: 't'.repeat(4095) } },
      await file(name, 'x'),
    ])
    receiptOf(await sync.publish(seal, bytes))
    expect(await listing(sync)).toEqual(['link', name].sort())
  })

  it('rejects an unparented capture without charging its files', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const mount = new SqlVFS(driver, { capacity: 1 })
    const before = await mount.capacity()
    const { seal, bytes } = await sealed(sync, 'r1', [await file('missing/a', 'x')])

    for (let retry = 0; retry < 2; retry += 1) {
      await expect(sync.publish(seal, bytes)).rejects.toBeInstanceOf(SyncIntegrityError)
      expect(await mount.capacity()).toEqual(before)
    }
    expect(await sync.state()).toMatchObject({ headRev: 0, attempt: 'r1' })
    expect(await listing(sync)).toEqual([])
  })

  it('recovers a crash between stage and splice by reclaiming the stage and publishing again', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const before = inodeCount(driver)
    const { seal, bytes } = await sealed(sync, 'r1', [await file('a', 'x'), await file('b', 'y')])
    driver.hook = (statements) => {
      if (statements.some((s) => s.sql.includes('last_receipt = ?')))
        throw new Error('process killed')
      if (statements.some((s) => s.sql.startsWith('DELETE FROM fs_data')))
        throw new Error('database unavailable during cleanup')
    }
    await expect(sync.publish(seal, bytes)).rejects.toThrow('process killed')
    expect(inodeCount(driver)).toBe(before + 2)
    driver.hook = null
    const reopened = new SqlSync(new SqlAccessor(driver), driver)
    const state = await reopened.activate('root-1', 'command', '{"exclude":[],"include":[]}')
    expect(inodeCount(driver)).toBe(before)
    expect([state.phase, state.attempt]).toEqual(['dirty', 'r1'])
    expect(receiptOf(await reopened.publish(seal, bytes)).revision).toBe(1)
    expect(await listing(reopened)).toEqual(['a', 'b'])
  })

  it('replaces the whole tree with a full image and reclaims what it unnamed', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const first = await sealed(sync, 'r1', [
      await file('keep', '2'),
      directory('old'),
      await file('old/x', '1'),
    ])
    receiptOf(await sync.publish(first.seal, first.bytes))
    const image = await sealed(
      sync,
      'r2',
      [await file('keep', 'new'), directory('new'), await file('new/y', '3')],
      'empty',
      true,
    )
    expect(receiptOf(await sync.publish(image.seal, image.bytes))).toMatchObject({
      revision: 2,
      outcome: 'published',
    })
    expect(await listing(sync)).toEqual(['keep', 'new', 'new/y'])
    expect(DEC.decode(await read(sync.accessor, at('/keep')))).toBe('new')
    expect(inodeCount(driver)).toBe(4)
  })

  it('keeps a registered atomic write stage when the database is activated again', async () => {
    // An inode a crash left unnamed goes; one an atomic write registered as
    // its stage stays, for that write or the sweep of a later one.
    const driver = fileDriver()
    await hydrated(driver)
    const made = driver.db.prepare(
      'INSERT INTO fs_inode (mode, size, mtime, mtime_nsec) VALUES (?, 0, 0, 0) RETURNING ino',
    )
    const staged = Number((made.get(FILE) as SqlRow).ino)
    const left = Number((made.get(FILE) as SqlRow).ino)
    driver.db
      .prepare('INSERT INTO fs_config (key, value) VALUES (?, ?)')
      .run(`stage:${String(staged)}`, '0 token')
    await opened(driver)
    const inos = (driver.db.prepare('SELECT ino FROM fs_inode').all() as SqlRow[]).map((row) =>
      Number(row.ino),
    )
    expect(inos).toContain(staged)
    expect(inos).not.toContain(left)
  })

  it('reclaims removed and replaced subtrees in a delta', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const first = await sealed(sync, 'r1', [
      directory('a'),
      directory('a/n'),
      await file('a/n/leaf', 'old'),
      await file('a-keep', 'k'),
      directory('b'),
      directory('b/n'),
      await file('b/n/leaf', 'old'),
    ])
    receiptOf(await sync.publish(first.seal, first.bytes))
    const { seal, bytes } = await sealed(sync, 'r2', [
      { entry: { type: 'remove', path: 'a' } },
      await file('b', 'y'),
    ])
    receiptOf(await sync.publish(seal, bytes))

    expect(await listing(sync)).toEqual(['a-keep', 'b'])
    expect(DEC.decode(await read(sync.accessor, at('/b')))).toBe('y')
    expect(inodeCount(driver)).toBe(3)
    expect(driver.db.prepare('SELECT path FROM sync_token ORDER BY path').all()).toEqual([
      { path: 'a-keep' },
      { path: 'b' },
    ])
    expect((await sync.state()).totals).toMatchObject({ entries: 2, bytes: 2 })
  })

  it.each([false, true])(
    'releases a quota-refused run with cleanup failure %s',
    async (cleanupFails) => {
      const driver = fileDriver()
      const sync = await hydrated(driver, 8)
      const before = inodeCount(driver)
      const { seal, bytes } = await sealed(sync, 'r1', [await file('big', '0123456789')])
      if (cleanupFails) driver.hook = failStageCleanup
      expect(await sync.publish(seal, bytes)).toEqual({ outcome: 'refused', code: 'quota' })
      const state = await sync.state()
      expect([state.phase, state.attempt, state.unpublished, state.discard]).toEqual([
        'dirty',
        null,
        1,
        { attempt: 'r1', sha256: seal.sha256, code: 'quota' },
      ])
      expect(await listing(sync)).toEqual([])
      if (cleanupFails) {
        expect(inodeCount(driver)).toBe(before + 1)
        driver.hook = null
        const reopened = await sync.activate('root-1', 'command', state.scratch)
        expect(reopened.discard).toEqual(state.discard)
      }
      expect(inodeCount(driver)).toBe(before)
      expect(await sync.publish(seal, bytes)).toEqual({ outcome: 'refused', code: 'quota' })
    },
  )

  it('returns the refusal when a refused seal is replayed after its confirmation failed', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver, 8)
    const before = inodeCount(driver)
    const { seal, bytes } = await sealed(sync, 'r1', [await file('big', '0123456789')])
    const confirm = driver.sync.bind(driver)
    driver.sync = () => Promise.reject(new Error('confirmation failed after commit'))
    try {
      await expect(sync.publish(seal, bytes)).rejects.toThrow('confirmation failed after commit')
    } finally {
      driver.sync = confirm
    }

    expect(await sync.publish(seal, bytes)).toEqual({ outcome: 'refused', code: 'quota' })
    await expect(sync.publish({ ...seal, sha256: '0'.repeat(64) }, bytes)).rejects.toBeInstanceOf(
      SyncIntegrityError,
    )
    expect(await listing(sync)).toEqual([])
    expect(inodeCount(driver)).toBe(before)
  })

  it('refuses a mount root the sync archive cannot carry before making it', async () => {
    const driver = fileDriver()
    await hydrated(driver)
    const mount = new SqlVFS(driver, { root: `/${'n'.repeat(256)}` })

    await expect(mount.write(at('/f'), ENC.encode('x'))).rejects.toMatchObject({ code: 'EINVAL' })
    expect(driver.db.prepare('SELECT COUNT(*) AS n FROM fs_dentry').get()).toEqual({ n: 0 })
  })

  it.each([false, true])(
    'updates quota after publication with confirmation failure %s',
    async (confirmationFails) => {
      const driver = fileDriver()
      const sync = await hydrated(driver, 8)
      const mount = new SqlVFS(driver, { capacity: 8 })
      expect((await mount.capacity()).used).toBe(0)

      const { seal, bytes } = await sealed(sync, 'r1', [await file('full', '12345678')])
      const batch = sync.accessor.batch.bind(sync.accessor)
      const counts: (number | null | undefined)[] = []
      sync.accessor.batch = async (statements) => {
        if (statements.some((s) => s.sql.startsWith('INSERT INTO fs_dentry'))) {
          counts.push((await mount.capacity()).used)
        }
        await batch(statements)
      }
      if (confirmationFails) {
        const confirm = driver.sync.bind(driver)
        driver.sync = () => Promise.reject(new Error('confirmation failed after commit'))
        try {
          await expect(sync.publish(seal, bytes)).rejects.toThrow(
            'confirmation failed after commit',
          )
        } finally {
          driver.sync = confirm
        }
        expect((await sync.state()).headRev).toBe(1)
      } else {
        expect((await sync.publish(seal, bytes)).outcome).toBe('published')
      }
      expect(counts).toEqual([0])

      await sync.markHostWrite()
      await expect(mount.write(at('/extra'), ENC.encode('x'))).rejects.toMatchObject({
        code: 'EDQUOT',
      })
      expect(await listing(sync)).toEqual(['full'])
    },
  )

  it('counts only named files toward quota after a capture retry', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver, 2)
    const mount = new SqlVFS(driver, { capacity: 2 })
    expect((await mount.capacity()).used).toBe(0)
    const { seal, bytes } = await sealed(sync, 'r1', [await file('a', 'x')])

    driver.hook = failStageCleanup
    await expect(sync.publish({ ...seal, sha256: '0'.repeat(64) }, bytes)).rejects.toBeInstanceOf(
      SyncIntegrityError,
    )
    driver.hook = null
    expect((await sync.publish(seal, bytes)).outcome).toBe('published')
    await sync.markHostWrite()

    await mount.write(at('/b'), ENC.encode('y'))

    expect(await listing(sync)).toEqual(['a', 'b'])
    expect((await mount.capacity()).used).toBe(2)
  })

  it('refuses a tree whose hydrate headers would pass the archive limit', async () => {
    const sync = await hydrated()
    const deep = Array.from({ length: 15 }, (_, i) => String(i).padEnd(250, 'd'))
    const dirs = deep.map((_, i) => directory(deep.slice(0, i + 1).join('/')))
    const files = async (from: number): Promise<ArchiveRecord[]> =>
      Promise.all(
        Array.from({ length: 1100 }, (_, i) =>
          file(`${deep.join('/')}/f${String(from + i).padStart(5, '0')}`, ''),
        ),
      )
    const first = await sealed(sync, 'r1', [...dirs, ...(await files(0))])
    receiptOf(await sync.publish(first.seal, first.bytes))
    const second = await sealed(sync, 'r2', await files(1100))
    expect(await sync.publish(second.seal, second.bytes)).toEqual({
      outcome: 'refused',
      code: 'limit',
    })
    expect((await listing(sync)).length).toBe(15 + 1100)
  })

  it('accepts a hydrate just under the archive header limit', async () => {
    const sync = await hydrated()
    const target = 'x'.repeat(2751)
    for (const start of [0, 1500]) {
      const records = Array.from({ length: 1500 }, (_, i): ArchiveRecord => ({
        entry: { type: 'symlink', path: `s${String(start + i).padStart(4, '0')}`, target },
      }))
      const capture = await sealed(sync, `r${String(start)}`, records)
      expect((await sync.publish(capture.seal, capture.bytes)).outcome).toBe('published')
    }

    const hydrate = await sync.hydrateArchive(REPLICA)
    const decoded = await events(await gathered(hydrate.archive))
    expect(decoded.filter((event) => event.type === 'symlink')).toHaveLength(3000)
  })

  it('refuses a tree past the entry limit once host writes made it so', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    await sync.markHostWrite()
    driver.db.exec('BEGIN')
    const inode = driver.db.prepare('INSERT INTO fs_inode (mode, size, mtime) VALUES (32768, 0, 0)')
    const entry = driver.db.prepare(
      'INSERT INTO fs_dentry (name, parent_ino, ino) VALUES (?, 1, last_insert_rowid())',
    )
    for (let i = 0; i < ARCHIVE_ENTRY_LIMIT; i += 1) {
      inode.run()
      entry.run(`f${String(i)}`)
    }
    driver.db.exec('COMMIT')
    const patch = { base: 0, target: 1, sha256: '1'.repeat(64) }
    const { seal, bytes } = await sealed(
      sync,
      'r1',
      [await file('one-more', 'x')],
      'empty',
      false,
      patch,
    )
    expect(await sync.publish(seal, bytes)).toEqual({ outcome: 'refused', code: 'limit' })
  })

  it('undoes an arm to the phase it replaced, keeping the generation it took', async () => {
    const sync = await hydrated()
    const before = await sync.state()
    const armed = await sync.arm(REPLICA, 'r1', null)
    expect([armed.phase, armed.epoch, armed.attempt, armed.generation]).toEqual([
      'dirty',
      1,
      'r1',
      before.generation + 1,
    ])
    const undone = await sync.undoArm('r1')
    expect([undone.phase, undone.epoch, undone.attempt, undone.baseRev]).toEqual([
      'clean',
      0,
      null,
      null,
    ])
    expect(undone.generation).toBe(before.generation + 1)
    expect(await sync.nextGeneration()).toBe(before.generation + 2)
  })

  it('refuses to arm a replica the lease does not name, or with host changes unsent', async () => {
    const sync = await hydrated()
    await expect(
      sync.arm({ ...REPLICA, incarnation: 'b'.repeat(32) }, 'r1', null),
    ).rejects.toBeInstanceOf(SyncFenced)
    await sync.markHostWrite()
    await expect(sync.arm(REPLICA, 'r1', null)).rejects.toThrow('needs a patch')
  })

  it('sends host changes as a patch from the token baseline, moving the baseline when the run releases', async () => {
    const sync = await hydrated()
    const first = await sealed(sync, 'r1', [
      directory('gone'),
      await file('gone/x', '1'),
      await file('kept', 'k'),
    ])
    receiptOf(await sync.publish(first.seal, first.bytes))
    await sync.markHostWrite()
    await mkdir(sync.accessor, at('/new'))
    await write(sync.accessor, at('/new/n.txt'), ENC.encode('host'))
    await rmR(sync.accessor, at('/gone'))
    const patch = await patchOf(sync)
    expect([patch.base, patch.target]).toEqual([1, 2])
    const decoded = patch.events
    expect(decoded[0]).toMatchObject({ type: 'control', purpose: 'apply', base: 1, target: 2 })
    expect(
      decoded
        .filter((e) => e.type !== 'control' && e.type !== 'end')
        .map((e) => ('path' in e ? `${e.type}:${e.path}` : e.type)),
    ).toEqual(['remove:gone', 'directory:new', 'file:new/n.txt', 'body'])
    await sync.arm(REPLICA, 'r2', { base: 1, target: 2, sha256: '1'.repeat(64) })
    await sync.releaseRun('r2', null)
    const state = await sync.state()
    expect([state.tokenRev, state.hostDirty, state.phase, state.unpublished]).toEqual([
      2,
      false,
      'dirty',
      1,
    ])
    expect(await sync.hostPatch(REPLICA)).toBeNull()
  })

  it('replaces a directory with a file in a host patch', async () => {
    const sync = await hydrated()
    const first = await sealed(sync, 'r1', [
      directory('a'),
      directory('a/b'),
      await file('a/b/c', 'old'),
    ])
    receiptOf(await sync.publish(first.seal, first.bytes))
    await sync.markHostWrite()
    await rmR(sync.accessor, at('/a'))
    await write(sync.accessor, at('/a'), ENC.encode('new'))

    const patch = await patchOf(sync)
    expect([patch.base, patch.target]).toEqual([1, 2])
    expect(patch.events.map((event) => event.type)).toEqual(['control', 'file', 'body', 'end'])
    expect(patch.events[1]).toMatchObject({ type: 'file', path: 'a' })
  })

  it('sends a file whose mtime was set back by hand (touch -r) in the next patch', async () => {
    const sync = await hydrated()
    const first = await sealed(sync, 'r1', [await file('f', 'aaaa', 0o644, 5_000_000_000n)])
    receiptOf(await sync.publish(first.seal, first.bytes))
    await sync.markHostWrite()
    await write(sync.accessor, at('/f'), ENC.encode('bbbb'))
    await setAttrs(sync.accessor, at('/f'), { mtime: '1970-01-01T00:00:05Z' })
    const statted = await stat(sync.accessor, at('/f'))
    expect([statted.modified, statted.size]).toEqual(['1970-01-01T00:00:05Z', 4])
    const paths = (await patchOf(sync)).events.flatMap((e) => (e.type === 'file' ? [e.path] : []))
    expect(paths).toEqual(['f'])
  })

  it('streams sparse file bytes in a host patch in two bounded passes', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    await sync.markHostWrite()
    const path = at('/sparse')
    const offset = 2 * FLUSH_BYTES
    await write(sync.accessor, path, ENC.encode('a'))
    await pwrite(sync.accessor, path, ENC.encode('b'), offset)

    const patch = await sync.hostPatch(REPLICA)
    if (patch === null) throw new Error('no host patch')
    driver.seen.length = 0
    const query = driver.query.bind(driver)
    let reads = 0
    let ran = false
    driver.query = (sql, params) => {
      if (sql.includes('FROM fs_data')) {
        reads += 1
        if (reads === 1)
          setImmediate(() => {
            ran = true
          })
        if (reads === 3) expect(ran).toBe(true)
      }
      return query(sql, params)
    }
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (now += YIELD_INTERVAL))
    let archive: Uint8Array
    try {
      archive = await gathered(patch.archive)
    } finally {
      clock.mockRestore()
    }
    const pass = [SQL.chunks, SQL.chunks, SQL.chunkSlice]
    expect(driver.seen.filter((sql) => sql.includes('FROM fs_data'))).toEqual([...pass, ...pass])

    const [control, entry] = await events(archive)
    if (control?.type !== 'control' || entry?.type !== 'file') throw new Error('no archived file')
    const body = ENC.encode('a' + '\0'.repeat(offset - 1) + 'b')
    const whole = await gathered(encodeArchive(control, [{ entry, body }]))
    expect(Buffer.from(archive).equals(whole)).toBe(true)
  })

  it.each([
    [0, []],
    [1, [SQL.chunkSlice]],
    [READ_BYTES - 1, [SQL.chunks]],
    [READ_BYTES, [SQL.chunks]],
    [READ_BYTES + 1, [SQL.chunks, SQL.chunks]],
  ])('reads a %i-byte file in a host patch once up to READ_BYTES', async (size, reads) => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    await sync.markHostWrite()
    const path = at('/f')
    const body = new Uint8Array(size)
    body.fill(0x61, 0, Math.min(size, 1))
    if (size > 1) body[size - 1] = 0x62
    await write(sync.accessor, path, body.subarray(0, Math.min(size, 1)))
    if (size > 1) await pwrite(sync.accessor, path, body.subarray(size - 1), size - 1)

    const patch = await sync.hostPatch(REPLICA)
    if (patch === null) throw new Error('no host patch')
    driver.seen.length = 0
    const archive = await gathered(patch.archive)
    expect(driver.seen.filter((sql) => sql.includes('FROM fs_data'))).toEqual(reads)

    const [control, entry] = await events(archive)
    if (control?.type !== 'control' || entry?.type !== 'file') throw new Error('no archived file')
    expect(entry.size).toBe(size)
    const whole = await gathered(encodeArchive(control, [{ entry, body }]))
    expect(Buffer.from(archive).equals(whole)).toBe(true)
  })

  it('keeps permission bits and links that a capture brings, and a chmod on a synced database', async () => {
    const sync = await hydrated()
    const { seal, bytes } = await sealed(sync, 'r1', [
      await file('run.sh', '#!/bin/sh', 0o755),
      { entry: { type: 'symlink', path: 'to-run', target: 'run.sh' } },
    ])
    receiptOf(await sync.publish(seal, bytes))
    const script = await stat(sync.accessor, at('/run.sh'))
    expect([script.type, script.mode]).toEqual([FileType.FILE, 0o755])
    const link = await stat(sync.accessor, at('/to-run'))
    expect([link.type, link.extra[LINK_TARGET_KEY], link.size]).toEqual([
      FileType.SYMLINK,
      'run.sh',
      6,
    ])
    const listed = await readdir(sync.accessor, at('/'))
    expect(listed.map((s) => [s.name, s.type])).toEqual([
      ['run.sh', FileType.FILE],
      ['to-run', FileType.SYMLINK],
    ])
    const rest = await setAttrs(sync.accessor, at('/run.sh'), { mode: 0o700 })
    expect(rest).toEqual({})
    expect((await stat(sync.accessor, at('/run.sh'))).mode).toBe(0o700)
  })

  it('leaves an unsynced database without sync tables or queries naming them', async () => {
    const driver = fileDriver()
    const accessor = new SqlAccessor(driver)
    await write(accessor, at('/a'), ENC.encode('x'))
    await stat(accessor, at('/a'))
    await readdir(accessor, at('/'))
    expect(
      await setAttrs(accessor, at('/a'), { mode: 0o600, mtime: '2024-01-01T00:00:00Z' }),
    ).toEqual({ mode: 0o600 })
    const beforeEpoch = '1969-12-31T23:59:59Z'
    expect(await setAttrs(accessor, at('/a'), { mtime: beforeEpoch })).toEqual({})
    expect((await stat(accessor, at('/a'))).modified).toBe(beforeEpoch)
    expect(driver.seen.filter((sql) => sql.includes('sync_'))).toEqual([])
  })

  it('counts symlink target bytes in a bounded tree snapshot', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const target = 'café'
    const { seal, bytes } = await sealed(sync, 'r1', [
      { entry: { type: 'symlink', path: 'link', target } },
    ])
    receiptOf(await sync.publish(seal, bytes))
    const room = TREE_ENTRY_BYTES + 'link'.length + ENC.encode(target).byteLength
    const snapshot = (): ReturnType<typeof readTree> => readTree(sync.accessor, at('/'))

    driver.seen.length = 0
    expect(await runWithMemory(new MemoryBudget(room - 1, () => 0), snapshot)).toBeNull()
    expect(driver.seen.some((sql) => sql.includes('link_target'))).toBe(false)

    const fitting = await runWithMemory(new MemoryBudget(room, () => 0), snapshot)
    expect(fitting?.get('link')?.extra[LINK_TARGET_KEY]).toBe(target)
  })

  it('refuses file data operations on a published symlink', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const { seal, bytes } = await sealed(sync, 'r1', [
      await file('café', 'original'),
      { entry: { type: 'symlink', path: 'link', target: 'café' } },
    ])
    receiptOf(await sync.publish(seal, bytes))
    const vfs = new SqlVFS(driver)
    const link = at('/link')
    const target = at('/café')

    await expect(vfs.write(link, ENC.encode('replacement'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(vfs.append(link, ENC.encode('appended'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(vfs.batchWrite([[link, ENC.encode('replacement')]])).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(vfs.pwrite(link, ENC.encode('placed'), 1)).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(vfs.create(link)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(vfs.truncate(link, 2)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      vfs.setattr(link, { mode: 0o600, mtime: '1970-01-01T00:00:01Z' }),
    ).rejects.toMatchObject({
      code: 'ENOENT',
    })
    await expect(vfs.read(link, undefined, 0, 1)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(materialize(await vfs.read(link))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(vfs.copy(link, at('/copy'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(vfs.copy(target, link)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await vfs.batchRead([link], 10)).toEqual(new Map())

    const listed = await vfs.readdir(at('/'))
    for (const row of [await vfs.stat(link), listed[1]]) {
      expect([row?.type, row?.size, row?.extra[LINK_TARGET_KEY], row?.mode, row?.modified]).toEqual(
        [FileType.SYMLINK, 5, 'café', 0o777, '1970-01-01T00:00:00Z'],
      )
    }
    expect(DEC.decode(await materialize(await vfs.read(target)))).toBe('original')
    expect(await vfs.exists(at('/copy'))).toBe(false)
  })

  it('drops the sync attributes of the entries host ops remove', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const { seal, bytes } = await sealed(sync, 'r1', [
      directory('d'),
      await file('d/f', 'x', 0o600),
      await file('g', 'y', 0o640),
      await file('h', 'z', 0o600),
      { entry: { type: 'symlink', path: 'link', target: 'g' } },
    ])
    receiptOf(await sync.publish(seal, bytes))
    const vfs = new SqlVFS(driver)

    await vfs.unlink(at('/link'))
    await rename(sync.accessor, at('/g'), at('/h'))
    await rmR(sync.accessor, at('/d'))

    expect(await listing(sync)).toEqual(['h'])
    expect((await vfs.stat(at('/h'))).mode).toBe(0o640)
    expect(driver.db.prepare('SELECT COUNT(*) AS n FROM sync_attr').get()).toEqual({ n: 1 })
  })

  it('refuses a snapshot or restore of a synced database, changing nothing', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    const { seal, bytes } = await sealed(sync, 'r1', [await file('a', 'x')])
    receiptOf(await sync.publish(seal, bytes))
    const vfs = new SqlVFS(driver)

    await expect(vfs.getState()).rejects.toThrow('synced SQL database')
    await expect(
      vfs.loadState({ type: 'sql', files: {}, dirs: ['/'], modified: {} }),
    ).rejects.toThrow('synced SQL database')
    expect(await listing(sync)).toEqual(['a'])
  })

  it('keeps quota charged after unlinking a published symlink', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver, 8)
    const { seal, bytes } = await sealed(sync, 'r1', [
      { entry: { type: 'symlink', path: 'link', target: 'target' } },
      await file('target', 'original'),
    ])
    receiptOf(await sync.publish(seal, bytes))
    const vfs = new SqlVFS(driver, { capacity: 8 })

    await vfs.unlink(at('/link'))

    await expect(vfs.write(at('/overflow'), ENC.encode('x'))).rejects.toMatchObject({
      code: 'EDQUOT',
    })
    expect(await vfs.exists(at('/overflow'))).toBe(false)
    expect(DEC.decode(await materialize(await vfs.read(at('/target'))))).toBe('original')
  })

  it.each(['1969-12-31T23:59:59.999999999Z', '2262-04-11T23:47:16.854775808Z'])(
    'rejects synced mtime %s outside the archive range',
    async (mtime) => {
      const driver = fileDriver()
      const sync = await hydrated(driver)
      const { seal, bytes } = await sealed(sync, 'r1', [await file('file', 'original')])
      receiptOf(await sync.publish(seal, bytes))
      const vfs = new SqlVFS(driver)
      const path = at('/file')
      const before = await vfs.stat(path)

      await expect(vfs.setattr(path, { mode: 0o600, mtime })).rejects.toMatchObject({
        code: 'EINVAL',
      })

      const after = await vfs.stat(path)
      expect([after.mode, after.modified]).toEqual([before.mode, before.modified])
    },
  )

  it('archives a synced rewrite after the maximum mtime', async () => {
    const driver = fileDriver()
    const sync = await hydrated(driver)
    await sync.markHostWrite()
    const vfs = new SqlVFS(driver)
    const path = at('/file')
    await vfs.write(path, ENC.encode('old'))
    expect(await vfs.setattr(path, { mtime: '2262-04-11T23:47:16.854775807Z' })).toEqual({})
    expect((await vfs.stat(path)).modified).toBe('2262-04-11T23:47:16.854775Z')

    await vfs.write(path, ENC.encode('new'))

    const { events } = await patchOf(sync)
    expect(events.flatMap((event) => (event.type === 'file' ? [event.path] : []))).toEqual(['file'])
    const body = Buffer.concat(
      events.flatMap((event) => (event.type === 'body' ? [event.data] : [])),
    )
    expect(DEC.decode(body)).toBe('new')
  })

  it('keeps both rewrites visible across mtime rollover', async () => {
    const driver = fileDriver()
    const sync = await opened(driver)
    const vfs = new SqlVFS(driver)
    const a = at('/a')
    const b = at('/b')

    await runWithSystemClock(new ManualClock(1_700_000_000), async () => {
      await vfs.write(a, ENC.encode('a'))
      await vfs.write(b, ENC.encode('b'))
      await vfs.setattr(b, { mtime: '2262-04-11T23:47:16.854775806Z' })
      const hydrate = await sync.hydrateArchive(REPLICA)
      await gathered(hydrate.archive)
      await sync.hydrated(REPLICA, hydrate.target)
      await sync.markHostWrite()

      await vfs.write(b, ENC.encode('B'))
      await vfs.write(a, ENC.encode('A'))
    })
    const { events } = await patchOf(sync)
    const files = events.flatMap((event) => (event.type === 'file' ? [event.path] : []))
    const body = Buffer.concat(
      events.flatMap((event) => (event.type === 'body' ? [event.data] : [])),
    )
    expect(files).toEqual(['a', 'b'])
    expect(DEC.decode(body)).toBe('AB')
  })

  it('keeps two rewrites near the ceiling distinct from the original file token', async () => {
    const driver = fileDriver()
    const sync = await opened(driver)
    const vfs = new SqlVFS(driver)
    const a = at('/a')
    const b = at('/b')

    await runWithSystemClock(new ManualClock(1_700_000_000), async () => {
      await vfs.write(a, ENC.encode('a'))
      await vfs.write(b, ENC.encode('b'))
      await vfs.setattr(b, { mtime: '2262-04-11T23:47:16.854775805Z' })
      const hydrate = await sync.hydrateArchive(REPLICA)
      await gathered(hydrate.archive)
      await sync.hydrated(REPLICA, hydrate.target)
      await sync.markHostWrite()

      await vfs.write(b, ENC.encode('B'))
      await vfs.write(a, ENC.encode('1'))
      await vfs.write(a, ENC.encode('A'))
    })
    const { events } = await patchOf(sync)
    const files = events.filter((event) => event.type === 'file')
    expect(files.map(({ path, size }) => [path, size])).toEqual([
      ['a', 1],
      ['b', 1],
    ])
    expect(files[0]?.mtimeNs).toBeGreaterThan(1_700_000_000n * 1_000_000_000n)
    expect(files[1]?.mtimeNs).toBe(9_223_372_036_854_775_806n)
    const body = Buffer.concat(
      events.flatMap((event) => (event.type === 'body' ? [event.data] : [])),
    )
    expect(DEC.decode(body)).toBe('AB')
  })
})
