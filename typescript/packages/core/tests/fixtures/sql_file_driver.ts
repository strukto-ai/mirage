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

import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import {
  SqlDialect,
  type SqlRow,
  type SqlStatement,
  type SyncSqlDriver,
} from '../../src/vfs/sql/types.ts'

/** A file-backed SQLite driver; `hook` sees each batch before it runs and may change the database or fail it. */
export interface TestDriver extends SyncSqlDriver {
  readonly db: DatabaseSync
  readonly seen: string[]
  hook: ((statements: readonly SqlStatement[]) => void) | null
}

/** A WAL, full-sync SQLite database at `path` behind the SQL driver contract, as a synced mount opens one. */
export function fileDriver(path: string): TestDriver {
  const db = new DatabaseSync(path)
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
      if (db.isOpen) db.close()
      return Promise.resolve()
    },
  }
  return driver
}
