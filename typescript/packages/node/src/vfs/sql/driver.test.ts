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

import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { checkMountSync } from '@struktoai/mirage-core/machine/sync/config'
import {
  activateSyncDriver,
  validateSyncBackings,
} from '@struktoai/mirage-core/machine/sync/validation'
import { SqlVFS } from '@struktoai/mirage-core/vfs/sql/sql'
import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_BUSY_TIMEOUT_MS,
  OWNER_CONFIG_KEY,
  SqliteDriver,
  type SqliteJournalMode,
} from './driver.ts'

const DRIVER_MODULE = fileURLToPath(new URL('./driver.ts', import.meta.url))
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mirage-sqlite-owner-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('SqliteDriver options, aliases, and non-owner mode', () => {
  it('rejects in-memory paths, file: URIs, NUL bytes, and invalid bounds in owner mode', () => {
    const dir = makeTempDir()
    const dbPath = join(dir, 'bounds.db')
    for (const path of [
      ':memory:',
      '',
      'file::memory:',
      `file:${dbPath}?nolock=1`,
      `FILE:${dbPath}?immutable=1`,
      `${dbPath}\0extra`,
    ]) {
      expect(() => new SqliteDriver(path, { owner: true })).toThrow(
        'owner mode requires a persistent SQLite file path',
      )
    }

    expect(() => new SqliteDriver(dbPath, { owner: true, busyTimeoutMs: -1 })).toThrow(
      /busyTimeoutMs/,
    )
    expect(() => new SqliteDriver(dbPath, { owner: true, busyTimeoutMs: 1.5 })).toThrow(
      /busyTimeoutMs/,
    )
    expect(
      () => new SqliteDriver(dbPath, { owner: true, busyTimeoutMs: MAX_BUSY_TIMEOUT_MS + 1 }),
    ).toThrow(/busyTimeoutMs/)
    expect(
      () => new SqliteDriver(dbPath, { owner: true, journalMode: 'memory' as SqliteJournalMode }),
    ).toThrow(/journalMode/)
  })

  it('refuses sync() outside owner mode, preserves auto-rollback errors, and drains first query before close', async () => {
    const memory = new SqliteDriver()
    try {
      expect(memory.exclusive).toBe(true)
      await expect(memory.sync()).rejects.toThrow('requires exclusive owner mode')
      await memory.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')
      await memory.batch([{ sql: 'INSERT INTO t VALUES (1)' }])
      await expect(memory.batch([{ sql: 'INSERT OR ROLLBACK INTO t VALUES (1)' }])).rejects.toThrow(
        /UNIQUE constraint failed/,
      )
      await memory.batch([{ sql: 'INSERT INTO t VALUES (2)' }])
      expect(await memory.query('SELECT id FROM t ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }])
    } finally {
      await memory.close()
    }

    const draining = new SqliteDriver()
    const queryPromise = draining.query('SELECT 1 AS ok')
    const closePromise = draining.close()
    expect(await queryPromise).toEqual([{ ok: 1 }])
    await closePromise

    // Close racing a failing open handles the rejected open promise cleanly.
    const failingOpen = new SqliteDriver(join(makeTempDir(), 'missing-dir', 'fail.db'))
    const failQuery = failingOpen.query('SELECT 1')
    const failClose = failingOpen.close()
    await expect(failQuery).rejects.toThrow()
    await failClose

    // Close racing an in-flight owner open aborts before opening the database.
    const racingOwner = new SqliteDriver(join(makeTempDir(), 'race.db'), { owner: true })
    const raceSync = racingOwner.sync()
    const raceClose = racingOwner.close()
    await expect(raceSync).rejects.toThrow('SqliteDriver is closed')
    await raceClose

    const plain = new SqliteDriver(join(makeTempDir(), 'plain.db'))
    try {
      expect(plain.exclusive).toBe(false)
      await expect(plain.sync()).rejects.toThrow('requires exclusive owner mode')
    } finally {
      await plain.close()
    }
  })

  it('keeps location as abspath and resolves symlink, hardlink, and UTF-8 URI aliases via backingId', async () => {
    const dir = makeTempDir()
    const realDir = join(dir, 'real')
    const nestedDir = join(realDir, 'nested')
    const linkDir = join(dir, 'link-dir')
    mkdirSync(nestedDir, { recursive: true })
    symlinkSync(nestedDir, linkDir)
    const targetPath = join(realDir, 'café.db')
    const linkFile = join(dir, 'alias.db')
    symlinkSync(targetPath, linkFile)

    // `location` stays lexical abspath; `backingId` canonicalizes symlinks before and after creation.
    const a = new SqliteDriver(targetPath)
    const b = new SqliteDriver(`${realDir}/./../real/café.db`)
    const c = new SqliteDriver(linkFile)
    const relLink = join(dir, 'rel-alias.db')
    symlinkSync('real/café.db', relLink)
    const cRel = new SqliteDriver(relLink)
    const dBefore = new SqliteDriver(`${linkDir}/../café.db`)
    const mem = new SqliteDriver()
    expect(mem.backingId).toBe(mem.location)
    expect(new SqliteDriver('nonexistent-relative-mirage.db').backingId).toContain('path:')
    expect(a.location).toBe(targetPath)
    expect(a.location).toBe(b.location)
    expect(c.location).toBe(linkFile)
    expect(a.backingId).toBe(b.backingId)
    expect(c.backingId).toBe(a.backingId)
    expect(cRel.backingId).toBe(a.backingId)
    expect(dBefore.backingId).toBe(a.backingId)

    // Owner mode opened via `linkDir/../café.db` opens `realDir/café.db`, not `dir/café.db`.
    const viaSymlinkOwner = new SqliteDriver(`${linkDir}/../café.db`, { owner: true })
    try {
      await viaSymlinkOwner.sync()
      expect(viaSymlinkOwner.backingId).toBe(a.backingId)
    } finally {
      await viaSymlinkOwner.close()
    }

    const dAfter = new SqliteDriver(`${linkDir}/../café.db`)
    const hardlinkPath = join(dir, 'hardlink.db')
    linkSync(targetPath, hardlinkPath)
    const owner = new SqliteDriver(targetPath, { owner: true })
    const hardlink = new SqliteDriver(hardlinkPath)
    const encodedUri = `file://localhost${join(realDir, 'caf%C3%A9.db')}?mode=ro#frag`
    const uriAlias = new SqliteDriver(encodedUri)
    const memUri = new SqliteDriver('file::memory:?cache=shared')
    expect(memUri.backingId).toBe(memUri.location)
    const modeMemUri = new SqliteDriver(`file:${targetPath}?mode=memory`)
    expect(modeMemUri.backingId).toBe(modeMemUri.location)
    // Later SQLite URI `mode=` parameter overrides an earlier `mode=memory`.
    const overriddenModeUri = new SqliteDriver(`file:${targetPath}?mode=memory&mode=ro`)
    expect(overriddenModeUri.backingId).toBe(a.backingId)
    try {
      await modeMemUri.query('SELECT 1')
      expect(modeMemUri.backingId).toBe(modeMemUri.location)
    } finally {
      await modeMemUri.close()
    }
    // Missing DatabaseSync.setAuthorizer() (e.g. Node 22) fails closed before creating the DB file.
    const noAuthPath = join(dir, 'no-auth.db')
    const proto = DatabaseSync.prototype as unknown as { setAuthorizer?: unknown }
    const savedAuth = Object.getOwnPropertyDescriptor(proto, 'setAuthorizer')
    Object.defineProperty(proto, 'setAuthorizer', {
      value: undefined,
      configurable: true,
      writable: true,
    })
    try {
      const noAuthDriver = new SqliteDriver(noAuthPath, { owner: true })
      await expect(noAuthDriver.sync()).rejects.toThrow(/setAuthorizer/)
      expect(noAuthDriver.exclusive).toBe(false)
      expect(existsSync(noAuthPath)).toBe(false)
      await noAuthDriver.close()
    } finally {
      if (savedAuth !== undefined) Object.defineProperty(proto, 'setAuthorizer', savedAuth)
    }
    // Literal backslash on POSIX is part of the filename, not a directory separator.
    const backslashPath = join(dir, 'data\\set.db')
    expect(new SqliteDriver(backslashPath).backingId).toBe(
      `path:${join(realpathSync(dir), 'data\\set.db')}`,
    )
    // Owner mode refuses multiply linked (hardlinked) files before bootstrapping.
    const hardlinkedOwner = new SqliteDriver(hardlinkPath, { owner: true })
    await expect(hardlinkedOwner.sync()).rejects.toThrow(/multiply linked/)
    await hardlinkedOwner.close()

    // SQLite URI with literal `%` (not valid percent-encoding) and bare file: URI without `?` resolve.
    const pctPath = join(realDir, '100%_real.db')
    new DatabaseSync(pctPath).close()
    const pctPlain = new SqliteDriver(pctPath)
    const pctUri = new SqliteDriver(`file:${pctPath}?mode=ro`)
    const bareUri = new SqliteDriver(`file:${pctPath}`)
    expect(pctUri.backingId).toBe(pctPlain.backingId)
    expect(bareUri.backingId).toBe(pctPlain.backingId)
    // ENOTDIR path (file treated as directory) falls back to `path:...` cleanly.
    expect(new SqliteDriver(`${pctPath}/child.db`).backingId).toContain('path:')

    const lifecycle = checkMountSync('lifecycle')

    expect(c.backingId).toBe(a.backingId)
    expect(dAfter.backingId).toBe(a.backingId)
    expect(uriAlias.backingId).toBe(a.backingId)
    // Opening the UTF-8 percent-encoded file: URI resolves to the exact same backing file.
    try {
      await uriAlias.query('SELECT 1')
      expect(uriAlias.backingId).toBe(a.backingId)
    } finally {
      await uriAlias.close()
    }

    for (const alias of [c, hardlink, uriAlias, dAfter]) {
      expect(() => {
        validateSyncBackings(
          new Map([
            ['/work', new SqlVFS(owner)],
            ['/alias', new SqlVFS(alias)],
          ]),
          new Map([['/work', lifecycle]]),
        )
      }).toThrow("shares a SQL database backing with synced mount '/work'")
    }
  })
})

describe.each<[SqliteJournalMode, number]>([
  ['wal', 2],
  ['delete', 3],
])('SqliteDriver exclusive owner mode (%s)', (journalMode, expectedSync) => {
  it('claims ownership, locks durability pragmas via authorizer, handles COMMIT rollback, and releases on close/reopen', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, `owner-${journalMode}.db`)
    const symlinkPath = join(dir, `symlink-${journalMode}.db`)
    const hardlinkPath = join(dir, `hardlink-${journalMode}.db`)
    symlinkSync(dbPath, symlinkPath)

    const driver = new SqliteDriver(dbPath, {
      owner: true,
      busyTimeoutMs: 0,
      journalMode,
    })
    expect(driver.exclusive).toBe(false)

    try {
      await activateSyncDriver('/work', driver)
      expect(driver.exclusive).toBe(true)
      linkSync(dbPath, hardlinkPath)

      const [lockRow] = await driver.query('PRAGMA locking_mode')
      const [journalRow] = await driver.query('PRAGMA journal_mode')
      const [syncRow] = await driver.query('PRAGMA synchronous')
      const [timeoutRow] = await driver.query('PRAGMA busy_timeout')
      expect(String(lockRow?.locking_mode).toLowerCase()).toBe('exclusive')
      expect(String(journalRow?.journal_mode).toLowerCase()).toBe(journalMode)
      expect(Number(syncRow?.synchronous)).toBe(expectedSync)
      expect(Number(timeoutRow?.timeout)).toBe(0)

      // String literals containing PRAGMA text remain allowed; mutating durability pragmas (even quoted/commented) are denied.
      expect(await driver.query("SELECT 'PRAGMA synchronous = OFF' AS s")).toEqual([
        { s: 'PRAGMA synchronous = OFF' },
      ])
      await expect(driver.query('PRAGMA synchronous = OFF')).rejects.toThrow(/not authorized/)
      await expect(driver.query('PRAGMA "synchronous" = 0')).rejects.toThrow(/not authorized/)
      await expect(
        driver.batch([{ sql: 'PRAGMA main./*c*/journal_mode(MEMORY)' }]),
      ).rejects.toThrow(/not authorized/)

      const [claim1] = await driver.query('SELECT value FROM fs_config WHERE key = ?', [
        OWNER_CONFIG_KEY,
      ])
      expect(typeof claim1?.value).toBe('string')

      // Repeated sync() on an already-owned connection performs no extra write, and fails inside an open transaction.
      await driver.sync()
      const [claim2] = await driver.query('SELECT value FROM fs_config WHERE key = ?', [
        OWNER_CONFIG_KEY,
      ])
      expect(claim2?.value).toBe(claim1?.value)
      await driver.query('BEGIN')
      try {
        await expect(driver.sync()).rejects.toThrow('cannot sync inside an open transaction')
      } finally {
        await driver.query('ROLLBACK')
      }

      await driver.query('PRAGMA foreign_keys = ON')
      await driver.batch([
        { sql: 'CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)' },
        {
          sql: 'CREATE TABLE refs (id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items(id) DEFERRABLE INITIALLY DEFERRED)',
        },
        { sql: 'INSERT INTO items VALUES (?, ?)', params: [1, 'first'] },
      ])
      await driver.batch([{ sql: 'INSERT INTO items VALUES (?, ?)', params: [2, 'second'] }])

      // Competing in-process connections (direct, symlink, hardlink) and a child process are blocked.
      for (const competingPath of [dbPath, symlinkPath, hardlinkPath]) {
        const competing = new DatabaseSync(competingPath)
        try {
          competing.exec('PRAGMA busy_timeout = 0')
          expect(() => competing.prepare('SELECT * FROM items').all()).toThrow(/database is locked/)
          expect(() => {
            competing.exec("INSERT INTO items VALUES (99, 'nope')")
          }).toThrow(/database is locked/)
        } finally {
          competing.close()
        }
      }
      rmSync(hardlinkPath)

      // Statement-time auto-rollback (INSERT OR ROLLBACK) and COMMIT-time deferred FK failure
      // preserve original errors and keep the exclusive lock.
      await expect(
        driver.batch([{ sql: "INSERT OR ROLLBACK INTO items VALUES (1, 'dup')" }]),
      ).rejects.toThrow(/UNIQUE constraint failed/)
      await expect(driver.batch([{ sql: 'INSERT INTO refs VALUES (1, 999)' }])).rejects.toThrow(
        /FOREIGN KEY constraint failed/,
      )

      const stillBlocked = new DatabaseSync(dbPath)
      try {
        stillBlocked.exec('PRAGMA busy_timeout = 0')
        expect(() => stillBlocked.prepare('SELECT * FROM items').all()).toThrow(
          /database is locked/,
        )
      } finally {
        stillBlocked.close()
      }

      await driver.batch([{ sql: "INSERT INTO items VALUES (3, 'recovered')" }])
      expect(await driver.query('SELECT id, body FROM items ORDER BY id')).toEqual([
        { id: 1, body: 'first' },
        { id: 2, body: 'second' },
        { id: 3, body: 'recovered' },
      ])

      // Close is terminal for owner drivers and releases the lock.
      await driver.close()
      expect(driver.exclusive).toBe(false)
      await expect(driver.sync()).rejects.toThrow('SqliteDriver is closed')

      const external = new DatabaseSync(dbPath)
      try {
        external.exec('PRAGMA busy_timeout = 0')
        external.prepare("INSERT INTO items VALUES (4, 'external')").run()
      } finally {
        external.close()
      }

      const reopened = new SqliteDriver(dbPath, { owner: true, busyTimeoutMs: 0, journalMode })
      try {
        await activateSyncDriver('/work', reopened)
        expect(reopened.exclusive).toBe(true)
        const [claim3] = await reopened.query('SELECT value FROM fs_config WHERE key = ?', [
          OWNER_CONFIG_KEY,
        ])
        expect(claim3?.value).not.toBe(claim1?.value)
        expect(await reopened.query('SELECT count(*) AS n FROM items')).toEqual([{ n: 4 }])
      } finally {
        await reopened.close()
      }
    } finally {
      await driver.close()
    }
  })

  it('closes failed bootstrap connections and honors bounded and zero busy timeouts', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, `contended-${journalMode}.db`)
    const holder = new DatabaseSync(dbPath)
    holder.exec(`PRAGMA journal_mode = ${journalMode.toUpperCase()}`)
    holder.exec('CREATE TABLE fs_config (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    holder.exec("INSERT INTO fs_config VALUES ('seed', '1')")
    holder.exec('BEGIN')
    holder.prepare('SELECT * FROM fs_config').all()

    const contender = new SqliteDriver(dbPath, { owner: true, busyTimeoutMs: 40, journalMode })
    let holderClosed = false
    try {
      const t0 = Date.now()
      await expect(contender.sync()).rejects.toThrow(/database is locked/)
      expect(Date.now() - t0).toBeGreaterThanOrEqual(25)
      expect(contender.exclusive).toBe(false)

      holder.exec('COMMIT')
      holder.close()
      holderClosed = true

      await contender.sync()
      expect(contender.exclusive).toBe(true)

      const zero = new SqliteDriver(dbPath, { owner: true, busyTimeoutMs: 0, journalMode })
      const t1 = Date.now()
      await expect(zero.sync()).rejects.toThrow(/database is locked/)
      expect(Date.now() - t1).toBeLessThan(1000)
      expect(zero.exclusive).toBe(false)
      await zero.close()
    } finally {
      if (!holderClosed) holder.close()
      await contender.close()
    }
  })

  it('keeps the owner alive and blocks competing processes until SIGKILL releases the lock', async () => {
    const dir = makeTempDir()
    const dbPath = join(dir, `kill-${journalMode}.db`)
    const child = spawn(
      process.execPath,
      [
        '--experimental-strip-types',
        '-e',
        `
          const { SqliteDriver } = await import(process.argv[1]);
          const driver = new SqliteDriver(process.argv[2], {
            owner: true,
            busyTimeoutMs: 0,
            journalMode: process.argv[3],
          });
          await driver.sync();
          await driver.batch([
            { sql: 'CREATE TABLE persisted (v TEXT)' },
            { sql: 'INSERT INTO persisted VALUES (?)', params: ['survived-sigkill'] },
          ]);
          await driver.sync();
          process.stdout.write('LOCKED\\n');
          setInterval(() => {}, 10000, driver);
        `,
        DRIVER_MODULE,
        dbPath,
        journalMode,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    const killOwner = async (): Promise<boolean> => {
      if (child.exitCode !== null || child.signalCode !== null) return false
      const exited = once(child, 'exit')
      const killed = child.kill('SIGKILL')
      await exited
      return killed
    }

    try {
      await new Promise<void>((resolveReady, rejectReady) => {
        let out = ''
        let errOut = ''
        child.stdout.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8')
          if (out.includes('LOCKED')) resolveReady()
        })
        child.stderr.on('data', (chunk: Buffer) => {
          errOut += chunk.toString('utf8')
        })
        child.on('exit', (code) => {
          rejectReady(new Error(`child exited before locking: code=${String(code)} err=${errOut}`))
        })
      })

      // Competing process cannot read, write, or claim ownership while child holds lock.
      const probe = spawnSync(
        process.execPath,
        [
          '-e',
          `
            const { DatabaseSync } = require('node:sqlite');
            const db = new DatabaseSync(process.argv[1]);
            db.exec('PRAGMA busy_timeout = 0');
            const out = [];
            try { db.prepare('SELECT * FROM fs_config').all(); out.push('R_OK'); } catch (e) { out.push('R:' + e.message); }
            try { db.exec("INSERT INTO fs_config VALUES ('x','y')"); out.push('W_OK'); } catch (e) { out.push('W:' + e.message); }
            db.close();
            process.stdout.write(out.join('|'));
          `,
          dbPath,
        ],
        { encoding: 'utf8', timeout: 10_000 },
      )
      expect(probe.status).toBe(0)
      expect(probe.stdout).toMatch(/R:.*database is locked\|W:.*database is locked/)

      const driver = new SqliteDriver(dbPath, { owner: true, busyTimeoutMs: 0, journalMode })
      try {
        await expect(driver.sync()).rejects.toThrow(/database is locked/)
        expect(driver.exclusive).toBe(false)

        expect(await killOwner()).toBe(true)

        await driver.sync()
        expect(driver.exclusive).toBe(true)
        expect(await driver.query('SELECT v FROM persisted')).toEqual([{ v: 'survived-sigkill' }])
      } finally {
        await driver.close()
      }
    } finally {
      await killOwner()
    }
  })
})
