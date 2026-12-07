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

import { SCHEMA } from '@struktoai/mirage-core/core/sql/constants'
import {
  SqlDialect,
  type SqlRow,
  type SqlStatement,
  type SqlValue,
  type SyncSqlDriver,
} from '@struktoai/mirage-core/vfs/sql/types'
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'

// Each `:memory:` database is its own, so each driver on one gets a location
// of its own.
let memories = 0

/** Default bounded SQLite busy timeout (milliseconds) in exclusive owner mode. */
export const DEFAULT_BUSY_TIMEOUT_MS = 5000

/** Upper bound on SQLite busy timeout (milliseconds) in exclusive owner mode. */
export const MAX_BUSY_TIMEOUT_MS = 60_000

/** Dedicated `fs_config` key written during exclusive owner bootstrap. */
export const OWNER_CONFIG_KEY = 'sqlite_owner'

/** Supported SQLite journal modes for exclusive owner durability. */
export const SQLITE_JOURNAL_MODES = ['wal', 'delete'] as const

/** Journal mode for exclusive owner durability (`wal` with `FULL`, `delete` with `EXTRA`). */
export type SqliteJournalMode = (typeof SQLITE_JOURNAL_MODES)[number]

/** Options for opening `SqliteDriver`. */
export interface SqliteDriverOptions {
  /** Opt into SQLite exclusive owner mode with verified journal and synchronous durability. */
  readonly owner?: boolean
  /** Bounded SQLite busy timeout in milliseconds (`0` fails immediately on contention). */
  readonly busyTimeoutMs?: number
  /** Journal mode for owner mode: `'wal'` (`synchronous=FULL`) or `'delete'` (`synchronous=EXTRA`). */
  readonly journalMode?: SqliteJournalMode
}

const LOCKED_OWNER_PRAGMAS = new Set(['locking_mode', 'journal_mode', 'synchronous'])

function canonicalLocation(path: string): string {
  try {
    return realpathSync.native(path)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
  }
  const absolute = path.startsWith('/') ? path : `${process.cwd()}/${path}`
  const parts = absolute.split('/')
  let resolved = '/'
  let hops = 0
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i]
    if (part === undefined || part === '' || part === '.') continue
    if (part === '..') {
      resolved = dirname(resolved)
      continue
    }
    const next = resolved === '/' ? `/${part}` : `${resolved}/${part}`
    try {
      resolved = realpathSync.native(next)
      continue
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
    }
    try {
      if (lstatSync(next).isSymbolicLink() && hops < 40) {
        hops += 1
        const target = readlinkSync(next)
        const expanded = target.startsWith('/') ? target : `${resolved}/${target}`
        const rest = parts.slice(i + 1)
        parts.splice(0, parts.length, ...expanded.split('/'), ...rest)
        resolved = '/'
        i = 0
        continue
      }
    } catch (statErr) {
      const statCode = (statErr as NodeJS.ErrnoException | null)?.code
      if (statCode !== 'ENOENT' && statCode !== 'ENOTDIR') throw statErr
    }
    resolved = next
  }
  return resolved
}

function backingIdentity(path: string, location: string): string {
  if (path === ':memory:') return location
  let target = location
  if (/^file:/i.test(path)) {
    const [uri = ''] = path.slice(5).split('#', 1)
    const question = uri.indexOf('?')
    const rawPath = question === -1 ? uri : uri.slice(0, question)
    const decoded = rawPath
      .replace(/%([0-9a-f]{2})/gi, (_, hex: string) =>
        String.fromCharCode(Number.parseInt(hex, 16)),
      )
      .split('\0', 1)[0]
    if (
      decoded === undefined ||
      decoded === '' ||
      decoded === ':memory:' ||
      decoded === '//' ||
      decoded === '//localhost'
    ) {
      return location
    }
    target = canonicalLocation(
      decoded.startsWith('//localhost/') ? decoded.slice('//localhost'.length) : decoded,
    )
  }
  try {
    const st = statSync(target)
    return `inode:${String(st.dev)}:${String(st.ino)}`
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
    return `path:${target}`
  }
}

function validateOwnerOptions(
  path: string,
  owner: boolean,
  busyTimeoutMs: number,
  journalMode: SqliteJournalMode,
): void {
  if (
    !Number.isInteger(busyTimeoutMs) ||
    busyTimeoutMs < 0 ||
    busyTimeoutMs > MAX_BUSY_TIMEOUT_MS
  ) {
    throw new RangeError(
      `SqliteDriver busyTimeoutMs must be an integer between 0 and ${String(MAX_BUSY_TIMEOUT_MS)}`,
    )
  }
  if (!SQLITE_JOURNAL_MODES.includes(journalMode)) {
    throw new Error(`SqliteDriver journalMode must be one of ${SQLITE_JOURNAL_MODES.join(', ')}`)
  }
  if (!owner) return
  if (path === '' || path === ':memory:' || path.includes('\0') || /^file:/i.test(path)) {
    throw new Error('SqliteDriver owner mode requires a persistent SQLite file path')
  }
}

function expectedSynchronous(journalMode: SqliteJournalMode): readonly [string, number] {
  return journalMode === 'wal' ? ['FULL', 2] : ['EXTRA', 3]
}

function pragmaValue(db: DatabaseSync, sql: string): SqlValue {
  const row = db.prepare(sql).get() as SqlRow | undefined
  if (row === undefined) return null
  return Object.values(row)[0] ?? null
}

function safeRollback(db: DatabaseSync): void {
  if (!db.isTransaction) return
  try {
    db.exec('ROLLBACK')
  } catch (rollbackErr: unknown) {
    console.debug('sqlite: rollback failed after batch error', rollbackErr)
  }
}

function lockOwnerPragmas(
  db: DatabaseSync,
  constants?: Readonly<{
    SQLITE_OK?: number
    SQLITE_DENY?: number
    SQLITE_PRAGMA?: number
  }>,
): void {
  const auth = db as DatabaseSync & {
    setAuthorizer?: (
      cb: (action: number, arg1: string | null, arg2: string | null) => number,
    ) => void
  }
  if (typeof auth.setAuthorizer !== 'function') return
  const ok = constants?.SQLITE_OK ?? 0
  const deny = constants?.SQLITE_DENY ?? 1
  const pragma = constants?.SQLITE_PRAGMA ?? 19
  auth.setAuthorizer((action, arg1, arg2) => {
    if (
      action === pragma &&
      arg2 !== null &&
      arg1 !== null &&
      LOCKED_OWNER_PRAGMAS.has(arg1.toLowerCase())
    ) {
      return deny
    }
    return ok
  })
}

function bootstrapOwner(
  db: DatabaseSync,
  busyTimeoutMs: number,
  journalMode: SqliteJournalMode,
  constants?: Readonly<{
    SQLITE_OK?: number
    SQLITE_DENY?: number
    SQLITE_PRAGMA?: number
  }>,
): void {
  db.exec(`PRAGMA busy_timeout = ${String(busyTimeoutMs)}`)
  const rawTimeout = pragmaValue(db, 'PRAGMA busy_timeout')
  if (rawTimeout === null || Number(rawTimeout) !== busyTimeoutMs) {
    throw new Error(
      `sqlite owner mode failed to set busy_timeout=${String(busyTimeoutMs)} (got ${String(rawTimeout)})`,
    )
  }

  const lockMode = String(pragmaValue(db, 'PRAGMA locking_mode = EXCLUSIVE') ?? '').toLowerCase()
  if (lockMode !== 'exclusive') {
    throw new Error(`sqlite owner mode failed to enter exclusive locking_mode (got ${lockMode})`)
  }

  const actualJournal = String(
    pragmaValue(db, `PRAGMA journal_mode = ${journalMode.toUpperCase()}`) ?? '',
  ).toLowerCase()
  if (actualJournal !== journalMode) {
    throw new Error(
      `sqlite owner mode failed to set journal_mode=${journalMode} (got ${actualJournal})`,
    )
  }

  const [syncName, expectedSync] = expectedSynchronous(journalMode)
  db.exec(`PRAGMA synchronous = ${syncName}`)
  const rawSync = pragmaValue(db, 'PRAGMA synchronous')
  if (rawSync === null || Number(rawSync) !== expectedSync) {
    throw new Error(
      `sqlite owner mode failed to set synchronous=${syncName} (got ${String(rawSync)})`,
    )
  }

  const fsConfigDdl = SCHEMA[SqlDialect.SQLITE][0]
  if (fsConfigDdl === undefined) throw new Error('missing sqlite fs_config DDL')
  db.exec('BEGIN EXCLUSIVE')
  db.exec(fsConfigDdl)
  db.prepare(
    'INSERT INTO fs_config (key, value) VALUES (?, hex(randomblob(16))) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(OWNER_CONFIG_KEY)
  db.exec('COMMIT')

  lockOwnerPragmas(db, constants)
}

/**
 * A SQLite file opened with `node:sqlite`, as the sql mount's driver.
 *
 * The file opens on the first statement, so building a mount never touches
 * the disk; calls that arrive before it has opened share the one opening,
 * and one that failed is tried again by the next call.
 * `:memory:` holds the database in this driver alone. `location` is the
 * file's canonical path, or `:memory:#n`, one per driver. When `owner` is
 * true, opening proves exclusive ownership with a bootstrap write under
 * verified journal and synchronous durability settings and exposes
 * `exclusive = true` only while that claim is held. Mirrors Python's
 * `SqliteDriver`.
 */
export class SqliteDriver implements SyncSqlDriver {
  readonly path: string
  readonly location: string
  readonly dialect = SqlDialect.SQLITE
  readonly owner: boolean
  readonly busyTimeoutMs: number
  readonly journalMode: SqliteJournalMode
  private db: Promise<DatabaseSync> | null = null
  private owned = false
  private closed = false

  constructor(path = ':memory:', options: SqliteDriverOptions = {}) {
    const owner = options.owner ?? false
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
    const journalMode = options.journalMode ?? 'wal'
    validateOwnerOptions(path, owner, busyTimeoutMs, journalMode)
    this.path = path
    this.owner = owner
    this.busyTimeoutMs = busyTimeoutMs
    this.journalMode = journalMode
    this.location = path === ':memory:' ? `:memory:#${String(++memories)}` : canonicalLocation(path)
  }

  get exclusive(): boolean {
    if (this.path === ':memory:') return true
    return this.owner && this.owned
  }

  /** Stable OS backing key (device+inode when present, canonical path otherwise). */
  get backingId(): string {
    return backingIdentity(this.path, this.location)
  }

  private open(): Promise<DatabaseSync> {
    if (this.owner && this.closed) {
      return Promise.reject(new Error('SqliteDriver is closed'))
    }
    this.db ??= import('node:sqlite')
      .then((sqlite) => {
        if (this.owner && this.closed) {
          throw new Error('SqliteDriver is closed')
        }
        const db = new sqlite.DatabaseSync(this.owner ? this.location : this.path)
        if (this.owner) {
          try {
            const constants = (
              sqlite as typeof sqlite & {
                constants?: { SQLITE_OK?: number; SQLITE_DENY?: number; SQLITE_PRAGMA?: number }
              }
            ).constants
            bootstrapOwner(db, this.busyTimeoutMs, this.journalMode, constants)
          } catch (err) {
            try {
              db.close()
            } catch (closeErr: unknown) {
              console.debug('sqlite: close failed after owner bootstrap error', closeErr)
            }
            throw err
          }
          this.owned = true
        }
        return db
      })
      .catch((err: unknown) => {
        this.db = null
        this.owned = false
        throw err
      })
    return this.db
  }

  async query(sql: string, params: readonly SqlValue[] = []): Promise<SqlRow[]> {
    const db = await this.open()
    return db.prepare(sql).all(...(params as SQLInputValue[])) as SqlRow[]
  }

  async batch(statements: readonly SqlStatement[]): Promise<void> {
    const db = await this.open()
    db.exec('BEGIN')
    try {
      for (const s of statements) db.prepare(s.sql).run(...((s.params ?? []) as SQLInputValue[]))
      db.exec('COMMIT')
    } catch (err) {
      safeRollback(db)
      throw err
    }
  }

  /**
   * Confirm prior committed batches are durable on disk.
   *
   * Requires exclusive owner mode. Bootstraps and proves ownership on first
   * call; once open, prior commits under verified `synchronous` settings are
   * already durable so confirmation adds no extra I/O.
   */
  async sync(): Promise<void> {
    if (!this.owner) {
      throw new Error('SqliteDriver sync() requires exclusive owner mode')
    }
    const db = await this.open()
    if (db.isTransaction) {
      throw new Error('SqliteDriver cannot sync inside an open transaction')
    }
  }

  async close(): Promise<void> {
    if (this.owner) this.closed = true
    this.owned = false
    const pending = this.db
    this.db = null
    if (pending === null) return
    let db: DatabaseSync
    try {
      db = await pending
    } catch (err: unknown) {
      console.debug('sqlite: ignoring failed open during close', err)
      return
    }
    db.close()
  }
}
