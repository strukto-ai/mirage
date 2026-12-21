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
  listObjectRange,
  listParts,
  listUploads,
  prefixEnd,
  putObject,
  putPart,
} from './store.ts'
import type { KeyBound } from './store.ts'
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
import type { ErrorCode, ListEntry, UploadPage } from './xml.ts'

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

function requestsUrlEncoding(ctx: Ctx): boolean | null {
  const value = ctx.query.get('encoding-type')
  if (value === null) return false
  return value === 'url' ? true : null
}

// SQLite BINARY sorts UTF-8 bytes, unlike JavaScript's UTF-16 string comparison.
function compareKeys(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}

function tightenLower(current: KeyBound, candidate: KeyBound): KeyBound {
  const order = compareKeys(candidate.key, current.key)
  if (order > 0) return candidate
  if (order < 0) return current
  return { key: current.key, inclusive: current.inclusive && candidate.inclusive }
}

function initialObjectCursor(
  prefix: string,
  delimiter: string,
  after: string,
  afterPrefix: boolean,
): KeyBound | null {
  let lower: KeyBound = { key: prefix, inclusive: true }
  if (after === '') return lower
  if (afterPrefix) {
    const afterEnd = prefixEnd(after)
    if (afterEnd === undefined) return null
    lower = tightenLower(lower, { key: afterEnd, inclusive: true })
  } else {
    lower = tightenLower(lower, { key: after, inclusive: false })
  }
  if (delimiter !== '' && after.startsWith(prefix)) {
    const delimiterIndex = after.indexOf(delimiter, prefix.length)
    if (delimiterIndex >= 0) {
      const commonPrefixEnd = prefixEnd(after.slice(0, delimiterIndex + delimiter.length))
      if (commonPrefixEnd === undefined) return null
      lower = tightenLower(lower, { key: commonPrefixEnd, inclusive: true })
    }
  }
  return lower
}

function listBucketObjects(ctx: Ctx, bucket: string): Reply {
  const prefix = ctx.query.get('prefix') ?? ''
  const delimiter = ctx.query.get('delimiter') ?? ''
  const v2 = ctx.query.get('list-type') === '2'
  const encoded = requestsUrlEncoding(ctx)
  const token = v2 ? ctx.query.get('continuation-token') : null
  const startAfter = v2 ? ctx.query.get('start-after') : null
  const marker = v2 ? (startAfter ?? '') : (ctx.query.get('marker') ?? '')
  const maxKeys = queryInteger(ctx, 'max-keys', DEFAULT_MAX_KEYS, DEFAULT_MAX_KEYS)
  const decodedToken = token === null ? null : Buffer.from(token, 'base64url').toString()
  if (
    maxKeys === null ||
    encoded === null ||
    (decodedToken !== null &&
      (!/^[kp]./su.test(decodedToken) || Buffer.from(decodedToken).toString('base64url') !== token))
  ) {
    return s3Error(ctx, 'InvalidArgument')
  }
  const after = decodedToken?.slice(1) ?? marker
  const afterPrefix = decodedToken?.startsWith('p') ?? false
  const entries: ListEntry[] = []
  let last: { name: string; isPrefix: boolean } | undefined
  let truncated = false
  if (maxKeys > 0) {
    const upper = prefixEnd(prefix)
    let cursor = initialObjectCursor(prefix, delimiter, after, afterPrefix)
    let step = delimiter ? 1 : maxKeys + 1
    while (cursor !== null && (upper === undefined || compareKeys(cursor.key, upper) < 0)) {
      const batchLimit = Math.min(maxKeys - entries.length + 1, step)
      const rows = listObjectRange(ctx, bucket, cursor, upper, batchLimit)
      if (rows.length === 0) break
      let skippedCollapsed = false
      let collapsedPrefix: string | undefined
      for (const row of rows) {
        if (collapsedPrefix !== undefined && row.key.startsWith(collapsedPrefix)) {
          skippedCollapsed = true
          continue
        }
        const delimiterIndex = delimiter ? row.key.indexOf(delimiter, prefix.length) : -1
        if (delimiterIndex >= 0) {
          const name = row.key.slice(0, delimiterIndex + delimiter.length)
          collapsedPrefix = name
          if (after !== '' && compareKeys(name, after) <= 0) {
            skippedCollapsed = true
            continue
          }
          if (entries.length === maxKeys) {
            truncated = true
            break
          }
          entries.push({ prefix: name })
          last = { name, isPrefix: true }
        } else {
          collapsedPrefix = undefined
          if (entries.length === maxKeys) {
            truncated = true
            break
          }
          entries.push(row)
          last = { name: row.key, isPrefix: false }
        }
      }
      if (truncated || rows.length < batchLimit) break
      if (collapsedPrefix !== undefined) {
        const nextKey = prefixEnd(collapsedPrefix)
        if (nextKey === undefined) break
        cursor = { key: nextKey, inclusive: true }
      } else {
        const lastRow = rows.at(-1)
        if (lastRow === undefined) break
        cursor = { key: lastRow.key, inclusive: false }
      }
      step = skippedCollapsed ? 1 : Math.min(step * 2, maxKeys + 1)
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
          nextMarker: last.name,
          nextToken: Buffer.from((last.isPrefix ? 'p' : 'k') + last.name).toString('base64url'),
        }
      : {}),
  })
}

function uploadsAfterMarker<T extends { key: string; uploadId: string }>(
  rows: readonly T[],
  keyMarker: string,
  uploadIdMarker: string,
): T[] {
  if (keyMarker === '') return [...rows]
  const marker =
    uploadIdMarker === ''
      ? -1
      : rows.findIndex((row) => row.key === keyMarker && row.uploadId === uploadIdMarker)
  return rows.filter(
    (row, index) =>
      compareKeys(row.key, keyMarker) > 0 ||
      (marker >= 0 && row.key === keyMarker && index > marker),
  )
}

function listBucketUploads(ctx: Ctx, bucket: string): Reply {
  const prefix = ctx.query.get('prefix') ?? ''
  const delimiter = ctx.query.get('delimiter') ?? ''
  const encoded = requestsUrlEncoding(ctx)
  const keyMarker = ctx.query.get('key-marker') ?? ''
  const uploadIdMarker = ctx.query.get('upload-id-marker') ?? ''
  const limit = queryInteger(ctx, 'max-uploads', DEFAULT_MAX_KEYS, DEFAULT_MAX_KEYS)
  if (limit === null || encoded === null) return s3Error(ctx, 'InvalidArgument')
  const rows = uploadsAfterMarker(listUploads(ctx, bucket, prefix), keyMarker, uploadIdMarker)
  const entries: UploadPage['entries'][number][] = []
  let last: { prefix?: string; key: string; uploadId?: string } | undefined
  let truncated = false
  for (const row of rows) {
    const delimiterIndex = delimiter ? row.key.indexOf(delimiter, prefix.length) : -1
    const group =
      delimiterIndex < 0 ? undefined : row.key.slice(0, delimiterIndex + delimiter.length)
    if (group !== undefined) {
      if (keyMarker !== '' && compareKeys(group, keyMarker) <= 0) continue
      if (group === last?.prefix) {
        last.key = row.key
        continue
      }
    }
    if (entries.length === limit) {
      truncated = true
      break
    }
    entries.push(group === undefined ? row : { prefix: group })
    last =
      group === undefined
        ? { key: row.key, uploadId: row.uploadId }
        : { prefix: group, key: row.key }
  }
  return uploadList({
    bucket,
    prefix,
    delimiter,
    encoded,
    keyMarker,
    uploadIdMarker,
    limit,
    entries,
    ...(truncated && last !== undefined
      ? { next: last.uploadId === undefined ? { key: last.key } : last }
      : {}),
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

function httpDateSeconds(value: string | undefined): number | null {
  const ms = value === undefined ? NaN : Date.parse(value)
  return Number.isNaN(ms) ? null : Math.floor(ms / 1000)
}

// RFC 9110 section 13.2.2's order, where an ETag condition overrides its date
// twin. `prefix` names CopyObject's source conditions.
function readCondition(
  ctx: Ctx,
  row: { etag: string; lastModified: string },
  prefix = '',
): 'PreconditionFailed' | 'NotModified' | null {
  const value = (name: string): string | undefined => header(ctx, prefix + name)
  const modified = Math.floor(Date.parse(row.lastModified) / 1000)
  const match = value('if-match')
  const unmodifiedSince = httpDateSeconds(value('if-unmodified-since'))
  if (
    match === undefined
      ? unmodifiedSince !== null && modified > unmodifiedSince
      : !etagMatches(match, row.etag)
  ) {
    return 'PreconditionFailed'
  }
  const noneMatch = value('if-none-match')
  const modifiedSince = httpDateSeconds(value('if-modified-since'))
  if (
    noneMatch === undefined
      ? modifiedSince !== null && modified <= modifiedSince
      : etagMatches(noneMatch, row.etag)
  ) {
    return 'NotModified'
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
  const condition = readCondition(ctx, row)
  if (condition === 'PreconditionFailed') return s3Error(ctx, condition)
  const headers = {
    ETag: quotedEtag(row.etag),
    'Last-Modified': new Date(row.lastModified).toUTCString(),
  }
  if (condition === 'NotModified') return { status: 304, headers }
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

function namesCurrentVersion(versionId: string | undefined): boolean {
  return versionId === undefined || versionId === 'null'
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
    if (!namesCurrentVersion(versionId)) {
      result.push('<Error>' + fields + errorFields('NoSuchVersion') + '</Error>')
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
  const [path = '', versionId] = source.replace(/^\//, '').split('?versionId=', 2)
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
  if (!namesCurrentVersion(versionId)) return s3Error(ctx, 'NoSuchVersion')
  const row = getObject(ctx, sourceBucket, sourceKey)
  if (row === null) return s3Error(ctx, 'NoSuchKey')
  if (readCondition(ctx, row, 'x-amz-copy-source-') !== null) {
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
