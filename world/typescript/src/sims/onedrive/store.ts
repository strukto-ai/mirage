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

import type { DatabaseSync } from 'node:sqlite'
import { BYTES, all, bytes, exec, one, transaction } from '../../engine/index.ts'
import type { Clock, JsonValue, Minter } from '../../engine/index.ts'
import { DEFAULT_DRIVE, ENRICH_MARKER, OFFICE_EXTENSIONS, SITE_ID } from './config.ts'
import { ConflictError, QueryError } from './odata.ts'
import { baseName, dirName, joinPath, norm } from './paths.ts'

// The run's file over node:sqlite (engine sql.ts). The tables are the ones
// schema.sql declares.
export type Db = DatabaseSync

export interface FileRow {
  drive: string
  path: string
  content: Uint8Array
  size: number
  ctag: string
  etag: string
  modified: string
  seq: number
}

export interface VersionRow {
  drive: string
  path: string
  versionId: string
  modified: string
  content: Uint8Array
  seq: number
}

export interface UploadRow {
  token: string
  drive: string
  path: string
  buffer: Uint8Array
  behavior: string
  seq: number
}

export interface SiteRow {
  id: string
  name: string
  displayName: string
  webUrl: string
  seq: number
}

export interface DriveRow {
  key: string
  siteId: string
  name: string
  driveType: string
  isDefault: number
  seq: number
}

export interface Ctx0 {
  db: Db
  tenant: string
  clock: Clock
  minter: Minter
}

const FILE = 'SELECT drive, path, content, size, ctag, etag, modified, seq FROM GraphFile'
const VERSION = 'SELECT drive, path, versionId, modified, content, seq FROM GraphVersion'

// Exact UTF-8 BINARY prefix bounds for every descendant under `dir`: ASCII
// '/' (0x2F) is immediately followed by '0' (0x30), so
// `path >= dir + '/' AND path < dir + '0'` matches `path.startsWith(dir + '/')`
// with no LIKE wildcards and case-sensitive equality matching fileAt/dirAt.
function subtreeRange(dir: string): [string, string] {
  return [`${dir}/`, `${dir}0`]
}

function atomicWrite<T>(ctx: Ctx0, body: () => T): T {
  const outer = !ctx.db.isTransaction
  const savedMinter = outer ? ctx.minter.snapshot() : null
  // Only snapshot tick-driven clocks; restoring a wall-running clock would
  // discard elapsed wall time on rollback.
  const savedClock = outer && !ctx.clock.running ? ctx.clock.snapshot() : null
  try {
    return transaction(ctx.db, body)
  } catch (err: unknown) {
    if (savedMinter !== null) ctx.minter.load(savedMinter)
    if (savedClock !== null) ctx.clock.load(savedClock)
    throw err
  }
}

function recordHigh(ctx: Ctx0, table: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) return
  exec(
    ctx.db,
    'INSERT INTO GraphSeq (tenant, name, high) VALUES (?, ?, ?) ' +
      'ON CONFLICT(tenant, name) DO UPDATE SET high = MAX(high, excluded.high)',
    ctx.tenant,
    table,
    value,
  )
}

const TAG_NUM_RE = /^(?:c:)?.*-tag(\d+)$/

function tagNumber(value: string): number | null {
  const hit = TAG_NUM_RE.exec(value)
  if (hit === null) return null
  const n = Number(hit[1])
  return Number.isSafeInteger(n) && n >= 0 ? n : null
}

// Initialize the tenant's tag high-water mark once from existing GraphFile
// rows when `afterRows` did not populate `GraphSeq('tag')` (e.g., direct
// SQLite inserts). Steady-state reservations and allocations stay O(1).
function ensureTagHigh(ctx: Ctx0): number {
  const hist = one<{ n: number }>(
    ctx.db,
    'SELECT high AS n FROM GraphSeq WHERE tenant = ? AND name = ?',
    ctx.tenant,
    'tag',
  )
  if (hist !== null) return hist.n
  let histMax = 0
  for (const row of all<{ etag: string; ctag: string }>(
    ctx.db,
    'SELECT etag, ctag FROM GraphFile WHERE tenant = ?',
    ctx.tenant,
  )) {
    const e = tagNumber(row.etag)
    const c = tagNumber(row.ctag)
    if (e !== null && e > histMax) histMax = e
    if (c !== null && c > histMax) histMax = c
  }
  recordHigh(ctx, 'tag', histMax)
  return histMax
}

function recordFileTags(ctx: Ctx0, etag: string, ctag: string): void {
  ensureTagHigh(ctx)
  const e = tagNumber(etag)
  if (e !== null) recordHigh(ctx, 'tag', e)
  const c = tagNumber(ctag)
  if (c !== null) recordHigh(ctx, 'tag', c)
}

function recordTokenHigh(ctx: Ctx0, table: string, prefix: string, token: string): void {
  if (!token.startsWith(prefix)) return
  const suffix = token.slice(prefix.length)
  if (!/^\d+$/.test(suffix)) return
  const n = Number(suffix)
  if (Number.isSafeInteger(n) && n >= 0) recordHigh(ctx, table, n)
}

function nextTag(ctx: Ctx0, drive: string): string {
  const histMax = ensureTagHigh(ctx)
  const snap = ctx.minter.snapshot()
  const current = Math.max(snap[''] ?? 0, snap.tag ?? 0)
  const floor = Math.max(current, histMax)
  if (
    !Number.isSafeInteger(histMax) ||
    !Number.isSafeInteger(floor) ||
    floor >= Number.MAX_SAFE_INTEGER
  ) {
    throw new QueryError('invalidRequest', 'Sequence overflow in tag')
  }
  const n = ctx.minter.next('tag', histMax)
  if (!Number.isSafeInteger(n)) {
    throw new QueryError('invalidRequest', 'Sequence overflow in tag')
  }
  recordHigh(ctx, 'tag', n)
  return `${drive}-tag${String(n)}`
}

// Allocate the next sequence number strictly above any live or historical
// high-water mark for `table`, refusing overflow before writing so SQLite
// never stores a row that node:sqlite cannot read back as a safe JS integer.
function nextSeq(ctx: Ctx0, table: string, kind: string, minFloor = 0): number {
  const live = one<{ n: number | null }>(
    ctx.db,
    `SELECT MAX(seq) AS n FROM ${table} WHERE tenant = ?`,
    ctx.tenant,
  )
  const hist = one<{ n: number | null }>(
    ctx.db,
    'SELECT high AS n FROM GraphSeq WHERE tenant = ? AND name = ?',
    ctx.tenant,
    table,
  )
  const snap = ctx.minter.snapshot()
  const current = Math.max(snap[''] ?? 0, snap[kind] ?? 0)
  const liveMax = live?.n ?? 0
  const histMax = hist?.n ?? 0
  const baseMax = Math.max(liveMax, histMax, minFloor)
  const floor = Math.max(current, baseMax)
  if (
    !Number.isSafeInteger(liveMax) ||
    !Number.isSafeInteger(histMax) ||
    !Number.isSafeInteger(floor) ||
    floor >= Number.MAX_SAFE_INTEGER
  ) {
    throw new QueryError('invalidRequest', `Sequence overflow in ${table}`)
  }
  const next = ctx.minter.next(kind, baseMax)
  if (!Number.isSafeInteger(next)) {
    throw new QueryError('invalidRequest', `Sequence overflow in ${table}`)
  }
  recordHigh(ctx, table, next)
  return next
}

function nextTokenSeq(
  ctx: Ctx0,
  table: string,
  kind: string,
  prefix: string,
): { seq: number; token: string } {
  let n = nextSeq(ctx, table, kind)
  while (
    one(
      ctx.db,
      `SELECT 1 FROM ${table} WHERE tenant = ? AND token = ?`,
      ctx.tenant,
      `${prefix}${String(n)}`,
    ) !== null
  ) {
    n = nextSeq(ctx, table, kind, n)
  }
  return { seq: n, token: `${prefix}${String(n)}` }
}

export async function sitesOf(db: Db, tenant: string): Promise<SiteRow[]> {
  return all<SiteRow>(
    db,
    'SELECT id, name, displayName, webUrl, seq FROM GraphSite WHERE tenant = ? ORDER BY seq',
    tenant,
  )
}

export async function siteById(db: Db, tenant: string, id: string): Promise<SiteRow | null> {
  return one<SiteRow>(
    db,
    'SELECT id, name, displayName, webUrl, seq FROM GraphSite WHERE tenant = ? AND id = ?',
    tenant,
    id,
  )
}

export async function hasSeededSites(db: Db, tenant: string): Promise<boolean> {
  return one(db, 'SELECT 1 FROM GraphSite WHERE tenant = ? LIMIT 1', tenant) !== null
}

export async function driveRows(db: Db, tenant: string, siteId: string): Promise<DriveRow[]> {
  return all<DriveRow>(
    db,
    'SELECT key, siteId, name, driveType, isDefault, seq FROM GraphDrive ' +
      'WHERE tenant = ? AND siteId = ? ORDER BY seq',
    tenant,
    siteId,
  )
}

export async function driveByKey(db: Db, tenant: string, key: string): Promise<DriveRow | null> {
  return one<DriveRow>(
    db,
    'SELECT key, siteId, name, driveType, isDefault, seq FROM GraphDrive WHERE tenant = ? AND key = ?',
    tenant,
    key,
  )
}

// A drive named on a URL that no fixture declared is not an error the caller
// can act on: the vendor would 404 the drive itself. The default drive always
// exists, because /me/drive has to resolve before anything has been declared.
export async function hasDrive(db: Db, tenant: string, key: string): Promise<boolean> {
  if (key === DEFAULT_DRIVE) return true
  return one(db, 'SELECT 1 FROM GraphDrive WHERE tenant = ? AND key = ?', tenant, key) !== null
}

// The provisioning write behind `PUT /drives/:key`. Idempotent, so an adapter
// that declares the same drive once per mount does not have to check first.
export async function addDrive(ctx: Ctx0, key: string): Promise<void> {
  atomicWrite(ctx, () => {
    if (key === DEFAULT_DRIVE) return
    if (one(ctx.db, 'SELECT 1 FROM GraphDrive WHERE tenant = ? AND key = ?', ctx.tenant, key)) {
      return
    }
    exec(
      ctx.db,
      'INSERT INTO GraphDrive (tenant, key, siteId, name, driveType, isDefault, seq) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?)',
      ctx.tenant,
      key,
      SITE_ID,
      '',
      'documentLibrary',
      0,
      nextSeq(ctx, 'GraphDrive', 'drive'),
    )
  })
}

export async function fileAt(
  db: Db,
  tenant: string,
  drive: string,
  path: string,
): Promise<FileRow | null> {
  return one<FileRow>(
    db,
    `${FILE} WHERE tenant = ? AND drive = ? AND path = ?`,
    tenant,
    drive,
    norm(path),
  )
}

export async function dirAt(db: Db, tenant: string, drive: string, path: string): Promise<boolean> {
  const p = norm(path)
  if (p === '') return true
  return (
    one(
      db,
      'SELECT 1 FROM GraphDir WHERE tenant = ? AND drive = ? AND path = ?',
      tenant,
      drive,
      p,
    ) !== null
  )
}

/** A folder's own times, ISO 8601 to the second. */
export interface DirStamps {
  created: string
  modified: string
}

/**
 * The times a folder row holds, or null when no folder is at `path`. The
 * drive root has no row: it is older than anything in the run, so the caller
 * names its times.
 */
function dirStampsSync(db: Db, tenant: string, drive: string, path: string): DirStamps | null {
  return one<DirStamps>(
    db,
    'SELECT created, modified FROM GraphDir WHERE tenant = ? AND drive = ? AND path = ?',
    tenant,
    drive,
    norm(path),
  )
}

export async function dirStamps(
  db: Db,
  tenant: string,
  drive: string,
  path: string,
): Promise<DirStamps | null> {
  return dirStampsSync(db, tenant, drive, path)
}

function madeNow(ctx: Ctx0): DirStamps {
  const now = ctx.clock.nowIso(false)
  return { created: now, modified: now }
}

// A new folder is made now; a moved one brings the times it had.
function insertDir(ctx: Ctx0, drive: string, path: string, stamps: DirStamps = madeNow(ctx)): void {
  exec(
    ctx.db,
    'INSERT INTO GraphDir (tenant, drive, path, created, modified, seq) VALUES (?, ?, ?, ?, ?, ?)',
    ctx.tenant,
    drive,
    path,
    stamps.created,
    stamps.modified,
    nextSeq(ctx, 'GraphDir', 'dir'),
  )
}

function hasDirSync(db: Db, tenant: string, drive: string, path: string): boolean {
  const p = norm(path)
  if (p === '') return true
  return (
    one(
      db,
      'SELECT 1 FROM GraphDir WHERE tenant = ? AND drive = ? AND path = ?',
      tenant,
      drive,
      p,
    ) !== null
  )
}

function fileAtSync(db: Db, tenant: string, drive: string, path: string): FileRow | null {
  return one<FileRow>(
    db,
    `${FILE} WHERE tenant = ? AND drive = ? AND path = ?`,
    tenant,
    drive,
    norm(path),
  )
}

function noteChangeSync(ctx: Ctx0, drive: string, itemId: string, path: string): void {
  exec(
    ctx.db,
    'INSERT INTO GraphChange (tenant, drive, itemId, path, seq) VALUES (?, ?, ?, ?, ?)',
    ctx.tenant,
    drive,
    itemId,
    norm(path),
    nextSeq(ctx, 'GraphChange', 'change'),
  )
}

function ensureParentsSync(ctx: Ctx0, drive: string, path: string): void {
  let parent = dirName(norm(path))
  const missing: string[] = []
  while (parent !== '') {
    missing.push(parent)
    parent = dirName(parent)
  }
  for (const dir of missing.reverse()) {
    if (fileAtSync(ctx.db, ctx.tenant, drive, dir) !== null) {
      throw new ConflictError()
    }
    if (!hasDirSync(ctx.db, ctx.tenant, drive, dir)) {
      insertDir(ctx, drive, dir)
      noteChangeSync(ctx, drive, folderId(drive, dir), dir)
    }
  }
}

export async function ensureParents(ctx: Ctx0, drive: string, path: string): Promise<void> {
  ensureParentsSync(ctx, drive, path)
}

function addDirSync(ctx: Ctx0, drive: string, path: string): void {
  atomicWrite(ctx, () => {
    const p = norm(path)
    ensureParentsSync(ctx, drive, p)
    if (p === '') return
    if (fileAtSync(ctx.db, ctx.tenant, drive, p) !== null) throw new ConflictError()
    if (hasDirSync(ctx.db, ctx.tenant, drive, p)) return
    insertDir(ctx, drive, p)
    noteChangeSync(ctx, drive, folderId(drive, p), p)
  })
}

export async function addDir(ctx: Ctx0, drive: string, path: string): Promise<void> {
  addDirSync(ctx, drive, path)
}

// A file keeps the seq it was created with through every write and move, as
// a vendor id survives both; a folder is named by its path.
export function fileId(drive: string, seq: number): string {
  return `${drive}:file:${String(seq)}`
}

export function folderId(drive: string, path: string): string {
  const p = norm(path)
  return p === '' ? `${drive}:root` : `${drive}:folder:${p}`
}

/** The file whose id is `id`, or null. */
export async function fileById(
  db: Db,
  tenant: string,
  drive: string,
  id: string,
): Promise<FileRow | null> {
  const prefix = `${drive}:file:`
  if (!id.startsWith(prefix)) return null
  const seq = Number(id.slice(prefix.length))
  if (!Number.isInteger(seq)) return null
  return one<FileRow>(db, `${FILE} WHERE tenant = ? AND drive = ? AND seq = ?`, tenant, drive, seq)
}

/** Record that an item changed and where it now is, for the next /delta read. */
export async function noteChange(
  ctx: Ctx0,
  drive: string,
  itemId: string,
  path: string,
): Promise<void> {
  noteChangeSync(ctx, drive, itemId, path)
}

/** Each change after `after`, oldest first. */
export async function changesAfter(
  db: Db,
  tenant: string,
  drive: string,
  after: number,
): Promise<{ itemId: string; path: string }[]> {
  return all(
    db,
    'SELECT itemId, path FROM GraphChange WHERE tenant = ? AND drive = ? AND seq > ? ORDER BY seq',
    tenant,
    drive,
    after,
  )
}

/** The seq of the newest change, 0 when the drive has none. */
export async function lastChange(db: Db, tenant: string, drive: string): Promise<number> {
  const row = one<{ seq: number }>(
    db,
    'SELECT seq FROM GraphChange WHERE tenant = ? AND drive = ? ORDER BY seq DESC LIMIT 1',
    tenant,
    drive,
  )
  return row?.seq ?? 0
}

function enriched(path: string, content: Uint8Array): Uint8Array {
  const lower = path.toLowerCase()
  if (!OFFICE_EXTENSIONS.some((ext) => lower.endsWith(ext))) return content
  const marker = new TextEncoder().encode(ENRICH_MARKER)
  const tail = content.slice(Math.max(0, content.length - marker.length))
  // Only uploads enrich, and the rewrite is idempotent rather than
  // accumulative, exactly like real SharePoint: a server-side copy of an
  // already enriched file must not gain a second marker.
  if (tail.length === marker.length && tail.every((b, i) => b === marker[i])) return content
  const out = new Uint8Array(content.length + marker.length)
  out.set(content, 0)
  out.set(marker, content.length)
  return out
}

function insertFile(ctx: Ctx0, row: FileRow): void {
  exec(
    ctx.db,
    'INSERT INTO GraphFile (tenant, drive, path, content, size, ctag, etag, modified, seq) ' +
      `VALUES (?, ?, ?, ${BYTES}, ?, ?, ?, ?, ?)`,
    ctx.tenant,
    row.drive,
    row.path,
    ...bytes(row.content),
    row.size,
    row.ctag,
    row.etag,
    row.modified,
    row.seq,
  )
}

function insertVersion(ctx: Ctx0, row: VersionRow): void {
  exec(
    ctx.db,
    'INSERT INTO GraphVersion (tenant, drive, path, versionId, modified, content, seq) ' +
      `VALUES (?, ?, ?, ?, ?, ${BYTES}, ?)`,
    ctx.tenant,
    row.drive,
    row.path,
    row.versionId,
    row.modified,
    ...bytes(row.content),
    row.seq,
  )
}

/**
 * Write a file, keeping the prior content as a version.
 *
 * Args:
 *   ctx (Ctx0): db, tenant, clock and minter for this request.
 *   drive (string): which drive to write into.
 *   path (string): the item path inside that drive.
 *   content (Uint8Array): the bytes to store.
 *   enrich (boolean): whether this write is an UPLOAD, which is the only
 *     thing that triggers the Office metadata rewrite.
 */
function writeFileSync(
  ctx: Ctx0,
  drive: string,
  path: string,
  content: Uint8Array,
  enrich = false,
): FileRow {
  return atomicWrite(ctx, () => {
    const p = norm(path)
    if (p === '' || hasDirSync(ctx.db, ctx.tenant, drive, p)) {
      throw new ConflictError()
    }
    // Real Graph auto-creates missing parent folders for some path-addressed
    // uploads and 404s for others (shared/remote folders); the sim always
    // creates them (unpinned edge case).
    ensureParentsSync(ctx, drive, p)
    const body = enrich ? enriched(p, content) : content
    const was = fileAtSync(ctx.db, ctx.tenant, drive, p)
    // Reserve the overwritten file's tags in O(1) so direct-SQLite seeded
    // overwrites never reuse the prior eTag/cTag without scanning the drive.
    if (was !== null) recordFileTags(ctx, was.etag, was.ctag)
    const tag = nextTag(ctx, drive)
    // The vendor's cTag is never its eTag's string, even right after a write
    // ("c:{id},n" beside "{id},n"), so a client that reads one for the other
    // finds them unequal here too.
    const ctag = `c:${tag}`
    const existing = all<{ versionId: string }>(
      ctx.db,
      'SELECT versionId FROM GraphVersion WHERE tenant = ? AND drive = ? AND path = ?',
      ctx.tenant,
      drive,
      p,
    )
    let highest = 0n
    for (const v of existing) {
      const majorText = v.versionId.split('.')[0] ?? ''
      if (/^\d+$/.test(majorText)) {
        const major = BigInt(majorText)
        if (major > highest) highest = major
      }
    }
    // A file seeded directly into GraphFile without GraphVersion rows keeps its
    // seeded state as version 1.0 so the first overwrite preserves createdDateTime.
    if (was !== null && existing.length === 0) {
      insertVersion(ctx, {
        drive,
        path: p,
        versionId: '1.0',
        modified: was.modified,
        content: was.content,
        seq: nextSeq(ctx, 'GraphVersion', 'ver'),
      })
      highest = 1n
    }
    const existingCount = BigInt(existing.length)
    const nextVersion = (highest > existingCount ? highest : existingCount) + 1n
    const stamp = ctx.clock.nowIso(false)
    insertVersion(ctx, {
      drive,
      path: p,
      versionId: `${nextVersion.toString()}.0`,
      modified: stamp,
      content: body,
      seq: nextSeq(ctx, 'GraphVersion', 'ver'),
    })
    // A write has always taken this number, even when the row existed; the
    // counter is shared, so skipping it on a rewrite would renumber every file,
    // tag and change minted after it.
    const created = nextSeq(ctx, 'GraphFile', 'file')
    let row: FileRow
    if (was === null) {
      row = {
        drive,
        path: p,
        content: body,
        size: body.length,
        ctag,
        etag: tag,
        modified: stamp,
        seq: created,
      }
      insertFile(ctx, row)
    } else {
      row = { ...was, content: body, size: body.length, ctag, etag: tag, modified: stamp }
      exec(
        ctx.db,
        `UPDATE GraphFile SET content = ${BYTES}, size = ?, ctag = ?, etag = ?, modified = ? ` +
          'WHERE tenant = ? AND drive = ? AND path = ?',
        ...bytes(body),
        body.length,
        ctag,
        tag,
        stamp,
        ctx.tenant,
        drive,
        p,
      )
    }
    noteChangeSync(ctx, drive, fileId(drive, row.seq), p)
    return row
  })
}

export async function writeFile(
  ctx: Ctx0,
  drive: string,
  path: string,
  content: Uint8Array,
  enrich = false,
): Promise<FileRow> {
  return writeFileSync(ctx, drive, path, content, enrich)
}

export async function childNames(
  db: Db,
  tenant: string,
  drive: string,
  dir: string,
): Promise<string[]> {
  const d = norm(dir)
  const names = new Set<string>()
  const files = all<{ path: string }>(
    db,
    'SELECT path FROM GraphFile WHERE tenant = ? AND drive = ?',
    tenant,
    drive,
  )
  for (const f of files) {
    if (dirName(f.path) === d) names.add(baseName(f.path))
  }
  const dirs = all<{ path: string }>(
    db,
    'SELECT path FROM GraphDir WHERE tenant = ? AND drive = ?',
    tenant,
    drive,
  )
  for (const row of dirs) {
    if (row.path !== '' && dirName(row.path) === d) names.add(baseName(row.path))
  }
  return [...names].sort()
}

export async function folderSize(
  db: Db,
  tenant: string,
  drive: string,
  dir: string,
): Promise<number> {
  const d = norm(dir)
  if (d === '') {
    const row = one<{ n: number | null }>(
      db,
      'SELECT SUM(size) AS n FROM GraphFile WHERE tenant = ? AND drive = ?',
      tenant,
      drive,
    )
    return row?.n ?? 0
  }
  const [from, to] = subtreeRange(d)
  const row = one<{ n: number | null }>(
    db,
    'SELECT SUM(size) AS n FROM GraphFile WHERE tenant = ? AND drive = ? ' +
      'AND (path = ? OR (path >= ? AND path < ?))',
    tenant,
    drive,
    d,
    from,
    to,
  )
  return row?.n ?? 0
}

function under(table: string): string {
  return `${table} WHERE tenant = ? AND drive = ? AND path >= ? AND path < ?`
}

function removeAtSync(ctx: Ctx0, drive: string, path: string): boolean {
  return atomicWrite(ctx, () => {
    const p = norm(path)
    const tenant = ctx.tenant
    const file = fileAtSync(ctx.db, tenant, drive, p)
    if (file !== null) {
      // Retain high-water marks before removing rows so a later write never
      // reuses a deleted seeded file's seq/ID, tag, or version seq.
      recordHigh(ctx, 'GraphFile', file.seq)
      recordFileTags(ctx, file.etag, file.ctag)
      const verMax = one<{ n: number | null }>(
        ctx.db,
        'SELECT MAX(seq) AS n FROM GraphVersion WHERE tenant = ? AND drive = ? AND path = ?',
        tenant,
        drive,
        p,
      )
      if (verMax?.n !== null && verMax?.n !== undefined) recordHigh(ctx, 'GraphVersion', verMax.n)
      exec(
        ctx.db,
        'DELETE FROM GraphFile WHERE tenant = ? AND drive = ? AND path = ?',
        tenant,
        drive,
        p,
      )
      exec(
        ctx.db,
        'DELETE FROM GraphVersion WHERE tenant = ? AND drive = ? AND path = ?',
        tenant,
        drive,
        p,
      )
      noteChangeSync(ctx, drive, fileId(drive, file.seq), p)
      return true
    }
    if (!hasDirSync(ctx.db, tenant, drive, p) || p === '') return false
    const [from, to] = subtreeRange(p)
    const range = [tenant, drive, from, to]
    for (const f of all<{ etag: string; ctag: string }>(
      ctx.db,
      `SELECT etag, ctag FROM ${under('GraphFile')}`,
      ...range,
    )) {
      recordFileTags(ctx, f.etag, f.ctag)
    }
    for (const table of ['GraphDir', 'GraphFile', 'GraphVersion'] as const) {
      const subMax = one<{ n: number | null }>(
        ctx.db,
        `SELECT MAX(seq) AS n FROM ${under(table)}`,
        ...range,
      )
      if (subMax?.n !== null && subMax?.n !== undefined) recordHigh(ctx, table, subMax.n)
    }
    const dirSelf = one<{ seq: number }>(
      ctx.db,
      'SELECT seq FROM GraphDir WHERE tenant = ? AND drive = ? AND path = ?',
      tenant,
      drive,
      p,
    )
    if (dirSelf !== null) recordHigh(ctx, 'GraphDir', dirSelf.seq)
    exec(
      ctx.db,
      'DELETE FROM GraphDir WHERE tenant = ? AND drive = ? AND path = ?',
      tenant,
      drive,
      p,
    )
    exec(ctx.db, `DELETE FROM ${under('GraphDir')}`, ...range)
    exec(ctx.db, `DELETE FROM ${under('GraphFile')}`, ...range)
    exec(ctx.db, `DELETE FROM ${under('GraphVersion')}`, ...range)
    noteChangeSync(ctx, drive, folderId(drive, p), p)
    return true
  })
}

export async function removeAt(ctx: Ctx0, drive: string, path: string): Promise<boolean> {
  return removeAtSync(ctx, drive, path)
}

// A file move keeps its version history: the vendor's rename is a metadata
// change, not a rewrite, so nothing about the file's past is lost. The row is
// deleted and recreated because `path` is part of the primary key.
function moveFileSync(ctx: Ctx0, drive: string, src: string, dest: string): FileRow | null {
  return atomicWrite(ctx, () => {
    const tenant = ctx.tenant
    const fromPath = norm(src)
    const toPath = norm(dest)
    const row = fileAtSync(ctx.db, tenant, drive, fromPath)
    if (row === null) return null
    ensureParentsSync(ctx, drive, toPath)
    // Reserve the source file's tags before deleting its row so direct-SQLite
    // seeded files never retain the same eTag on rename.
    recordFileTags(ctx, row.etag, row.ctag)
    exec(
      ctx.db,
      'DELETE FROM GraphFile WHERE tenant = ? AND drive = ? AND path = ?',
      tenant,
      drive,
      fromPath,
    )
    // A metadata change bumps eTag; cTag only moves with CONTENT, so the moved
    // row keeps the cTag it had and takes a fresh eTag.
    const moved = { ...row, path: toPath, etag: nextTag(ctx, drive) }
    insertFile(ctx, moved)
    moveVersionsSync(ctx, drive, fromPath, toPath)
    const id = fileId(drive, moved.seq)
    if (fromPath !== toPath) noteChangeSync(ctx, drive, id, fromPath)
    noteChangeSync(ctx, drive, id, toPath)
    return moved
  })
}

export async function moveFile(
  ctx: Ctx0,
  drive: string,
  src: string,
  dest: string,
): Promise<FileRow | null> {
  return moveFileSync(ctx, drive, src, dest)
}

function moveVersionsSync(ctx: Ctx0, drive: string, src: string, dest: string): void {
  const tenant = ctx.tenant
  const vers = all<VersionRow>(
    ctx.db,
    `${VERSION} WHERE tenant = ? AND drive = ? AND path = ? ORDER BY seq`,
    tenant,
    drive,
    src,
  )
  for (const v of vers) {
    exec(
      ctx.db,
      'DELETE FROM GraphVersion WHERE tenant = ? AND drive = ? AND path = ? AND versionId = ?',
      tenant,
      drive,
      src,
      v.versionId,
    )
    insertVersion(ctx, { ...v, path: dest })
  }
}

// A folder a move brings to `path`, with the times it had there.
function placeDirSync(ctx: Ctx0, drive: string, path: string, stamps: DirStamps): void {
  ensureParentsSync(ctx, drive, path)
  insertDir(ctx, drive, path, stamps)
  noteChangeSync(ctx, drive, folderId(drive, path), path)
}

// A folder move relocates the folder row, every descendant row, and every
// descendant's versions, so a rename does not silently drop history. The
// moved folder itself is changed by the move and takes a new modified time;
// what is inside it only changes path and keeps its own.
function moveDirSync(ctx: Ctx0, drive: string, src: string, dest: string): void {
  atomicWrite(ctx, () => {
    const fromPath = norm(src)
    const toPath = norm(dest)
    if (fromPath === '') return
    if (toPath.startsWith(`${fromPath}/`)) {
      throw new QueryError('invalidRequest', 'Cannot move a folder into its own subtree')
    }
    const tenant = ctx.tenant
    const [from, to] = subtreeRange(fromPath)
    const was = dirStampsSync(ctx.db, tenant, drive, fromPath)
    const dirs = all<{ path: string; seq: number } & DirStamps>(
      ctx.db,
      `SELECT path, created, modified, seq FROM ${under('GraphDir')} ORDER BY seq`,
      tenant,
      drive,
      from,
      to,
    )
    const files = all<FileRow>(
      ctx.db,
      `${FILE} WHERE tenant = ? AND drive = ? AND path >= ? AND path < ? ORDER BY seq`,
      tenant,
      drive,
      from,
      to,
    )
    const dirSelf = one<{ seq: number }>(
      ctx.db,
      'SELECT seq FROM GraphDir WHERE tenant = ? AND drive = ? AND path = ?',
      tenant,
      drive,
      fromPath,
    )
    if (dirSelf !== null) recordHigh(ctx, 'GraphDir', dirSelf.seq)
    exec(
      ctx.db,
      'DELETE FROM GraphDir WHERE tenant = ? AND drive = ? AND path = ?',
      tenant,
      drive,
      fromPath,
    )
    noteChangeSync(ctx, drive, folderId(drive, fromPath), fromPath)
    const moved =
      was === null ? madeNow(ctx) : { created: was.created, modified: ctx.clock.nowIso(false) }
    placeDirSync(ctx, drive, toPath, moved)
    for (const row of dirs) {
      const destSub = `${toPath}${row.path.slice(fromPath.length)}`
      recordHigh(ctx, 'GraphDir', row.seq)
      exec(
        ctx.db,
        'DELETE FROM GraphDir WHERE tenant = ? AND drive = ? AND path = ?',
        tenant,
        drive,
        row.path,
      )
      if (row.path !== destSub) noteChangeSync(ctx, drive, folderId(drive, row.path), row.path)
      placeDirSync(ctx, drive, destSub, row)
    }
    for (const row of files) {
      const destPath = `${toPath}${row.path.slice(fromPath.length)}`
      exec(
        ctx.db,
        'DELETE FROM GraphFile WHERE tenant = ? AND drive = ? AND path = ?',
        tenant,
        drive,
        row.path,
      )
      insertFile(ctx, { ...row, path: destPath })
      moveVersionsSync(ctx, drive, row.path, destPath)
      const id = fileId(drive, row.seq)
      if (row.path !== destPath) noteChangeSync(ctx, drive, id, row.path)
      noteChangeSync(ctx, drive, id, destPath)
    }
  })
}

export async function moveDir(ctx: Ctx0, drive: string, src: string, dest: string): Promise<void> {
  moveDirSync(ctx, drive, src, dest)
}

export async function patchMove(
  ctx: Ctx0,
  drive: string,
  src: string,
  dest: string,
  isFile: boolean,
  replaceDest: boolean,
): Promise<FileRow | null> {
  return atomicWrite(ctx, () => {
    if (replaceDest) removeAtSync(ctx, drive, dest)
    if (isFile) return moveFileSync(ctx, drive, src, dest)
    moveDirSync(ctx, drive, src, dest)
    return null
  })
}

function copyDirSync(
  ctx: Ctx0,
  fromDrive: string,
  toDrive: string,
  src: string,
  dest: string,
): void {
  atomicWrite(ctx, () => {
    const fromPath = norm(src)
    const toPath = norm(dest)
    if (fromPath === '') return
    if (fromDrive === toDrive && (toPath === fromPath || toPath.startsWith(`${fromPath}/`))) {
      throw new QueryError('invalidRequest', 'Cannot copy a folder into its own subtree')
    }
    const [from, to] = subtreeRange(fromPath)
    const files = all<FileRow>(
      ctx.db,
      `${FILE} WHERE tenant = ? AND drive = ? AND path >= ? AND path < ? ORDER BY seq`,
      ctx.tenant,
      fromDrive,
      from,
      to,
    )
    const dirs = all<{ path: string }>(
      ctx.db,
      `SELECT path FROM ${under('GraphDir')}`,
      ctx.tenant,
      fromDrive,
      from,
      to,
    )
    addDirSync(ctx, toDrive, toPath)
    for (const row of files) {
      writeFileSync(ctx, toDrive, `${toPath}${row.path.slice(fromPath.length)}`, row.content)
    }
    for (const row of dirs) {
      addDirSync(ctx, toDrive, `${toPath}${row.path.slice(fromPath.length)}`)
    }
  })
}

export async function copyDir(
  ctx: Ctx0,
  fromDrive: string,
  toDrive: string,
  src: string,
  dest: string,
): Promise<void> {
  copyDirSync(ctx, fromDrive, toDrive, src, dest)
}

export async function commitCopy(
  ctx: Ctx0,
  fromDrive: string,
  toDrive: string,
  src: string,
  dest: string,
  fileContent: Uint8Array | null,
): Promise<string> {
  return atomicWrite(ctx, () => {
    if (fileContent !== null) {
      writeFileSync(ctx, toDrive, dest, fileContent)
    } else {
      copyDirSync(ctx, fromDrive, toDrive, src, dest)
    }
    return saveMonitorSync(ctx, { status: 'completed' })
  })
}

/** The oldest version timestamp of a file, or null when it has no version rows. */
export async function createdAt(
  db: Db,
  tenant: string,
  drive: string,
  path: string,
): Promise<string | null> {
  const row = one<{ modified: string }>(
    db,
    'SELECT modified FROM GraphVersion WHERE tenant = ? AND drive = ? AND path = ? ' +
      'ORDER BY seq ASC LIMIT 1',
    tenant,
    drive,
    norm(path),
  )
  return row?.modified ?? null
}

/** Oldest version timestamp for each listed path, keyed by normalized path. */
export async function createdAtFor(
  db: Db,
  tenant: string,
  drive: string,
  paths: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  if (paths.length === 0) return out
  const rows = all<{ path: string; modified: string }>(
    db,
    'SELECT path, modified FROM GraphVersion WHERE tenant = ? AND drive = ? ' +
      'AND path IN (SELECT value FROM json_each(?)) ORDER BY path, seq ASC',
    tenant,
    drive,
    JSON.stringify(paths),
  )
  for (const v of rows) {
    if (!out.has(v.path)) out.set(v.path, v.modified)
  }
  return out
}

export async function versionsOf(
  db: Db,
  tenant: string,
  drive: string,
  path: string,
): Promise<{ id: string; lastModifiedDateTime: string }[]> {
  const rows = all<{ versionId: string; modified: string }>(
    db,
    'SELECT versionId, modified FROM GraphVersion WHERE tenant = ? AND drive = ? AND path = ? ' +
      'ORDER BY seq',
    tenant,
    drive,
    norm(path),
  )
  // Real Graph lists versions newest-first.
  return rows.reverse().map((v) => ({ id: v.versionId, lastModifiedDateTime: v.modified }))
}

/** Every listed path's versions, each list newest-first as versionsOf has it. */
export async function versionsFor(
  db: Db,
  tenant: string,
  drive: string,
  paths: string[],
): Promise<Map<string, { id: string; lastModifiedDateTime: string }[]>> {
  const out = new Map<string, { id: string; lastModifiedDateTime: string }[]>()
  if (paths.length === 0) return out
  const rows = all<{ path: string; versionId: string; modified: string }>(
    db,
    'SELECT path, versionId, modified FROM GraphVersion WHERE tenant = ? AND drive = ? ' +
      'AND path IN (SELECT value FROM json_each(?)) ORDER BY path, seq',
    tenant,
    drive,
    JSON.stringify(paths),
  )
  for (const v of rows) {
    const list = out.get(v.path) ?? []
    list.push({ id: v.versionId, lastModifiedDateTime: v.modified })
    out.set(v.path, list)
  }
  for (const list of out.values()) list.reverse()
  return out
}

/** One version's bytes, or null. */
export async function versionBytes(
  db: Db,
  tenant: string,
  drive: string,
  path: string,
  versionId: string,
): Promise<Uint8Array | null> {
  const row = one<{ content: Uint8Array }>(
    db,
    'SELECT content FROM GraphVersion WHERE tenant = ? AND drive = ? AND path = ? AND versionId = ?',
    tenant,
    drive,
    norm(path),
    versionId,
  )
  return row?.content ?? null
}

/** Every file in a drive, metadata and bytes. */
export async function driveFiles(db: Db, tenant: string, drive: string): Promise<FileRow[]> {
  return all<FileRow>(db, `${FILE} WHERE tenant = ? AND drive = ?`, tenant, drive)
}

/** Every file's metadata in a drive, without its bytes, and every folder with its times. */
export async function driveIndex(
  db: Db,
  tenant: string,
  drive: string,
): Promise<{ files: Omit<FileRow, 'content'>[]; dirs: ({ path: string } & DirStamps)[] }> {
  const files = all<Omit<FileRow, 'content'>>(
    db,
    'SELECT drive, path, size, ctag, etag, modified, seq FROM GraphFile WHERE tenant = ? AND drive = ?',
    tenant,
    drive,
  )
  const dirs = all<{ path: string } & DirStamps>(
    db,
    'SELECT path, created, modified FROM GraphDir WHERE tenant = ? AND drive = ?',
    tenant,
    drive,
  )
  return { files, dirs }
}

function saveMonitorSync(ctx: Ctx0, payload: JsonValue): string {
  return atomicWrite(ctx, () => {
    const { seq, token } = nextTokenSeq(ctx, 'GraphMonitor', 'op', 'op')
    exec(
      ctx.db,
      'INSERT INTO GraphMonitor (tenant, token, payload, seq) VALUES (?, ?, ?, ?)',
      ctx.tenant,
      token,
      JSON.stringify(payload),
      seq,
    )
    return token
  })
}

export async function saveMonitor(ctx: Ctx0, payload: JsonValue): Promise<string> {
  return saveMonitorSync(ctx, payload)
}

/** A monitor's saved payload, or null. */
export async function monitorPayload(
  db: Db,
  tenant: string,
  token: string,
): Promise<string | null> {
  const row = one<{ payload: string }>(
    db,
    'SELECT payload FROM GraphMonitor WHERE tenant = ? AND token = ?',
    tenant,
    token,
  )
  return row?.payload ?? null
}

export async function uploadAt(db: Db, tenant: string, token: string): Promise<UploadRow | null> {
  return one<UploadRow>(
    db,
    'SELECT token, drive, path, buffer, behavior, seq FROM GraphUpload WHERE tenant = ? AND token = ?',
    tenant,
    token,
  )
}

export async function createUploadSession(
  ctx: Ctx0,
  drive: string,
  path: string,
  behavior: string,
): Promise<string> {
  return atomicWrite(ctx, () => {
    // The token must be fragment- and path-safe: a "#" would be stripped by the
    // HTTP client as a URL fragment.
    const { seq, token } = nextTokenSeq(ctx, 'GraphUpload', 'upload', 'u')
    exec(
      ctx.db,
      'INSERT INTO GraphUpload (tenant, token, drive, path, buffer, behavior, seq) ' +
        `VALUES (?, ?, ?, ?, ${BYTES}, ?, ?)`,
      ctx.tenant,
      token,
      drive,
      norm(path),
      ...bytes(new Uint8Array(0)),
      behavior,
      seq,
    )
    return token
  })
}

export async function finishUpload(
  ctx: Ctx0,
  token: string,
  session: UploadRow,
  buffer: Uint8Array,
): Promise<FileRow | null> {
  return atomicWrite(ctx, () => {
    // Check both folder and file conflicts BEFORE consuming the upload session:
    // a folder can never be replaced by a file, and a 409 conflict leaves the
    // session intact.
    if (hasDirSync(ctx.db, ctx.tenant, session.drive, session.path)) return null
    if (
      fileAtSync(ctx.db, ctx.tenant, session.drive, session.path) !== null &&
      session.behavior !== 'replace'
    ) {
      return null
    }
    recordTokenHigh(ctx, 'GraphUpload', 'u', token)
    exec(ctx.db, 'DELETE FROM GraphUpload WHERE tenant = ? AND token = ?', ctx.tenant, token)
    return writeFileSync(ctx, session.drive, session.path, buffer, true)
  })
}

export async function growUpload(
  db: Db,
  tenant: string,
  token: string,
  buffer: Uint8Array,
): Promise<void> {
  exec(
    db,
    `UPDATE GraphUpload SET buffer = ${BYTES} WHERE tenant = ? AND token = ?`,
    ...bytes(buffer),
    tenant,
    token,
  )
}

export async function conflictFree(
  db: Db,
  tenant: string,
  drive: string,
  path: string,
): Promise<boolean> {
  return (await fileAt(db, tenant, drive, path)) === null && !(await dirAt(db, tenant, drive, path))
}

export { joinPath }
