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

import type { SqlAccessor } from '../../accessor/sql.ts'
import { FileStat, FileType, LINK_TARGET_KEY } from '../../types.ts'
import { isoToEpoch } from '../../utils/dates.ts'
import { contentTypeForPath } from '../../utils/filetype.ts'
import { gnuBasename } from '../../utils/path.ts'
import type { SqlRow, SqlStatement, SqlValue } from '../../vfs/sql/types.ts'
import type { INODE_COLUMNS } from './constants.ts'
import { DIR, FILE, LAST_INO, LINK, MAX_PARAMS, SQL, subdirsOf } from './constants.ts'
import { tokenOf } from './fingerprint.ts'

/** One `fs_inode` row. Mirrors Python's `Inode`. */
export interface Inode {
  readonly ino: number
  /** The type bits: `DIR`, `FILE`, or `LINK` in a synced database. */
  readonly mode: number
  readonly size: number
  readonly mtime: number
  readonly mtimeNsec: number
}

/** A time as `fs_inode` keeps it: whole seconds since the epoch and the nanoseconds past them. */
export type Stamp = readonly [seconds: number, nanoseconds: number]

/**
 * The inode `row` holds under column names `prefix` starts, or null when the
 * row has none (a name the walk did not find). A driver may answer a number
 * as text (Postgres BIGINT), so each is read as a number.
 */
export function inodeOf(row: SqlRow | undefined, prefix = ''): Inode | null {
  const ino = row?.[`${prefix}ino`]
  if (row === undefined || ino === null || ino === undefined) return null
  const n = (column: (typeof INODE_COLUMNS)[number]): number => Number(row[prefix + column] ?? 0)
  return {
    ino: n('ino'),
    mode: n('mode'),
    size: n('size'),
    mtime: n('mtime'),
    mtimeNsec: n('mtime_nsec'),
  }
}

export function isDir(node: Inode): boolean {
  return node.mode === DIR
}

export function isFile(node: Inode): boolean {
  return node.mode === FILE
}

export function isLink(node: Inode): boolean {
  return node.mode === LINK
}

/** What a synced database's `sync_attr` holds for an inode. Mirrors Python's `SyncAttr`. */
export interface SyncAttr {
  /** The permission bits, or null when none were set. */
  readonly perm: number | null
  /** A link's target, or null for any other entry. */
  readonly target: string | null
}

/**
 * The `sync_attr` rows of `nodes`, by inode; none unless the database is
 * synced, so an unsynced or Postgres mount never names the table. Mirrors
 * Python's `sync_attrs`.
 */
export async function syncAttrs(
  accessor: SqlAccessor,
  nodes: readonly Inode[],
): Promise<Map<number, SyncAttr>> {
  const attrs = new Map<number, SyncAttr>()
  if (!accessor.synced()) return attrs
  const inos = nodes.map((node) => node.ino)
  for (let i = 0; i < inos.length; i += MAX_PARAMS) {
    const batch = inos.slice(i, i + MAX_PARAMS)
    const slots = batch.map(() => '?').join(', ')
    const rows = await accessor.query(
      `SELECT ino, perm, link_target FROM sync_attr WHERE ino IN (${slots})`,
      batch,
    )
    for (const row of rows) {
      attrs.set(Number(row.ino), {
        perm: row.perm === null || row.perm === undefined ? null : Number(row.perm),
        target:
          row.link_target === null || row.link_target === undefined
            ? null
            : String(row.link_target),
      })
    }
  }
  return attrs
}

/**
 * Now, as `fs_inode` keeps a time: past every time the mount's driver gave a
 * write before, and past `after`'s own, so a rewrite always moves its file's
 * time, whichever driver or process last wrote it.
 *
 * @param accessor the mount whose database is written
 * @param after the inode the write lands on, as read
 */
export function nowStamp(accessor: SqlAccessor, after: Inode | null = null): Stamp {
  const floor = after === null ? 0n : BigInt(after.mtime) * 1_000_000_000n + BigInt(after.mtimeNsec)
  const ns = accessor.stamped(floor)
  return [Number(ns / 1_000_000_000n), Number(ns % 1_000_000_000n)]
}

/** The stamp an ISO time names, to the nanosecond its fraction gives; one
 * with no offset is UTC. */
export function stampOf(iso: string): Stamp {
  const seconds = isoToEpoch(iso)
  const fraction = /\.(\d+)/.exec(iso)?.[1] ?? ''
  return [seconds, Number(fraction.padEnd(9, '0').slice(0, 9))]
}

/** A stamp as ISO text: whole seconds, or six fraction digits, as Python's `to_iso_z` writes it. */
export function isoOf(seconds: number, nanoseconds: number): string {
  const whole = new Date(seconds * 1000).toISOString().replace('.000Z', '')
  const micros = Math.floor(nanoseconds / 1000)
  return micros === 0 ? `${whole}Z` : `${whole}.${String(micros).padStart(6, '0')}Z`
}

/**
 * What `stat` answers for the inode at mount path `p`: its type, size, mtime
 * and link count, a folder's being 2 and one per folder `subdirs` says it
 * holds. A synced database's `attr` adds the permission bits and a link's
 * target. Mirrors Python's `inode_stat`.
 */
export function inodeStat(
  p: string,
  node: Inode,
  subdirs: number | null = 0,
  attr: SyncAttr | null = null,
): FileStat {
  const common = {
    name: gnuBasename(p),
    modified: isoOf(node.mtime, node.mtimeNsec),
    mode: attr?.perm ?? null,
  }
  if (isDir(node)) {
    return new FileStat({
      ...common,
      type: FileType.DIRECTORY,
      nlink: subdirs === null ? null : 2 + subdirs,
    })
  }
  if (isLink(node)) {
    const target = attr?.target ?? null
    return new FileStat({
      ...common,
      type: FileType.SYMLINK,
      size: node.size,
      nlink: 1,
      extra: target === null ? {} : { [LINK_TARGET_KEY]: target },
    })
  }
  return new FileStat({
    ...common,
    type: FileType.FILE,
    size: node.size,
    fingerprint: tokenOf(node.ino, node.mtime, node.mtimeNsec),
    content: contentTypeForPath(p),
    nlink: 1,
  })
}

/** How many folders sit directly in each folder of `nodes`, by inode; a
 * folder holding none is left out. Mirrors Python's `subdir_counts`. */
export async function subdirCounts(
  accessor: SqlAccessor,
  nodes: readonly Inode[],
): Promise<Map<number, number>> {
  const inos = nodes.filter(isDir).map((node) => node.ino)
  const counts = new Map<number, number>()
  for (let i = 0; i < inos.length; i += MAX_PARAMS) {
    const batch = inos.slice(i, i + MAX_PARAMS)
    for (const row of await accessor.query(subdirsOf(batch.length), batch)) {
      counts.set(Number(row.parent_ino ?? 0), Number(row.subdirs ?? 0))
    }
  }
  return counts
}

/**
 * An inode as a statement names it: by number once it is known, else by the
 * entry a statement earlier in the same batch made for it.
 */
export interface InoRef {
  readonly sql: string
  readonly params: readonly SqlValue[]
}

/** The inode numbered `ino`, written into the statement: an integer the database gave. */
export function byIno(ino: number): InoRef {
  return { sql: String(Math.trunc(ino)), params: [] }
}

/** The inode the entry `name` under `parent` holds. */
export function byEntry(parent: InoRef, name: string): InoRef {
  return {
    sql: `(SELECT ino FROM fs_dentry WHERE parent_ino = ${parent.sql} AND name = ?)`,
    params: [...parent.params, name],
  }
}

/**
 * A new inode of `mode` and `size` bytes, and the entry that names it `name`
 * under `parent`, as two statements of one batch: the entry takes the number
 * the inode was just given. The parent is named through its inode, so a
 * parent another writer removed since the lookup leaves the entry no parent,
 * which its column refuses, and the batch fails whole rather than strand it.
 * The parent's mtime moves to `stamp`, as a folder's does when an entry is
 * made in it.
 */
export function makeNode(
  accessor: SqlAccessor,
  parent: InoRef,
  name: string,
  mode: number,
  size: number,
  stamp: Stamp,
): SqlStatement[] {
  const [seconds, nanoseconds] = stamp
  return [
    {
      sql: SQL.newInode,
      params: [mode, size, seconds, nanoseconds],
    },
    {
      sql: `INSERT INTO fs_dentry (name, parent_ino, ino)
        VALUES (?, (SELECT ino FROM fs_inode WHERE ino = ${parent.sql}),
          ${LAST_INO[accessor.driver.dialect]})`,
      params: [name, ...parent.params],
    },
    touched(parent, stamp),
  ]
}

/** Set the inode's mtime to `stamp`, as a folder's moves when an entry in it
 * is made, removed or renamed. */
export function touched(ino: InoRef, [seconds, nanoseconds]: Stamp): SqlStatement {
  return {
    sql: `UPDATE fs_inode SET mtime = ?, mtime_nsec = ? WHERE ino = ${ino.sql}`,
    params: [seconds, nanoseconds, ...ino.params],
  }
}

/**
 * Set the inode's size, and its mtime to `stamp`, landing only on the inode as
 * `node` read it: a size or mtime another writer changed since leaves the size
 * NULL, which its column refuses, so the batch fails whole and the caller reads
 * the file again.
 */
export function resizedFrom(
  node: Inode,
  size: number,
  [seconds, nanoseconds]: Stamp,
): SqlStatement {
  return {
    sql: `UPDATE fs_inode SET
      size = CASE WHEN size = ? AND mtime = ? AND mtime_nsec = ? THEN CAST(? AS BIGINT) END,
      mtime = ?, mtime_nsec = ? WHERE ino = ${byIno(node.ino).sql}`,
    params: [node.size, node.mtime, node.mtimeNsec, size, seconds, nanoseconds],
  }
}

/**
 * One multi-row INSERT per run of `rows` that fits `MAX_PARAMS`: `head` is the
 * statement up to VALUES, `row` one row's placeholders, and each entry of
 * `rows` that row's parameters.
 */
export function insertRows(
  head: string,
  row: string,
  rows: readonly (readonly SqlValue[])[],
): SqlStatement[] {
  const width = rows[0]?.length ?? 1
  const per = Math.max(1, Math.floor(MAX_PARAMS / width))
  const out: SqlStatement[] = []
  for (let i = 0; i < rows.length; i += per) {
    const run = rows.slice(i, i + per)
    out.push({ sql: `${head} VALUES ${run.map(() => row).join(', ')}`, params: run.flat() })
  }
  return out
}

// The row's inode is one no entry names.
function unnamed(table: string): string {
  return `NOT EXISTS (SELECT 1 FROM fs_dentry d WHERE d.ino = ${table}.ino)`
}

/**
 * After the entries naming `inos` were removed: each inode no entry names any
 * more, its bytes, and on a synced database its `sync_attr` row. One an entry
 * still names keeps everything: a directory something was written under
 * since, whose guarded removal kept its entry, or a file another writer
 * moved, whose entry the removal missed.
 *
 * @param accessor the database the entries were removed from
 * @param inos the inodes the removed entries named
 */
export function dropInodes(accessor: SqlAccessor, inos: readonly number[]): SqlStatement[] {
  const tables = accessor.synced() ? ['fs_data', 'sync_attr', 'fs_inode'] : ['fs_data', 'fs_inode']
  const out: SqlStatement[] = []
  for (let i = 0; i < inos.length; i += 500) {
    const list = inos
      .slice(i, i + 500)
      .map((ino) => byIno(ino).sql)
      .join(', ')
    for (const table of tables) {
      out.push({ sql: `DELETE FROM ${table} WHERE ino IN (${list}) AND ${unnamed(table)}` })
    }
  }
  return out
}

/** The inode numbered `ino` as it is now, wherever an entry has it, or null once it is gone. */
export async function inodeAt(accessor: SqlAccessor, ino: number): Promise<Inode | null> {
  return inodeOf((await accessor.query(SQL.inode, [ino]))[0])
}
