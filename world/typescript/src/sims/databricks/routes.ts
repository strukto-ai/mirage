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

import { basename, rangeReply, route } from '../../engine/index.ts'
import type { Ctx, Route, Reply } from '../../engine/index.ts'
import { SIZELESS_IN_LISTINGS } from './config.ts'
import {
  bytesOf,
  deleteNode,
  fileAt,
  hasChildren,
  isDir,
  listChildrenPage,
  makeDir,
  norm,
  putFile,
} from './store.ts'
import type { ChildMeta } from './store.ts'

const FILES = '/api/2.0/fs/files/*tail'
const DIRS = '/api/2.0/fs/directories/*tail'
const MAX_PAGE_SIZE = 1000
const INT64_MAX = (1n << 63n) - 1n
const DECIMAL_UINT_RE = /^\d+$/

interface PageCursor {
  p: string
  d: 0 | 1
  s: number
  k: string
}

function invalidParam(message: string): Reply {
  return { status: 400, body: { error_code: 'INVALID_PARAMETER_VALUE', message } }
}

function encodePageToken(dir: string, row: ChildMeta): string {
  const cursor: PageCursor = { p: dir, d: row.isDirectory ? 1 : 0, s: row.seq, k: row.path }
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function decodePageToken(raw: string): PageCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const rec = parsed as Record<string, unknown>
    if (
      typeof rec.p === 'string' &&
      (rec.d === 0 || rec.d === 1) &&
      typeof rec.s === 'number' &&
      Number.isFinite(rec.s) &&
      typeof rec.k === 'string'
    ) {
      return { p: rec.p, d: rec.d, s: rec.s, k: rec.k }
    }
    return null
  } catch {
    return null
  }
}

// Databricks Files API defines page_size as a non-negative int64 where 0 means
// "use maximum allowed" and values above the cap clamp to MAX_PAGE_SIZE.
function parsePageSize(raw: string | null): number | null {
  if (raw === null) return MAX_PAGE_SIZE
  if (!DECIMAL_UINT_RE.test(raw)) return null
  const value = BigInt(raw)
  if (value > INT64_MAX) return null
  if (value === 0n || value >= BigInt(MAX_PAGE_SIZE)) return MAX_PAGE_SIZE
  return Number(value)
}

function notFound(path: string): Reply {
  return {
    status: 404,
    body: { error_code: 'RESOURCE_DOES_NOT_EXIST', message: `Path does not exist: ${path}` },
  }
}

// RFC 7231's IMF-fixdate, which is what python's email.utils.formatdate(usegmt)
// writes. toUTCString spells it the same way, so the two sims hand the reader
// byte-identical Last-Modified values.
function httpDate(ms: number): string {
  return new Date(ms).toUTCString()
}

function remoteOf(ctx: Ctx): string {
  return `/${ctx.params.tail ?? ''}`
}

async function readFile(ctx: Ctx): Promise<Reply> {
  const remote = remoteOf(ctx)
  const row = await fileAt(ctx.sql, ctx.tenant, norm(remote))
  if (row === null) return notFound(remote)
  const data = bytesOf(row)
  const lastModified = httpDate(row.lastModified)
  const reply = rangeReply(ctx.headers, data)
  // Guard against engine/range.ts emitting `206 bytes 0--1/0` for suffix ranges
  // on empty files until the shared engine helper is updated (RFC 9110 §14.1.2).
  if (reply.status === 206 && data.length === 0) {
    return {
      status: 416,
      body: Buffer.alloc(0),
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': 'bytes */0',
        'Last-Modified': lastModified,
      },
    }
  }
  return {
    ...reply,
    headers: {
      ...reply.headers,
      'Last-Modified': lastModified,
    },
  }
}

// HEAD is registered rather than left to the router's GET fallback, because a
// GET is the one that honours Range: the python sim answered a HEAD 200 with
// the whole length whatever the caller asked for, and falling through would
// have answered 206 instead. The engine suppresses the body and keeps the length.
async function headFile(ctx: Ctx): Promise<Reply> {
  const remote = remoteOf(ctx)
  const row = await fileAt(ctx.sql, ctx.tenant, norm(remote))
  if (row === null) return notFound(remote)
  return {
    status: 200,
    body: bytesOf(row),
    headers: { 'Last-Modified': httpDate(row.lastModified) },
  }
}

async function writeFile(ctx: Ctx): Promise<Reply> {
  const remote = remoteOf(ctx)
  await putFile(ctx.sql, ctx.tenant, remote, ctx.body, ctx.clock.nowMs())
  return { status: 200, body: { path: norm(remote) } }
}

async function removeFile(ctx: Ctx): Promise<Reply> {
  const remote = remoteOf(ctx)
  if ((await fileAt(ctx.sql, ctx.tenant, norm(remote))) === null) return notFound(remote)
  await deleteNode(ctx.sql, ctx.tenant, remote)
  return { status: 200, body: {} }
}

function entryJson(row: ChildMeta): Record<string, string | number | boolean> {
  const name = basename(row.path)
  if (row.isDirectory) {
    return { path: row.path, name, is_directory: true, last_modified: row.lastModified }
  }
  const entry: Record<string, string | number | boolean> = {
    path: row.path,
    name,
    is_directory: false,
    file_size: row.fileSize,
    last_modified: Math.trunc(row.lastModified),
  }
  if (SIZELESS_IN_LISTINGS.has(name)) delete entry.file_size
  return entry
}

async function listDir(ctx: Ctx): Promise<Reply> {
  const remote = remoteOf(ctx)
  const at = norm(remote)
  if (!(await isDir(ctx.sql, ctx.tenant, at))) return notFound(remote)
  const pageSize = parsePageSize(ctx.query.get('page_size'))
  if (pageSize === null) return invalidParam('Invalid page_size')
  const rawToken = ctx.query.get('page_token') ?? ''
  // Unrecognized tokens (such as synthetic tokens injected by client unit tests)
  // fall back to page 1; a valid cursor belonging to another directory is refused.
  const cursor = rawToken === '' ? null : decodePageToken(rawToken)
  if (cursor !== null && cursor.p !== at) return invalidParam('Invalid page_token')
  const { rows: batch, hasMore } = await listChildrenPage(
    ctx.sql,
    ctx.tenant,
    at,
    pageSize,
    cursor === null ? null : { isDirectory: cursor.d === 1, seq: cursor.s, path: cursor.k },
  )
  const last = batch.at(-1)
  const nextPageToken = hasMore && last !== undefined ? encodePageToken(at, last) : ''
  return { status: 200, body: { contents: batch.map(entryJson), next_page_token: nextPageToken } }
}

async function headDir(ctx: Ctx): Promise<Reply> {
  const remote = remoteOf(ctx)
  if (!(await isDir(ctx.sql, ctx.tenant, norm(remote)))) return notFound(remote)
  return { status: 200 }
}

async function createDir(ctx: Ctx): Promise<Reply> {
  const remote = remoteOf(ctx)
  await makeDir(ctx.sql, ctx.tenant, remote)
  return { status: 200, body: { path: norm(remote) } }
}

// The Files API deletes only an empty directory: a caller removes what is in
// it first, and a child written after its listing refuses the delete. The
// refusal is the generic one, not a probed wording.
async function removeDir(ctx: Ctx): Promise<Reply> {
  const remote = remoteOf(ctx)
  if (!(await isDir(ctx.sql, ctx.tenant, norm(remote)))) return notFound(remote)
  if (await hasChildren(ctx.sql, ctx.tenant, remote)) {
    return {
      status: 400,
      body: { error_code: 'BAD_REQUEST', message: `Directory is not empty: ${remote}` },
    }
  }
  await deleteNode(ctx.sql, ctx.tenant, remote)
  return { status: 200, body: {} }
}

export function databricksRoutes(): Route[] {
  return [
    route('HEAD', FILES, headFile),
    route('GET', FILES, readFile),
    route('PUT', FILES, writeFile, { write: true }),
    route('DELETE', FILES, removeFile, { write: true }),
    route('HEAD', DIRS, headDir),
    route('GET', DIRS, listDir),
    route('PUT', DIRS, createDir, { write: true }),
    route('DELETE', DIRS, removeDir, { write: true }),
  ]
}
