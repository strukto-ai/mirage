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

import { randomUUID } from 'node:crypto'
import { all, exec, one } from '../../engine/index.ts'
import type { Ctx, JsonValue } from '../../engine/index.ts'
import { DEFAULT_FS_ID, DEFAULT_TOKEN } from './config.ts'
import { basename, canonicalize, Drive9Error, header, parentPath } from './path.ts'

export interface Drive9Request {
  ctx: Ctx
  fsId: string
}

export interface Drive9Node {
  path: string
  name: string
  isDir: 0 | 1
  size: number
  storageType: 'db9' | 's3' | 'extent'
  storageRef: string | null
  revision: number
  mtime: number
  mode: number
  hasMode: 0 | 1
  resourceId: string
  nlink: number
  contentType: string | null
  description: string | null
  extentIno: number | null
}

interface FileWrite {
  content: Uint8Array
  storageRef?: string | null
  contentType?: string | null
  description?: string | null
}

const OWNER = 'tenant = ? AND fsId = ?'
const NODE_KEY = OWNER + ' AND path = ?'
const SUBTREE = OWNER + ' AND substr(path, 1, length(?)) = ?'
const NODES =
  'SELECT path, name, isDir, size, storageType, storageRef, revision, mtime, mode, hasMode, ' +
  'resourceId, contentType, description, extentIno, ' +
  "CASE WHEN node.isDir OR node.resourceId = '' THEN 1 ELSE " +
  '(SELECT count(*) FROM Drive9Node AS alias WHERE alias.tenant = node.tenant ' +
  'AND alias.fsId = node.fsId AND alias.resourceId = node.resourceId AND alias.isDir = 0) END AS nlink ' +
  'FROM Drive9Node AS node'

export const ROOT: Drive9Node = {
  path: '/',
  name: '',
  isDir: 1,
  size: 0,
  storageType: 'db9',
  storageRef: null,
  revision: 0,
  mtime: 0,
  mode: 0,
  hasMode: 0,
  resourceId: '',
  nlink: 2,
  contentType: null,
  description: null,
  extentIno: null,
}

export function serverNow({ clock }: Ctx): number {
  return Math.floor((clock.running ? Date.parse(clock.lastIso(true)) : Date.now()) / 1000)
}

export function addToken(ctx: Ctx, token: string, fsId: string): void {
  exec(
    ctx.sql,
    'INSERT INTO Drive9Token (tenant, token, fsId) VALUES (?, ?, ?)',
    ctx.tenant,
    token,
    fsId,
  )
}

export function authenticate(ctx: Ctx, write: boolean): Drive9Request {
  const token = /^Bearer (\S+)$/.exec(header(ctx.headers, 'authorization') ?? '')?.[1]
  if (token === undefined) throw new Drive9Error(401, 'missing or malformed Authorization header')
  const stored = one<{ fsId: string }>(
    ctx.sql,
    'SELECT fsId FROM Drive9Token WHERE tenant = ? AND token = ?',
    ctx.tenant,
    token,
  )
  if (stored !== null) return { ctx, fsId: stored.fsId }
  // Only an empty tenant gets the implicit fixture token. Provisioning an
  // empty tenant leaves it with just the new key. A seeded key stays valid.
  if (
    token !== DEFAULT_TOKEN ||
    one(ctx.sql, 'SELECT 1 FROM Drive9Token WHERE tenant = ? LIMIT 1', ctx.tenant) !== null
  ) {
    throw new Drive9Error(401, 'invalid API key')
  }
  if (write) addToken(ctx, token, DEFAULT_FS_ID)
  return { ctx, fsId: DEFAULT_FS_ID }
}

function owner({ ctx, fsId }: Drive9Request): [string, string] {
  return [ctx.tenant, fsId]
}

export function nodeAt(request: Drive9Request, path: string): Drive9Node | null {
  if (path === '/') return ROOT
  return one(request.ctx.sql, `${NODES} WHERE ${NODE_KEY}`, ...owner(request), path)
}

export function resolveNode(request: Drive9Request, raw: string): Drive9Node | null {
  if (raw.endsWith('/')) return nodeAt(request, canonicalize(raw, true))
  return nodeAt(request, canonicalize(raw, false)) ?? nodeAt(request, canonicalize(raw, true))
}

export function readContent(request: Drive9Request, path: string): Uint8Array {
  return (
    one<{ content: Uint8Array | null }>(
      request.ctx.sql,
      `SELECT content FROM Drive9Node WHERE ${NODE_KEY}`,
      ...owner(request),
      path,
    )?.content ?? Buffer.alloc(0)
  )
}

export function children(request: Drive9Request, path: string): Drive9Node[] {
  return all(
    request.ctx.sql,
    `${NODES} WHERE ${OWNER} AND parentPath = ? ORDER BY name`,
    ...owner(request),
    path,
  )
}

export function hasChildren(request: Drive9Request, path: string): boolean {
  return (
    one(
      request.ctx.sql,
      `SELECT 1 FROM Drive9Node WHERE ${OWNER} AND parentPath = ? LIMIT 1`,
      ...owner(request),
      path,
    ) !== null
  )
}

export function makeDirectory(request: Drive9Request, path: string, mode = 0o755): void {
  exec(
    request.ctx.sql,
    'INSERT INTO Drive9Node (tenant, fsId, path, parentPath, name, isDir, revision, mtime, mode, hasMode, resourceId) ' +
      'VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?, 1, ?)',
    ...owner(request),
    path,
    parentPath(path),
    basename(path),
    serverNow(request.ctx),
    mode,
    randomUUID(),
  )
}

export function ensureParentDirs(request: Drive9Request, path: string): void {
  const missing: string[] = []
  for (
    let parent = parentPath(path);
    nodeAt(request, parent) === null;
    parent = parentPath(parent)
  ) {
    missing.push(parent)
  }
  for (const dir of missing.reverse()) makeDirectory(request, dir)
}

export function writeFile(
  request: Drive9Request,
  path: string,
  file: FileWrite,
  previous: Drive9Node | null,
): number {
  const revision = (previous?.revision ?? 0) + 1
  const values = [
    file.content,
    file.content.length,
    file.storageRef ? 's3' : 'db9',
    file.storageRef ?? null,
    revision,
    serverNow(request.ctx),
    file.contentType ?? null,
    file.description ?? null,
  ] as const
  if (previous !== null) {
    const resourceId = previous.resourceId || randomUUID()
    const key = previous.resourceId ? OWNER + ' AND resourceId = ? AND isDir = 0' : NODE_KEY
    exec(
      request.ctx.sql,
      'UPDATE Drive9Node SET content = ?, size = ?, storageType = ?, storageRef = ?, revision = ?, ' +
        'mtime = ?, contentType = ?, description = ?, resourceId = ?, extentIno = NULL ' +
        `WHERE ${key}`,
      ...values,
      resourceId,
      ...owner(request),
      previous.resourceId || path,
    )
    return revision
  }
  ensureParentDirs(request, path)
  exec(
    request.ctx.sql,
    'INSERT INTO Drive9Node (tenant, fsId, path, parentPath, name, isDir, content, size, storageType, ' +
      'storageRef, revision, mtime, contentType, description, mode, hasMode, resourceId) ' +
      'VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)',
    ...owner(request),
    path,
    parentPath(path),
    basename(path),
    ...values,
    0o644,
    randomUUID(),
  )
  return revision
}

export function copyFile(request: Drive9Request, source: Drive9Node, path: string): void {
  if (nodeAt(request, path) !== null) throw new Drive9Error(500, 'backend unavailable')
  ensureParentDirs(request, path)
  exec(
    request.ctx.sql,
    'INSERT INTO Drive9Node (tenant, fsId, path, parentPath, name, isDir, content, size, ' +
      'storageType, storageRef, revision, mtime, mode, hasMode, resourceId, contentType, description) ' +
      'SELECT tenant, fsId, ?, ?, ?, 0, content, size, storageType, storageRef, revision, mtime, mode, hasMode, ' +
      `resourceId, contentType, description FROM Drive9Node WHERE ${NODE_KEY}`,
    path,
    parentPath(path),
    basename(path),
    ...owner(request),
    source.path,
  )
}

export function deleteNode(request: Drive9Request, node: Drive9Node, recursive = false): void {
  const path = node.path
  if (recursive && node.isDir) {
    exec(request.ctx.sql, `DELETE FROM Drive9Node WHERE ${SUBTREE}`, ...owner(request), path, path)
    return
  }
  exec(request.ctx.sql, `DELETE FROM Drive9Node WHERE ${NODE_KEY}`, ...owner(request), path)
}

export function relocate(request: Drive9Request, source: Drive9Node, path: string): void {
  const oldPath = source.path
  ensureParentDirs(request, path)
  if (source.isDir) {
    exec(
      request.ctx.sql,
      'UPDATE Drive9Node SET path = ? || substr(path, length(?) + 1), ' +
        'parentPath = CASE WHEN path = ? THEN ? ELSE ? || substr(parentPath, length(?) + 1) END, ' +
        `name = CASE WHEN path = ? THEN ? ELSE name END WHERE ${SUBTREE}`,
      path,
      oldPath,
      oldPath,
      parentPath(path),
      path,
      oldPath,
      oldPath,
      basename(path),
      ...owner(request),
      oldPath,
      oldPath,
    )
    return
  }
  exec(
    request.ctx.sql,
    `UPDATE Drive9Node SET path = ?, parentPath = ?, name = ? WHERE ${NODE_KEY}`,
    path,
    parentPath(path),
    basename(path),
    ...owner(request),
    oldPath,
  )
}

export function jsonObject(ctx: Ctx): Record<string, JsonValue> {
  let value: JsonValue
  try {
    value = ctx.json()
  } catch (cause) {
    if (!(cause instanceof SyntaxError)) throw cause
    throw new Drive9Error(400, 'invalid JSON')
  }
  if (value === null || Array.isArray(value) || typeof value !== 'object') {
    throw new Drive9Error(400, 'invalid JSON object')
  }
  return value
}

export function optionalInteger(value: JsonValue | undefined, field: string): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Drive9Error(400, 'invalid ' + field)
  }
  return value
}

export function integerHeader(ctx: Ctx, name: string): number | null {
  const value = header(ctx.headers, name)
  if (value === undefined) return null
  if (!/^\d+$/.test(value)) throw new Drive9Error(400, 'invalid ' + name + ' header')
  return optionalInteger(Number(value), name)
}

export function checkRevision(node: Drive9Node | null, expected: number | null): void {
  if (expected === null) return
  if (expected === 0 ? node !== null : node?.revision !== expected) {
    throw new Drive9Error(409, 'revision conflict')
  }
}
