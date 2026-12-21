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

import { createHash } from 'node:crypto'
import { BYTES, all, bytes, exec, insert, one, remove, transaction } from '../../engine/index.ts'
import type { Clock, Ctx } from '../../engine/index.ts'

const MIN_PART_SIZE = 5 * 1024 * 1024

interface Bucket {
  name: string
  region: string
  createdAt: string
}

interface ObjectSummary {
  key: string
  size: number
  etag: string
  lastModified: string
}

interface StoredObject extends ObjectSummary {
  content: Buffer
  contentType: string
  metadata: Record<string, string>
}

interface Upload {
  uploadId: string
  key: string
  contentType: string
  metadata: Record<string, string>
  initiated: string
}

interface SelectedPart {
  partNumber: number
  etag: string
}

interface PartSummary extends SelectedPart {
  size: number
  lastModified: string
}

const BUCKET = 'SELECT name, region, createdAt FROM S3Bucket WHERE tenant = ?'
const IN_BUCKET = 'tenant = ? AND bucket = ?'
const OBJECT_KEY = IN_BUCKET + ' AND key = ?'
const UPLOAD_ID = IN_BUCKET + ' AND uploadId = ?'
const KEY_BYTES = 'CAST(key AS BLOB) AS key'
const UPLOAD = 'SELECT uploadId, ' + KEY_BYTES + ', contentType, metadata, initiated FROM S3Upload'
const PART_SUMMARY = 'partNumber, length(content) AS size, etag, lastModified'

// The world's clock when a run set or /reset pinned it; wall time otherwise,
// since the default clock's tick a touch would drift ahead of real time.
function serverNowMs(clock: Clock): number {
  const ms = clock.running || clock.pinned ? Date.parse(clock.lastIso(true)) : Date.now()
  return Math.floor(ms / 1000) * 1000
}

function modifiedAt(clock: Clock): string {
  return new Date(serverNowMs(clock)).toISOString()
}

function md5(content: Uint8Array): string {
  return createHash('md5').update(content).digest('hex')
}

// SQLite's BINARY collation compares UTF-8 in Unicode code point order.
export function prefixEnd(prefix: string): string | undefined {
  const chars = [...prefix]
  while (chars.length > 0) {
    const code = chars.pop()?.codePointAt(0)
    if (code !== undefined && code < 0x10ffff) {
      return chars.join('') + String.fromCodePoint(code === 0xd7ff ? 0xe000 : code + 1)
    }
  }
  return undefined
}

export interface KeyBound {
  key: string
  inclusive: boolean
}

function keyRange(prefix: string): { where: string; params: string[] } {
  const end = prefixEnd(prefix)
  return end === undefined
    ? { where: 'key >= ?', params: [prefix] }
    : { where: 'key >= ? AND key < ?', params: [prefix, end] }
}

const UTF8 = new TextDecoder('utf-8', { ignoreBOM: true })

export function listBuckets({ sql, tenant }: Ctx): Bucket[] {
  return all<Bucket>(sql, BUCKET + ' ORDER BY name', tenant)
}

export function getBucket({ sql, tenant }: Ctx, name: string): Bucket | null {
  return one<Bucket>(sql, BUCKET + ' AND name = ?', tenant, name)
}

export function createBucket({ sql, tenant, clock }: Ctx, name: string, region: string): Bucket {
  const row = { name, region, createdAt: modifiedAt(clock) }
  insert(sql, 'S3Bucket', { tenant, ...row })
  return row
}

export function bucketIsEmpty({ sql, tenant }: Ctx, bucket: string): boolean {
  return one(sql, 'SELECT 1 FROM S3Object WHERE ' + IN_BUCKET + ' LIMIT 1', tenant, bucket) === null
}

export function deleteBucket({ sql, tenant }: Ctx, bucket: string): void {
  transaction(sql, () => {
    remove(sql, 'S3UploadPart', { tenant, bucket })
    remove(sql, 'S3Upload', { tenant, bucket })
    remove(sql, 'S3Bucket', { tenant, name: bucket })
  })
}

export function getObject({ sql, tenant }: Ctx, bucket: string, key: string): StoredObject | null {
  const row = one<{
    content: Uint8Array
    contentType: string
    etag: string
    lastModified: string
    metadata: string
  }>(
    sql,
    'SELECT content, contentType, etag, lastModified, metadata FROM S3Object WHERE ' + OBJECT_KEY,
    tenant,
    bucket,
    key,
  )
  if (row === null) return null
  return {
    ...row,
    key,
    size: row.content.length,
    content: Buffer.from(row.content),
    metadata: JSON.parse(row.metadata) as Record<string, string>,
  }
}

export function getObjectEtag({ sql, tenant }: Ctx, bucket: string, key: string): string | null {
  return (
    one<{ etag: string }>(sql, 'SELECT etag FROM S3Object WHERE ' + OBJECT_KEY, tenant, bucket, key)
      ?.etag ?? null
  )
}

export function listObjectRange(
  { sql, tenant }: Ctx,
  bucket: string,
  lower: KeyBound,
  upper: string | undefined,
  limit: number,
): ObjectSummary[] {
  const comparator = lower.inclusive ? '>=' : '>'
  const upperClause = upper === undefined ? '' : ' AND key < ?'
  const params: (string | number)[] =
    upper === undefined
      ? [tenant, bucket, lower.key, limit]
      : [tenant, bucket, lower.key, upper, limit]
  return all<Omit<ObjectSummary, 'key'> & { key: Uint8Array }>(
    sql,
    'SELECT ' +
      KEY_BYTES +
      ', length(content) AS size, etag, lastModified FROM S3Object WHERE ' +
      IN_BUCKET +
      ` AND key ${comparator} ?` +
      upperClause +
      ' ORDER BY S3Object.key LIMIT ?',
    ...params,
  ).map((row) => ({ ...row, key: UTF8.decode(row.key) }))
}

export function putObject(
  { sql, tenant, clock }: Ctx,
  bucket: string,
  key: string,
  content: Buffer,
  contentType: string,
  metadata: Record<string, string>,
  etag = md5(content),
): StoredObject {
  const lastModified = modifiedAt(clock)
  exec(
    sql,
    'INSERT INTO S3Object (tenant, bucket, key, content, contentType, etag, lastModified, metadata) ' +
      'VALUES (?, ?, ?, ' +
      BYTES +
      ', ?, ?, ?, ?) ON CONFLICT (tenant, bucket, key) DO UPDATE SET ' +
      'content = excluded.content, contentType = excluded.contentType, etag = excluded.etag, ' +
      'lastModified = excluded.lastModified, metadata = excluded.metadata',
    tenant,
    bucket,
    key,
    ...bytes(content),
    contentType,
    etag,
    lastModified,
    JSON.stringify(metadata),
  )
  return { key, content, size: content.length, contentType, etag, lastModified, metadata }
}

export function deleteObject({ sql, tenant }: Ctx, bucket: string, key: string): void {
  remove(sql, 'S3Object', { tenant, bucket, key })
}

export function createUpload(
  { sql, tenant, clock, minter }: Ctx,
  bucket: string,
  key: string,
  contentType: string,
  metadata: Record<string, string>,
): Upload {
  let uploadId = minter.mint('upload')
  while (one(sql, 'SELECT 1 FROM S3Upload WHERE ' + UPLOAD_ID, tenant, bucket, uploadId) !== null) {
    uploadId = minter.mint('upload')
  }
  const initiated = modifiedAt(clock)
  insert(sql, 'S3Upload', {
    tenant,
    bucket,
    uploadId,
    key,
    contentType,
    metadata: JSON.stringify(metadata),
    initiated,
  })
  return { uploadId, key, contentType, metadata, initiated }
}

type UploadRow = Omit<Upload, 'key' | 'metadata'> & { key: Uint8Array; metadata: string }

function readUpload(row: UploadRow): Upload {
  return {
    ...row,
    key: UTF8.decode(row.key),
    metadata: JSON.parse(row.metadata) as Record<string, string>,
  }
}

export function getUpload({ sql, tenant }: Ctx, bucket: string, uploadId: string): Upload | null {
  const row = one<UploadRow>(sql, UPLOAD + ' WHERE ' + UPLOAD_ID, tenant, bucket, uploadId)
  return row === null ? null : readUpload(row)
}

export function listUploads({ sql, tenant }: Ctx, bucket: string, prefix: string): Upload[] {
  const { where, params } = keyRange(prefix)
  return all<UploadRow>(
    sql,
    UPLOAD +
      ' WHERE ' +
      IN_BUCKET +
      ' AND ' +
      where +
      ' ORDER BY S3Upload.key, initiated, uploadId',
    tenant,
    bucket,
    ...params,
  ).map(readUpload)
}

export function putPart(
  { sql, tenant, clock }: Ctx,
  bucket: string,
  uploadId: string,
  partNumber: number,
  content: Buffer,
): PartSummary {
  const etag = md5(content)
  const lastModified = modifiedAt(clock)
  exec(
    sql,
    'INSERT INTO S3UploadPart (tenant, bucket, uploadId, partNumber, content, etag, lastModified) ' +
      'VALUES (?, ?, ?, ?, ' +
      BYTES +
      ', ?, ?) ' +
      'ON CONFLICT (tenant, bucket, uploadId, partNumber) DO UPDATE SET ' +
      'content = excluded.content, etag = excluded.etag, lastModified = excluded.lastModified',
    tenant,
    bucket,
    uploadId,
    partNumber,
    ...bytes(content),
    etag,
    lastModified,
  )
  return { partNumber, etag, lastModified, size: content.length }
}

export function listParts({ sql, tenant }: Ctx, bucket: string, uploadId: string): PartSummary[] {
  return all<PartSummary>(
    sql,
    'SELECT ' + PART_SUMMARY + ' FROM S3UploadPart WHERE ' + UPLOAD_ID + ' ORDER BY partNumber',
    tenant,
    bucket,
    uploadId,
  )
}

export function abortUpload({ sql, tenant }: Ctx, bucket: string, uploadId: string): void {
  transaction(sql, () => {
    remove(sql, 'S3UploadPart', { tenant, bucket, uploadId })
    remove(sql, 'S3Upload', { tenant, bucket, uploadId })
  })
}

export function completeUpload(
  ctx: Ctx,
  bucket: string,
  uploadId: string,
  selected: SelectedPart[],
): StoredObject | 'InvalidPart' | 'EntityTooSmall' {
  return transaction(ctx.sql, () => {
    const upload = getUpload(ctx, bucket, uploadId)
    if (upload === null) return 'InvalidPart'

    const digest = createHash('md5')
    const chunks: Uint8Array[] = []
    for (const [index, { partNumber, etag }] of selected.entries()) {
      const part = one<{ content: Uint8Array; etag: string }>(
        ctx.sql,
        'SELECT content, etag FROM S3UploadPart WHERE ' + UPLOAD_ID + ' AND partNumber = ?',
        ctx.tenant,
        bucket,
        uploadId,
        partNumber,
      )
      if (part === null || part.etag !== etag) return 'InvalidPart'
      if (index < selected.length - 1 && part.content.length < MIN_PART_SIZE) {
        return 'EntityTooSmall'
      }
      chunks.push(part.content)
      digest.update(Buffer.from(part.etag, 'hex'))
    }

    const object = putObject(
      ctx,
      bucket,
      upload.key,
      Buffer.concat(chunks),
      upload.contentType,
      upload.metadata,
      digest.digest('hex') + '-' + String(selected.length),
    )
    abortUpload(ctx, bucket, uploadId)
    return object
  })
}
