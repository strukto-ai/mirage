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
import { dirname, isAbsolute, parse, resolve, sep } from 'node:path'
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.vfs.sql.driver')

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
  /**
   * Opt into SQLite exclusive owner mode with verified journal and synchronous durability.
   * Requires Node.js >= 24.10 (`DatabaseSync.setAuthorizer()`); non-owner mode still supports Node 22.
   */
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
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
  }
  const parsedIn = parse(path)
  const abs = isAbsolute(path)
    ? `${parse(resolve(path)).root}${path.slice(parsedIn.root.length)}`
    : `${parsedIn.root ? resolve(parsedIn.root) : process.cwd()}${sep}${path.slice(parsedIn.root.length)}`
  const parsed = parse(abs)
  let resolved = parsed.root
  const sepRe = sep === '\\' ? /[\\/]+/ : /\/+/
  const parts = abs.slice(parsed.root.length).split(sepRe)
  let hops = 0
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]
    if (!part || part === '.') continue
    if (part === '..') {
      resolved = dirname(resolved)
      continue
    }
    const next = resolved.endsWith(sep) ? `${resolved}${part}` : `${resolved}${sep}${part}`
    try {
      resolved = realpathSync.native(next)
      continue
    } catch (err: unknown) {
      // Missing target or dangling symlink: expand symlink if present.
      logger.debug?.(`sqlite: canonical path realpath fallback ${String(err)}`)
    }
    try {
      if (lstatSync(next).isSymbolicLink() && hops < 40) {
        hops += 1
        const target = readlinkSync(next)
        const expanded = isAbsolute(target) ? target : `${resolved}${sep}${target}`
        const targetRoot = parse(expanded).root
        parts.splice(0, i + 1, ...expanded.slice(targetRoot.length).split(sepRe))
        resolved = targetRoot
        i = -1
        continue
      }
    } catch (err: unknown) {
      // Component does not exist yet; keep lexical remainder.
      logger.debug?.(`sqlite: canonical path lstat fallback ${String(err)}`)
    }
    resolved = next
  }
  return resolved
}

function decodePct(text: string): string {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  return text.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    const bytes = new Uint8Array(run.length / 3)
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = Number.parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16)
    }
    return decoder.decode(bytes)
  })
}

function fileUriTarget(path: string): string | null {
  const [uri = ''] = path.slice(5).split('#', 1)
  const q = uri.indexOf('?')
  const raw = q === -1 ? uri : uri.slice(0, q)
  const query = q === -1 ? '' : uri.slice(q + 1)
  if (query.length > 0) {
    let mode: string | undefined
    let vfs: string | undefined
    for (const pair of query.split('&')) {
      const eq = pair.indexOf('=')
      if (eq === -1) continue
      const key = decodePct(pair.slice(0, eq))
      const val = decodePct(pair.slice(eq + 1))
      if (key === 'mode') mode = val
      else if (key === 'vfs') vfs = val
    }
    if (mode === 'memory' || vfs === 'memdb') return null
  }
  const decoded = decodePct(raw).split('\0', 1)[0]
  if (!decoded || decoded === ':memory:' || decoded === '//' || decoded === '//localhost') {
    return null
  }
  return canonicalLocation(
    decoded.startsWith('//localhost/') ? decoded.slice('//localhost'.length) : decoded,
  )
}

function backingIdentity(path: string, location: string, openedPath: string | null): string {
  if (path === ':memory:' || openedPath === '') return location
  let target = openedPath
  if (target === null) {
    if (path.startsWith('file:')) {
      target = fileUriTarget(path)
      if (target === null) return location
    } else {
      target = canonicalLocation(path)
    }
  }
  try {
    const st = statSync(target, { bigint: true })
    return `inode:${st.dev.toString()}:${st.ino.toString()}`
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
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
  return row === undefined ? null : (Object.values(row)[0] ?? null)
}

function safeRollback(db: DatabaseSync): void {
  if (!db.isTransaction) return
  try {
    db.exec('ROLLBACK')
  } catch (rollbackErr: unknown) {
    logger.debug?.(`sqlite: rollback failed after batch error ${String(rollbackErr)}`)
  }
}

function authorizeOwnerPragma(
  action: number,
  arg1: string | null,
  arg2: string | null,
  ok: number,
  deny: number,
  pragma: number,
): number {
  if (
    action === pragma &&
    arg2 !== null &&
    arg1 !== null &&
    LOCKED_OWNER_PRAGMAS.has(arg1.toLowerCase())
  ) {
    return deny
  }
  return ok
}

function lockOwnerPragmas(
  db: DatabaseSync,
  constants: Readonly<{ SQLITE_OK: number; SQLITE_DENY: number; SQLITE_PRAGMA: number }>,
): void {
  const auth = db as DatabaseSync & {
    setAuthorizer: (
      cb: (action: number, arg1: string | null, arg2: string | null) => number,
    ) => void
  }
  const { SQLITE_OK: ok, SQLITE_DENY: deny, SQLITE_PRAGMA: pragma } = constants
  auth.setAuthorizer((action, arg1, arg2) =>
    authorizeOwnerPragma(action, arg1, arg2, ok, deny, pragma),
  )
}

function bootstrapOwner(
  db: DatabaseSync,
  busyTimeoutMs: number,
  journalMode: SqliteJournalMode,
  constants: Readonly<{ SQLITE_OK: number; SQLITE_DENY: number; SQLITE_PRAGMA: number }>,
): void {
  db.exec(`PRAGMA busy_timeout = ${String(busyTimeoutMs)}`)
  const rawTimeout = pragmaValue(db, 'PRAGMA busy_timeout')
  if (Number(rawTimeout) !== busyTimeoutMs) {
    throw new Error(
      `sqlite owner mode failed to set busy_timeout=${String(busyTimeoutMs)} (got ${String(rawTimeout)})`,
    )
  }

  const lockMode = String(pragmaValue(db, 'PRAGMA locking_mode = EXCLUSIVE')).toLowerCase()
  if (lockMode !== 'exclusive') {
    throw new Error(`sqlite owner mode failed to enter exclusive locking_mode (got ${lockMode})`)
  }

  const actualJournal = String(
    pragmaValue(db, `PRAGMA journal_mode = ${journalMode.toUpperCase()}`),
  ).toLowerCase()
  if (actualJournal !== journalMode) {
    throw new Error(
      `sqlite owner mode failed to set journal_mode=${journalMode} (got ${actualJournal})`,
    )
  }

  const [syncName, expectedSync] = expectedSynchronous(journalMode)
  db.exec(`PRAGMA synchronous = ${syncName}`)
  const rawSync = pragmaValue(db, 'PRAGMA synchronous')
  if (Number(rawSync) !== expectedSync) {
    throw new Error(
      `sqlite owner mode failed to set synchronous=${syncName} (got ${String(rawSync)})`,
    )
  }

  db.exec('BEGIN EXCLUSIVE')
  db.exec(String(SCHEMA[SqlDialect.SQLITE][0]))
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
 * file's absolute path, or `:memory:#n`, one per driver. When `owner` is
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
  private readonly openTarget: string
  private openedPath: string | null = null
  private owned = false
  private closed = false
  private revision = 0

  get readVersion(): number {
    return this.revision
  }

  constructor(path = ':memory:', options: SqliteDriverOptions = {}) {
    const owner = options.owner ?? false
    const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS
    const journalMode = options.journalMode ?? 'wal'
    validateOwnerOptions(path, owner, busyTimeoutMs, journalMode)
    this.path = path
    this.owner = owner
    this.busyTimeoutMs = busyTimeoutMs
    this.journalMode = journalMode
    this.location = path === ':memory:' ? `:memory:#${String(++memories)}` : resolve(path)
    this.openTarget = owner ? canonicalLocation(path) : path
  }

  get exclusive(): boolean {
    if (this.path === ':memory:') return true
    return this.owner && this.owned
  }

  /** Stable OS backing key (device+inode when present, canonical path otherwise). */
  get backingId(): string {
    return backingIdentity(this.owner ? this.openTarget : this.path, this.location, this.openedPath)
  }

  private open(): Promise<DatabaseSync> {
    if (this.owner && this.closed) {
      return Promise.reject(new Error('SqliteDriver is closed'))
    }
    const openPromise = (this.db ??= import('node:sqlite')
      .then((sqlite) => {
        if (this.owner && this.closed) {
          throw new Error('SqliteDriver is closed')
        }
        const rawConstants = (
          sqlite as typeof sqlite & {
            constants?: { SQLITE_OK?: number; SQLITE_DENY?: number; SQLITE_PRAGMA?: number }
          }
        ).constants
        const authorizerConstants =
          typeof (sqlite.DatabaseSync.prototype as { setAuthorizer?: unknown }).setAuthorizer ===
            'function' &&
          rawConstants?.SQLITE_OK !== undefined &&
          rawConstants.SQLITE_DENY !== undefined &&
          rawConstants.SQLITE_PRAGMA !== undefined
            ? {
                SQLITE_OK: rawConstants.SQLITE_OK,
                SQLITE_DENY: rawConstants.SQLITE_DENY,
                SQLITE_PRAGMA: rawConstants.SQLITE_PRAGMA,
              }
            : null
        if (this.owner) {
          if (authorizerConstants === null) {
            throw new Error(
              'SqliteDriver owner mode requires Node.js DatabaseSync.setAuthorizer() support',
            )
          }
          try {
            if (statSync(this.openTarget, { bigint: true }).nlink > 1n) {
              throw new Error('SqliteDriver owner mode refuses multiply linked (hardlinked) files')
            }
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code
            if (code !== 'ENOENT') throw err
          }
        }
        const db = new sqlite.DatabaseSync(this.openTarget)
        let resolvedOpenedPath: string | null = null
        try {
          if (this.owner && authorizerConstants !== null) {
            bootstrapOwner(db, this.busyTimeoutMs, this.journalMode, authorizerConstants)
          }
          if (this.path !== ':memory:') {
            const rows = db.prepare('PRAGMA database_list').all() as SqlRow[]
            const mainFile = rows.find((r) => r.name === 'main')?.file
            resolvedOpenedPath =
              typeof mainFile === 'string' && mainFile.length > 0 ? canonicalLocation(mainFile) : ''
          }
        } catch (err) {
          try {
            db.close()
          } catch (closeErr: unknown) {
            logger.debug?.(`sqlite: close failed after open error ${String(closeErr)}`)
          }
          throw err
        }
        if (this.db === openPromise) {
          this.openedPath = resolvedOpenedPath
          if (this.owner) this.owned = true
        }
        return db
      })
      .catch((err: unknown) => {
        if (this.db === openPromise) {
          this.db = null
          this.openedPath = null
          this.owned = false
        }
        throw err
      }))
    return openPromise
  }

  async query(sql: string, params: readonly SqlValue[] = []): Promise<SqlRow[]> {
    const db = await this.open()
    if (!sql.startsWith('SELECT ') || sql.includes(';')) this.revision += 1
    return db.prepare(sql).all(...(params as SQLInputValue[])) as SqlRow[]
  }

  async batch(statements: readonly SqlStatement[]): Promise<void> {
    const db = await this.open()
    this.revision += 1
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
    this.revision += 1
    if (this.owner) this.closed = true
    this.owned = false
    this.openedPath = null
    const pending = this.db
    this.db = null
    if (pending === null) return
    let db: DatabaseSync
    try {
      db = await pending
    } catch (err: unknown) {
      logger.debug?.(`sqlite: ignoring failed open during close ${String(err)}`)
      return
    }
    db.close()
  }
}
