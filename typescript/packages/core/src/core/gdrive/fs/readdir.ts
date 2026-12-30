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

import type { GDriveClient } from '../client.ts'
import type { DriveApi } from '../api.ts'
import { SLASH } from '../constants.ts'
import { DirListing, FileStat, FileType, type PathSpec } from '../../../types.ts'
import { GoogleApiError } from '../../google/errors.ts'
import type { DriveFile } from '../../google/types.ts'
import { driveFingerprint } from '../fingerprint.ts'
import { rootContext } from '../resolve.ts'
import { listLevel } from './tree.ts'
import { contentTypeForPath } from '../../../utils/filetype.ts'
import { byteLength, truncateBytes } from '../../../utils/sanitize.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import { enotdir, enoent } from '../../../errors/fs.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { getLogger } from '../../../utils/log.ts'
import { FOLDER_MIME, MIME_TO_EXT } from '../../google/constants.ts'
import { NAME_MAX_BYTES } from '../../../utils/constants.ts'

const logger = getLogger('mirage.core.gdrive.fs.readdir')

const RESOURCE_TYPES: Readonly<Record<string, string>> = {
  'application/vnd.google-apps.folder': 'gdrive/folder',
  'application/vnd.google-apps.document': 'gdrive/gdoc',
  'application/vnd.google-apps.spreadsheet': 'gdrive/gsheet',
  'application/vnd.google-apps.presentation': 'gdrive/gslide',
}

/**
 * The rendered vfs filename for a Drive item, a `/` in its name shown as `∕`,
 * which `driveTargetName` turns back.
 */
export function vfsName(item: DriveFile): string {
  const ext = MIME_TO_EXT[item.mimeType ?? '']
  return item.name.replaceAll('/', SLASH) + (ext ?? '')
}

/**
 * The name each of one folder's items lists under, in their order.
 *
 * Drive lets two items of a folder share a name: they are separate files with
 * ids of their own, not revisions of one. The most recently modified keeps the
 * name, the one a path names, and every other lists as `<stem>__<id><ext>`,
 * the id before the extension so the file still opens by its type, the stem
 * cut so the name fits NAME_MAX. A name some item holds outright is never
 * another's: an alias it would take carries a count after the id
 * (`<stem>__<id>__2<ext>`, then 3, ...) until it is free. Mirrors Python's
 * `listed_names`.
 */
export function listedNames(items: readonly DriveFile[]): string[] {
  const newest = new Map<string, DriveFile>()
  for (const item of items) {
    const name = vfsName(item)
    const best = newest.get(name)
    if (best === undefined || (item.modifiedTime ?? '') > (best.modifiedTime ?? '')) {
      newest.set(name, item)
    }
  }
  const taken = new Set(newest.keys())
  return items.map((item) => {
    const name = vfsName(item)
    if (newest.get(name) === item) return name
    const listed = alias(item, name, taken)
    taken.add(listed)
    return listed
  })
}

// The first of `name` with the item's id, then with the id and a count (2, 3,
// ...), that no other name holds. Each count names a different suffix the stem
// is cut around, so the names differ and one is free within as many tries as
// names are taken.
function alias(item: DriveFile, name: string, taken: ReadonlySet<string>): string {
  let count = 1
  let listed = withId(item, name)
  while (taken.has(listed)) {
    count += 1
    listed = withId(item, name, `__${String(count)}`)
  }
  return listed
}

// `name` with the item's id, and `count` after it, before its extension.
function withId(item: DriveFile, name: string, count = ''): string {
  const suffix = `__${item.id}${count}`
  const mime = item.mimeType ?? ''
  const native = MIME_TO_EXT[mime]
  let stem: string
  let tail: string
  if (native !== undefined) {
    stem = name.slice(0, name.length - native.length)
    tail = native
  } else if (mime === FOLDER_MIME) {
    stem = name
    tail = ''
  } else {
    const dot = name.lastIndexOf('.')
    ;[stem, tail] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  }
  if (byteLength(suffix + tail) >= NAME_MAX_BYTES) {
    stem = name
    tail = ''
  }
  const room = Math.max(NAME_MAX_BYTES - byteLength(suffix + tail), 0)
  return `${truncateBytes(stem, room)}${suffix}${tail}`
}

/**
 * One folder's items as its listing names them (`listedNames`). A row listed
 * under its id keeps the name it shares in `extra.shared_name`: what it would
 * list as alone, which a change that names it (a replace, a move undone)
 * compares and writes back.
 */
function listedRows(items: readonly DriveFile[]): FileStat[] {
  const names = listedNames(items)
  return items.map((item, at) => {
    const row = statFromItem(item)
    const name = names[at] ?? row.name
    if (row.name === name) return row
    return row.with({ name, extra: { ...row.extra, shared_name: row.name } })
  })
}

// The Drive names an item may hold to list as `rendered`: that name, and the
// name without a Google file's suffix.
function driveNames(rendered: string): string[] {
  const names = [rendered]
  for (const ext of Object.values(MIME_TO_EXT)) {
    if (rendered.endsWith(ext) && rendered.length > ext.length) {
      names.push(rendered.slice(0, rendered.length - ext.length))
    }
  }
  return names
}

// A folder's untrashed items that list as one of `rendered` or share it, from
// one query. Mirrors Python's `_named_siblings`.
async function namedSiblings(
  drive: DriveApi,
  folderId: string,
  driveId: string | null,
  rendered: ReadonlySet<string>,
): Promise<DriveFile[]> {
  const names = [...new Set([...rendered].flatMap(driveNames))].sort(compareCodePoints)
  const files = await drive.listFiles({ folderId, driveId, names })
  return files.filter((item) => rendered.has(vfsName(item)))
}

/**
 * The items that decide what a folder's listing names `rendered`, and whether
 * they are the whole folder. A name held once and without `__` is no alias and
 * becomes none, so the items of those names decide it, read in one query. An
 * alias is settled only by the whole folder, since any other group's ids may
 * spell it too, so when a name is held twice or carries `__` the folder is
 * listed. So is it for a `∕`, which may be a `/` or a `∕` of the Drive name,
 * where a query matches one spelling. Mirrors Python's `items_naming`.
 */
export async function itemsNaming(
  drive: DriveApi,
  folderId: string,
  driveId: string | null,
  rendered: ReadonlySet<string>,
): Promise<[DriveFile[], boolean]> {
  if (![...rendered].some((one) => one.includes('__') || one.includes(SLASH))) {
    const items = await namedSiblings(drive, folderId, driveId, rendered)
    const held = items.map(vfsName)
    if (new Set(held).size === held.length) return [items, false]
  }
  return [await drive.listFiles({ folderId, driveId }), true]
}

export function resourceTypeFor(mime: string): string {
  return RESOURCE_TYPES[mime] ?? 'gdrive/file'
}

export function uniqueSharedDriveName(driveName: string, existingNames: Set<string>): string {
  const name = driveName.replaceAll('/', SLASH)
  if (!existingNames.has(name)) return name
  let filename = `${name} [Shared Drive]`
  let suffix = 2
  while (existingNames.has(filename)) {
    filename = `${name} [Shared Drive ${String(suffix)}]`
    suffix += 1
  }
  return filename
}

/**
 * The stat of one Drive file resource, as a listing, `files.get` or an
 * upload's reply returns it.
 *
 * Pure, so an upload's reply parses the same as a stat. A missing `mimeType`
 * reads as a plain file: natives are refused before any upload, so a reply
 * without one names bytes. `extra` carries what the functions handed the stat
 * act on: the file id, its shared drive, its MIME type, the Drive name when it
 * holds a `∕` its path cannot tell from a `/`, and the md5 and head revision a
 * read checks. Mirrors Python's `stat_from_item`.
 *
 * @param item a Drive file resource with `ITEM_FIELDS`
 */
export function statFromItem(item: DriveFile): FileStat {
  const name = vfsName(item)
  const mime = item.mimeType ?? ''
  const modified = item.modifiedTime ?? ''
  const extra: Record<string, unknown> = { file_id: item.id, mime_type: mime }
  if (item.driveId !== undefined && item.driveId !== '') extra.drive_id = item.driveId
  if (item.parents !== undefined && item.parents.length > 0) extra.parents = [...item.parents]
  if (item.name.includes(SLASH)) extra.drive_name = item.name
  if (mime === FOLDER_MIME) {
    return new FileStat({ name, type: FileType.DIRECTORY, modified, extra })
  }
  const resourceType = resourceTypeFor(mime)
  const ext = MIME_TO_EXT[mime]
  if (typeof item.md5Checksum === 'string' && item.md5Checksum !== '') {
    extra.md5_checksum = item.md5Checksum
  }
  if (typeof item.headRevisionId === 'string' && item.headRevisionId !== '') {
    extra.head_revision_id = item.headRevisionId
  }
  // Binary files download raw, so Drive's size is the rendered byte length.
  // Google-apps files render to JSON, so Drive's source size must not become
  // FileStat.size (see the CLAUDE.md FUSE rules); it lives in extra instead.
  const sourceSize = Number.parseInt(item.size ?? item.quotaBytesUsed ?? '0', 10)
  if (ext !== undefined && Number.isFinite(sourceSize) && sourceSize > 0) {
    extra.source_size = sourceSize
  }
  const size = ext === undefined && item.size !== undefined ? parseInt(item.size, 10) : null
  return new FileStat({
    name,
    size,
    type: FileType.FILE,
    content: contentTypeForPath(name),
    modified,
    fingerprint: driveFingerprint(resourceType, item.md5Checksum, item.headRevisionId, modified),
    extra: { ...extra, resource_type: resourceType },
  })
}

/**
 * What is at `path` now, for a change about to be made to it.
 *
 * A listed row names its item by id, and another client may have moved,
 * renamed or trashed the item since, or filed a newer item of its name beside
 * it, which takes the name: a change made by that id would land on a file at
 * another path. The items that decide the name are read (`itemsNaming`: one
 * query, or the whole folder once an alias is in play). When they still give
 * the path to the item, with the folders the listing gave it, its row answers;
 * otherwise the folder's listing answers what it names at the path, null for
 * nothing. A row that names no folder (a Shared Drive) is taken as is.
 * Mirrors Python's `live_row`.
 */
export async function liveRow(
  client: GDriveClient,
  path: PathSpec,
  entry: FileStat | null | undefined,
): Promise<FileStat | null> {
  return (await liveBeside(client, path, entry))[0]
}

/**
 * What is at `path` now (`liveRow`), and the ids of the items read to tell it:
 * every one that shares its name among them. Mirrors Python's `live_beside`.
 */
export async function liveBeside(
  client: GDriveClient,
  path: PathSpec,
  entry: FileStat | null | undefined,
): Promise<[FileStat | null, Set<string>]> {
  if (entry === null || entry === undefined) return [null, new Set()]
  const folders = entry.extra.parents as string[] | undefined
  const folder = folders?.[0]
  if (folders === undefined || folder === undefined) {
    return [entry, new Set([entry.extra.file_id as string])]
  }
  const drive = client.drive
  const driveId = (entry.extra.drive_id as string | undefined) ?? null
  const [items, whole] = await itemsNaming(drive, folder, driveId, new Set([entry.name]))
  const row = listedRows(items).find((one) => one.name === entry.name)
  const ids = new Set(items.map((item) => item.id))
  if (whole) return [row ?? null, ids]
  if (
    row !== undefined &&
    row.extra.file_id === entry.extra.file_id &&
    JSON.stringify(row.extra.parents ?? []) === JSON.stringify(folders)
  ) {
    return [row, ids]
  }
  logger.debug?.(`listed row for ${path.virtual} moved; listing again`)
  const files = await drive.listFiles({ folderId: folder, driveId })
  const now = listedRows(files).find((one) => one.name === entry.name)
  return [now ?? null, new Set(files.map((item) => item.id))]
}

/**
 * A folder's children, each as `stat` answers it. The mount root lists the
 * scoped folder, or My Drive and the Shared Drives the account sees; any
 * other folder is listed by the id its parent's listing named.
 */
export async function readdir(
  client: GDriveClient,
  path: PathSpec,
  entry?: FileStat | null,
): Promise<FileStat[] | DirListing> {
  const target = path.pattern !== null ? path.dir : path
  const atRoot = stripSlash(target.vfsPath) === ''
  let folderId: string
  let driveId: string | null = null
  if (atRoot) {
    ;[folderId, driveId] = await rootContext(client)
  } else if (entry === null || entry === undefined) {
    throw enoent(path.virtual)
  } else if (entry.type !== FileType.DIRECTORY) {
    // Listing a file's id answers with an empty child set rather than an
    // error, so the listing that named it decides: opendir(2) says ENOTDIR
    // for `ls /data/a.txt/x`.
    throw enotdir(path.virtual)
  } else {
    folderId = entry.extra.file_id as string
    const entryDriveId = entry.extra.drive_id
    driveId = typeof entryDriveId === 'string' ? entryDriveId : null
  }
  const drive = client.drive
  const files = await drive.listFiles({ folderId, driveId })
  const rows = listedRows(files)
  let complete = true
  if (atRoot && folderId === 'root') {
    // Shared Drive enumeration is best-effort: if the account can't list
    // them (missing scope, API error, network), still return My Drive
    // contents. A folder-scoped mount lists only the folder's children, so
    // shared drives never surface there.
    let sharedDrives: { id: string; name: string }[] = []
    try {
      sharedDrives = await drive.listSharedDrives()
    } catch (err) {
      // fetch rejects with a TypeError when the connection fails and a
      // DOMException when its timeout aborts it
      const failed =
        err instanceof GoogleApiError || err instanceof TypeError || err instanceof DOMException
      if (!failed) throw err
      logger.debug?.(`Unable to list Google Shared Drives: ${String(err)}`)
      sharedDrives = []
      complete = false
    }
    const existingNames = new Set(rows.map((row) => row.name))
    for (const d of sharedDrives) {
      const filename = uniqueSharedDriveName(d.name, existingNames)
      existingNames.add(filename)
      rows.push(
        new FileStat({
          name: filename,
          type: FileType.DIRECTORY,
          extra: {
            file_id: d.id,
            mime_type: FOLDER_MIME,
            drive_id: d.id,
            resource_type: 'gdrive/shared_drive',
          },
        }),
      )
    }
  }
  // Deterministic vfs order: glob expansion and walkers follow readdir
  // order, so sort by rendered filename (Drive returns modifiedTime desc).
  // Codepoint compare, not localeCompare: python sorts by codepoint and the
  // two runners must list identically.
  rows.sort((a, b) => compareCodePoints(a.name, b.name))
  // A root whose Shared Drives could not be listed is short: kept as rows,
  // it would pin a My-Drive-only root as the whole listing until it
  // expired, hiding Shared Drives after the cause clears.
  return complete ? rows : new DirListing({ entries: rows, partial: true })
}

/**
 * Every item under a folder, each as its folder's listing renders it, read a
 * level at a time (`listLevel`): a query per level and corpus where a walk
 * sends a listing per folder.
 *
 * The folder's own children are its listing, so the mount root keeps its
 * Shared Drives and a folder that is not there raises what a listing raises.
 * Each item sits under the name its folder's listing gives it, so of two items
 * with one name the newest keeps it and the other takes its id (`listedRows`).
 * Null when that listing is short (Shared Drives it could not list),
 * or when a level below it fails, so the walk lists what is there and reports,
 * or skips, each folder on its own; null too once it holds more than `limit`
 * items, which no level is paged past. Mirrors Python's `read_tree`.
 */
export async function readTree(
  client: GDriveClient,
  path: PathSpec,
  entry?: FileStat | null,
  limit?: number,
): Promise<Map<string, FileStat> | null> {
  const listed = await readdir(client, path, entry)
  if (listed instanceof DirListing) return null
  const found = new Map<string, FileStat>()
  let level = placed(found, '', listed, null)
  while (level.size > 0) {
    if (limit !== undefined && found.size > limit) return null
    const left = limit === undefined ? undefined : limit - found.size + 1
    let children: Map<string, DriveFile[]>
    try {
      children = await listLevel(client, [...level.values()], left)
    } catch (err) {
      const failed =
        err instanceof GoogleApiError || err instanceof TypeError || err instanceof DOMException
      if (!failed) throw err
      logger.debug?.(`drive tree of ${path.virtual} left to the walk: ${String(err)}`)
      return null
    }
    if (
      left !== undefined &&
      [...children.values()].reduce((n, rows) => n + rows.length, 0) >= left
    )
      return null
    const below = new Map<string, [string, string | null]>()
    for (const [rel, [folderId, driveId]] of level) {
      const rows = listedRows(children.get(folderId) ?? []).sort((a, b) =>
        compareCodePoints(a.name, b.name),
      )
      for (const [key, folder] of placed(found, rel, rows, driveId)) below.set(key, folder)
    }
    level = below
  }
  if (limit !== undefined && found.size > limit) return null
  return found
}

/**
 * Put a folder's rows into a tree read, and answer the folders among them by
 * path, each with its id and shared drive. Mirrors Python's `_placed`.
 */
function placed(
  found: Map<string, FileStat>,
  rel: string,
  rows: readonly FileStat[],
  driveId: string | null,
): Map<string, [string, string | null]> {
  const folders = new Map<string, [string, string | null]>()
  for (const row of rows) {
    const key = rel !== '' ? `${rel}/${row.name}` : row.name
    found.set(key, row)
    folders.delete(key)
    if (row.type === FileType.DIRECTORY) {
      const own = row.extra.drive_id
      folders.set(key, [
        row.extra.file_id as string,
        typeof own === 'string' && own !== '' ? own : driveId,
      ])
    }
  }
  return folders
}
