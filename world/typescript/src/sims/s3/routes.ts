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

import { rangeReply, route } from '../../engine/index.ts'
import type { Ctx, Handler, Reply, Route } from '../../engine/index.ts'
import { isAllowed } from './auth.ts'
import { ChunkedBodyError, decodeChunked } from './chunked.ts'
import { DEFAULT_CONTENT_TYPE, DEFAULT_MAX_KEYS, DEFAULT_REGION } from './config.ts'
import {
  abortUpload,
  bucketIsEmpty,
  completeUpload,
  createBucket,
  createUpload,
  deleteBucket,
  deleteObject,
  getBucket,
  getObject,
  getObjectEtag,
  getUpload,
  listBuckets,
  listObjects,
  listParts,
  listUploads,
  putObject,
  putPart,
} from './store.ts'
import {
  bucketList,
  bucketRegion,
  completeResult,
  completionRequest,
  copyResult,
  deleteRequest,
  deleteResult,
  errorFields,
  initiateResult,
  objectList,
  partList,
  quotedEtag,
  s3Error,
  tag,
  uploadList,
  xmlReply,
} from './xml.ts'
import type { ErrorCode, ListEntry } from './xml.ts'

function header(ctx: Ctx, name: string): string | undefined {
  const value = ctx.headers[name]
  return Array.isArray(value) ? value[0] : value
}

function withQueryParameters(handler: Handler, ...parameters: string[]): Handler {
  return (ctx) => {
    for (const name of ctx.query.keys()) {
      if (
        !parameters.includes(name) &&
        !/^X-Amz-/i.test(name) &&
        !['AWSAccessKeyId', 'Signature', 'Expires', '_run', '_tenant', 'x-id'].includes(name)
      ) {
        return s3Error(ctx, 'NotImplemented')
      }
    }
    return handler(ctx)
  }
}

function resource(bucket = '', key?: string): string {
  return `arn:aws:s3:::${bucket}${key === undefined ? '' : '/' + key}`
}

function allowed(ctx: Ctx, action: string, bucket?: string, key?: string): boolean {
  return isAllowed(ctx, 's3:' + action, bucket === undefined ? '*' : resource(bucket, key))
}

function bucketName(ctx: Ctx): string {
  return ctx.params.bucket ?? ''
}

function objectKey(ctx: Ctx): string {
  return ctx.params.key ?? ''
}

function bucketAccess(ctx: Ctx, bucket: string, action: string, key?: string): Reply | null {
  if (getBucket(ctx, bucket) === null) return s3Error(ctx, 'NoSuchBucket')
  return allowed(ctx, action, bucket, key) ? null : s3Error(ctx, 'AccessDenied')
}

function listAll(ctx: Ctx): Reply {
  return allowed(ctx, 'ListAllMyBuckets')
    ? bucketList(listBuckets(ctx))
    : s3Error(ctx, 'AccessDenied')
}

function headBucket(ctx: Ctx): Reply {
  const bucket = bucketName(ctx)
  const row = getBucket(ctx, bucket)
  if (row === null) return s3Error(ctx, 'NoSuchBucket')
  if (!allowed(ctx, 'ListBucket', bucket)) return s3Error(ctx, 'AccessDenied')
  return { status: 200, headers: { 'x-amz-bucket-region': row.region } }
}

function putBucket(ctx: Ctx): Reply {
  const bucket = bucketName(ctx)
  if (!allowed(ctx, 'CreateBucket', bucket)) return s3Error(ctx, 'AccessDenied')
  if (getBucket(ctx, bucket) !== null) return s3Error(ctx, 'BucketAlreadyOwnedByYou')
  const region = ctx.body.length === 0 ? DEFAULT_REGION : bucketRegion(ctx.body)
  if (region === null) return s3Error(ctx, 'MalformedXML')
  createBucket(ctx, bucket, region)
  return { status: 200, headers: { Location: '/' + bucket } }
}

function removeBucket(ctx: Ctx): Reply {
  const bucket = bucketName(ctx)
  const blocked = bucketAccess(ctx, bucket, 'DeleteBucket')
  if (blocked !== null) return blocked
  if (!bucketIsEmpty(ctx, bucket)) return s3Error(ctx, 'BucketNotEmpty')
  deleteBucket(ctx, bucket)
  return { status: 204 }
}

const BUCKET_READ_ACTIONS = {
  location: 'GetBucketLocation',
  versioning: 'GetBucketVersioning',
  uploads: 'ListBucketMultipartUploads',
}

function readBucket(ctx: Ctx): Reply {
  const bucket = bucketName(ctx)
  const operations = Object.entries(BUCKET_READ_ACTIONS).filter(([name]) => ctx.query.has(name))
  if (operations.length > 1) return s3Error(ctx, 'NotImplemented')
  const [operation, action] = operations[0] ?? ['', 'ListBucket']
  const blocked = bucketAccess(ctx, bucket, action)
  if (blocked !== null) return blocked
  if (operation === 'location') {
    const region = getBucket(ctx, bucket)?.region ?? DEFAULT_REGION
    return xmlReply('LocationConstraint', region === DEFAULT_REGION ? '' : region)
  }
  if (operation === 'versioning') return xmlReply('VersioningConfiguration', '')
  if (operation === 'uploads') return listBucketUploads(ctx, bucket)
  return listBucketObjects(ctx, bucket)
}

function queryInteger(ctx: Ctx, name: string, fallback: number, max: number): number | null {
  const value = ctx.query.get(name)
  if (value === null) return fallback
  if (!/^\d+$/.test(value)) return null
  return Math.min(Number(value), max)
}

// SQLite BINARY sorts UTF-8 bytes, unlike JavaScript's UTF-16 string comparison.
function compareKeys(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}

function listBucketObjects(ctx: Ctx, bucket: string): Reply {
  const prefix = ctx.query.get('prefix') ?? ''
  const delimiter = ctx.query.get('delimiter') ?? ''
  const v2 = ctx.query.get('list-type') === '2'
  const encoded = ctx.query.get('encoding-type') === 'url'
  const token = v2 ? ctx.query.get('continuation-token') : null
  const startAfter = v2 ? ctx.query.get('start-after') : null
  const marker = v2 ? (startAfter ?? '') : (ctx.query.get('marker') ?? '')
  const maxKeys = queryInteger(ctx, 'max-keys', DEFAULT_MAX_KEYS, DEFAULT_MAX_KEYS)
  const decodedToken = token === null ? null : Buffer.from(token, 'base64url').toString()
  if (
    maxKeys === null ||
    (decodedToken !== null &&
      (!/^[kp]./su.test(decodedToken) || Buffer.from(decodedToken).toString('base64url') !== token))
  ) {
    return s3Error(ctx, 'InvalidArgument')
  }
  const after = decodedToken?.slice(1) ?? marker
  const afterPrefix = decodedToken?.startsWith('p') ?? false
  const entries: ListEntry[] = []
  let last: { name: string; rawKey: string; isPrefix: boolean } | undefined
  let truncated = false
  if (maxKeys > 0) {
    for (const row of listObjects(ctx, bucket, prefix)) {
      if (
        after !== '' &&
        (compareKeys(row.key, after) <= 0 || (afterPrefix && row.key.startsWith(after)))
      )
        continue
      const delimiterIndex = delimiter ? row.key.indexOf(delimiter, prefix.length) : -1
      const name =
        delimiterIndex < 0 ? row.key : row.key.slice(0, delimiterIndex + delimiter.length)
      if (name === last?.name) {
        last.rawKey = row.key
        continue
      }
      if (entries.length === maxKeys) {
        truncated = true
        break
      }
      entries.push(delimiterIndex < 0 ? row : { prefix: name })
      last = { name, rawKey: row.key, isPrefix: delimiterIndex >= 0 }
    }
  }
  return objectList({
    bucket,
    entries,
    prefix,
    delimiter,
    encoded,
    v2,
    fetchOwner: !v2 || ctx.query.get('fetch-owner') === 'true',
    token,
    startAfter,
    marker,
    maxKeys,
    truncated,
    ...(truncated && last !== undefined
      ? {
          nextMarker: last.rawKey,
          nextToken: Buffer.from((last.isPrefix ? 'p' : 'k') + last.name).toString('base64url'),
        }
      : {}),
  })
}

function listBucketUploads(ctx: Ctx, bucket: string): Reply {
  const prefix = ctx.query.get('prefix') ?? ''
  const keyMarker = ctx.query.get('key-marker') ?? ''
  const uploadIdMarker = ctx.query.get('upload-id-marker') ?? ''
  const limit = queryInteger(ctx, 'max-uploads', DEFAULT_MAX_KEYS, DEFAULT_MAX_KEYS)
  if (limit === null) return s3Error(ctx, 'InvalidArgument')
  const rows = listUploads(ctx, bucket, prefix).filter(
    (row) =>
      compareKeys(row.key, keyMarker) > 0 ||
      (row.key === keyMarker && uploadIdMarker !== '' && row.uploadId > uploadIdMarker),
  )
  const uploads = rows.slice(0, limit)
  const next = rows.length > limit ? uploads.at(-1) : undefined
  return uploadList({
    bucket,
    prefix,
    keyMarker,
    uploadIdMarker,
    limit,
    uploads,
    ...(next === undefined ? {} : { next }),
  })
}

function etagMatches(condition: string, etag: string): boolean {
  return condition.split(',').some((value) => {
    const candidate = value.trim()
    return candidate === '*' || candidate === etag || candidate === quotedEtag(etag)
  })
}

function mutationCondition(match: string | undefined, etag: string | null): ErrorCode | null {
  if (match !== undefined) {
    if (etag === null) return 'NoSuchKey'
    if (!etagMatches(match, etag)) return 'PreconditionFailed'
  }
  return null
}

function destinationCondition(ctx: Ctx, bucket: string, key: string): Reply | null {
  const match = header(ctx, 'if-match')
  const createOnly = header(ctx, 'if-none-match') === '*'
  if (match === undefined && !createOnly) return null
  const etag = getObjectEtag(ctx, bucket, key)
  const code =
    mutationCondition(match, etag) ?? (createOnly && etag !== null ? 'PreconditionFailed' : null)
  return code === null ? null : s3Error(ctx, code)
}

function getBucketObject(ctx: Ctx): Reply {
  const bucket = bucketName(ctx)
  const key = objectKey(ctx)
  const uploadId = ctx.query.get('uploadId')
  const blocked = bucketAccess(
    ctx,
    bucket,
    uploadId === null ? 'GetObject' : 'ListMultipartUploadParts',
    key,
  )
  if (blocked !== null) return blocked
  if (uploadId !== null) return listUploadParts(ctx, bucket, key, uploadId)
  const row = getObject(ctx, bucket, key)
  if (row === null) return s3Error(ctx, 'NoSuchKey')
  const match = header(ctx, 'if-match')
  if (match !== undefined && !etagMatches(match, row.etag))
    return s3Error(ctx, 'PreconditionFailed')
  const headers = {
    ETag: quotedEtag(row.etag),
    'Last-Modified': new Date(row.lastModified).toUTCString(),
  }
  const noneMatch = header(ctx, 'if-none-match')
  if (noneMatch !== undefined && etagMatches(noneMatch, row.etag)) return { status: 304, headers }
  const range = rangeReply(ctx.headers, row.content, row.contentType)
  if (
    range.status === 416 ||
    (range.status === 206 && Buffer.isBuffer(range.body) && range.body.length === 0)
  ) {
    return s3Error(ctx, 'InvalidRange', {
      'Content-Range': `bytes */${String(row.content.length)}`,
    })
  }
  return {
    ...range,
    headers: { ...range.headers, ...headers, 'Accept-Ranges': 'bytes', ...row.metadata },
  }
}

function removeObjects(ctx: Ctx): Reply {
  const bucket = bucketName(ctx)
  if (!ctx.query.has('delete')) return s3Error(ctx, 'InvalidArgument')
  if (getBucket(ctx, bucket) === null) return s3Error(ctx, 'NoSuchBucket')
  const request = deleteRequest(ctx.body)
  if (request === null) return s3Error(ctx, 'MalformedXML')
  const result: string[] = []
  for (const { key, etag, versionId } of request.objects) {
    const fields = tag('Key', key) + (versionId === undefined ? '' : tag('VersionId', versionId))
    if (!allowed(ctx, 'DeleteObject', bucket, key)) {
      result.push('<Error>' + fields + errorFields('AccessDenied') + '</Error>')
      continue
    }
    if (etag !== undefined) {
      const current = getObjectEtag(ctx, bucket, key)
      if (current === null || !etagMatches(etag, current)) {
        result.push('<Error>' + fields + errorFields('PreconditionFailed') + '</Error>')
        continue
      }
    }
    deleteObject(ctx, bucket, key)
    if (!request.quiet) result.push('<Deleted>' + fields + '</Deleted>')
  }
  return deleteResult(result)
}

function objectHeaders(ctx: Ctx): { contentType: string; metadata: Record<string, string> } {
  const metadata: Record<string, string> = {}
  for (const name of Object.keys(ctx.headers)) {
    if (name.startsWith('x-amz-meta-')) metadata[name] = header(ctx, name) ?? ''
  }
  return { contentType: header(ctx, 'content-type') ?? DEFAULT_CONTENT_TYPE, metadata }
}

function contentBody(ctx: Ctx): Buffer | null {
  try {
    return decodeChunked(ctx.headers, ctx.body)
  } catch (error) {
    if (error instanceof ChunkedBodyError) return null
    throw error
  }
}

function putBucketObject(ctx: Ctx): Reply {
  const bucket = bucketName(ctx)
  const key = objectKey(ctx)
  const blocked = bucketAccess(ctx, bucket, 'PutObject', key)
  if (blocked !== null) return blocked
  const uploadId = ctx.query.get('uploadId')
  const copySource = header(ctx, 'x-amz-copy-source')
  if (uploadId !== null) {
    if (copySource !== undefined) return s3Error(ctx, 'NotImplemented')
    return uploadPart(ctx, bucket, key, uploadId)
  }
  if (ctx.query.has('partNumber')) return s3Error(ctx, 'NotImplemented')
  if (copySource !== undefined) return copyObject(ctx, bucket, key, copySource)
  const condition = destinationCondition(ctx, bucket, key)
  if (condition !== null) return condition
  const content = contentBody(ctx)
  if (content === null) return s3Error(ctx, 'InvalidArgument')
  const { contentType, metadata } = objectHeaders(ctx)
  const row = putObject(ctx, bucket, key, content, contentType, metadata)
  return { status: 200, headers: { ETag: quotedEtag(row.etag) } }
}

function copyObject(ctx: Ctx, bucket: string, key: string, source: string): Reply {
  const path = source.replace(/^\//, '').split('?versionId=', 1)[0] ?? ''
  const separator = path.indexOf('/')
  if (separator < 1 || separator === path.length - 1) return s3Error(ctx, 'InvalidArgument')
  let sourceBucket: string
  let sourceKey: string
  try {
    sourceBucket = decodeURIComponent(path.slice(0, separator))
    sourceKey = decodeURIComponent(path.slice(separator + 1))
  } catch (error) {
    if (error instanceof URIError) return s3Error(ctx, 'InvalidArgument')
    throw error
  }

  if (!allowed(ctx, 'GetObject', sourceBucket, sourceKey)) return s3Error(ctx, 'AccessDenied')
  if (getBucket(ctx, sourceBucket) === null) return s3Error(ctx, 'NoSuchBucket')
  const row = getObject(ctx, sourceBucket, sourceKey)
  if (row === null) return s3Error(ctx, 'NoSuchKey')
  const match = header(ctx, 'x-amz-copy-source-if-match')
  const noneMatch = header(ctx, 'x-amz-copy-source-if-none-match')
  if (
    (match !== undefined && !etagMatches(match, row.etag)) ||
    (noneMatch !== undefined && etagMatches(noneMatch, row.etag))
  ) {
    return s3Error(ctx, 'PreconditionFailed')
  }
  const condition = destinationCondition(ctx, bucket, key)
  if (condition !== null) return condition
  const { contentType, metadata } =
    header(ctx, 'x-amz-metadata-directive') === 'REPLACE' ? objectHeaders(ctx) : row
  return copyResult(putObject(ctx, bucket, key, row.content, contentType, metadata))
}

function uploadPart(ctx: Ctx, bucket: string, key: string, uploadId: string): Reply {
  if (getUpload(ctx, bucket, uploadId)?.key !== key) return s3Error(ctx, 'NoSuchUpload')
  const raw = ctx.query.get('partNumber')
  const partNumber = Number(raw)
  if (raw === null || !/^\d+$/.test(raw) || partNumber < 1 || partNumber > 10000) {
    return s3Error(ctx, 'InvalidArgument')
  }
  const content = contentBody(ctx)
  if (content === null) return s3Error(ctx, 'InvalidArgument')
  const part = putPart(ctx, bucket, uploadId, partNumber, content)
  return { status: 200, headers: { ETag: quotedEtag(part.etag) } }
}

function listUploadParts(ctx: Ctx, bucket: string, key: string, uploadId: string): Reply {
  if (getUpload(ctx, bucket, uploadId)?.key !== key) return s3Error(ctx, 'NoSuchUpload')
  const marker = queryInteger(ctx, 'part-number-marker', 0, 10000)
  const limit = queryInteger(ctx, 'max-parts', DEFAULT_MAX_KEYS, DEFAULT_MAX_KEYS)
  if (marker === null || limit === null) return s3Error(ctx, 'InvalidArgument')
  const rows = listParts(ctx, bucket, uploadId).filter((row) => row.partNumber > marker)
  const parts = rows.slice(0, limit)
  const next = rows.length > limit ? parts.at(-1)?.partNumber : undefined
  return partList({
    bucket,
    key,
    uploadId,
    marker,
    limit,
    parts,
    ...(next === undefined ? {} : { next }),
  })
}

function postObject(ctx: Ctx): Reply {
  const bucket = bucketName(ctx)
  const key = objectKey(ctx)
  const blocked = bucketAccess(ctx, bucket, 'PutObject', key)
  if (blocked !== null) return blocked
  if (ctx.query.has('uploads')) {
    if (ctx.query.has('uploadId')) return s3Error(ctx, 'NotImplemented')
    const { contentType, metadata } = objectHeaders(ctx)
    const { uploadId } = createUpload(ctx, bucket, key, contentType, metadata)
    return initiateResult(bucket, key, uploadId)
  }
  const uploadId = ctx.query.get('uploadId')
  if (uploadId === null) return s3Error(ctx, 'InvalidArgument')
  if (getUpload(ctx, bucket, uploadId)?.key !== key) return s3Error(ctx, 'NoSuchUpload')
  const parts = completionRequest(ctx.body)
  if (parts === null) return s3Error(ctx, 'MalformedXML')
  let previous = 0
  for (const part of parts) {
    if (part.partNumber <= previous) return s3Error(ctx, 'InvalidPartOrder')
    previous = part.partNumber
  }
  const condition = destinationCondition(ctx, bucket, key)
  if (condition !== null) return condition
  const row = completeUpload(ctx, bucket, uploadId, parts)
  return typeof row === 'string' ? s3Error(ctx, row) : completeResult(ctx, bucket, key, row.etag)
}

function removeObject(ctx: Ctx): Reply {
  const bucket = bucketName(ctx)
  const key = objectKey(ctx)
  const uploadId = ctx.query.get('uploadId')
  const blocked = bucketAccess(
    ctx,
    bucket,
    uploadId === null ? 'DeleteObject' : 'AbortMultipartUpload',
    key,
  )
  if (blocked !== null) return blocked
  if (uploadId !== null) {
    if (getUpload(ctx, bucket, uploadId)?.key !== key) return s3Error(ctx, 'NoSuchUpload')
    abortUpload(ctx, bucket, uploadId)
  } else {
    const match = header(ctx, 'if-match')
    if (match !== undefined) {
      const code = mutationCondition(match, getObjectEtag(ctx, bucket, key))
      if (code !== null) return s3Error(ctx, code)
    }
    deleteObject(ctx, bucket, key)
  }
  return { status: 204 }
}

export function s3Routes(): Route[] {
  const read = withQueryParameters(
    readBucket,
    ...Object.keys(BUCKET_READ_ACTIONS),
    'prefix',
    'delimiter',
    'list-type',
    'encoding-type',
    'continuation-token',
    'start-after',
    'marker',
    'max-keys',
    'fetch-owner',
    'key-marker',
    'upload-id-marker',
    'max-uploads',
  )
  const create = withQueryParameters(putBucket)
  const remove = withQueryParameters(removeBucket)
  const batchDelete = withQueryParameters(removeObjects, 'delete')
  return [
    route('GET', '/', listAll),
    route('HEAD', '/:bucket', headBucket),
    route('HEAD', '/:bucket/', headBucket),
    route('GET', '/:bucket', read),
    route('GET', '/:bucket/', read),
    route('PUT', '/:bucket', create, { write: true }),
    route('PUT', '/:bucket/', create, { write: true }),
    route('DELETE', '/:bucket', remove, { write: true }),
    route('DELETE', '/:bucket/', remove, { write: true }),
    route('POST', '/:bucket', batchDelete, { write: true }),
    route('POST', '/:bucket/', batchDelete, { write: true }),
    route(
      'GET',
      '/:bucket/*key',
      withQueryParameters(getBucketObject, 'uploadId', 'part-number-marker', 'max-parts'),
    ),
    route('PUT', '/:bucket/*key', withQueryParameters(putBucketObject, 'uploadId', 'partNumber'), {
      write: true,
    }),
    route('POST', '/:bucket/*key', withQueryParameters(postObject, 'uploads', 'uploadId'), {
      write: true,
    }),
    route('DELETE', '/:bucket/*key', withQueryParameters(removeObject, 'uploadId'), {
      write: true,
    }),
  ]
}
