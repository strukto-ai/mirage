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
  RecordNamespaceStore,
  type NamespaceStore,
} from '@struktoai/mirage-core/workspace/mount/namespace/store'
import { SqlRecordClient } from '@struktoai/mirage-core/workspace/record/sql'
import type { RecordFields } from '@struktoai/mirage-core/workspace/record/types'
import { SqlWorkspaceStateStore as SqlStateStore } from '@struktoai/mirage-core/workspace/store/sql'
import {
  SqlDialect,
  type SqlDriver,
  type SqlRow,
  type SqlStatement,
  type SqlValue,
} from '@struktoai/mirage-core/vfs/sql/types'
import type { SpoolFactory } from '@struktoai/mirage-core/io/memory'
import { objectScratch, type ScratchDriver } from './io/spool.ts'

/** What a Durable Object's `ctx.storage` offers a driver. */
export interface DurableObjectStorageLike {
  readonly sql: {
    exec(
      query: string,
      ...bindings: unknown[]
    ): {
      toArray(): Record<string, unknown>[]
      [Symbol.iterator]?(): IterableIterator<Record<string, unknown>>
    }
  }
  transactionSync<T>(fn: () => T): T
  /** Resolves once every write made so far is durable. */
  sync(): Promise<void>
}

interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike
  all(): Promise<{ results: Record<string, unknown>[] }>
}

/** What a D1 binding offers the driver: prepared statements and a batch. */
export interface D1DatabaseLike {
  prepare(query: string): D1StatementLike
  batch(statements: D1StatementLike[]): Promise<unknown[]>
}

// A database's default location: one per database object, so two drivers on
// one binding read as one database and two bindings as two.
const labels = new WeakMap<D1DatabaseLike | DurableObjectStorageLike, string>()
let labelled = 0
function labelOf(kind: string, db: D1DatabaseLike | DurableObjectStorageLike): string {
  let label = labels.get(db)
  if (label === undefined) {
    label = `${kind}#${String(++labelled)}`
    labels.set(db, label)
  }
  return label
}

// A BLOB binds as its own ArrayBuffer: both hosts take one, neither a view.
function bind(value: SqlValue): unknown {
  if (!(value instanceof Uint8Array)) return value
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)
}

// A BLOB comes back as an ArrayBuffer from a Durable Object and as an array
// of bytes from D1; the ops read a Uint8Array either way.
function row(raw: Record<string, unknown>): SqlRow {
  const out: SqlRow = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value instanceof ArrayBuffer) out[key] = new Uint8Array(value)
    else if (ArrayBuffer.isView(value))
      out[key] = new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    else if (Array.isArray(value)) out[key] = Uint8Array.from(value as number[])
    else out[key] = value as SqlValue
  }
  return out
}

const sessions = Symbol('sessions')

/**
 * Store each JSON entry separately from the shell session. Monty's store
 * callback is synchronous, so a successful call writes through even if the
 * object disappears before the cell or the shell line finishes.
 */
export class DurableSessions extends RecordNamespaceStore {
  constructor(
    driver: DurableObjectSqlDriver,
    private readonly sql: DurableObjectStorageLike['sql'],
    private readonly scope: string,
  ) {
    super(new SqlRecordClient(driver, scope))
  }

  private prepare(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS mirage_code_values (
      scope TEXT NOT NULL, session TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(scope, session, key)) WITHOUT ROWID`)
  }

  backing(session: string) {
    return {
      entries: (): [string, string][] => {
        this.prepare()
        return this.sql
          .exec(
            'SELECT key, value FROM mirage_code_values WHERE scope = ? AND session = ?',
            this.scope,
            session,
          )
          .toArray()
          .map(({ key, value }) => [JSON.parse(String(key)) as string, String(value)])
      },
      write: (key: string, value: string): void => {
        this.sql.exec(
          'INSERT OR REPLACE INTO mirage_code_values (scope, session, key, value) VALUES (?, ?, ?, ?)',
          this.scope,
          session,
          JSON.stringify(key),
          value,
        )
      },
    }
  }

  override async delete(keys: readonly string[]): Promise<void> {
    this.prepare()
    for (const key of keys) {
      this.sql.exec(
        'DELETE FROM mirage_code_values WHERE scope = ? AND session = ?',
        this.scope,
        key,
      )
    }
    await super.delete(keys)
  }

  private forgetValues(): void {
    this.prepare()
    this.sql.exec('DELETE FROM mirage_code_values WHERE scope = ?', this.scope)
  }

  override async clear(): Promise<void> {
    this.forgetValues()
    await super.clear()
  }

  override async replaceAll(entries: Map<string, RecordFields>): Promise<void> {
    this.forgetValues()
    await super.replaceAll(entries)
  }
}

/** Use the object's own synchronous SQLite for its sessions' Code Mode values. */
export class SqlWorkspaceStateStore extends SqlStateStore {
  /** Scratch for the workspace's spools, on a driver whose Durable Object keeps some. */
  scratch(): SpoolFactory | null {
    return (this.driver as Partial<ScratchDriver>).scratch?.() ?? null
  }

  protected override makeSessions(workspaceId: string): NamespaceStore {
    if (this.driver instanceof DurableObjectSqlDriver)
      return this.driver[sessions](`${this.scope}${workspaceId}/sessions/`)
    return super.makeSessions(workspaceId)
  }
}

/**
 * A Durable Object's own SQLite (`ctx.storage`), as the sql mount's driver.
 *
 * The database is the object's: it outlives the object's memory, so a mount
 * on it keeps its files through hibernation, eviction and restarts. A batch
 * runs in `transactionSync`, all or nothing.
 */
export class DurableObjectSqlDriver implements SqlDriver, ScratchDriver {
  readonly dialect = SqlDialect.SQLITE
  readonly exclusive = true

  constructor(
    private readonly storage: DurableObjectStorageLike,
    readonly location = labelOf('durable-object', storage),
  ) {}

  [sessions](scope: string): DurableSessions {
    return new DurableSessions(this, this.storage.sql, scope)
  }

  scratch(): SpoolFactory {
    return objectScratch(this.storage)
  }

  query(sql: string, params: readonly SqlValue[] = []): Promise<SqlRow[]> {
    const cursor = this.storage.sql.exec(sql, ...params.map(bind))
    const iterator = cursor[Symbol.iterator]
    const rows =
      iterator === undefined ? cursor.toArray() : { [Symbol.iterator]: () => iterator.call(cursor) }
    return Promise.resolve(Array.from(rows, row))
  }

  batch(statements: readonly SqlStatement[]): Promise<void> {
    this.storage.transactionSync(() => {
      for (const s of statements) this.storage.sql.exec(s.sql, ...(s.params ?? []).map(bind))
    })
    return Promise.resolve()
  }

  close(): Promise<void> {
    return Promise.resolve()
  }
}

/** A D1 database, as the sql mount's driver; a batch is one D1 `batch`, all or nothing. */
export class D1SqlDriver implements SqlDriver {
  readonly dialect = SqlDialect.SQLITE
  readonly exclusive = false

  constructor(
    private readonly db: D1DatabaseLike,
    readonly location = labelOf('d1', db),
  ) {}

  async query(sql: string, params: readonly SqlValue[] = []): Promise<SqlRow[]> {
    const { results } = await this.db
      .prepare(sql)
      .bind(...params.map(bind))
      .all()
    return results.map(row)
  }

  async batch(statements: readonly SqlStatement[]): Promise<void> {
    await this.db.batch(
      statements.map((s) => this.db.prepare(s.sql).bind(...(s.params ?? []).map(bind))),
    )
  }

  close(): Promise<void> {
    return Promise.resolve()
  }
}
