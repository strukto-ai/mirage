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
import type { Ctx, Reply } from '../../engine/index.ts'
import { S3_XMLNS } from './config.ts'

const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
  '\r': '&#13;',
}
const UNESCAPED: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(ENTITIES).map(([value, entity]) => [entity, value]),
)

function escapeXml(value: string): string {
  return value.replace(/[&<>"'\r]/g, (character) => ENTITIES[character] ?? character)
}

function unescapeXml(value: string): string | null {
  let valid = true
  const result = value.replace(/&(?:amp;|lt;|gt;|quot;|apos;|#\d+;|#x[\da-fA-F]+;)?/g, (entity) => {
    const character = UNESCAPED[entity]
    if (character !== undefined) return character
    const point = entity.startsWith('&#x')
      ? parseInt(entity.slice(3, -1), 16)
      : Number(entity.slice(2, -1))
    if (
      point === 9 ||
      point === 10 ||
      point === 13 ||
      (point >= 32 && point <= 0xd7ff) ||
      (point >= 0xe000 && point <= 0xfffd) ||
      (point >= 0x10000 && point <= 0x10ffff)
    ) {
      return String.fromCodePoint(point)
    }
    valid = false
    return ''
  })
  return valid ? result : null
}

export function encodeS3(value: string): string {
  return encodeURIComponent(value).replace(/%2F|[!'()*]/g, (part) =>
    part === '%2F' ? '/' : '%' + part.charCodeAt(0).toString(16).toUpperCase(),
  )
}

export function tag(name: string, value: string | number | boolean): string {
  return `<${name}>${escapeXml(String(value))}</${name}>`
}

export function xmlReply(
  root: string,
  body: string,
  status = 200,
  headers: Record<string, string> = {},
): Reply {
  const namespace = root === 'Error' ? '' : ` xmlns="${S3_XMLNS}"`
  return {
    status,
    headers: { 'Content-Type': 'application/xml', ...headers },
    body: Buffer.from(
      `<?xml version="1.0" encoding="UTF-8"?><${root}${namespace}>${body}</${root}>`,
    ),
  }
}

const ERRORS = {
  AccessDenied: [403, 'Access Denied'],
  BucketAlreadyOwnedByYou: [
    409,
    'Your previous request to create the named bucket succeeded and you already own it.',
  ],
  BucketNotEmpty: [409, 'The bucket you tried to delete is not empty'],
  EntityTooSmall: [400, 'Your proposed upload is smaller than the minimum allowed object size.'],
  InvalidArgument: [400, 'Invalid Argument'],
  InvalidPart: [400, 'One or more of the specified parts could not be found'],
  InvalidPartOrder: [400, 'The list of parts was not in ascending order'],
  InvalidRange: [416, 'The requested range is not satisfiable'],
  MalformedXML: [400, 'The XML you provided was not well-formed or did not validate'],
  NoSuchBucket: [404, 'The specified bucket does not exist'],
  NoSuchKey: [404, 'The specified key does not exist'],
  NoSuchUpload: [404, 'The specified multipart upload does not exist'],
  NoSuchVersion: [404, 'The specified version does not exist.'],
  NotImplemented: [501, 'The requested operation is not implemented'],
  PreconditionFailed: [412, 'At least one of the preconditions you specified did not hold'],
} as const

export type ErrorCode = keyof typeof ERRORS

export function errorFields(code: ErrorCode): string {
  return tag('Code', code) + tag('Message', ERRORS[code][1])
}

export function s3Error(ctx: Ctx, code: ErrorCode, headers: Record<string, string> = {}): Reply {
  const id = randomBytes(8).toString('hex')
  return xmlReply(
    'Error',
    errorFields(code) + tag('Resource', ctx.url.pathname) + tag('RequestId', id),
    ERRORS[code][0],
    { ...headers, 'x-amz-request-id': id },
  )
}

interface Element {
  name: string
  qualified: string
  children: Element[]
  text: string
}

// S3 request bodies need elements and text. DTDs and entity declarations
// never match this grammar, and no external XML resources are loaded.
function parseXml(body: Buffer): Element | null {
  const xml = body.toString('utf8').replace(/\r\n?/g, '\n').trim()
  const token =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<\/[\w:.-]+\s*>|<[\w:.-]+(?:\s+[\w:.-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*\s*\/?>|[^<]+/gy
  const root: Element = { name: '', qualified: '', children: [], text: '' }
  const stack = [root]
  while (token.lastIndex < xml.length) {
    const value = token.exec(xml)?.[0]
    const parent = stack.at(-1)
    if (value === undefined || parent === undefined) return null
    if (value.startsWith('<?') || value.startsWith('<!--')) continue
    if (value.startsWith('<![CDATA[')) {
      parent.text += value.slice(9, -3)
    } else if (value.startsWith('</')) {
      if (parent.qualified !== value.slice(2, -1).trim()) return null
      stack.pop()
    } else if (value.startsWith('<')) {
      const qualified = /^<((?:[\w.-]+:)?[\w.-]+)(?=[\s/>])/.exec(value)?.[1]
      if (qualified === undefined) return null
      const name = qualified.slice(qualified.indexOf(':') + 1)
      const element: Element = { name, qualified, children: [], text: '' }
      parent.children.push(element)
      if (!value.endsWith('/>')) stack.push(element)
    } else {
      const decoded = unescapeXml(value)
      if (decoded === null) return null
      parent.text += decoded
    }
  }
  return stack.length === 1 && root.children.length === 1 && root.text.trim() === ''
    ? (root.children[0] ?? null)
    : null
}

function childText(element: Element, name: string): string | undefined {
  const child = element.children.find((item) => item.name === name)
  return child?.children.length === 0 ? child.text : undefined
}

export function bucketRegion(body: Buffer): string | null {
  const root = parseXml(body)
  return root?.name === 'CreateBucketConfiguration'
    ? (childText(root, 'LocationConstraint') ?? null)
    : null
}

interface DeleteEntry {
  key: string
  etag?: string
  versionId?: string
}

export function deleteRequest(body: Buffer): { quiet: boolean; objects: DeleteEntry[] } | null {
  const root = parseXml(body)
  if (root?.name !== 'Delete') return null
  const objects: DeleteEntry[] = []
  for (const item of root.children.filter((child) => child.name === 'Object')) {
    const key = childText(item, 'Key')
    if (key === undefined || key.length === 0) return null
    const etag = childText(item, 'ETag')
    const versionId = childText(item, 'VersionId')
    objects.push({
      key,
      ...(etag === undefined ? {} : { etag }),
      ...(versionId === undefined ? {} : { versionId }),
    })
  }
  if (objects.length === 0 || objects.length > 1000) return null
  return { quiet: childText(root, 'Quiet')?.trim() === 'true', objects }
}

export function completionRequest(body: Buffer): { partNumber: number; etag: string }[] | null {
  const root = parseXml(body)
  if (root?.name !== 'CompleteMultipartUpload') return null
  const parts = []
  for (const item of root.children.filter((child) => child.name === 'Part')) {
    const partNumber = Number(childText(item, 'PartNumber'))
    const etag = childText(item, 'ETag')
      ?.trim()
      .replace(/^"(.*)"$/, '$1')
    if (etag === undefined || !Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10000)
      return null
    parts.push({ partNumber, etag })
  }
  return parts.length === 0 ? null : parts
}

export function quotedEtag(etag: string): string {
  return `"${etag}"`
}

const OWNER = '<Owner><ID>simworld</ID><DisplayName>simworld</DisplayName></Owner>'

export function bucketList(rows: readonly { name: string; createdAt: string }[]): Reply {
  const buckets = rows.map(
    (bucket) =>
      '<Bucket>' + tag('Name', bucket.name) + tag('CreationDate', bucket.createdAt) + '</Bucket>',
  )
  return xmlReply('ListAllMyBucketsResult', OWNER + '<Buckets>' + buckets.join('') + '</Buckets>')
}

export type ListEntry =
  | { prefix: string }
  | { key: string; etag: string; size: number; lastModified: string }

export interface ObjectPage {
  bucket: string
  entries: readonly ListEntry[]
  maxKeys: number
  truncated: boolean
  prefix: string
  delimiter: string
  encoded: boolean
  v2: boolean
  fetchOwner: boolean
  token: string | null
  startAfter: string | null
  marker: string
  nextMarker?: string
  nextToken?: string
}

export function objectList(page: ObjectPage): Reply {
  const key = (value: string): string => (page.encoded ? encodeS3(value) : value)
  const v1 = (): string =>
    tag('Marker', key(page.marker)) +
    (page.nextMarker !== undefined && page.delimiter ? tag('NextMarker', key(page.nextMarker)) : '')
  const v2 = (): string =>
    tag('KeyCount', page.entries.length) +
    (page.token === null ? '' : tag('ContinuationToken', page.token)) +
    (page.nextToken === undefined ? '' : tag('NextContinuationToken', page.nextToken)) +
    (page.startAfter === null ? '' : tag('StartAfter', key(page.startAfter)))
  const rows = page.entries.map((row) =>
    'prefix' in row
      ? '<CommonPrefixes>' + tag('Prefix', key(row.prefix)) + '</CommonPrefixes>'
      : '<Contents>' +
        tag('Key', key(row.key)) +
        tag('LastModified', row.lastModified) +
        tag('ETag', quotedEtag(row.etag)) +
        tag('Size', row.size) +
        tag('StorageClass', 'STANDARD') +
        (page.fetchOwner ? OWNER : '') +
        '</Contents>',
  )
  return xmlReply(
    'ListBucketResult',
    tag('Name', page.bucket) +
      tag('Prefix', key(page.prefix)) +
      (page.delimiter ? tag('Delimiter', key(page.delimiter)) : '') +
      (page.encoded ? tag('EncodingType', 'url') : '') +
      tag('MaxKeys', page.maxKeys) +
      tag('IsTruncated', page.truncated) +
      (page.v2 ? v2() : v1()) +
      rows.join(''),
  )
}

export function copyResult(row: { lastModified: string; etag: string }): Reply {
  return xmlReply(
    'CopyObjectResult',
    tag('LastModified', row.lastModified) + tag('ETag', quotedEtag(row.etag)),
  )
}

export function deleteResult(results: readonly string[]): Reply {
  return xmlReply('DeleteResult', results.join(''))
}

export function initiateResult(bucket: string, key: string, uploadId: string): Reply {
  return xmlReply('InitiateMultipartUploadResult', uploadFields(bucket, key, uploadId))
}

function uploadFields(bucket: string, key: string, uploadId: string): string {
  return tag('Bucket', bucket) + tag('Key', key) + tag('UploadId', uploadId)
}

export function completeResult(ctx: Ctx, bucket: string, key: string, etag: string): Reply {
  const location = `${ctx.url.origin}${ctx.runPrefix}/${bucket}/${encodeS3(key)}`
  const quoted = quotedEtag(etag)
  return xmlReply(
    'CompleteMultipartUploadResult',
    tag('Location', location) + tag('Bucket', bucket) + tag('Key', key) + tag('ETag', quoted),
    200,
    { ETag: quoted },
  )
}

export interface UploadPage {
  bucket: string
  prefix: string
  delimiter: string
  encoded: boolean
  keyMarker: string
  uploadIdMarker: string
  next?: { key: string; uploadId?: string }
  limit: number
  entries: readonly ({ prefix: string } | { key: string; uploadId: string; initiated: string })[]
}

export function uploadList(page: UploadPage): Reply {
  const key = (value: string): string => (page.encoded ? encodeS3(value) : value)
  const rows = page.entries.map((entry) =>
    'prefix' in entry
      ? '<CommonPrefixes>' + tag('Prefix', key(entry.prefix)) + '</CommonPrefixes>'
      : '<Upload>' +
        tag('Key', key(entry.key)) +
        tag('UploadId', entry.uploadId) +
        OWNER +
        tag('StorageClass', 'STANDARD') +
        tag('Initiated', entry.initiated) +
        '</Upload>',
  )
  return xmlReply(
    'ListMultipartUploadsResult',
    tag('Bucket', page.bucket) +
      tag('Prefix', key(page.prefix)) +
      (page.delimiter ? tag('Delimiter', key(page.delimiter)) : '') +
      (page.encoded ? tag('EncodingType', 'url') : '') +
      tag('KeyMarker', key(page.keyMarker)) +
      tag('UploadIdMarker', page.uploadIdMarker) +
      (page.next === undefined ? '' : tag('NextKeyMarker', key(page.next.key))) +
      (page.next?.uploadId === undefined ? '' : tag('NextUploadIdMarker', page.next.uploadId)) +
      tag('MaxUploads', page.limit) +
      tag('IsTruncated', page.next !== undefined) +
      rows.join(''),
  )
}

export interface PartPage {
  bucket: string
  key: string
  uploadId: string
  marker: number
  limit: number
  next?: number
  parts: readonly { partNumber: number; etag: string; lastModified: string; size: number }[]
}

export function partList(page: PartPage): Reply {
  const rows = page.parts.map(
    (part) =>
      '<Part>' +
      tag('PartNumber', part.partNumber) +
      tag('LastModified', part.lastModified) +
      tag('ETag', quotedEtag(part.etag)) +
      tag('Size', part.size) +
      '</Part>',
  )
  return xmlReply(
    'ListPartsResult',
    uploadFields(page.bucket, page.key, page.uploadId) +
      tag('PartNumberMarker', page.marker) +
      (page.next === undefined ? '' : tag('NextPartNumberMarker', page.next)) +
      tag('MaxParts', page.limit) +
      tag('IsTruncated', page.next !== undefined) +
      OWNER +
      tag('StorageClass', 'STANDARD') +
      rows.join(''),
  )
}
