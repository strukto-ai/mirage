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

import { createHash, randomUUID } from 'node:crypto'
import {
  all,
  DEFAULT_RUN,
  DEFAULT_TENANT,
  RUN_QUERY,
  TENANT_QUERY,
  exec,
  one,
  transaction,
} from '../../engine/index.ts'
import type { Ctx, JsonValue, Reply } from '../../engine/index.ts'
import {
  DEFAULT_PART_SIZE,
  MAX_ADAPTIVE_PART_SIZE,
  MAX_MULTIPART_PARTS,
  MAX_PART_SIZE,
  MAX_PRESIGN_BATCH,
  MAX_UPLOAD_BYTES,
  MIN_PART_SIZE,
  UPLOAD_TTL_SEC,
} from './config.ts'
import { canonicalize, Drive9Error, header } from './path.ts'
import {
  checkRevision,
  jsonObject,
  nodeAt,
  optionalInteger,
  readContent,
  serverNow,
  writeFile,
} from './store.ts'
import type { Drive9Node, Drive9Request } from './store.ts'

interface Upload {
  uploadId: string
  fsId: string
  version: 'v2' | 'append' | 'patch'
  targetPath: string
  storageRef: string
  totalSize: number
  partSize: number
  totalParts: number
  expectedRevision: number | null
  description: string | null
  status: 'uploading' | 'completed' | 'aborted'
  createdAt: number
  expiresAt: number
}

interface Part {
  partNumber: number
  content: Uint8Array
  size: number
  etag: string
}

interface PresignedPart {
  number: number
  url: string
  size: number
  expires_at: string
  read_url?: string
  read_headers?: { Range: string }
}

const UPLOAD_KEY = 'tenant = ? AND uploadId = ?'
const OK: Reply = { status: 200, body: { status: 'ok' } }

function adaptivePartSize(size: number): number {
  const mib = 1024 * 1024
  const aligned = Math.ceil(size / (MAX_MULTIPART_PARTS * mib)) * mib
  return Math.min(MAX_ADAPTIVE_PART_SIZE, Math.max(DEFAULT_PART_SIZE, aligned))
}

function presign(ctx: Ctx, path: string): URL {
  const url = new URL(ctx.url.origin + ctx.runPrefix + path)
  if (ctx.runPrefix === '' && ctx.run !== DEFAULT_RUN) url.searchParams.set(RUN_QUERY, ctx.run)
  if (ctx.tenant !== DEFAULT_TENANT) url.searchParams.set(TENANT_QUERY, ctx.tenant)
  return url
}

export function objectUrl({ ctx, fsId }: Drive9Request, storageRef: string): URL {
  const key = storageRef.split('/').map(encodeURIComponent).join('/')
  return presign(ctx, `/s3/${encodeURIComponent(fsId)}/objects/${key}`)
}

function expiration(upload: Upload): string {
  return new Date(upload.expiresAt * 1000).toISOString()
}

function partSizeAt(upload: Upload, number: number): number {
  return Math.min(upload.partSize, upload.totalSize - (number - 1) * upload.partSize)
}

function presignedPart(ctx: Ctx, upload: Upload, number: number): PresignedPart {
  return {
    number,
    url: presign(
      ctx,
      `/s3/${encodeURIComponent(upload.fsId)}/upload/${upload.uploadId}/${String(number)}`,
    ).href,
    size: partSizeAt(upload, number),
    expires_at: expiration(upload),
  }
}

function newUpload(
  request: Drive9Request,
  version: Upload['version'],
  targetPath: string,
  totalSize: number,
  partSize: number,
  expectedRevision: number | null,
  description: string | null,
): Upload {
  const { ctx, fsId } = request
  const createdAt = serverNow(ctx)
  const upload: Upload = {
    uploadId: randomUUID(),
    fsId,
    version,
    targetPath,
    storageRef: 'blobs/' + randomUUID(),
    totalSize,
    partSize,
    totalParts: Math.ceil(totalSize / partSize),
    expectedRevision,
    description,
    status: 'uploading',
    createdAt,
    expiresAt: createdAt + UPLOAD_TTL_SEC,
  }
  if (partSize > MAX_PART_SIZE || upload.totalParts > MAX_MULTIPART_PARTS) {
    throw new Drive9Error(400, 'invalid part size')
  }
  exec(
    ctx.sql,
    'INSERT INTO Drive9Upload (tenant, uploadId, fsId, version, targetPath, storageRef, totalSize, ' +
      'partSize, totalParts, expectedRevision, description, status, createdAt, expiresAt) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ctx.tenant,
    upload.uploadId,
    fsId,
    version,
    targetPath,
    upload.storageRef,
    totalSize,
    partSize,
    upload.totalParts,
    expectedRevision,
    description,
    upload.status,
    createdAt,
    upload.expiresAt,
  )
  return upload
}

function uploadAt(ctx: Ctx): Upload | null {
  return one(
    ctx.sql,
    `SELECT * FROM Drive9Upload WHERE ${UPLOAD_KEY}`,
    ctx.tenant,
    ctx.params.id ?? '',
  )
}

function activeUpload(request: Drive9Request, v2: boolean): Upload {
  const upload = uploadAt(request.ctx)
  if (upload === null || upload.fsId !== request.fsId || (upload.version === 'v2') !== v2) {
    throw new Drive9Error(404, 'upload not found')
  }
  if (upload.status !== 'uploading' || upload.expiresAt <= serverNow(request.ctx)) {
    throw new Drive9Error(409, v2 ? 'upload is not active' : 'upload is not in UPLOADING state')
  }
  return upload
}

export function initiateUpload(request: Drive9Request): Reply {
  const { path, total_size, expected_revision, description } = jsonObject(request.ctx)
  if (typeof path !== 'string' || !path) throw new Drive9Error(400, 'invalid path')
  const target = canonicalize(path, false)
  if (target === '/') throw new Drive9Error(400, 'invalid path')
  const size = optionalInteger(total_size, 'total_size')
  if (size === null || size === 0 || size > MAX_UPLOAD_BYTES) {
    throw new Drive9Error(400, 'invalid total_size')
  }
  if (description != null && typeof description !== 'string') {
    throw new Drive9Error(400, 'invalid description')
  }
  const expected = optionalInteger(expected_revision, 'expected_revision')
  checkRevision(nodeAt(request, target), expected)
  const upload = newUpload(
    request,
    'v2',
    target,
    size,
    adaptivePartSize(size),
    expected,
    description ?? null,
  )
  return {
    status: 202,
    body: {
      upload_id: upload.uploadId,
      key: upload.storageRef,
      part_size: upload.partSize,
      total_parts: upload.totalParts,
      expires_at: expiration(upload),
    },
  }
}

function asObject(value: JsonValue): Record<string, JsonValue> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Drive9Error(400, 'invalid part')
  }
  return value
}

function partNumber(value: JsonValue | undefined, upload: Upload): number {
  const number = optionalInteger(value, 'part_number')
  if (number === null || number === 0 || number > upload.totalParts) {
    throw new Drive9Error(400, 'invalid part_number')
  }
  return number
}

export function presignPart(request: Drive9Request): Reply {
  const { ctx } = request
  const { part_number } = jsonObject(ctx)
  const upload = activeUpload(request, true)
  return { status: 200, body: { ...presignedPart(ctx, upload, partNumber(part_number, upload)) } }
}

export function presignBatch(request: Drive9Request): Reply {
  const { ctx } = request
  const { parts } = jsonObject(ctx)
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_PRESIGN_BATCH) {
    throw new Drive9Error(400, 'invalid parts')
  }
  const upload = activeUpload(request, true)
  return {
    status: 200,
    body: {
      parts: parts.map((part) => ({
        ...presignedPart(ctx, upload, partNumber(asObject(part).part_number, upload)),
      })),
    },
  }
}

function recordPart(ctx: Ctx, upload: Upload, number: number, content: Uint8Array): string {
  const etag = createHash('sha256').update(content).digest().subarray(0, 16).toString('hex')
  exec(
    ctx.sql,
    'INSERT OR REPLACE INTO Drive9UploadPart (tenant, uploadId, partNumber, content, size, etag) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
    ctx.tenant,
    upload.uploadId,
    number,
    content,
    content.length,
    etag,
  )
  return etag
}

export function putPart(ctx: Ctx): Reply {
  const upload = uploadAt(ctx)
  if (
    upload === null ||
    upload.fsId !== ctx.params.fsId ||
    upload.status !== 'uploading' ||
    upload.expiresAt <= serverNow(ctx)
  ) {
    throw new Drive9Error(404, 'upload not found')
  }
  const number = partNumber(Number(ctx.params.number), upload)
  const etag = recordPart(ctx, upload, number, ctx.body)
  return { status: 200, headers: { ETag: '"' + etag + '"' } }
}

function patchPlan(
  request: Drive9Request,
  node: Drive9Node,
  version: 'append' | 'patch',
  size: number,
  partSize: number,
  expected: number | null,
  dirtyParts: ReadonlySet<number>,
): Reply {
  const { ctx } = request
  return transaction(ctx.sql, () => {
    const upload = newUpload(
      request,
      version,
      node.path,
      size,
      partSize,
      expected,
      node.description,
    )
    const source = readContent(request, node.path)
    const copiedParts: number[] = []
    const uploadParts: PresignedPart[] = []
    for (let number = 1; number <= upload.totalParts; number++) {
      const start = (number - 1) * partSize
      const overlaps = start < node.size
      if (overlaps && !dirtyParts.has(number)) {
        recordPart(ctx, upload, number, source.subarray(start, start + partSizeAt(upload, number)))
        copiedParts.push(number)
        continue
      }
      const part = presignedPart(ctx, upload, number)
      if (overlaps && node.storageRef !== null) {
        const end = Math.min(start + partSizeAt(upload, number), node.size) - 1
        const url = objectUrl(request, node.storageRef)
        const range = `${String(start)}-${String(end)}`
        url.searchParams.set('range', range)
        part.read_url = url.href
        part.read_headers = { Range: 'bytes=' + range }
      }
      uploadParts.push(part)
    }
    return {
      status: 202,
      body: {
        upload_id: upload.uploadId,
        part_size: partSize,
        ...(version === 'append' ? { base_size: node.size } : {}),
        upload_parts: uploadParts.map((part) => ({ ...part })),
        copied_parts: copiedParts,
      },
    }
  })
}

function objectFile(request: Drive9Request, path: string, expected: number | null): Drive9Node {
  const node = nodeAt(request, path)
  if (node === null) throw new Drive9Error(404, 'not found')
  if (node.storageType !== 's3') throw new Drive9Error(400, 'file is not S3-stored: ' + path)
  checkRevision(node, expected)
  return node
}

export function appendUpload(request: Drive9Request, path: string): Reply {
  const data = jsonObject(request.ctx)
  const appendSize = optionalInteger(data.append_size, 'append_size')
  if (!appendSize) throw new Drive9Error(400, 'invalid append_size')
  const expected = optionalInteger(data.expected_revision, 'expected_revision')
  const node = objectFile(request, path, expected)
  const newSize = node.size + appendSize
  if (newSize > MAX_UPLOAD_BYTES) throw new Drive9Error(400, 'invalid append_size')
  let partSize = optionalInteger(data.part_size, 'part_size') ?? 0
  if (partSize < MIN_PART_SIZE) partSize = adaptivePartSize(node.size)
  if (Math.ceil(newSize / partSize) > MAX_MULTIPART_PARTS) partSize = adaptivePartSize(newSize)
  const dirty = new Set<number>()
  if (node.size % partSize !== 0) dirty.add(Math.ceil(node.size / partSize))
  return patchPlan(request, node, 'append', newSize, partSize, expected, dirty)
}

export function patchUpload(request: Drive9Request, path: string): Reply {
  const data = jsonObject(request.ctx)
  const size = optionalInteger(data.new_size, 'new_size')
  if (!size || size > MAX_UPLOAD_BYTES) throw new Drive9Error(400, 'invalid new_size')
  if (!Array.isArray(data.dirty_parts) || data.dirty_parts.length === 0) {
    throw new Drive9Error(400, 'invalid dirty_parts')
  }
  const dirty = new Set(
    data.dirty_parts.map((value) => {
      const number = optionalInteger(value, 'dirty_parts')
      if (!number) throw new Drive9Error(400, 'invalid dirty_parts')
      return number
    }),
  )
  const expected = optionalInteger(data.expected_revision, 'expected_revision')
  const node = objectFile(request, path, expected)
  const requestedPartSize = optionalInteger(data.part_size, 'part_size') ?? 0
  const partSize = requestedPartSize >= MIN_PART_SIZE ? requestedPartSize : DEFAULT_PART_SIZE
  return patchPlan(request, node, 'patch', size, partSize, expected, dirty)
}

function verifyParts(ctx: Ctx, upload: Upload, parts: Part[]): void {
  const submitted = jsonObject(ctx).parts
  if (!Array.isArray(submitted) || submitted.length !== upload.totalParts) {
    throw new Drive9Error(400, 'invalid parts')
  }
  const etags = new Map(parts.map((part) => [part.partNumber, part.etag]))
  for (const value of submitted) {
    const { number, etag } = asObject(value)
    const index = partNumber(number, upload)
    if (typeof etag !== 'string' || etags.get(index) !== etag.replace(/^"(.*)"$/, '$1')) {
      throw new Drive9Error(400, 'invalid part etag')
    }
    etags.delete(index)
  }
}

export function completeUpload(request: Drive9Request, v2: boolean): Reply {
  const { ctx } = request
  const upload = activeUpload(request, v2)
  const key = [ctx.tenant, upload.uploadId]
  const parts = all<Part>(
    ctx.sql,
    `SELECT partNumber, content, size, etag FROM Drive9UploadPart WHERE ${UPLOAD_KEY} ORDER BY partNumber`,
    ...key,
  )
  if (
    parts.length !== upload.totalParts ||
    parts.some(
      (part, index) => part.partNumber !== index + 1 || part.size !== partSizeAt(upload, index + 1),
    )
  ) {
    throw new Drive9Error(400, 'missing or invalid upload parts')
  }
  if (v2) verifyParts(ctx, upload, parts)
  const previous = nodeAt(request, upload.targetPath)
  checkRevision(previous, upload.expectedRevision)
  const content = Buffer.concat(parts.map((part) => part.content))
  if (content.length !== upload.totalSize) throw new Drive9Error(400, 'invalid upload length')
  transaction(ctx.sql, () => {
    writeFile(
      request,
      upload.targetPath,
      {
        content,
        storageRef: upload.storageRef,
        description: upload.description,
        contentType: previous?.contentType ?? null,
      },
      previous,
    )
    exec(ctx.sql, `DELETE FROM Drive9UploadPart WHERE ${UPLOAD_KEY}`, ...key)
    exec(ctx.sql, `UPDATE Drive9Upload SET status = 'completed' WHERE ${UPLOAD_KEY}`, ...key)
  })
  return v2 ? { status: 200, body: { status: 'completed' } } : OK
}

export function abortUpload(request: Drive9Request, v2: boolean): Reply {
  const { ctx } = request
  const upload = uploadAt(ctx)
  if (upload === null || upload.fsId !== request.fsId) {
    if (v2) return OK
    throw new Drive9Error(404, 'not found')
  }
  if (!v2 && upload.version === 'v2') throw new Drive9Error(404, 'not found')
  if (upload.status !== 'uploading') {
    if (v2) return OK
    throw new Drive9Error(500, 'storage backend unavailable; contact support')
  }
  transaction(ctx.sql, () => {
    exec(ctx.sql, `DELETE FROM Drive9UploadPart WHERE ${UPLOAD_KEY}`, ctx.tenant, upload.uploadId)
    exec(
      ctx.sql,
      `UPDATE Drive9Upload SET status = 'aborted' WHERE ${UPLOAD_KEY}`,
      ctx.tenant,
      upload.uploadId,
    )
  })
  return OK
}

export function getObject(ctx: Ctx): Reply {
  const row = one<{ content: Uint8Array }>(
    ctx.sql,
    'SELECT content FROM Drive9Node WHERE tenant = ? AND fsId = ? AND storageRef = ?',
    ctx.tenant,
    ctx.params.fsId ?? '',
    ctx.params.key ?? '',
  )
  if (row === null) throw new Drive9Error(404, 'not found')
  const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' }
  const range = ctx.query.get('range') || header(ctx.headers, 'Range')?.replace(/^bytes=/, '') || ''
  // The local object server serves the full object for open or suffix ranges.
  const match = /^(\+?\d+)-(\+?\d+)$/.exec(range)
  const start = Number(match?.[1])
  const end = Number(match?.[2])
  const length = row.content.length
  if (start <= end && Number.isSafeInteger(end)) {
    if (start >= length) return { status: 416, headers }
    const last = Math.min(end, length - 1)
    headers['Content-Range'] = `bytes ${String(start)}-${String(last)}/${String(length)}`
    return { status: 206, headers, body: Buffer.from(row.content.subarray(start, last + 1)) }
  }
  return { status: 200, headers, body: Buffer.from(row.content) }
}
