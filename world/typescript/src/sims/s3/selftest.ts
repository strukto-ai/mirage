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

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { start } from '../../engine/index.ts'
import { statementsRun } from '../../engine/sql.ts'
import { s3Sim } from './sim.ts'

const BUCKET = '/s3-selftest'
const OBJECT = `${BUCKET}/file`
const SEEDED = '/mirage-integ-denied'
const TENANT = 'x-simworld-tenant'
const XML = { 'Content-Type': 'application/xml' }

function tag(body: string, name: string): string {
  const value = new RegExp(`<${name}>([^<]+)</${name}>`).exec(body)?.[1]
  assert.ok(value, `missing ${name} in ${body}`)
  return value
}

function md5(value: string): string {
  return createHash('md5').update(value).digest('hex')
}

let checks = 0

class Client {
  constructor(readonly endpoint: string) {}

  async request(
    method: string,
    path: string,
    status: number,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<{ body: string; headers: Headers }> {
    const response = await fetch(this.endpoint + path, {
      method,
      headers,
      body: body ?? null,
      signal: AbortSignal.timeout(10_000),
    })
    const text = await response.text()
    assert.equal(response.status, status, `${method} ${path}: ${text}`)
    checks++
    return { body: text, headers: response.headers }
  }

  async error(
    method: string,
    path: string,
    status: number,
    code: string,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<void> {
    const response = await this.request(method, path, status, headers, body)
    assert.equal(tag(response.body, 'Code'), code)
    assert.equal(tag(response.body, 'RequestId'), response.headers.get('x-amz-request-id'))
  }

  json(method: string, path: string, status: number, text: string) {
    return this.request(method, path, status, { 'Content-Type': 'application/json' }, text)
  }
}

async function objects(client: Client): Promise<void> {
  await client.request('HEAD', BUCKET, 404)
  await client.request('PUT', BUCKET + '/', 200)
  await client.error('PUT', BUCKET, 409, 'BucketAlreadyOwnedByYou')
  await client.request('HEAD', BUCKET, 200)
  await client.request('HEAD', BUCKET + '/', 200)
  assert.match((await client.request('GET', '/', 200)).body, /<Name>s3-selftest<\/Name>/)
  assert.match((await client.request('GET', BUCKET + '?location', 200)).body, /LocationConstraint/)
  assert.match(
    (await client.request('GET', BUCKET + '?versioning', 200)).body,
    /VersioningConfiguration/,
  )
  const body = 'abcdef'
  const etag = `"${md5(body)}"`
  await client.error('GET', OBJECT, 404, 'NoSuchKey')
  await client.error('GET', '/missing/file', 404, 'NoSuchBucket')
  const written = await client.request(
    'PUT',
    OBJECT,
    200,
    {
      'x-amz-content-sha256': 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER',
      'Content-Encoding': 'aws-chunked',
      'Content-Type': 'text/plain',
      'x-amz-meta-origin': 'stream',
      'If-None-Match': '*',
    },
    '3;chunk-signature=abcd\r\nabc\r\n3;chunk-signature=ef12\r\ndef\r\n0;chunk-signature=3456\r\nx-amz-checksum-crc32: S4457w==\r\n\r\n',
  )
  assert.equal(written.headers.get('etag'), etag)
  const read = await client.request('GET', OBJECT, 200, { 'If-Match': etag })
  assert.equal(read.body, body)
  const head = await client.request('HEAD', OBJECT, 200)
  assert.equal(head.body, '')
  for (const [key, value] of [
    ['content-length', '6'],
    ['content-type', 'text/plain'],
    ['etag', etag],
    ['accept-ranges', 'bytes'],
    ['x-amz-meta-origin', 'stream'],
  ] as const) {
    assert.equal(head.headers.get(key), value)
    assert.equal(read.headers.get(key), value)
  }
  assert.equal(head.headers.get('last-modified'), read.headers.get('last-modified'))
  assert.equal(
    (await client.request('GET', OBJECT, 304, { 'If-None-Match': etag })).headers.get('etag'),
    etag,
  )
  await client.error('GET', OBJECT, 412, 'PreconditionFailed', { 'If-Match': '"wrong"' })
  const modified = head.headers.get('last-modified') ?? ''
  const before = new Date(Date.parse(modified) - 1000).toUTCString()
  for (const [method, status, headers] of [
    ['GET', 200, { 'If-Unmodified-Since': modified }],
    ['GET', 412, { 'If-Unmodified-Since': before }],
    ['HEAD', 412, { 'If-Unmodified-Since': before }],
    ['GET', 304, { 'If-Modified-Since': modified }],
    ['HEAD', 304, { 'If-Modified-Since': modified }],
    ['GET', 200, { 'If-Modified-Since': before }],
    ['GET', 200, { 'If-Modified-Since': 'soon', 'If-Unmodified-Since': 'soon' }],
    ['GET', 200, { 'If-Match': etag, 'If-Unmodified-Since': before }],
    ['GET', 412, { 'If-Match': '"wrong"', 'If-Unmodified-Since': modified }],
    ['GET', 200, { 'If-None-Match': '"wrong"', 'If-Modified-Since': modified }],
    ['GET', 304, { 'If-None-Match': etag, 'If-Modified-Since': before }],
  ] as const) {
    await client.request(method, OBJECT, status, headers)
  }
  const range = await client.request('GET', OBJECT, 206, { Range: 'bytes=2-4' })
  assert.equal(range.body, 'cde')
  assert.equal(range.headers.get('content-range'), 'bytes 2-4/6')
  assert.equal((await client.request('GET', OBJECT, 200, { Range: 'bytes=5-2' })).body, body)
  for (const method of ['PUT', 'GET', 'POST', 'DELETE']) {
    await client.error(method, OBJECT + '?tagging', 501, 'NotImplemented')
    await client.error(method, BUCKET + '/?policy', 501, 'NotImplemented')
  }
  await client.error('PUT', BUCKET + '?versioning', 501, 'NotImplemented')
  const presigned = await client.request(
    'GET',
    OBJECT + '?X-Amz-Signature=signature&AWSAccessKeyId=testing&Signature=signature&Expires=1',
    200,
  )
  assert.equal(presigned.body, body)
  await client.error('GET', OBJECT, 416, 'InvalidRange', { Range: 'bytes=99-' })
  await client.error('PUT', OBJECT, 412, 'PreconditionFailed', { 'If-None-Match': '*' }, 'no')
  await client.error('PUT', OBJECT, 412, 'PreconditionFailed', { 'If-Match': '"wrong"' }, 'no')
  await client.error('PUT', BUCKET + '/absent', 404, 'NoSuchKey', { 'If-Match': etag }, 'no')
  await client.request('PUT', OBJECT, 200, { 'If-Match': etag }, body)
  await client.request(
    'PUT',
    BUCKET + '/empty',
    200,
    { 'Content-Encoding': 'aws-chunked' },
    '0\r\n\r\n',
  )
  assert.equal(
    (await client.request('HEAD', BUCKET + '/empty', 200)).headers.get('content-length'),
    '0',
  )
  await client.error('DELETE', BUCKET, 409, 'BucketNotEmpty')
}

async function listing(client: Client): Promise<void> {
  for (const key of [
    'docs/a',
    'docs/b',
    'space%20%23%20%2523%20%2B%20%C3%A9.txt',
    '%F4%8F%BF%BF',
    'a%F4%8F%BF%BF/x',
  ]) {
    await client.request('PUT', `${BUCKET}/${key}`, 200, {}, key)
  }
  const first = (await client.request('GET', BUCKET + '?list-type=2&delimiter=%2F&max-keys=2', 200))
    .body
  assert.match(first, /<CommonPrefixes><Prefix>a.\/<\/Prefix><\/CommonPrefixes>/u)
  assert.match(first, /<CommonPrefixes><Prefix>docs\/<\/Prefix><\/CommonPrefixes>/)
  assert.match(first, /<IsTruncated>true<\/IsTruncated>/)
  const token = encodeURIComponent(tag(first, 'NextContinuationToken'))
  const second = (
    await client.request(
      'GET',
      BUCKET + `?list-type=2&delimiter=%2F&continuation-token=${token}`,
      200,
    )
  ).body
  assert.doesNotMatch(second, /<Prefix>docs\/<\/Prefix>/)
  assert.match(second, /<Key>empty<\/Key>/)
  const encoded = (
    await client.request('GET', BUCKET + '?list-type=2&start-after=file&encoding-type=url', 200)
  ).body
  assert.match(encoded, /<EncodingType>url<\/EncodingType>/)
  assert.match(encoded, /<StartAfter>file<\/StartAfter>/)
  assert.match(encoded, /<Key>space%20%23%20%2523%20%2B%20%C3%A9.txt<\/Key>/)
  assert.doesNotMatch(encoded, /<Key>file<\/Key>/)
  const v1 = (
    await client.request('GET', BUCKET + '?prefix=docs%2F&marker=docs%2Fa&encoding-type=url', 200)
  ).body
  assert.match(v1, /<Marker>docs\/a<\/Marker>/)
  assert.match(v1, /<Key>docs\/b<\/Key>/)
  assert.doesNotMatch(v1, /<Key>docs\/a<\/Key>/)
  for (const query of [
    'list-type=2&start-after=docs%2Fa',
    'marker=docs%2Fa',
    'list-type=2&start-after=docs%2F',
  ]) {
    const page = (await client.request('GET', BUCKET + '?delimiter=%2F&' + query, 200)).body
    assert.doesNotMatch(page, /<Prefix>docs\/<\/Prefix>/)
    assert.match(page, /<Key>empty<\/Key>/)
  }
  const before = (
    await client.request('GET', BUCKET + '?list-type=2&delimiter=%2F&start-after=docs', 200)
  ).body
  assert.match(before, /<CommonPrefixes><Prefix>docs\/<\/Prefix><\/CommonPrefixes>/)
  const v1Page = (await client.request('GET', BUCKET + '?delimiter=%2F&max-keys=2', 200)).body
  const marker = encodeURIComponent(tag(v1Page, 'NextMarker'))
  const v1Next = (await client.request('GET', BUCKET + '?delimiter=%2F&marker=' + marker, 200)).body
  assert.doesNotMatch(v1Next, /<Prefix>docs\/<\/Prefix>/)
  assert.match(v1Next, /<Key>empty<\/Key>/)
  for (const prefix of ['%F4%8F%BF%BF', 'a%F4%8F%BF%BF']) {
    const scoped = (await client.request('GET', BUCKET + `?list-type=2&prefix=${prefix}`, 200)).body
    assert.equal([...scoped.matchAll(/<Key>/g)].length, 1)
  }
}

async function mutations(client: Client): Promise<void> {
  const copy = BUCKET + '/copy'
  const source = { 'x-amz-copy-source': OBJECT, 'x-amz-copy-source-if-match': `"${md5('abcdef')}"` }
  await client.request('PUT', copy, 200, { ...source, 'If-None-Match': '*' })
  await client.error('PUT', copy, 412, 'PreconditionFailed', { ...source, 'If-None-Match': '*' })
  await client.error('PUT', copy, 412, 'PreconditionFailed', { ...source, 'If-Match': '"wrong"' })
  await client.error('PUT', copy, 412, 'PreconditionFailed', {
    ...source,
    'x-amz-copy-source-if-none-match': source['x-amz-copy-source-if-match'],
  })
  await client.error('PUT', copy, 404, 'NoSuchKey', { 'x-amz-copy-source': BUCKET + '/missing' })
  const modified = (await client.request('HEAD', OBJECT, 200)).headers.get('last-modified') ?? ''
  const before = new Date(Date.parse(modified) - 1000).toUTCString()
  const sourceOnly = { 'x-amz-copy-source': OBJECT }
  for (const [status, conditions] of [
    [200, { 'if-unmodified-since': modified }],
    [412, { 'if-unmodified-since': before }],
    [412, { 'if-modified-since': modified }],
    [200, { 'if-modified-since': before }],
    [200, { 'if-match': source['x-amz-copy-source-if-match'], 'if-unmodified-since': before }],
    [200, { 'if-none-match': '"wrong"', 'if-modified-since': modified }],
  ] as const) {
    const headers = Object.fromEntries(
      Object.entries(conditions).map(([name, value]) => ['x-amz-copy-source-' + name, value]),
    )
    await client.request('PUT', copy, status, { ...sourceOnly, ...headers })
  }
  assert.equal((await client.request('GET', copy, 200)).body, 'abcdef')
  await client.request('PUT', BUCKET + '/encoded%23%2B', 200, {}, 'decoded key')
  await client.request('PUT', copy, 200, {
    'x-amz-copy-source': BUCKET + '/encoded%23%2B?versionId=null',
  })
  assert.equal((await client.request('GET', copy, 200)).body, 'decoded key')
  await client.error('PUT', copy, 404, 'NoSuchVersion', {
    'x-amz-copy-source': OBJECT + '?versionId=missing',
  })
  assert.equal((await client.request('GET', copy, 200)).body, 'decoded key')
  await client.error('PUT', copy, 400, 'InvalidArgument', {
    'x-amz-copy-source': BUCKET + '/malformed%ZZ',
  })
  await client.request('PUT', copy, 200, source)
  await client.error('DELETE', copy, 412, 'PreconditionFailed', { 'If-Match': '"wrong"' })
  await client.request('DELETE', copy, 204, { 'If-Match': source['x-amz-copy-source-if-match'] })
  await client.request('DELETE', copy, 204)
  await client.error('DELETE', copy, 404, 'NoSuchKey', { 'If-Match': '*' })
  const deleted = (
    await client.request(
      'POST',
      BUCKET + '?delete',
      200,
      XML,
      '<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet><Object><Key>docs&#47;a</Key></Object><Object><Key>file</Key><ETag>&quot;wrong&quot;</ETag></Object><Object><Key>missing</Key><ETag>*</ETag></Object></Delete>',
    )
  ).body
  assert.doesNotMatch(deleted, /<Deleted>/)
  assert.equal([...deleted.matchAll(/<Code>PreconditionFailed<\/Code>/g)].length, 2)
  await client.error('GET', BUCKET + '/docs/a', 404, 'NoSuchKey')
  await client.request('GET', OBJECT, 200)
  await client.request('PUT', BUCKET + '/versioned', 200, {}, 'kept')
  await client.request('PUT', BUCKET + '/unversioned', 200, {}, 'gone')
  const versions = (
    await client.request(
      'POST',
      BUCKET + '?delete',
      200,
      XML,
      '<Delete><Object><Key>versioned</Key><VersionId>missing-version</VersionId></Object><Object><Key>unversioned</Key><VersionId>null</VersionId></Object><Object><Key>absent</Key></Object></Delete>',
    )
  ).body
  assert.match(
    versions,
    /<Error><Key>versioned<\/Key><VersionId>missing-version<\/VersionId><Code>NoSuchVersion<\/Code>/,
  )
  assert.match(versions, /<Deleted><Key>unversioned<\/Key><VersionId>null<\/VersionId><\/Deleted>/)
  assert.match(versions, /<Deleted><Key>absent<\/Key><\/Deleted>/)
  assert.equal((await client.request('GET', BUCKET + '/versioned', 200)).body, 'kept')
  await client.error('GET', BUCKET + '/unversioned', 404, 'NoSuchKey')
  await client.request('DELETE', BUCKET + '/versioned', 204)
  await client.error(
    'POST',
    BUCKET + '?delete',
    400,
    'MalformedXML',
    XML,
    '<!DOCTYPE Delete [<!ENTITY key "file">]><Delete><Object><Key>&key;</Key></Object></Delete>',
  )
  await client.request('GET', OBJECT, 200)
}

async function multipartReadPermissions(
  client: Client,
  path: string,
  upload: string,
): Promise<void> {
  const operations = [
    { action: 'GetBucketLocation', path: BUCKET + '?location', resource: BUCKET },
    { action: 'GetBucketVersioning', path: BUCKET + '?versioning', resource: BUCKET },
    { action: 'ListBucketMultipartUploads', path: BUCKET + '?uploads', resource: BUCKET },
    { action: 'ListMultipartUploadParts', path: upload, resource: path },
  ]
  const policies = operations.map(({ action, resource }) => ({
    accessKeyId: action,
    statementId: 'allow',
    effect: 'Allow',
    action: 's3:' + action,
    resource: 'arn:aws:s3:::' + resource.slice(1),
  }))
  await client.json('POST', '/_world/rows', 200, JSON.stringify({ policies }))
  for (const { action } of operations) {
    const headers = { Authorization: `AWS ${action}:test` }
    for (const operation of operations) {
      if (operation.action === action) {
        await client.request('GET', operation.path, 200, headers)
      } else {
        await client.error('GET', operation.path, 403, 'AccessDenied', headers)
      }
    }
    for (const ordinary of [BUCKET, BUCKET + '?list-type=2', OBJECT]) {
      await client.error('GET', ordinary, 403, 'AccessDenied', headers)
    }
    await client.request('HEAD', BUCKET, 403, headers)
    await client.request('HEAD', OBJECT, 403, headers)
  }
}

async function multipart(client: Client): Promise<void> {
  const path = BUCKET + '/multipart'
  const seeded = {
    bucket: BUCKET.slice(1),
    uploadId: 'upload_new_1',
    key: 'seeded-upload',
    contentType: 'application/octet-stream',
    metadata: '{}',
    initiated: '2026-01-01T00:00:00.000Z',
  }
  await client.json('POST', '/_world/rows', 200, JSON.stringify({ uploads: [seeded] }))
  const initiated = await client.request('POST', path + '?uploads', 200, {
    'Content-Type': 'text/plain',
    'x-amz-meta-origin': 'multipart',
  })
  const id = tag(initiated.body, 'UploadId')
  assert.equal(id, 'upload_new_2')
  const stored = await client.request('GET', '/_world/rows/uploads?uploadId=upload_new_1', 200)
  assert.deepEqual(JSON.parse(stored.body), { rows: [seeded] })
  await client.request('DELETE', `${BUCKET}/${seeded.key}?uploadId=${seeded.uploadId}`, 204)
  const upload = path + '?uploadId=' + encodeURIComponent(id)
  assert.equal(tag((await client.request('GET', BUCKET + '?uploads', 200)).body, 'UploadId'), id)
  await client.error('PUT', path + '?uploadId=missing&partNumber=1', 404, 'NoSuchUpload', {}, 'a')
  await client.error('PUT', upload + '&partNumber=1', 501, 'NotImplemented', {
    'x-amz-copy-source': OBJECT,
  })
  const first = await client.request('PUT', upload + '&partNumber=1', 200, {}, 'part one')
  const second = await client.request('PUT', upload + '&partNumber=2', 200, {}, 'part two')
  const part = (number: number, etag: string | null): string =>
    `<Part><PartNumber>${number}</PartNumber><ETag>${etag ?? ''}</ETag></Part>`
  const complete = (parts: string): string =>
    '<CompleteMultipartUpload>' + parts + '</CompleteMultipartUpload>'
  const parts = part(1, first.headers.get('etag')) + part(2, second.headers.get('etag'))
  assert.match((await client.request('GET', upload, 200)).body, /<PartNumber>2<\/PartNumber>/)
  await multipartReadPermissions(client, path, upload)
  await client.error('POST', upload, 400, 'InvalidPart', XML, complete(part(1, '"wrong"')))
  await client.error(
    'POST',
    upload,
    400,
    'InvalidPartOrder',
    XML,
    complete(part(2, second.headers.get('etag')) + part(1, first.headers.get('etag'))),
  )
  await client.request('PUT', path, 200, {}, 'original')
  await client.error(
    'POST',
    upload,
    412,
    'PreconditionFailed',
    { ...XML, 'If-None-Match': '*' },
    complete(parts),
  )
  await client.error('POST', upload, 400, 'EntityTooSmall', XML, complete(parts))
  assert.equal((await client.request('GET', path, 200)).body, 'original')
  const largeBody = 'a'.repeat(5 * 1024 * 1024)
  const large = await client.request('PUT', upload + '&partNumber=1', 200, {}, largeBody)
  const finished = await client.request(
    'POST',
    upload,
    200,
    { ...XML, 'If-Match': `"${md5('original')}"` },
    complete(part(1, large.headers.get('etag')) + part(2, second.headers.get('etag'))),
  )
  const partHashes = Buffer.from(md5(largeBody) + md5('part two'), 'hex')
  const etag = `"${createHash('md5').update(partHashes).digest('hex')}-2"`
  assert.equal(finished.headers.get('etag'), etag)
  const read = await client.request('GET', path, 200)
  const assembled = largeBody + 'part two'
  assert.equal(read.body, assembled)
  assert.equal(read.headers.get('x-amz-meta-origin'), 'multipart')
  const destination = BUCKET + '/multipart-copy'
  const copy = await client.request('PUT', destination, 200, { 'x-amz-copy-source': path })
  const copiedEtag = `"${md5(assembled)}"`
  assert.equal(tag(copy.body, 'ETag').replaceAll('&quot;', '"'), copiedEtag)
  assert.equal((await client.request('HEAD', destination, 200)).headers.get('etag'), copiedEtag)
  await client.error('GET', upload, 404, 'NoSuchUpload')
  const pending = tag((await client.request('POST', path + '?uploads', 200)).body, 'UploadId')
  const abort = path + '?uploadId=' + encodeURIComponent(pending)
  await client.request('DELETE', abort, 204)
  await client.error('POST', abort, 404, 'NoSuchUpload', XML, complete(parts))
}

const UPLOADS = '/s3-uploads'

function uploadEntries(body: string): string[] {
  return [
    ...body.matchAll(
      /<Upload><Key>([^<]+)<\/Key><UploadId>([^<]+)<\/UploadId>|<CommonPrefixes><Prefix>([^<]+)<\/Prefix>/g,
    ),
  ].map((match) => match[3] ?? `${match[1] ?? ''}:${match[2] ?? ''}`)
}

async function walkUploads(client: Client, query: string): Promise<string[]> {
  const seen: string[] = []
  let markers = ''
  for (let page = 0; page < 10; page++) {
    const path = `${UPLOADS}?uploads&max-uploads=1${query}${markers}`
    const body = (await client.request('GET', path, 200)).body
    const entries = uploadEntries(body)
    assert.equal(entries.length, 1, body)
    seen.push(...entries)
    if (!body.includes('<IsTruncated>true</IsTruncated>')) return seen
    const uploadId = /<NextUploadIdMarker>([^<]+)</.exec(body)?.[1]
    assert.equal(uploadId === undefined, entries[0]?.endsWith('/'), body)
    markers =
      '&key-marker=' +
      encodeURIComponent(tag(body, 'NextKeyMarker')) +
      (uploadId === undefined ? '' : '&upload-id-marker=' + uploadId)
  }
  assert.fail(`upload listing did not finish: ${seen.join(', ')}`)
}

async function uploadListing(client: Client): Promise<void> {
  await client.request('PUT', UPLOADS, 200)
  const uploads = [
    ['docs/a', 'u1', '2026-01-01T00:00:00.000Z'],
    ['docs/b', 'u2', '2026-01-01T00:00:00.000Z'],
    ['a b', 'u3', '2026-01-01T00:00:00.000Z'],
    ['same', 'z', '2026-01-01T00:00:00.000Z'],
    ['same', 'a', '2026-01-02T00:00:00.000Z'],
    ['top', 'u6', '2026-01-01T00:00:00.000Z'],
  ].map(([key, uploadId, initiated]) => ({
    bucket: UPLOADS.slice(1),
    uploadId,
    key,
    contentType: 'application/octet-stream',
    metadata: '{}',
    initiated,
  }))
  await client.json('POST', '/_world/rows', 200, JSON.stringify({ uploads }))
  const flat = ['a b:u3', 'docs/a:u1', 'docs/b:u2', 'same:z', 'same:a', 'top:u6']
  const grouped = ['a b:u3', 'docs/', 'same:z', 'same:a', 'top:u6']
  assert.deepEqual(
    uploadEntries((await client.request('GET', UPLOADS + '?uploads', 200)).body),
    flat,
  )
  const delimited = (await client.request('GET', UPLOADS + '?uploads&delimiter=%2F', 200)).body
  assert.match(delimited, /<Delimiter>\/<\/Delimiter>/)
  assert.deepEqual(uploadEntries(delimited), grouped)
  assert.deepEqual(await walkUploads(client, ''), flat)
  assert.deepEqual(await walkUploads(client, '&delimiter=%2F'), grouped)
  const missingMarker = (
    await client.request('GET', UPLOADS + '?uploads&key-marker=same&upload-id-marker=missing', 200)
  ).body
  assert.deepEqual(uploadEntries(missingMarker), ['top:u6'])
  const encoded = (
    await client.request('GET', UPLOADS + '?uploads&encoding-type=url&prefix=a%20', 200)
  ).body
  assert.match(encoded, /<Prefix>a%20<\/Prefix><EncodingType>url<\/EncodingType>/)
  assert.deepEqual(uploadEntries(encoded), ['a%20b:u3'])
  await client.error('GET', UPLOADS + '?uploads&encoding-type=foo', 400, 'InvalidArgument')
  await client.error('GET', UPLOADS + '?list-type=2&encoding-type=foo', 400, 'InvalidArgument')
  await client.request('DELETE', UPLOADS, 204)
}

async function iam(client: Client): Promise<void> {
  const reader = { Authorization: 'AWS4-HMAC-SHA256 Credential=mirage-denied-reader/test' }
  const list = await client.request('GET', SEEDED + '?list-type=2', 200, reader)
  assert.deepEqual(
    [...list.body.matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) => match[1]),
    ['rd/a.txt', 'rd/b.txt', 'rd/c.txt'],
  )
  const readable = await client.request('GET', SEEDED + '/rd/a.txt', 200, reader)
  assert.equal(readable.body, 'needle a\n')
  assert.equal(readable.headers.get('content-type'), 'text/plain')
  await client.error('GET', SEEDED + '/rd/b.txt', 403, 'AccessDenied', reader)
  await client.request('HEAD', SEEDED + '/rd/b.txt', 403, reader)
  await client.request('HEAD', SEEDED + '/rd/c.txt', 200, {
    Authorization: 'AWS mirage-denied-reader:test',
  })
  await client.error(
    'GET',
    SEEDED + '/rd/b.txt?X-Amz-Credential=mirage-denied-reader%2Ftest',
    403,
    'AccessDenied',
  )
  await client.error('GET', '/', 403, 'AccessDenied', reader)
  await client.error('PUT', SEEDED + '/rd/new.txt', 403, 'AccessDenied', reader, 'blocked')
  const batch = await client.request(
    'POST',
    SEEDED + '?delete',
    200,
    { ...XML, ...reader },
    '<Delete><Object><Key>rd/a.txt</Key></Object></Delete>',
  )
  assert.match(batch.body, /<Error><Key>rd\/a.txt<\/Key><Code>AccessDenied<\/Code>/)
  await client.request('GET', SEEDED + '/rd/b.txt', 200)

  const battery = { Authorization: 'AWS4-HMAC-SHA256 Credential=testing/test' }
  await client.request('PUT', '/s3-battery', 200, battery)
  await client.request('PUT', '/s3-battery/own', 200, battery, 'own')
  await client.request('DELETE', '/s3-battery/own', 204, battery)
  await client.request('DELETE', '/s3-battery', 204, battery)
  for (const [method, path] of [
    ['PUT', SEEDED],
    ['DELETE', SEEDED],
    ['PUT', SEEDED + '/rd/a.txt'],
    ['DELETE', SEEDED + '/rd/a.txt'],
    ['POST', SEEDED + '/rd/a.txt?uploads'],
    ['DELETE', SEEDED + '/rd/a.txt?uploadId=any'],
  ] as const) {
    await client.error(method, path, 403, 'AccessDenied', battery)
  }
  const batteryBatch = await client.request(
    'POST',
    SEEDED + '?delete',
    200,
    { ...XML, ...battery },
    '<Delete><Object><Key>rd/a.txt</Key></Object></Delete>',
  )
  assert.match(batteryBatch.body, /<Error><Key>rd\/a.txt<\/Key><Code>AccessDenied<\/Code>/)
  assert.equal((await client.request('GET', SEEDED + '/rd/a.txt', 200, battery)).body, 'needle a\n')
}

async function controls(client: Client): Promise<void> {
  const run = new Client(client.endpoint + '/_run/s3-test')
  await run.json('POST', '/reset', 200, '{"fixture":"v1","tenants":["default","other"]}')
  await run.request('PUT', BUCKET, 200)
  await run.request('HEAD', BUCKET, 404, { [TENANT]: 'other' })
  await run.request('HEAD', SEEDED, 200, { [TENANT]: 'other' })
  await run.json('POST', '/_world/clock', 200, '{"now":"2030-01-02T03:04:05.400Z"}')
  await run.request('PUT', OBJECT, 200, {}, 'run bytes')
  const head = await run.request('HEAD', OBJECT, 200)
  const listed = await run.request('GET', BUCKET + '?list-type=2', 200)
  const lastModified = new Date(tag(listed.body, 'LastModified'))
  assert.equal(lastModified.getUTCMilliseconds(), 0)
  assert.equal(lastModified.toUTCString(), head.headers.get('last-modified'))
  assert.ok(lastModified.getTime() >= Date.parse('2030-01-02T03:04:05Z'))
  assert.equal((await client.request('GET', OBJECT, 200)).body, 'abcdef')

  const rowPath = '/_world/rows/objects?bucket=s3-selftest&key=file'
  const rows = await run.request('GET', rowPath, 200)
  assert.match(rows.body, /run bytes|cnVuIGJ5dGVz/)
  const snapshot = (await client.request('GET', '/_world/runs/s3-test/snapshot', 200)).body
  await client.json('POST', '/_world/runs/s3-test/clone', 201, '{"run":"s3-clone"}')
  const clone = new Client(client.endpoint + '/_run/s3-clone')
  await clone.request('DELETE', OBJECT, 204)
  await run.request('GET', OBJECT, 200)
  await clone.request('GET', OBJECT, 404)
  await client.json('POST', '/_world/runs/s3-clone/load', 200, snapshot)
  assert.equal((await clone.request('GET', OBJECT, 200)).body, 'run bytes')

  await run.json(
    'POST',
    '/_world/faults',
    200,
    '{"plans":[{"method":"GET","route":"/:bucket/*key","status":503,"times":1}]}',
  )
  await run.request('GET', OBJECT, 503)
  await run.request('GET', OBJECT, 200)
  await run.json('POST', '/reset', 200, '{"epoch":"2031-02-03T04:05:06.789Z"}')
  await run.request('PUT', BUCKET, 200)
  const pinned = 'Mon, 03 Feb 2031 04:05:06 GMT'
  await run.request('PUT', OBJECT, 200, {}, 'pinned')
  assert.equal((await run.request('HEAD', OBJECT, 200)).headers.get('last-modified'), pinned)
  const pinnedRun = (await client.request('GET', '/_world/runs/s3-test/snapshot', 200)).body
  await client.json('POST', '/_world/runs/s3-pinned/load', 200, pinnedRun)
  const loaded = new Client(client.endpoint + '/_run/s3-pinned')
  await loaded.request('PUT', OBJECT, 200, {}, 'still pinned')
  assert.equal((await loaded.request('HEAD', OBJECT, 200)).headers.get('last-modified'), pinned)
  await run.json('POST', '/reset', 200, '{}')
  await run.request('HEAD', BUCKET, 404)
  await run.request('HEAD', SEEDED, 200)
  await clone.request('GET', OBJECT, 200)
}

async function deleteBucketWithUpload(client: Client): Promise<void> {
  await client.request('PUT', '/s3-empty', 200)
  const upload = await client.request('POST', '/s3-empty/part?uploads', 200)
  const uploadId = encodeURIComponent(tag(upload.body, 'UploadId'))
  await client.request(
    'PUT',
    `/s3-empty/part?uploadId=${uploadId}&partNumber=1`,
    200,
    {},
    'pending',
  )
  await client.request('DELETE', '/s3-empty', 204)
  await client.error('DELETE', '/s3-empty', 404, 'NoSuchBucket')
  for (const table of ['parts', 'uploads']) {
    const response = await client.request('GET', `/_world/rows/${table}?bucket=s3-empty`, 200)
    assert.deepEqual(JSON.parse(response.body), { rows: [] })
  }
}

function listEntries(body: string): string[] {
  return [
    ...body.matchAll(/<Contents><Key>([^<]+)<\/Key>|<CommonPrefixes><Prefix>([^<]+)<\/Prefix>/g),
  ].map((match) => match[2] ?? match[1] ?? '')
}

async function keysetPagination(
  started: Awaited<ReturnType<typeof start>>,
  client: Client,
): Promise<void> {
  const runName = 's3-keyset'
  const run = new Client(`${started.endpoint}/_run/${runName}`)
  const bucket = '/keyset'
  const rawKeys = [
    'a0',
    'a1',
    'a2',
    'a3',
    ...Array.from({ length: 15 }, (_, i) => `big/${String(i).padStart(2, '0')}`),
    'big/\u{1F600}',
    ...Array.from({ length: 12 }, (_, i) => `sp${String(i).padStart(2, '0')}/x`),
    'xaab',
    'xab1',
    'xab2',
    'yab1',
    'z0',
    'z1',
    'z2',
    'z3',
    'z4',
    '\u{10FFFF}tail',
  ]
  const expectedFlat = [...rawKeys].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  const expectedDelimited = [
    'a0',
    'a1',
    'a2',
    'a3',
    'big/',
    ...Array.from({ length: 12 }, (_, i) => `sp${String(i).padStart(2, '0')}/`),
    'xaab',
    'xab1',
    'xab2',
    'yab1',
    'z0',
    'z1',
    'z2',
    'z3',
    'z4',
    '\u{10FFFF}tail',
  ]

  await run.request('PUT', bucket, 200)
  for (const key of rawKeys) {
    const encodedPath = key.split('/').map(encodeURIComponent).join('/')
    await run.request('PUT', `${bucket}/${encodedPath}`, 200, {}, key)
  }

  const measured = started.runtime.pool.sql(runName)
  const originalPrepare = measured.prepare.bind(measured)
  let listingCalls = 0
  let listingRows = 0
  const capturedPlans = new Map<string, Parameters<ReturnType<typeof originalPrepare>['all']>>()
  measured.prepare = ((sqlText: string) => {
    const prepared = originalPrepare(sqlText)
    if (sqlText.includes('FROM S3Object') && sqlText.includes('ORDER BY S3Object.key')) {
      const originalAll = prepared.all.bind(prepared)
      prepared.all = ((...args: Parameters<typeof prepared.all>) => {
        listingCalls += 1
        if (!capturedPlans.has(sqlText)) capturedPlans.set(sqlText, args)
        const rows = originalAll(...args)
        listingRows += rows.length
        return rows
      }) as typeof prepared.all
    }
    return prepared
  }) as typeof measured.prepare

  const resetCounters = (): number => {
    listingCalls = 0
    listingRows = 0
    return statementsRun(measured)
  }

  try {
    // Flat pagination: 1 listing SQL query and <= maxKeys + 1 rows per page.
    const walkedFlat: string[] = []
    let token = ''
    for (let page = 0; page < 20; page++) {
      const beforeStatements = resetCounters()
      const query = `?list-type=2&max-keys=3${token ? `&continuation-token=${encodeURIComponent(token)}` : ''}`
      const body = (await run.request('GET', bucket + query, 200)).body
      const truncated = body.includes('<IsTruncated>true</IsTruncated>')
      assert.equal(listingCalls, 1)
      assert.ok(statementsRun(measured) - beforeStatements >= 1)
      assert.ok(
        truncated ? listingRows === 4 : listingRows <= 4,
        `flat rows=${String(listingRows)}`,
      )
      walkedFlat.push(...listEntries(body))
      if (!truncated) break
      token = tag(body, 'NextContinuationToken')
    }
    assert.deepEqual(walkedFlat, expectedFlat)

    // Delimited pagination crossing big/ (16 keys including supplementary-plane emoji).
    const page1Body = (
      await run.request('GET', `${bucket}?list-type=2&delimiter=%2F&max-keys=3`, 200)
    ).body
    assert.deepEqual(listEntries(page1Body), ['a0', 'a1', 'a2'])
    assert.equal(tag(page1Body, 'KeyCount'), '3')
    const page2Token = tag(page1Body, 'NextContinuationToken')

    resetCounters()
    const page2Body = (
      await run.request(
        'GET',
        `${bucket}?list-type=2&delimiter=%2F&max-keys=3&continuation-token=${encodeURIComponent(page2Token)}`,
        200,
      )
    ).body
    assert.deepEqual(listEntries(page2Body), ['a3', 'big/', 'sp00/'])
    assert.equal(tag(page2Body, 'KeyCount'), '3')
    assert.ok(listingCalls > 0 && listingCalls <= 4, `delimited calls=${String(listingCalls)}`)
    assert.ok(listingRows <= 6, `delimited rows=${String(listingRows)}`)

    // Sparse 1-key prefixes amortize queries logarithmically instead of 1 query per prefix.
    resetCounters()
    const sparseBody = (
      await run.request('GET', `${bucket}?list-type=2&prefix=sp&delimiter=%2F&max-keys=10`, 200)
    ).body
    assert.deepEqual(
      listEntries(sparseBody),
      Array.from({ length: 10 }, (_, i) => `sp${String(i).padStart(2, '0')}/`),
    )
    assert.match(sparseBody, /<IsTruncated>true<\/IsTruncated>/)
    assert.ok(listingCalls > 0 && listingCalls <= 4, `sparse calls=${String(listingCalls)}`)
    assert.equal(listingRows, 11)

    const walkedDelimited = [...listEntries(page1Body), ...listEntries(page2Body)]
    let delimToken = tag(page2Body, 'NextContinuationToken')
    for (let page = 0; page < 20; page++) {
      const body = (
        await run.request(
          'GET',
          `${bucket}?list-type=2&delimiter=%2F&max-keys=3&continuation-token=${encodeURIComponent(delimToken)}`,
          200,
        )
      ).body
      walkedDelimited.push(...listEntries(body))
      if (!body.includes('<IsTruncated>true</IsTruncated>')) break
      delimToken = tag(body, 'NextContinuationToken')
    }
    assert.deepEqual(walkedDelimited, expectedDelimited)

    // Zero-listing short-circuits: max-keys=0 and start-after past prefixEnd(prefix).
    resetCounters()
    const zeroBody = (await run.request('GET', `${bucket}?list-type=2&max-keys=0`, 200)).body
    assert.equal(listingCalls, 0)
    assert.equal(listingRows, 0)
    assert.equal(tag(zeroBody, 'KeyCount'), '0')
    assert.match(zeroBody, /<IsTruncated>false<\/IsTruncated>/)

    resetCounters()
    const pastPrefixBody = (
      await run.request('GET', `${bucket}?list-type=2&prefix=a&start-after=b`, 200)
    ).body
    assert.equal(listingCalls, 0)
    assert.equal(listingRows, 0)
    assert.equal(tag(pastPrefixBody, 'KeyCount'), '0')

    // Multi-char delimiter=ab and prefix-straddling overlapping delimiter=aa.
    const abBody = (await run.request('GET', `${bucket}?list-type=2&prefix=x&delimiter=ab`, 200))
      .body
    assert.deepEqual(listEntries(abBody), ['xaab', 'xab'])

    const aaBody = (await run.request('GET', `${bucket}?list-type=2&prefix=xa&delimiter=aa`, 200))
      .body
    assert.match(aaBody, /<Contents><Key>xaab<\/Key>/)
    assert.doesNotMatch(aaBody, /<CommonPrefixes>/)

    // start-after inside collapsed prefix skips the prefix cleanly.
    const afterBig = (
      await run.request(
        'GET',
        `${bucket}?list-type=2&delimiter=%2F&start-after=big%2F03&max-keys=2`,
        200,
      )
    ).body
    assert.deepEqual(listEntries(afterBig), ['sp00/', 'sp01/'])

    // U+10FFFF delimiter collapses \u{10FFFF}tail into CommonPrefix \u{10FFFF} and terminates.
    const maxCodePointBody = (
      await run.request('GET', `${bucket}?list-type=2&start-after=z4&delimiter=%F4%8F%BF%BF`, 200)
    ).body
    assert.deepEqual(listEntries(maxCodePointBody), ['\u{10FFFF}'])
    assert.match(
      maxCodePointBody,
      /<CommonPrefixes><Prefix>\u{10FFFF}<\/Prefix><\/CommonPrefixes>/u,
    )
    assert.match(maxCodePointBody, /<IsTruncated>false<\/IsTruncated>/)

    // V1 delimited NextMarker returns the CommonPrefix itself and resumes past it.
    const v1Page = (await run.request('GET', `${bucket}?delimiter=%2F&marker=a3&max-keys=1`, 200))
      .body
    assert.deepEqual(listEntries(v1Page), ['big/'])
    assert.equal(tag(v1Page, 'NextMarker'), 'big/')
    const v1Next = (
      await run.request(
        'GET',
        `${bucket}?delimiter=%2F&marker=${encodeURIComponent(tag(v1Page, 'NextMarker'))}&max-keys=1`,
        200,
      )
    ).body
    assert.deepEqual(listEntries(v1Next), ['sp00/'])

    // URL encoding preserves supplementary-plane key under prefix.
    const urlEncoded = (
      await run.request(
        'GET',
        `${bucket}?list-type=2&prefix=big%2F&start-after=big%2F14&encoding-type=url`,
        200,
      )
    ).body
    assert.deepEqual(listEntries(urlEncoded), ['big/%F0%9F%98%80'])

    // Every executed listing SQL variant must use the primary-key index with no temp sort.
    assert.ok(capturedPlans.size > 0)
    for (const [sqlText, args] of capturedPlans) {
      const plan = originalPrepare('EXPLAIN QUERY PLAN ' + sqlText).all(...args) as {
        detail?: string
      }[]
      const planText = plan.map((row) => row.detail ?? '').join('\n')
      assert.match(planText, /SEARCH S3Object USING INDEX sqlite_autoindex_S3Object_1/, sqlText)
      assert.doesNotMatch(planText, /TEMP B-TREE/, sqlText)
    }
  } finally {
    measured.prepare = originalPrepare
    await client.request('DELETE', `/_world/runs/${runName}`, 204)
  }
}

export async function selftest(fixtureRoot: string): Promise<void> {
  const started = await start(s3Sim, { port: 0, fixtureRoot, fixture: 'v1' })
  try {
    const client = new Client(started.endpoint)
    await iam(client)
    await objects(client)
    await listing(client)
    await keysetPagination(started, client)
    await mutations(client)
    await multipart(client)
    await uploadListing(client)
    await controls(client)
    await deleteBucketWithUpload(client)
    process.stdout.write(`s3 selftest: ${String(checks)} HTTP checks passed\n`)
  } finally {
    await started.close()
  }
}
