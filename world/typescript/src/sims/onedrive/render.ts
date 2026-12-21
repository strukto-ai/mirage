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

import type { JsonValue } from '../../engine/index.ts'
import { compareIsoTime, type Json, type Order } from './odata.ts'
import { baseName, dirName, joinPath, norm } from './paths.ts'
import {
  childNames,
  createdAt,
  createdAtFor,
  dirAt,
  dirStamps,
  driveIndex,
  fileAt,
  fileId,
  folderId,
  folderSize,
  versionsFor,
  versionsOf,
} from './store.ts'
import type { Db, DirStamps, FileRow } from './store.ts'

// A type rather than an interface: it goes into a JsonValue, whose index
// signature an interface does not satisfy.
type Version = { id: string; lastModifiedDateTime: string }

export interface RenderOptions {
  expandVersions?: boolean
  needCreated?: boolean
}

export interface ChildrenOptions extends RenderOptions {
  order?: Order | null
  offset?: number
  top?: number | null
}

// A file row without its body: everything an item renders, `size` standing in
// for the content length it is written beside.
interface FileMeta {
  drive: string
  path: string
  size: number
  ctag: string
  etag: string
  modified: string
  seq: number
}

function parentOf(drive: string, path: string): JsonValue {
  return { id: folderId(drive, dirName(norm(path))), driveId: drive }
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

// The download URL is absolute and points back at the host the caller actually
// reached, which is why the origin is a parameter rather than a field the
// server recorded at listen time: behind a port mapping the two differ, and
// the caller can only follow the one it can route to.
function fileJson(
  tenant: string,
  origin: string,
  row: FileMeta,
  created: string,
  versions?: Version[],
): Json {
  const encodedTenant = encodeURIComponent(tenant)
  return {
    id: fileId(row.drive, row.seq),
    name: baseName(row.path),
    parentReference: parentOf(row.drive, row.path),
    createdDateTime: created,
    size: row.size,
    lastModifiedDateTime: row.modified,
    cTag: row.ctag,
    eTag: row.etag,
    file: { mimeType: 'application/octet-stream' },
    // Pre-authenticated, like the vendor's own: it is fetched with no bearer,
    // so the account is a path segment rather than something the handler on
    // the other end can read off a header. The engine's `_tenant` names it too,
    // so a test's request list, holds and answers see the download under the
    // account that minted it.
    '@microsoft.graph.downloadUrl': `${origin}/download/${encodedTenant}/${encodeURIComponent(row.drive)}/${encodePath(row.path)}?_tenant=${encodedTenant}`,
    ...(versions === undefined ? {} : { versions }),
  }
}

// A folder facet reports an AGGREGATE subtree size, not a content length, and
// mirage's Graph backend is careful to keep that out of FileStat.size for
// exactly that reason. childCount is what `find -empty` reads.
function folderJson(
  drive: string,
  p: string,
  stamps: DirStamps,
  size: number,
  childCount: number,
): Json {
  return {
    id: folderId(drive, p),
    name: p === '' ? 'root' : baseName(p),
    size,
    createdDateTime: stamps.created,
    lastModifiedDateTime: stamps.modified,
    folder: { childCount },
    ...(p === '' ? { root: {} } : { parentReference: parentOf(drive, p) }),
  }
}

export async function fileItem(
  db: Db,
  tenant: string,
  origin: string,
  row: FileRow,
  opts: RenderOptions = {},
): Promise<Json> {
  const meta: FileMeta = { ...row, size: row.content.length }
  if (opts.expandVersions === true) {
    const versions = await versionsOf(db, tenant, row.drive, row.path)
    const created = versions.at(-1)?.lastModifiedDateTime ?? row.modified
    return fileJson(tenant, origin, meta, created, versions)
  }
  const created =
    opts.needCreated === false
      ? row.modified
      : ((await createdAt(db, tenant, row.drive, row.path)) ?? row.modified)
  return fileJson(tenant, origin, meta, created)
}

// The drive root has no folder row; it is older than anything a run
// writes, so its times are the `root` stamp the caller names.
function rootStamps(root: string): DirStamps {
  return { created: root, modified: root }
}

export async function folderItem(
  db: Db,
  tenant: string,
  drive: string,
  path: string,
  root: string,
): Promise<Json> {
  const p = norm(path)
  const stamps = p === '' ? rootStamps(root) : await dirStamps(db, tenant, drive, p)
  if (stamps === null) throw new Error(`no folder at ${drive}:${p}`)
  const size = await folderSize(db, tenant, drive, p)
  return folderJson(drive, p, stamps, size, (await childNames(db, tenant, drive, p)).length)
}

export async function itemAt(
  db: Db,
  tenant: string,
  origin: string,
  drive: string,
  path: string,
  root: string,
  opts: RenderOptions = {},
): Promise<Json | null> {
  const p = norm(path)
  const file = await fileAt(db, tenant, drive, p)
  if (file !== null) return fileItem(db, tenant, origin, file, opts)
  if (await dirAt(db, tenant, drive, p)) return folderItem(db, tenant, drive, p, root)
  return null
}

// One drive read once, for a listing that renders many items. Rendering each
// with fileItem and folderItem cost every child folder two scans of the whole
// drive and an aggregate, and every child file its body: listing a root of a
// few hundred entries took a second and some 1,700 queries.
interface Drive {
  files: Map<string, FileMeta>
  dirs: Map<string, DirStamps>
  names: Map<string, Set<string>>
  sizes: Map<string, number>
}

async function readDrive(db: Db, tenant: string, drive: string): Promise<Drive> {
  const index = await driveIndex(db, tenant, drive)
  const rows = index.files
  const names = new Map<string, Set<string>>()
  const sizes = new Map<string, number>()
  const name = (path: string): void => {
    const parent = dirName(path)
    const set = names.get(parent) ?? new Set<string>()
    set.add(baseName(path))
    names.set(parent, set)
  }
  const files = new Map<string, FileMeta>()
  for (const row of rows) {
    files.set(row.path, row)
    name(row.path)
    // folderSize counts a file toward the root, toward a path equal to its own
    // and toward every folder above it.
    sizes.set('', (sizes.get('') ?? 0) + row.size)
    for (let cur = row.path; cur !== ''; cur = dirName(cur)) {
      sizes.set(cur, (sizes.get(cur) ?? 0) + row.size)
    }
  }
  const dirs = new Map<string, DirStamps>()
  for (const row of index.dirs) {
    dirs.set(row.path, row)
    if (row.path !== '') name(row.path)
  }
  return { files, dirs, names, sizes }
}

function namesIn(d: Drive, dir: string): string[] {
  return [...(d.names.get(dir) ?? [])].sort()
}

function folderIn(d: Drive, drive: string, p: string, root: string): Json {
  const stamps = p === '' ? rootStamps(root) : d.dirs.get(p)
  if (stamps === undefined) throw new Error(`no folder at ${drive}:${p}`)
  return folderJson(drive, p, stamps, d.sizes.get(p) ?? 0, namesIn(d, p).length)
}

interface ChildEntry {
  path: string
  name: string
  size: number
  modified: string
  file: FileMeta | null
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function compareEntries(a: ChildEntry, b: ChildEntry, order: Order): number {
  if (order.field === 'lastModifiedDateTime') {
    const cmp = compareIsoTime(a.modified, b.modified, order.desc)
    return cmp !== 0 ? cmp : compareText(a.name, b.name)
  }
  const cmp = order.field === 'name' ? compareText(a.name, b.name) : a.size - b.size
  if (cmp !== 0) return order.desc ? -cmp : cmp
  return compareText(a.name, b.name)
}

// The children of `dir` as itemAt renders each of them, ordered and sliced
// before fetching per-file version metadata so `$top=1&$select=id` stays cheap.
export async function childItems(
  db: Db,
  tenant: string,
  origin: string,
  drive: string,
  dir: string,
  root: string,
  opts: ChildrenOptions = {},
): Promise<{ items: Json[]; total: number }> {
  const p = norm(dir)
  const d = await readDrive(db, tenant, drive)
  const entries: ChildEntry[] = []
  for (const childName of namesIn(d, p)) {
    const path = joinPath(p, childName)
    const file = d.files.get(path)
    if (file !== undefined) {
      entries.push({ path, name: childName, size: file.size, modified: file.modified, file })
      continue
    }
    const stamps = d.dirs.get(path)
    if (stamps !== undefined) {
      entries.push({
        path,
        name: childName,
        size: d.sizes.get(path) ?? 0,
        modified: stamps.modified,
        file: null,
      })
    }
  }
  const order = opts.order ?? null
  if (order !== null) entries.sort((a, b) => compareEntries(a, b, order))
  const total = entries.length
  const offset = opts.offset ?? 0
  const top = opts.top ?? null
  const slice = top === null ? entries.slice(offset) : entries.slice(offset, offset + top)
  const filePaths = slice.filter((entry) => entry.file !== null).map((entry) => entry.path)
  const expand = opts.expandVersions === true
  const versions = expand ? await versionsFor(db, tenant, drive, filePaths) : null
  const createdMap =
    !expand && opts.needCreated !== false ? await createdAtFor(db, tenant, drive, filePaths) : null
  const items: Json[] = []
  for (const entry of slice) {
    if (entry.file !== null) {
      if (versions !== null) {
        const list = versions.get(entry.path) ?? []
        const created = list.at(-1)?.lastModifiedDateTime ?? entry.file.modified
        items.push(fileJson(tenant, origin, entry.file, created, list))
      } else {
        const created = createdMap?.get(entry.path) ?? entry.file.modified
        items.push(fileJson(tenant, origin, entry.file, created))
      }
    } else {
      items.push(folderIn(d, drive, entry.path, root))
    }
  }
  return { items, total }
}

// Every item at or under `scope`, folders first and each before its children,
// as a full enumeration lists them; the root folder carries its `root` facet.
export async function scopeItems(
  db: Db,
  tenant: string,
  origin: string,
  drive: string,
  scope: string,
  root: string,
  opts: RenderOptions = {},
): Promise<Json[]> {
  const inside = (path: string): boolean =>
    scope === '' || path === scope || path.startsWith(`${scope}/`)
  const d = await readDrive(db, tenant, drive)
  const folders = new Set([scope, ...[...d.dirs.keys()].filter(inside)])
  const value: Json[] = []
  for (const path of [...folders].sort()) value.push(folderIn(d, drive, path, root))
  const files = [...d.files.values()]
    .sort((a, b) => (a.path < b.path ? -1 : 1))
    .filter((row) => inside(row.path))
  const filePaths = files.map((row) => row.path)
  const expand = opts.expandVersions === true
  const versions = expand ? await versionsFor(db, tenant, drive, filePaths) : null
  const createdMap =
    !expand && opts.needCreated !== false ? await createdAtFor(db, tenant, drive, filePaths) : null
  for (const row of files) {
    if (versions !== null) {
      const list = versions.get(row.path) ?? []
      const created = list.at(-1)?.lastModifiedDateTime ?? row.modified
      value.push(fileJson(tenant, origin, row, created, list))
    } else {
      const created = createdMap?.get(row.path) ?? row.modified
      value.push(fileJson(tenant, origin, row, created))
    }
  }
  return value
}
