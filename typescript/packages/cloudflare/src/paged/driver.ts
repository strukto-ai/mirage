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
  SqlDialect,
  type SqlDriver,
  type SqlRow,
  type SqlStatement,
  type SqlValue,
  type SyncSqlDriver,
} from '@struktoai/mirage-core/vfs/sql/types'
import type { DurableObjectStorageLike, DurableObjectSyncStorageLike } from '../sql.ts'
import { PagedDatabase } from './database.ts'
import { DEFAULT_PAGE_LOG_TABLE, pageLogTableName } from './log.ts'

// A turn of the event loop is due after this many statements, or sooner once
// the statements since the last turn carried this many bytes of BLOBs, and
// after every statement once a stretch between two turns took this long.
const TURN_STATEMENTS = 50
const TURN_BLOB_BYTES = 65536
const SLOW_STRETCH_MS = 300

/** How a paged driver is opened. */
export interface PagedSqlOptions {
  /** Optional isolated namespace so one Durable Object can host independent paged databases. */
  readonly namespace?: string
  /** The SQLite build to run, for a bundler that cannot import the packaged one. */
  readonly wasm?: WebAssembly.Module
  /** The most bytes of the storage's rows kept in memory; 8 MB when unset. */
  readonly cacheBytes?: number
  /** The most bytes of changed pages held before some are written ahead; 6 MB when unset. */
  readonly spillBytes?: number
  /** The most bytes of pages SQLite itself keeps in memory; 2 MB when unset. */
  readonly pageCacheBytes?: number
}

interface StorageState {
  readonly label: string
  readonly tables: Set<string>
}

// One state entry per backing SQL object when `storage.sql` has stable object
// identity (so distinct facades sharing one SQL share a guard and a facade
// switching storages cannot overwrite another's guard); falls back to keying
// on `storage` when `storage.sql` returns a fresh wrapper on every access.
const storages = new WeakMap<object, StorageState>()
let labelled = 0

function stateOf(
  storage: DurableObjectStorageLike,
): readonly [StorageState, DurableObjectStorageLike, (() => void) | null] {
  const sql = storage.sql
  const stable = storage.sql === sql
  const key: object = stable ? sql : storage
  let state = storages.get(key)
  if (state === undefined) {
    state = { label: `durable-object-paged#${String(++labelled)}`, tables: new Set() }
    storages.set(key, state)
  }
  const checkBacking = (): void => {
    if (storage.sql !== sql) {
      throw new Error('the paged database storage backing changed')
    }
  }
  const verifyBacking = stable ? checkBacking : null
  const tx = storage.transactionSync.bind(storage)
  const pinned: DurableObjectStorageLike = stable
    ? {
        sql,
        transactionSync: <T>(fn: () => T): T => {
          checkBacking()
          return tx(fn)
        },
      }
    : storage
  return [state, pinned, verifyBacking]
}

/**
 * A SQLite database of its own inside a Durable Object's storage, as the sql
 * mount's driver.
 *
 * A Durable Object bills every row its SQLite writes, and a mount on
 * `DurableObjectSqlDriver` writes a row a file chunk, a name and a record.
 * This driver keeps the mount's tables in a database inside, whose changed
 * pages reach the storage as a few large rows: a command that wrote
 * thousands of rows costs one or two.
 *
 * What statements change stays in memory until `flush`, so a host calls it
 * before it answers a request; `close` flushes too. A flush is whole or
 * absent, and an object that stops before one loses what it had not flushed.
 * One driver holds a storage at a time: an object opens its own once and
 * keeps it, and `close` lets another be opened.
 *
 * The driver is a `DurableObjectStorageLike` as well: `sql.exec` and
 * `transactionSync` run in the database inside, for tables of the host's own.
 */
export class DurableObjectPagedSqlDriver implements SqlDriver, DurableObjectStorageLike {
  readonly dialect = SqlDialect.SQLITE
  readonly sql = {
    exec: (
      query: string,
      ...bindings: unknown[]
    ): { toArray(): SqlRow[]; [Symbol.iterator](): IterableIterator<SqlRow> } => {
      const rows = this.exec(query, bindings)
      return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }
    },
  }
  /**
   * Flush uncommitted pages to Durable Object storage and wait for outer
   * storage confirmation (`ctx.storage.sync()`). Defined only when the
   * backing storage exposes `sync()`.
   */
  readonly sync?: () => Promise<void>
  private statements = 0
  private budget = TURN_STATEMENTS
  private blobBytes = 0
  private turned = Date.now()
  private turning: Promise<void> | null = null
  private closed = false
  private version = 0

  get exclusive(): boolean {
    return !this.closed
  }

  /** Shared by every mount and host statement on this connection. */
  get readVersion(): number {
    return this.version
  }

  private constructor(
    private readonly database: PagedDatabase,
    private readonly state: StorageState,
    private readonly table: string,
    readonly location: string,
    confirm?: () => Promise<void>,
  ) {
    if (confirm !== undefined) {
      this.sync = async (): Promise<void> => {
        if (this.closed) throw new Error('the paged database is closed')
        this.flush()
        await confirm()
      }
    }
  }

  /**
   * Open the database a Durable Object's storage holds, made when it holds none.
   *
   * @param storage the object's `ctx.storage`.
   * @param options the namespace, SQLite build, and memory limits.
   * @throws when a driver is already open on `storage` for the same namespace.
   */
  static open(
    storage: DurableObjectSyncStorageLike,
    options?: PagedSqlOptions,
  ): Promise<DurableObjectPagedSqlDriver & SyncSqlDriver>
  static open(
    storage: DurableObjectStorageLike,
    options?: PagedSqlOptions,
  ): Promise<DurableObjectPagedSqlDriver>
  static async open(
    storage: DurableObjectStorageLike,
    options: PagedSqlOptions = {},
  ): Promise<DurableObjectPagedSqlDriver> {
    // Read each declared option once before awaiting so prototype getters run
    // at most once and mid-open option mutation cannot redirect the database.
    const { namespace, wasm: wasmOption, cacheBytes, spillBytes, pageCacheBytes } = options
    const snapshot: PagedSqlOptions = {
      ...(namespace !== undefined ? { namespace } : {}),
      ...(wasmOption !== undefined ? { wasm: wasmOption } : {}),
      ...(cacheBytes !== undefined ? { cacheBytes } : {}),
      ...(spillBytes !== undefined ? { spillBytes } : {}),
      ...(pageCacheBytes !== undefined ? { pageCacheBytes } : {}),
    }
    const table = pageLogTableName(namespace)
    const [state, pinnedStorage, verifyBacking] = stateOf(storage)
    if (state.tables.has(table)) {
      const scope = namespace === undefined ? '' : ` for namespace "${namespace}"`
      throw new Error(`a paged sql driver${scope} is already open on this storage: close it first`)
    }
    const location = table === DEFAULT_PAGE_LOG_TABLE ? state.label : `${state.label}:${table}`
    const boundSync = typeof storage.sync === 'function' ? storage.sync.bind(storage) : null
    const confirm =
      boundSync !== null
        ? (): Promise<void> => {
            verifyBacking?.()
            const pending: unknown = boundSync()
            if (
              typeof pending !== 'object' ||
              pending === null ||
              typeof (pending as PromiseLike<unknown>).then !== 'function'
            ) {
              return Promise.reject(new Error('storage.sync() must return a Promise'))
            }
            return Promise.resolve(pending as PromiseLike<void>)
          }
        : undefined
    state.tables.add(table)
    try {
      const wasm = wasmOption ?? (await import('./wasm.ts')).default
      const database = await PagedDatabase.open(pinnedStorage, wasm, snapshot)
      return new DurableObjectPagedSqlDriver(database, state, table, location, confirm)
    } catch (e) {
      state.tables.delete(table)
      throw e
    }
  }

  private exec(sql: string, params: readonly unknown[] = []): SqlRow[] {
    if (sql.startsWith('SELECT ') && !sql.includes(';')) return this.database.exec(sql, params)
    // A script can write before a later statement fails. Invalidate on both
    // sides so a reentrant reader cannot carry a partial result out either.
    this.version += 1
    try {
      return this.database.exec(sql, params)
    } finally {
      this.version += 1
    }
  }

  query(sql: string, params: readonly SqlValue[] = []): Promise<SqlRow[]> {
    const rows = this.exec(sql, params)
    return this.due(1) ? this.turn().then(() => rows) : Promise.resolve(rows)
  }

  batch(statements: readonly SqlStatement[]): Promise<void> {
    this.transactionSync(() => {
      for (const s of statements) this.database.exec(s.sql, s.params ?? [])
    })
    return this.due(statements.length) ? this.turn() : Promise.resolve()
  }

  transactionSync<T>(fn: () => T): T {
    this.database.exec('BEGIN')
    try {
      const out = fn()
      this.database.exec('COMMIT')
      return out
    } catch (e) {
      // SQLite rolls back by itself after some failures, a refused write among them.
      if (!this.database.idle) this.database.exec('ROLLBACK')
      throw e
    } finally {
      this.version += 1
    }
  }

  /**
   * Commit what statements changed to the object's storage, all of it or none.
   *
   * @returns the rows the storage was billed for.
   */
  flush(): number {
    return this.database.flush()
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.closed = true
    this.version += 1
    try {
      this.database.close()
    } finally {
      this.state.tables.delete(this.table)
    }
    return Promise.resolve()
  }

  private due(statements: number): boolean {
    this.statements += statements
    return (
      this.turning !== null ||
      this.statements >= this.budget ||
      this.database.blobBytes - this.blobBytes >= TURN_BLOB_BYTES
    )
  }

  // Every statement answers at once, so a long command would never let the
  // object's event loop turn, and an object whose storage waits too long on
  // a busy loop is reset. So an answer waits a turn now and then. A Worker's
  // clock stands still while it computes, so how long a stretch took is known
  // only once a turn ends it: the wait follows the work done instead, and a
  // stretch that did take long makes every statement wait. Statements issued
  // while a turn is awaited share it.
  private turn(): Promise<void> {
    this.turning ??= new Promise<void>((resolve) => {
      setTimeout(() => {
        const now = Date.now()
        const took = now - this.turned
        if (took > SLOW_STRETCH_MS) this.budget = 1
        else if (took * 4 < SLOW_STRETCH_MS) {
          this.budget = Math.min(TURN_STATEMENTS, this.budget * 2)
        }
        this.turned = now
        this.statements = 0
        this.blobBytes = this.database.blobBytes
        this.turning = null
        resolve()
      }, 0)
    })
    return this.turning
  }
}
