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
import { eisdir, einval, enoent, enotdir, listingError } from '../../errors/fs.ts'
import { ARCHIVE_PATH_BYTES, fitsArchive } from '../../io/sync_archive.ts'
import type { FsError } from '../../errors/types.ts'
import type { PathSpec } from '../../types.ts'
import { norm } from '../../utils/path.ts'
import { stripSlash } from '../../utils/slash.ts'
import { INODE_COLUMNS, MAX_COLUMNS, MAX_PARAMS, ROOT_INO } from './constants.ts'
import { byIno, inodeOf, isDir, isLink, type Inode, type InoRef } from './inode.ts'
import type { SqlDriver } from '../../vfs/sql/types.ts'

/**
 * A mount path resolved one name at a time from the mount's folder.
 * `chain[0]` is the folder and `chain[i]` the inode the first `i` names
 * reach, null from the first name the tree does not hold (or that a file
 * stands above), and all null when the folder is gone. Mirrors Python's
 * `Walk`.
 */
export interface Walk {
  /** The normalized mount path. */
  readonly p: string
  readonly names: readonly string[]
  readonly chain: readonly (Inode | null)[]
}

/**
 * The folder a driver's last walk went through: its names from the
 * database's root, the inode each reaches, the root's first, and the
 * accessor's `structure` when it was read. Mirrors Python's `Folder`.
 */
interface Folder {
  readonly mark: number
  readonly names: readonly string[]
  readonly chain: readonly Inode[]
}

// The last folder walked on each driver that is its database's only writer.
// Nothing else moves that folder, so the next path through it asks for its
// last name alone, as a kernel's dentry cache answers the names above.
const FOLDERS = new WeakMap<SqlDriver, Folder>()

// A stat and a read can share the last walk. A series of PATH probes
// under a missing directory can share the same miss. Hold just one chain
// per mount, never file bytes, and only until the driver sees a write.
const WALKS = new WeakMap<SqlAccessor, readonly [number, Walk, number]>()

/** The names a normalized mount path walks from the root. */
export function namesOf(p: string): string[] {
  const bare = stripSlash(p)
  return bare === '' ? [] : bare.split('/')
}

// SQLite joins at most this many tables in one query.
const MAX_JOIN_TABLES = 64

// One query walks as many names as its limits allow: every inode column for
// the start and each name within `MAX_COLUMNS`, two tables a name past the
// start within `MAX_JOIN_TABLES`, one parameter a name within `MAX_PARAMS`.
// The columns bind first, at 19 names. A deeper path walks on from where the
// last query stopped.
const NAMES_PER_QUERY = Math.min(
  Math.floor(MAX_COLUMNS / INODE_COLUMNS.length) - 1,
  Math.floor((MAX_JOIN_TABLES - 1) / 2),
  MAX_PARAMS,
)

// One statement per depth (at most NAMES_PER_QUERY + 1), shared by
// every folder so a prepared statement can serve another starting inode.
const WALK_SQL = new Map<number, string>()

function walkSql(levels: number): string {
  const held = WALK_SQL.get(levels)
  if (held !== undefined) return held
  const select: string[] = []
  const joins: string[] = []
  for (let i = 0; i < levels; i++) {
    const at = String(i)
    select.push(...INODE_COLUMNS.map((c) => `n${at}.${c} AS l${at}_${c}`))
    if (i > 0) {
      const up = String(i - 1)
      joins.push(
        `LEFT JOIN fs_dentry d${at} ON d${at}.parent_ino = n${up}.ino AND d${at}.name = ?`,
        `LEFT JOIN fs_inode n${at} ON n${at}.ino = d${at}.ino`,
      )
    }
  }
  const sql = `SELECT ${select.join(', ')} FROM fs_inode n0 ${joins.join(' ')}
    WHERE n0.ino = ?`
  WALK_SQL.set(levels, sql)
  return sql
}

// The inode `from` and the inode each of `names` reaches below it in turn,
// null from the first miss, in one query: each level joins the entry under
// the inode above it.
async function walkFrom(
  accessor: SqlAccessor,
  from: number,
  names: readonly string[],
): Promise<(Inode | null)[]> {
  const levels = names.length + 1
  const row = (await accessor.query(walkSql(levels), [...names, from]))[0]
  return Array.from({ length: levels }, (_, i) => inodeOf(row, `l${String(i)}_`))
}

/**
 * Resolve `path` from the database's root through the mount's folder,
 * `NAMES_PER_QUERY` names a query, so the database walks every name and
 * answers every inode on the way, and a miss stops the chain where it
 * happens. Mirrors Python's `walk`.
 */
export async function walk(accessor: SqlAccessor, path: PathSpec | string): Promise<Walk> {
  const p = norm(typeof path === 'string' ? path : path.mountPath)
  const { driver } = accessor
  const version = driver.exclusive ? driver.readVersion : undefined
  if (version === undefined) return resolveWalk(accessor, p)
  const held = WALKS.get(accessor)
  if (held?.[0] === version) {
    const [, last, missing] = held
    if (last.p === p) return last
    if (missing > 0) {
      const names = namesOf(p)
      if (last.names.slice(0, missing).every((name, i) => names[i] === name)) {
        const chain = [...last.chain.slice(0, missing), ...names.slice(missing - 1).map(() => null)]
        return { p, names, chain }
      }
    }
  }
  const result = await resolveWalk(accessor, p)
  const missing = result.chain.indexOf(null)
  if (missing !== 0 && driver.readVersion === version && driver.exclusive)
    WALKS.set(accessor, [version, result, missing])
  return result
}

async function resolveWalk(accessor: SqlAccessor, p: string): Promise<Walk> {
  const names = namesOf(p)
  const all = [...accessor.rootNames, ...names]
  const skip = accessor.rootNames.length
  const { driver } = accessor
  const remembers = driver.exclusive && names.length > 0
  const mark = accessor.structure()
  const kept = remembers ? FOLDERS.get(driver) : undefined
  if (
    kept?.mark === mark &&
    kept.names.length === all.length - 1 &&
    kept.names.every((name, i) => name === all[i])
  ) {
    const above = kept.chain[kept.chain.length - 1]
    if (above !== undefined) {
      const [parent, leaf] = await walkFrom(accessor, above.ino, all.slice(-1))
      if (
        parent !== null &&
        parent !== undefined &&
        isDir(parent) &&
        accessor.structure() === mark
      ) {
        return { p, names, chain: [...kept.chain.slice(0, -1), parent, leaf ?? null].slice(skip) }
      }
    }
    FOLDERS.delete(driver)
  }
  let whole = await walkAll(accessor, all)
  // The mount's folder always stands: one gone since is made again, as the
  // first op made it, and a file standing at it is ENOTDIR.
  if (!standing(whole.slice(skip))) {
    await accessor.rootIno()
    whole = await walkAll(accessor, all)
  }
  const from = whole.slice(skip)
  // Gone again since it was made: every name misses.
  if (!standing(from)) return { p, names, chain: from.map(() => null) }
  if (remembers && accessor.structure() === mark) {
    const chain = whole
      .slice(0, all.length)
      .filter((node): node is Inode => node !== null && isDir(node))
    if (chain.length === all.length) FOLDERS.set(driver, { mark, names: all.slice(0, -1), chain })
  }
  return { p, names, chain: from }
}

// Whether the walk found the mount's folder a directory.
function standing(chain: readonly (Inode | null)[]): boolean {
  const top = chain[0] ?? null
  return top !== null && isDir(top)
}

// The inode each of `names` reaches from the database's root.
async function walkAll(accessor: SqlAccessor, names: readonly string[]): Promise<(Inode | null)[]> {
  const chain = await walkFrom(accessor, ROOT_INO, names.slice(0, NAMES_PER_QUERY))
  for (let at = NAMES_PER_QUERY; at < names.length; at += NAMES_PER_QUERY) {
    const part = names.slice(at, at + NAMES_PER_QUERY)
    const last = chain[chain.length - 1] ?? null
    if (last === null) chain.push(...part.map(() => null))
    else chain.push(...(await walkFrom(accessor, last.ino, part)).slice(1))
  }
  return chain
}

/** The inode the whole path reaches, or null. */
export function target(w: Walk): Inode | null {
  return w.chain[w.names.length] ?? null
}

/** The directory that holds the path's last name, or null. */
export function parentOf(w: Walk): Inode | null {
  return w.names.length === 0 ? null : (w.chain[w.names.length - 1] ?? null)
}

/** The parent as a statement names it; the walk must have found it. */
export function parentRef(w: Walk): InoRef {
  return byIno(parentOf(w)?.ino ?? ROOT_INO)
}

/** The path's last name; empty for the root. */
export function leaf(w: Walk): string {
  return w.names[w.names.length - 1] ?? ''
}

// The first error resolving the path's parents meets: a name the tree does
// not hold is ENOENT, a plain file where a directory has to be ENOTDIR, at any
// depth, as open(2) and rename(2) resolve a path. The mount's folder gone is
// ENOENT whatever the path, `/` included, so no entry lands outside it.
function brokenParent(w: Walk, spec: PathSpec): FsError | null {
  if ((w.chain[0] ?? null) === null) return enoent(spec)
  for (let i = 1; i < w.names.length; i++) {
    const node = w.chain[i]
    if (node === null || node === undefined) return enoent(spec)
    if (!isDir(node)) return enotdir(spec)
  }
  return null
}

/**
 * Refuse a path whose parents are not all directories: every op that makes
 * an entry (write, create, mkdir, rename, copy, truncate) creates none of
 * them, which is `mkdir -p`'s job. Mirrors Python's `check_dest_parents`.
 */
export function checkDestParents(w: Walk, spec: PathSpec): void {
  const broken = brokenParent(w, spec)
  if (broken !== null) throw broken
}

// Every path below an inode, relative to it.
const PATHS_BELOW = `WITH RECURSIVE below (ino, rel) AS (
    SELECT ino, name FROM fs_dentry WHERE parent_ino = ?
    UNION ALL
    SELECT d.ino, b.rel || '/' || d.name
    FROM fs_dentry d JOIN below b ON d.parent_ino = b.ino)
  SELECT rel FROM below`

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength
}

/** Every path below `ino`, relative to it. Mirrors Python's `paths_below`. */
export async function pathsBelow(accessor: SqlAccessor, ino: number): Promise<string[]> {
  const rows = await accessor.query(PATHS_BELOW, [ino])
  return rows.map((row) => String(row.rel))
}

// The UTF-8 byte length of the path from the database's root, as a sync
// archive names it.
function archivePathBytes(accessor: SqlAccessor, w: Walk): number {
  return utf8Bytes([...accessor.rootNames, ...w.names].join('/'))
}

/**
 * Refuse, on a synced database, a path its sync archive or replica could not
 * carry (see `fitsArchive`), so every hydrate can still encode the tree.
 * Mirrors Python's `check_archive_path`.
 */
export function checkArchivePath(accessor: SqlAccessor, w: Walk, spec: PathSpec): void {
  if (accessor.synced() && !fitsArchive([...accessor.rootNames, ...w.names])) {
    throw einval(spec, 'the sync archive cannot carry this path')
  }
}

/**
 * Refuse, on a synced database, moving directory `ino` where a path below it
 * would pass `ARCHIVE_PATH_BYTES`. A move that does not lengthen the
 * directory's path reads nothing. Mirrors Python's `check_archive_move`.
 */
export async function checkArchiveMove(
  accessor: SqlAccessor,
  from: Walk,
  to: Walk,
  ino: number,
  spec: PathSpec,
): Promise<void> {
  if (!accessor.synced()) return
  const at = archivePathBytes(accessor, to)
  if (at <= archivePathBytes(accessor, from)) return
  const below = await pathsBelow(accessor, ino)
  const deepest = below.reduce((most, rel) => Math.max(most, utf8Bytes(rel)), 0)
  if (deepest > 0 && at + 1 + deepest > ARCHIVE_PATH_BYTES) {
    throw einval(spec, 'the sync archive cannot carry this path')
  }
}

/** Refuse a backend link for an operation that would follow it. */
export function refuseLink(node: Inode, spec: PathSpec): void {
  if (isLink(node)) throw enoent(spec)
}

/** Check an entry for an operation on regular file data. */
export function checkFileOperand(node: Inode, spec: PathSpec): void {
  if (isDir(node)) throw eisdir(spec)
  refuseLink(node, spec)
}

/** Check the entry when a write would use an existing inode. */
export function checkWriteTarget(w: Walk, spec: PathSpec): void {
  const node = target(w)
  if (node !== null) checkFileOperand(node, spec)
}

/**
 * The error a lookup of a path the walk did not reach answers: a plain file
 * above it is ENOTDIR (`cat a.txt/x`), anything else ENOENT. Mirrors Python's
 * `lookup_error`.
 */
export function lookupError(w: Walk, spec: PathSpec): FsError {
  return brokenParent(w, spec) ?? enoent(spec)
}

/** The inode the path names, or the error its lookup answers. */
export function found(w: Walk, spec: PathSpec): Inode {
  const node = target(w)
  if (node === null) throw lookupError(w, spec)
  return node
}

/** The error listing a path that is no directory answers, off the walk. */
export function notListable(w: Walk, spec: PathSpec): Promise<FsError> {
  const at = new Map<string, Inode | null>()
  w.names.forEach((_, i) => at.set(`/${w.names.slice(0, i + 1).join('/')}`, w.chain[i + 1] ?? null))
  const node = (k: string): Inode | null => at.get(k) ?? null
  return listingError(
    spec,
    w.p,
    (k) => {
      const n = node(k)
      return n !== null && !isDir(n)
    },
    (k) => {
      const n = node(k)
      return n !== null && isDir(n)
    },
  )
}
