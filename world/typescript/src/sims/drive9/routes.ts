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
import { route, transaction } from '../../engine/index.ts'
import type { Ctx, Handler, JsonValue, Reply, Route } from '../../engine/index.ts'
import { INLINE_THRESHOLD, MAX_BATCH_STAT_PATHS, MAX_UPLOAD_BYTES } from './config.ts'
import { canonicalize, decodeSourceHeader, Drive9Error, header } from './path.ts'
import {
  addToken,
  authenticate,
  checkRevision,
  children,
  copyFile,
  deleteNode,
  ensureParentDirs,
  hasChildren,
  integerHeader,
  jsonObject,
  makeDirectory,
  nodeAt,
  optionalInteger,
  readContent,
  relocate,
  resolveNode,
  ROOT,
  writeFile,
} from './store.ts'
import type { Drive9Node, Drive9Request } from './store.ts'
import {
  abortUpload,
  appendUpload,
  completeUpload,
  getObject,
  initiateUpload,
  objectUrl,
  patchUpload,
  presignBatch,
  presignPart,
  putPart,
} from './uploads.ts'

const OK: Reply = { status: 200, body: { status: 'ok' } }

function wire(handler: Handler): Handler {
  return (ctx) => {
    try {
      return handler(ctx)
    } catch (cause) {
      if (!(cause instanceof Drive9Error)) throw cause
      return { status: cause.status, body: { error: cause.message } }
    }
  }
}

function authenticated(
  method: string,
  path: string,
  handler: (request: Drive9Request) => Reply,
  write = false,
): Route {
  return route(
    method,
    path,
    wire((ctx) => handler(authenticate(ctx, write))),
    { write },
  )
}

function addressedPath({ ctx }: Drive9Request): string {
  return '/' + (ctx.params.path ?? '')
}

function fileDestination(raw: string): string {
  const path = canonicalize(raw, false)
  if (path === '/') throw new Drive9Error(400, 'invalid path')
  return path
}

function found(node: Drive9Node | null): Drive9Node {
  if (node === null) throw new Drive9Error(404, 'not found')
  return node
}

function provision(ctx: Ctx): Reply {
  const fsId = randomUUID()
  const token = randomUUID()
  addToken(ctx, token, fsId)
  return { status: 202, body: { tenant_id: fsId, api_key: token, status: 'provisioning' } }
}

function status(): Reply {
  return {
    status: 200,
    body: {
      status: 'active',
      kind: 'live',
      max_upload_bytes: MAX_UPLOAD_BYTES,
      inline_threshold: INLINE_THRESHOLD,
    },
  }
}

function headFile(request: Drive9Request): Reply {
  const node = resolveNode(request, addressedPath(request))
  if (node === null) return { status: 404 }
  const headers: Record<string, string> = {
    'X-Dat9-IsDir': String(Boolean(node.isDir)),
    'X-Dat9-Mtime': String(node.mtime),
    'X-Dat9-Nlink': String(node.nlink),
  }
  if (node.path !== '/') headers['X-Dat9-Resource-ID'] = node.resourceId
  if (node.revision) headers['X-Dat9-Revision'] = String(node.revision)
  if (!node.isDir) headers['X-Dat9-Storage-Type'] = node.storageType
  if (node.storageType === 'extent') {
    headers['X-Dat9-Content-Layout'] = 'extent'
    headers['X-Dat9-Extent-Ino'] = String(node.extentIno ?? 0)
  }
  if (node.hasMode) headers['X-Dat9-Mode'] = String(node.mode)
  // The engine computes Content-Length from the reply buffer and suppresses the body on HEAD.
  return { status: 200, body: Buffer.alloc(node.isDir ? 0 : node.size), headers }
}

function statFile(node: Drive9Node): Reply {
  return {
    status: 200,
    headers: { 'X-Dat9-Mtime': String(node.mtime) },
    body: {
      size: node.size,
      isdir: Boolean(node.isDir),
      resource_id: node.resourceId,
      // Enriched stat reports the directory dentry, while HEAD, list, and
      // batch-stat report its backing inode.
      nlink: node.isDir ? 2 : node.nlink,
      revision: node.isDir ? 0 : node.revision,
      mtime: node.mtime,
      content_type: node.contentType ?? '',
      semantic_text: '',
      description: node.description ?? '',
      tags: {},
    },
  }
}

function entry(node: Drive9Node) {
  return {
    isDir: Boolean(node.isDir),
    ...(node.mtime ? { mtime: node.mtime } : {}),
    ...(node.revision ? { revision: node.revision } : {}),
    mode: node.mode,
    hasMode: Boolean(node.hasMode),
    resource_id: node.resourceId,
    nlink: node.nlink,
  }
}

function getFile(request: Drive9Request): Reply {
  const { ctx } = request
  const raw = addressedPath(request)
  if (ctx.query.has('stat')) return statFile(found(resolveNode(request, raw)))
  if (ctx.query.has('list')) {
    const path = canonicalize(raw, true)
    const entries = children(request, path).map((node) => ({
      name: node.name,
      size: node.isDir ? 0 : node.size,
      ...entry(node),
      ...(node.extentIno ? { extent_ino: node.extentIno } : {}),
    }))
    return { status: 200, body: { entries } }
  }
  // A content GET reads the file even if the caller spells it with a slash.
  const path = canonicalize(raw, false)
  const node = found(path === '/' ? null : nodeAt(request, path))
  if (node.storageType === 'extent') {
    return {
      status: 422,
      headers: {
        'X-Dat9-Content-Layout': 'extent',
        'X-Dat9-Storage-Type': 'extent',
        'X-Dat9-Extent-Ino': String(node.extentIno ?? 0),
        'X-Dat9-Extent-Length': String(node.size),
      },
      body: { error: 'extent content is not served inline' },
    }
  }
  if (node.storageType === 's3' && node.storageRef !== null) {
    return { status: 302, headers: { Location: objectUrl(request, node.storageRef).href } }
  }
  return { status: 200, body: Buffer.from(readContent(request, path)) }
}

function putFile(request: Drive9Request): Reply {
  const { ctx } = request
  const path = fileDestination(addressedPath(request))
  const expected = integerHeader(ctx, 'X-Dat9-Expected-Revision')
  const previous = nodeAt(request, path)
  checkRevision(previous, expected)
  const size = integerHeader(ctx, 'X-Dat9-Content-Length') ?? ctx.body.length
  if (size > MAX_UPLOAD_BYTES) throw new Drive9Error(413, 'upload too large')
  if (size >= INLINE_THRESHOLD) {
    if (!header(ctx.headers, 'X-Dat9-Part-Checksums')) {
      throw new Drive9Error(400, 'missing X-Dat9-Part-Checksums header')
    }
    throw new Drive9Error(501, 'v1 PUT upload not simulated')
  }
  if (size !== ctx.body.length) throw new Drive9Error(400, 'content length mismatch')
  const revision = transaction(ctx.sql, () =>
    writeFile(
      request,
      path,
      {
        content: ctx.body,
        contentType: header(ctx.headers, 'Content-Type') ?? 'application/octet-stream',
      },
      previous,
    ),
  )
  return { status: 200, body: { status: 'ok', revision } }
}

function remove(request: Drive9Request): Reply {
  const { ctx } = request
  const raw = addressedPath(request)
  if (canonicalize(raw, false) === '/') throw new Drive9Error(400, 'invalid path')
  const recursive = ctx.query.has('recursive')
  const kind = recursive ? '' : (ctx.query.get('kind') ?? '')
  if (kind !== '' && kind !== 'file' && kind !== 'dir') {
    throw new Drive9Error(400, 'invalid delete kind')
  }
  const node = found(
    kind === '' ? resolveNode(request, raw) : nodeAt(request, canonicalize(raw, kind === 'dir')),
  )
  if (!recursive && node.isDir && hasChildren(request, node.path)) {
    throw new Drive9Error(409, 'directory not empty: ' + node.path)
  }
  deleteNode(request, node, recursive)
  return OK
}

function mkdir(request: Drive9Request, raw: string): Reply {
  const { ctx } = request
  const path = canonicalize(raw, true)
  if (path === '/') return OK
  if (nodeAt(request, path) !== null) throw new Drive9Error(409, 'path already exists')
  const rawMode = ctx.query.get('mode')
  const mode =
    rawMode === null
      ? undefined
      : optionalInteger(/^\d+$/.test(rawMode) ? Number(rawMode) : NaN, 'mode')
  transaction(ctx.sql, () => {
    ensureParentDirs(request, path)
    makeDirectory(request, path, mode ?? undefined)
  })
  return OK
}

function rename(request: Drive9Request, raw: string): Reply {
  const { ctx } = request
  const from = decodeSourceHeader(ctx.headers, 'X-Dat9-Rename-Source')
  const source = found(resolveNode(request, from))
  const path = canonicalize(raw, Boolean(source.isDir))
  if (source.path === '/' || path === '/') throw new Drive9Error(400, 'invalid path')
  if (source.path === path) return OK
  if (source.isDir && path.startsWith(source.path)) throw new Drive9Error(409, 'path conflict')
  const existing = nodeAt(request, path)
  if (existing?.isDir && hasChildren(request, path))
    throw new Drive9Error(409, 'path already exists')
  transaction(ctx.sql, () => {
    if (existing !== null) deleteNode(request, existing)
    relocate(request, source, path)
  })
  return OK
}

function copy(request: Drive9Request, raw: string): Reply {
  const { ctx } = request
  const from = canonicalize(decodeSourceHeader(ctx.headers, 'X-Dat9-Copy-Source'), false)
  const path = fileDestination(raw)
  const source = found(from === '/' ? null : nodeAt(request, from))
  if (source.storageType === 'extent') throw new Drive9Error(422, 'extent content cannot be copied')
  transaction(ctx.sql, () => copyFile(request, source, path))
  return OK
}

function postFile(request: Drive9Request): Reply {
  const { query } = request.ctx
  const raw = addressedPath(request)
  if (query.has('mkdir')) return mkdir(request, raw)
  if (query.has('rename')) return rename(request, raw)
  if (query.has('copy')) return copy(request, raw)
  if (query.has('append')) return appendUpload(request, fileDestination(raw))
  throw new Drive9Error(400, 'unknown POST action')
}

function batchEntry(request: Drive9Request, raw: JsonValue): JsonValue {
  try {
    if (typeof raw !== 'string') throw new Drive9Error(400, 'invalid path')
    const node = found(resolveNode(request, raw))
    if (node === ROOT) return { path: raw, status: 200, isDir: true, hasMode: false, nlink: 2 }
    return {
      path: raw,
      status: 200,
      ...entry(node),
      ...(node.isDir ? {} : { size: node.size }),
    }
  } catch (cause) {
    if (!(cause instanceof Drive9Error)) throw cause
    return { path: raw, status: cause.status, error: cause.message, isDir: false, hasMode: false }
  }
}

function batchStat(request: Drive9Request): Reply {
  const { paths } = jsonObject(request.ctx)
  if (!Array.isArray(paths) || paths.length > MAX_BATCH_STAT_PATHS) {
    throw new Drive9Error(400, 'invalid paths')
  }
  return { status: 200, body: { results: paths.map((path) => batchEntry(request, path)) } }
}

export function drive9Routes(): Route[] {
  const files = ['/v1/fs', '/v1/fs/*path'].flatMap((path) => [
    authenticated('HEAD', path, headFile),
    authenticated('GET', path, getFile),
    authenticated('PUT', path, putFile, true),
    authenticated('DELETE', path, remove, true),
    authenticated('POST', path, postFile, true),
    authenticated(
      'PATCH',
      path,
      (req) => patchUpload(req, fileDestination(addressedPath(req))),
      true,
    ),
  ])
  // The engine treats :name as a capture. Batch stat has a literal colon.
  const batch = authenticated('POST', '/v1/fs:batch-stat', batchStat)
  batch.pattern = /^\/v1\/fs:batch-stat$/
  batch.params = []
  return [
    route('GET', '/healthz', () => ({ status: 200, body: { status: 'ok' } })),
    route('POST', '/v1/provision', provision, { write: true }),
    authenticated('GET', '/v1/status', status),
    ...files,
    batch,
    authenticated('POST', '/v2/uploads/initiate', initiateUpload, true),
    authenticated('POST', '/v2/uploads/:id/presign', presignPart, true),
    authenticated('POST', '/v2/uploads/:id/presign-batch', presignBatch, true),
    authenticated('POST', '/v2/uploads/:id/complete', (req) => completeUpload(req, true), true),
    authenticated('POST', '/v2/uploads/:id/abort', (req) => abortUpload(req, true), true),
    authenticated('POST', '/v1/uploads/:id/complete', (req) => completeUpload(req, false), true),
    authenticated('DELETE', '/v1/uploads/:id', (req) => abortUpload(req, false), true),
    route('PUT', '/s3/:fsId/upload/:id/:number', wire(putPart), { write: true }),
    route('GET', '/s3/:fsId/objects/*key', wire(getObject)),
  ]
}
