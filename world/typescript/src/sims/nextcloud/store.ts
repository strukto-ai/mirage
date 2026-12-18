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

import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { all, bytes, BYTES, exec, one, transaction } from '../../engine/index.ts'
import type { Clock, Ctx, Headers } from '../../engine/index.ts'
import { DEFAULT_PASSWORD, DEFAULT_USER } from './config.ts'

export interface FileSpace {
  db: DatabaseSync
  tenant: string
  username: string
  now: number
}

export interface DavNode {
  path: string
  isDir: 0 | 1
  size: number
  contentType: string | null
  mtime: number
  etag: string
  checksums: string | null
}

export interface FileWrite {
  content: Uint8Array
  contentType: string | null
  mtime: number
  checksums: string | null
}

const OWNER = 'tenant = ? AND username = ?'
const NODE_KEY = `${OWNER} AND path = ?`
const DESCENDANT = 'substr(path, 1, length(?)) = ?'
const SUBTREE = `${OWNER} AND (path = ? OR ${DESCENDANT})`
const NODES =
  'SELECT path, isDir, coalesce(length(content), 0) AS size, contentType, mtime, etag, checksums FROM NextcloudNode'
const UPLOAD_KEY = `${OWNER} AND uploadId = ?`
const EMPTY_ROOT_ETAG = '00000000000000000000000000000000'

export function header(headers: Headers, name: string): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

export function serverNowMs(clock: Clock): number {
  // Clients wait out the delete fence in real time using Date and getlastmodified.
  return clock.running ? Date.parse(clock.lastIso(true)) : Date.now()
}

function newEtag(): string {
  return randomBytes(16).toString('hex')
}

function ensureDefaultUser({ db, tenant, username }: FileSpace): void {
  if (username !== DEFAULT_USER) return
  exec(
    db,
    'INSERT OR IGNORE INTO NextcloudUser (tenant, username, password) SELECT ?, ?, ? ' +
      'WHERE NOT EXISTS (SELECT 1 FROM NextcloudUser WHERE tenant = ?)',
    tenant,
    DEFAULT_USER,
    DEFAULT_PASSWORD,
    tenant,
  )
}

export function authenticate(db: DatabaseSync, tenant: string, headers: Headers): string | null {
  const encoded = /^Basic ([A-Za-z0-9+/]+=*)$/i.exec(header(headers, 'authorization') ?? '')?.[1]
  if (encoded === undefined) return null
  const credentials = Buffer.from(encoded, 'base64').toString('utf8')
  const colon = credentials.indexOf(':')
  if (colon < 0) return null
  const username = credentials.slice(0, colon)
  const user = one<{ password: string }>(
    db,
    `SELECT password FROM NextcloudUser WHERE ${OWNER}`,
    tenant,
    username,
  )
  const password = credentials.slice(colon + 1)
  if (user !== null) return user.password === password ? username : null
  if (username !== DEFAULT_USER || password !== DEFAULT_PASSWORD) return null
  return one(db, 'SELECT 1 FROM NextcloudUser WHERE tenant = ? LIMIT 1', tenant) === null
    ? username
    : null
}

function owner(space: FileSpace): [string, string] {
  return [space.tenant, space.username]
}

export function normalizeDavPath(rawPath: string): string | null {
  const segments = rawPath.split('/').filter((part) => part !== '')
  if (segments.some((part) => part === '..' || part === '.' || part.includes('\0'))) return null
  return '/' + segments.join('/')
}

export function parentPath(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/'
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

export function childPrefix(path: string): string {
  return path === '/' ? '/' : path + '/'
}

export function nodeAt(space: FileSpace, path: string): DavNode | null {
  const node = one<DavNode>(space.db, `${NODES} WHERE ${NODE_KEY}`, ...owner(space), path)
  if (node !== null || path !== '/') return node
  return {
    path: '/',
    isDir: 1,
    size: 0,
    contentType: null,
    checksums: null,
    mtime: space.now,
    etag: EMPTY_ROOT_ETAG,
  }
}

export function materializeFileSpace(space: FileSpace): void {
  ensureDefaultUser(space)
  exec(
    space.db,
    "INSERT OR IGNORE INTO NextcloudNode (tenant, username, path, isDir, mtime, etag) VALUES (?, ?, '/', 1, ?, ?)",
    ...owner(space),
    space.now,
    EMPTY_ROOT_ETAG,
  )
}

export function bumpAncestors(space: FileSpace, path: string, nowSec: number): void {
  while (path !== '/') {
    path = parentPath(path)
    setModified(space, path, nowSec)
  }
}

function setModified(space: FileSpace, path: string, mtime: number): void {
  exec(
    space.db,
    `UPDATE NextcloudNode SET mtime = ?, etag = ? WHERE ${NODE_KEY}`,
    mtime,
    newEtag(),
    ...owner(space),
    path,
  )
}

export function patchModified(space: FileSpace, path: string, mtime: number): void {
  transaction(space.db, () => {
    setModified(space, path, mtime)
    const ancestorTime = Math.min(mtime, space.now)
    const etag = newEtag()
    while (path !== '/') {
      path = parentPath(path)
      exec(
        space.db,
        `UPDATE NextcloudNode SET mtime = max(mtime, ?), etag = ? WHERE ${NODE_KEY}`,
        ancestorTime,
        etag,
        ...owner(space),
        path,
      )
    }
  })
}

export function descendants(space: FileSpace, path: string, depth: number): DavNode[] {
  const prefix = childPrefix(path)
  const immediate = depth === 1 ? " AND instr(substr(path, length(?) + 1), '/') = 0" : ''
  return all<DavNode>(
    space.db,
    `${NODES} WHERE ${OWNER} AND path <> ? AND ${DESCENDANT}${immediate} ORDER BY path`,
    ...owner(space),
    path,
    prefix,
    prefix,
    ...(depth === 1 ? [prefix] : []),
  )
}

export function subtreeSize(space: FileSpace, path: string): number {
  const prefix = childPrefix(path)
  return (
    one<{ size: number }>(
      space.db,
      `SELECT coalesce(sum(length(content)), 0) AS size FROM NextcloudNode WHERE ${OWNER} AND ${DESCENDANT}`,
      ...owner(space),
      prefix,
      prefix,
    )?.size ?? 0
  )
}

export function quota(space: FileSpace): number | null {
  return (
    one<{ quotaBytes: number | null }>(
      space.db,
      `SELECT quotaBytes FROM NextcloudUser WHERE ${OWNER}`,
      ...owner(space),
    )?.quotaBytes ?? null
  )
}

export function readContent(space: FileSpace, path: string): Uint8Array {
  return (
    one<{ content: Uint8Array | null }>(
      space.db,
      `SELECT content FROM NextcloudNode WHERE ${NODE_KEY}`,
      ...owner(space),
      path,
    )?.content ?? Buffer.alloc(0)
  )
}

export function makeDirectory(space: FileSpace, path: string, nowSec: number): void {
  exec(
    space.db,
    'INSERT INTO NextcloudNode (tenant, username, path, isDir, mtime, etag) VALUES (?, ?, ?, 1, ?, ?)',
    ...owner(space),
    path,
    nowSec,
    newEtag(),
  )
  bumpAncestors(space, path, nowSec)
}

function integer(text: string | undefined): number | null {
  if (text === undefined || !/^\d+$/.test(text)) return null
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : null
}

export function fileWrite(ctx: Ctx, content: Uint8Array, nowSec: number): FileWrite {
  const mtime = integer(header(ctx.headers, 'x-oc-mtime'))
  return {
    content,
    contentType: header(ctx.headers, 'content-type') ?? null,
    mtime: mtime !== null && mtime > 0 && mtime <= 8.64e12 ? mtime : nowSec,
    checksums: header(ctx.headers, 'oc-checksum') ?? null,
  }
}

export function writeFile(space: FileSpace, path: string, file: FileWrite, nowSec: number): string {
  const etag = newEtag()
  exec(
    space.db,
    'INSERT INTO NextcloudNode (tenant, username, path, isDir, content, contentType, mtime, etag, checksums) ' +
      `VALUES (?, ?, ?, 0, ${BYTES}, ?, ?, ?, ?) ON CONFLICT (tenant, username, path) DO UPDATE SET ` +
      'content = excluded.content, contentType = excluded.contentType, mtime = excluded.mtime, ' +
      'etag = excluded.etag, checksums = excluded.checksums',
    ...owner(space),
    path,
    ...bytes(file.content),
    file.contentType,
    file.mtime,
    etag,
    file.checksums,
  )
  bumpAncestors(space, path, nowSec)
  return etag
}

export function deleteSubtree(space: FileSpace, path: string): void {
  const prefix = childPrefix(path)
  exec(
    space.db,
    `DELETE FROM NextcloudNode WHERE ${SUBTREE}`,
    ...owner(space),
    path,
    prefix,
    prefix,
  )
}

export function relocate(
  space: FileSpace,
  source: string,
  destination: string,
  nowSec: number,
  move: boolean,
  shallow: boolean,
): void {
  transaction(space.db, () => {
    deleteSubtree(space, destination)
    const prefix = childPrefix(source)
    const where = shallow ? NODE_KEY : SUBTREE
    const params = [...owner(space), source, ...(shallow ? [] : [prefix, prefix])]
    if (move) {
      exec(
        space.db,
        `UPDATE NextcloudNode SET path = ? || substr(path, length(?) + 1) WHERE ${where}`,
        destination,
        source,
        ...params,
      )
      bumpAncestors(space, source, nowSec)
    } else {
      exec(
        space.db,
        'INSERT INTO NextcloudNode (tenant, username, path, isDir, content, contentType, mtime, etag, checksums) ' +
          'SELECT tenant, username, ? || substr(path, length(?) + 1), isDir, content, contentType, ' +
          `CASE WHEN isDir THEN ? ELSE mtime END, lower(hex(randomblob(16))), checksums FROM NextcloudNode WHERE ${where}`,
        destination,
        source,
        nowSec,
        ...params,
      )
    }
    bumpAncestors(space, destination, nowSec)
  })
}

export function uploadAt(space: FileSpace, id: string): { createdAt: number } | null {
  return one(
    space.db,
    `SELECT createdAt FROM NextcloudUpload WHERE ${UPLOAD_KEY}`,
    ...owner(space),
    id,
  )
}

export function openUpload(
  space: FileSpace,
  id: string,
  destination: string | null,
  nowSec: number,
): void {
  exec(
    space.db,
    'INSERT INTO NextcloudUpload (tenant, username, uploadId, destination, createdAt) VALUES (?, ?, ?, ?, ?)',
    ...owner(space),
    id,
    destination,
    nowSec,
  )
}

export function writeChunk(space: FileSpace, id: string, name: string, content: Buffer): boolean {
  const exists =
    one(
      space.db,
      `SELECT 1 FROM NextcloudUploadChunk WHERE ${UPLOAD_KEY} AND name = ?`,
      ...owner(space),
      id,
      name,
    ) !== null
  exec(
    space.db,
    `INSERT INTO NextcloudUploadChunk (tenant, username, uploadId, name, content) VALUES (?, ?, ?, ?, ${BYTES}) ` +
      'ON CONFLICT (tenant, username, uploadId, name) DO UPDATE SET content = excluded.content',
    ...owner(space),
    id,
    name,
    ...bytes(content),
  )
  return exists
}

export function chunkList(space: FileSpace, id: string): { name: string; size: number }[] {
  return all(
    space.db,
    `SELECT name, length(content) AS size FROM NextcloudUploadChunk WHERE ${UPLOAD_KEY} ORDER BY name`,
    ...owner(space),
    id,
  )
}

export function assemble(space: FileSpace, id: string): Buffer {
  const parts = all<{ content: Uint8Array }>(
    space.db,
    `SELECT content FROM NextcloudUploadChunk WHERE ${UPLOAD_KEY} ORDER BY name`,
    ...owner(space),
    id,
  )
  return Buffer.concat(parts.map(({ content }) => content))
}

export function deleteUpload(space: FileSpace, id: string): void {
  exec(space.db, `DELETE FROM NextcloudUploadChunk WHERE ${UPLOAD_KEY}`, ...owner(space), id)
  exec(space.db, `DELETE FROM NextcloudUpload WHERE ${UPLOAD_KEY}`, ...owner(space), id)
}
