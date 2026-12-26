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
  DEFAULT_CHUNK_SIZE,
  DIR,
  LAST_INO,
  MAX_SYNC_MTIME_NS,
  ROOT_INO,
  SCHEMA,
  SQL,
} from './constants.ts'
import { einval, enoent, enotdir } from '../../errors/fs.ts'
import { fitsArchive } from '../../io/sync_archive.ts'
import { PathSpec } from '../../types.ts'
import { systemDate } from '../../utils/clock.ts'
import { stampAfter } from '../../utils/dates.ts'
import { norm } from '../../utils/path.ts'
import { stripSlash } from '../../utils/slash.ts'
import type { SqlDriver, SqlRow, SqlStatement, SqlValue } from '../../vfs/sql/types.ts'
import { BackendClient } from '../api/base.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.core.sql.client')

// How many times each driver's tree lost or moved an entry, through any
// mount on it.
const STRUCTURE = new WeakMap<SqlDriver, number>()
// Driver version last accounted for by the client. A write outside it
// can move any ancestor and must retire the remembered folder too.
const OBSERVED = new WeakMap<SqlDriver, number>()
// The last time each driver's writes landed at, in nanoseconds, through
// any mount on it.
const STAMPS = new WeakMap<SqlDriver, bigint>()
// The drivers whose database a sync engine activated: their entries carry
// permission bits, links and mtime generations in `sync_attr`.
const SYNCED = new WeakSet<SqlDriver>()
// A statement that removes or moves an entry or an inode.
const RESHAPES = /DELETE FROM fs_(?:inode|dentry)|UPDATE fs_dentry/

/**
 * A sql mount's database: its driver, the folder of it the mount serves,
 * and the tables the ops read, made on the first statement with the
 * folder. Mirrors Python's `SqlClient`.
 */
export class SqlClient extends BackendClient {
  readonly driver: SqlDriver
  /** The folder of the database the mount serves, `/` for all of it. */
  readonly root: string
  /** The names the ops walk from the database's root to `root`. */
  readonly rootNames: readonly string[]
  private opened: Promise<number> | null = null

  constructor(driver: SqlDriver, root = '/') {
    super()
    this.driver = driver
    this.root = norm(root)
    const bare = stripSlash(this.root)
    this.rootNames = bare === '' ? [] : bare.split('/')
  }

  /**
   * The bytes one row of a file holds, as the database records it; the
   * tables, the root and the mount's folder are made first when the
   * database has none.
   */
  chunkSize(): Promise<number> {
    this.opened ??= this.open().catch((err: unknown) => {
      this.opened = null
      throw err
    })
    return this.opened
  }

  private async open(): Promise<number> {
    const now = Math.floor(systemDate().getTime() / 1000)
    await this.driver.batch([
      ...SCHEMA[this.driver.dialect].map((sql) => ({ sql })),
      { sql: SQL.seedRoot, params: [now] },
    ])
    const row = (await this.driver.query(SQL.chunkSize))[0]
    await this.folder()
    return Number(row?.value) || DEFAULT_CHUNK_SIZE
  }

  /**
   * The inode of the mount's folder, made again with its parents when gone,
   * so a snapshot of the whole database taken first restores beside it in
   * either order. A file standing at it is ENOTDIR.
   */
  async rootIno(): Promise<number> {
    await this.chunkSize()
    return this.folder()
  }

  // Each name of the folder in turn, made where the database has none, as
  // the root is: a directory inode and the entry naming it, its parent named
  // through its inode. A writer that makes one first holds its entry, so
  // this one's insert fails and it reads the entry instead. A synced
  // database refuses a folder its sync archive could not carry before
  // making any of it.
  private async folder(): Promise<number> {
    if (this.synced() && !fitsArchive(this.rootNames)) {
      throw einval(PathSpec.fromStrPath(this.root), 'the sync archive cannot carry this path')
    }
    let ino = ROOT_INO
    for (const name of this.rootNames) {
      const entry = (): Promise<SqlRow[]> => this.driver.query(SQL.entry, [ino, name])
      let row = (await entry())[0]
      if (row === undefined) {
        const now = Math.floor(systemDate().getTime() / 1000)
        try {
          await this.driver.batch([
            { sql: SQL.newInode, params: [DIR, 0, now, 0] },
            {
              sql: `INSERT INTO fs_dentry (name, parent_ino, ino)
                VALUES (?, (SELECT ino FROM fs_inode WHERE ino = ?), ${LAST_INO[this.driver.dialect]})`,
              params: [name, ino],
            },
          ])
        } catch (err) {
          if ((await entry())[0] === undefined) throw err
          logger.debug?.(`sql: ${this.root} was made by another writer first ${String(err)}`)
        }
        row = (await entry())[0]
      }
      if (row === undefined) throw enoent(PathSpec.fromStrPath(this.root))
      if (Number(row.mode) !== DIR) throw enotdir(PathSpec.fromStrPath(this.root))
      ino = Number(row.ino)
    }
    return ino
  }

  /** The rows one statement answers, once the tables are there. */
  async query(sql: string, params: readonly SqlValue[] = []): Promise<SqlRow[]> {
    await this.chunkSize()
    return this.driver.query(sql, params)
  }

  /**
   * Run `statements` in one transaction, once the tables are there. One
   * that removes or moves an entry moves `structure` on, before it runs and
   * once it has, so nothing read while it ran is kept.
   */
  async batch(statements: readonly SqlStatement[]): Promise<void> {
    if (statements.length === 0) return
    await this.chunkSize()
    const reshapes = statements.some((statement) => RESHAPES.test(statement.sql))
    if (!reshapes) {
      const before = this.driver.readVersion
      await this.driver.batch(statements)
      if (
        before !== undefined &&
        OBSERVED.get(this.driver) === before &&
        this.driver.readVersion === before + 1
      )
        OBSERVED.set(this.driver, before + 1)
      return
    }
    this.reshaped()
    try {
      await this.driver.batch(statements)
    } finally {
      this.reshaped()
    }
  }

  /**
   * A count that moves whenever the driver's tree loses or moves an entry:
   * what a path resolved to is as it was only while this reads the same.
   */
  structure(): number {
    const mark = STRUCTURE.get(this.driver) ?? 0
    const version = this.driver.readVersion
    if (version === undefined || OBSERVED.get(this.driver) === version) return mark
    OBSERVED.set(this.driver, version)
    STRUCTURE.set(this.driver, mark + 1)
    return mark + 1
  }

  /** Mark the tree as having lost or moved an entry. */
  reshaped(): void {
    STRUCTURE.set(this.driver, this.structure() + 1)
  }

  /**
   * Whether a sync engine activated the database: its `sync_attr` table
   * then holds the permission bits, links and mtime generations the ops read
   * and write. An unsynced or Postgres database has no such table.
   */
  synced(): boolean {
    return SYNCED.has(this.driver)
  }

  /** Mark the database as synced, once its sync tables are there. */
  markSynced(): void {
    if (!this.synced()) {
      STAMPS.delete(this.driver)
      SYNCED.add(this.driver)
    }
  }

  /**
   * The time a write lands at, in nanoseconds: now, past every time a mount
   * on the driver gave a write before and past `floor`. A synced store keeps
   * future inode stamps local to that inode and advances its shared clock
   * stamp within the archive range.
   *
   * @param floor a time the write must land past, in nanoseconds
   */
  stamped(floor = 0n): bigint {
    const last = STAMPS.get(this.driver) ?? 0n
    if (!this.synced()) {
      const ns = stampAfter(last > floor ? last : floor)
      STAMPS.set(this.driver, ns)
      return ns
    }
    let wall = stampAfter(last)
    if (wall > MAX_SYNC_MTIME_NS) wall = last < MAX_SYNC_MTIME_NS ? last + 1n : 1n
    STAMPS.set(this.driver, wall)
    return floor < MAX_SYNC_MTIME_NS && floor >= wall ? floor + 1n : wall
  }
}
