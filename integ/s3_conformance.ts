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
import { createHash, randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListBucketsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from '@aws-sdk/client-s3'
import { ensureStream } from '@struktoai/mirage-core/io/stream'
import { DirListing, FileType, PathSpec } from '@struktoai/mirage-core/types'
import { S3VFS } from '@struktoai/mirage-node'
import { start } from '../world/typescript/src/engine/index.ts'
import { s3Sim } from '../world/typescript/src/sims/s3/sim.ts'

const CONTENT = 'abcdef'
const SPECIAL_KEY = 'space # %23 + é.txt'
const CONTENT_TYPE = 'text/plain'
const STALE_ETAG = '"00000000000000000000000000000000"'

interface Config {
  endpoint: string
  region: string
  accessKeyId: string
  secretAccessKey: string
}

interface Target {
  client: S3Client
  config: Config
  Bucket: string
  otherBucket: string
  missingBucket: string
}

function md5(content: string | Uint8Array): string {
  return createHash('md5').update(content).digest('hex')
}

function etag(content: string | Uint8Array): string {
  return `"${md5(content)}"`
}

async function rejects(promise: Promise<unknown>, status: number, code?: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert(error instanceof S3ServiceException)
    assert.equal(error.$metadata.httpStatusCode, status, error.message)
    if (code !== undefined) assert.equal(error.name, code)
    return true
  })
}

async function buckets({ client, Bucket, missingBucket }: Target): Promise<void> {
  assert.equal((await client.send(new HeadBucketCommand({ Bucket }))).$metadata.httpStatusCode, 200)
  await rejects(client.send(new HeadBucketCommand({ Bucket: missingBucket })), 404)
  const disposable = `${Bucket}-empty`
  const empty = { Bucket: disposable }
  try {
    assert.equal((await client.send(new CreateBucketCommand(empty))).$metadata.httpStatusCode, 200)
    await rejects(client.send(new CreateBucketCommand(empty)), 409)
    const list = await client.send(new ListBucketsCommand({}))
    assert(list.Buckets?.some((bucket) => bucket.Name === disposable))
    await client.send(new PutObjectCommand({ ...empty, Key: 'leaf', Body: CONTENT }))
    await rejects(client.send(new DeleteBucketCommand(empty)), 409, 'BucketNotEmpty')
    await client.send(new DeleteObjectCommand({ ...empty, Key: 'leaf' }))
    assert.equal((await client.send(new DeleteBucketCommand(empty))).$metadata.httpStatusCode, 204)
    await rejects(client.send(new DeleteBucketCommand(empty)), 404, 'NoSuchBucket')
  } finally {
    await cleanBucket(client, disposable)
  }
}

async function objects({ client, Bucket, missingBucket }: Target): Promise<void> {
  const key = { Bucket, Key: SPECIAL_KEY }
  const meta = { sample: 'preserved' }
  const put = await client.send(
    new PutObjectCommand({ ...key, Body: CONTENT, ContentType: CONTENT_TYPE, Metadata: meta }),
  )
  assert.equal(put.$metadata.httpStatusCode, 200)
  assert.equal(put.ETag, etag(CONTENT))
  const get = await client.send(new GetObjectCommand(key))
  const head = await client.send(new HeadObjectCommand(key))
  assert.equal(await get.Body?.transformToString(), CONTENT)
  for (const reply of [get, head]) {
    assert.equal(reply.$metadata.httpStatusCode, 200)
    assert.equal(reply.ETag, put.ETag)
    assert.equal(reply.ContentLength, CONTENT.length)
    assert.equal(reply.ContentType, CONTENT_TYPE)
    assert.equal(reply.AcceptRanges, 'bytes')
    assert(reply.LastModified instanceof Date && reply.LastModified.getTime() > 0)
    assert.deepEqual(reply.LastModified, get.LastModified)
    assert.deepEqual(reply.Metadata, meta)
  }
  const empty = { Bucket, Key: 'empty' }
  const emptyPut = await client.send(new PutObjectCommand({ ...empty, Body: '' }))
  assert.equal(emptyPut.ETag, etag(''))
  const emptyGet = await client.send(new GetObjectCommand(empty))
  assert.equal(emptyGet.ContentLength, 0)
  assert.equal(await emptyGet.Body?.transformToString(), '')
  await rejects(client.send(new GetObjectCommand({ Bucket, Key: 'missing' })), 404, 'NoSuchKey')
  await rejects(
    client.send(new GetObjectCommand({ ...key, Bucket: missingBucket })),
    404,
    'NoSuchBucket',
  )
}

async function conditionsAndRanges({ client, Bucket }: Target): Promise<void> {
  const key = { Bucket, Key: 'conditional' }
  const input = { ...key, Body: CONTENT }
  const created = await client.send(new PutObjectCommand({ ...input, IfNoneMatch: '*' }))
  assert.equal(created.$metadata.httpStatusCode, 200)
  await rejects(
    client.send(new PutObjectCommand({ ...input, IfNoneMatch: '*' })),
    412,
    'PreconditionFailed',
  )
  await rejects(
    client.send(new PutObjectCommand({ ...input, IfMatch: STALE_ETAG })),
    412,
    'PreconditionFailed',
  )
  const current = etag(CONTENT)
  const replaced = await client.send(new PutObjectCommand({ ...input, IfMatch: current }))
  assert.equal(replaced.$metadata.httpStatusCode, 200)
  await rejects(client.send(new GetObjectCommand({ ...key, IfNoneMatch: current })), 304)
  await rejects(
    client.send(new GetObjectCommand({ ...key, IfMatch: STALE_ETAG })),
    412,
    'PreconditionFailed',
  )
  const matched = await client.send(new GetObjectCommand({ ...key, IfMatch: current }))
  assert.equal(matched.$metadata.httpStatusCode, 200)
  assert.equal(await matched.Body?.transformToString(), CONTENT)
  await dateConditions(client, key, current)
  for (const [Range, contentRange, data] of [
    ['bytes=2-4', 'bytes 2-4/6', 'cde'],
    ['bytes=4-', 'bytes 4-5/6', 'ef'],
    ['bytes=-2', 'bytes 4-5/6', 'ef'],
    ['bytes=4-99', 'bytes 4-5/6', 'ef'],
  ]) {
    assert(Range !== undefined)
    const result = await client.send(new GetObjectCommand({ ...key, Range }))
    assert.equal(result.$metadata.httpStatusCode, 206)
    assert.equal(result.ContentRange, contentRange)
    assert.equal(result.ETag, current)
    assert.equal(await result.Body?.transformToString(), data)
  }
  await client.send(new PutObjectCommand({ Bucket, Key: 'empty-range', Body: '' }))
  for (const [Key, Range] of [
    ['conditional', 'bytes=99-100'],
    ['empty-range', 'bytes=0-0'],
  ]) {
    await rejects(client.send(new GetObjectCommand({ Bucket, Key, Range })), 416, 'InvalidRange')
  }
}

async function dateConditions(
  client: S3Client,
  key: { Bucket: string; Key: string },
  current: string,
): Promise<void> {
  const modified = (await client.send(new HeadObjectCommand(key))).LastModified
  assert(modified instanceof Date)
  const before = new Date(modified.getTime() - 1000)
  const status = async (send: Promise<{ $metadata: { httpStatusCode?: number } }>) => {
    try {
      return (await send).$metadata.httpStatusCode
    } catch (error) {
      assert(error instanceof S3ServiceException)
      return error.$metadata.httpStatusCode
    }
  }
  for (const [expected, conditions] of [
    [200, { IfUnmodifiedSince: modified }],
    [412, { IfUnmodifiedSince: before }],
    [304, { IfModifiedSince: modified }],
    [200, { IfModifiedSince: before }],
    [200, { IfMatch: current, IfUnmodifiedSince: before }],
    [304, { IfNoneMatch: current, IfModifiedSince: before }],
  ] as const) {
    assert.equal(
      await status(client.send(new GetObjectCommand({ ...key, ...conditions }))),
      expected,
    )
    assert.equal(
      await status(client.send(new HeadObjectCommand({ ...key, ...conditions }))),
      expected,
    )
  }
  const copy = {
    Bucket: key.Bucket,
    Key: `${key.Key}-copy`,
    CopySource: `${key.Bucket}/${key.Key}`,
  }
  for (const [expected, conditions] of [
    [200, { CopySourceIfUnmodifiedSince: modified }],
    [412, { CopySourceIfUnmodifiedSince: before }],
    [412, { CopySourceIfModifiedSince: modified }],
    [200, { CopySourceIfModifiedSince: before }],
  ] as const) {
    assert.equal(
      await status(client.send(new CopyObjectCommand({ ...copy, ...conditions }))),
      expected,
    )
  }
}

async function listings({ client, Bucket, missingBucket }: Target): Promise<void> {
  const Prefix = 'list/'
  const keys = [`${Prefix}a.txt`, `${Prefix}dir/a`, `${Prefix}dir/b`, `${Prefix}${SPECIAL_KEY}`]
  for (const Key of keys) await client.send(new PutObjectCommand({ Bucket, Key, Body: CONTENT }))
  const input = { Bucket, Prefix }
  const flat = await client.send(new ListObjectsV2Command(input))
  assert.deepEqual(
    flat.Contents?.map(({ Key }) => Key),
    keys,
  )
  assert(
    flat.Contents?.every(({ Size, ETag }) => Size === CONTENT.length && ETag === etag(CONTENT)),
  )
  assert.equal(flat.IsTruncated, false)
  const delimited = await client.send(new ListObjectsV2Command({ ...input, Delimiter: '/' }))
  assert.deepEqual(
    delimited.Contents?.map(({ Key }) => Key),
    [keys[0], keys[3]],
  )
  assert.deepEqual(delimited.CommonPrefixes, [{ Prefix: `${Prefix}dir/` }])
  const first = await client.send(new ListObjectsV2Command({ ...input, MaxKeys: 2 }))
  assert.equal(first.KeyCount, 2)
  assert.deepEqual(
    first.Contents?.map(({ Key }) => Key),
    keys.slice(0, 2),
  )
  assert.equal(first.IsTruncated, true)
  assert(first.NextContinuationToken)
  const second = await client.send(
    new ListObjectsV2Command({
      ...input,
      MaxKeys: 2,
      ContinuationToken: first.NextContinuationToken,
    }),
  )
  assert.deepEqual(
    second.Contents?.map(({ Key }) => Key),
    keys.slice(2),
  )
  assert.equal(second.IsTruncated, false)
  const after = await client.send(new ListObjectsV2Command({ ...input, StartAfter: keys[1] }))
  assert.deepEqual(
    after.Contents?.map(({ Key }) => Key),
    keys.slice(2),
  )
  const pastPrefix = await client.send(
    new ListObjectsV2Command({ ...input, Delimiter: '/', StartAfter: keys[1] }),
  )
  assert.deepEqual(
    pastPrefix.Contents?.map(({ Key }) => Key),
    [keys[3]],
  )
  assert.deepEqual(pastPrefix.CommonPrefixes ?? [], [])
  const encoded = await client.send(new ListObjectsV2Command({ ...input, EncodingType: 'url' }))
  assert.equal(encoded.EncodingType, 'url')
  assert.deepEqual(
    encoded.Contents?.map(({ Key }) => decodeURIComponent((Key ?? '').replaceAll('+', '%20'))),
    keys,
  )
  await rejects(
    client.send(new ListObjectsV2Command({ Bucket: missingBucket })),
    404,
    'NoSuchBucket',
  )
}

async function copies({ client, Bucket, otherBucket }: Target): Promise<void> {
  await client.send(
    new PutObjectCommand({
      Bucket,
      Key: `copy/${SPECIAL_KEY}`,
      Body: CONTENT,
      ContentType: CONTENT_TYPE,
      Metadata: { sample: 'preserved' },
    }),
  )
  const CopySource = `${Bucket}/copy/${encodeURIComponent(SPECIAL_KEY)}`
  const input = { Bucket, Key: 'same-copy', CopySource }
  const same = await client.send(
    new CopyObjectCommand({
      ...input,
      MetadataDirective: 'COPY',
      CopySourceIfMatch: etag(CONTENT),
    }),
  )
  assert.equal(same.$metadata.httpStatusCode, 200)
  assert.equal(same.CopyObjectResult?.ETag, etag(CONTENT))
  const preserved = await client.send(new GetObjectCommand(input))
  assert.equal(await preserved.Body?.transformToString(), CONTENT)
  assert.equal(preserved.ContentType, CONTENT_TYPE)
  assert.deepEqual(preserved.Metadata, { sample: 'preserved' })
  const percentKey = '100%41.txt'
  const percentCopy = { Bucket, Key: 'percent-copy', CopySource: `${Bucket}/${percentKey}` }
  await client.send(new PutObjectCommand({ Bucket, Key: percentKey, Body: 'literal key' }))
  await rejects(client.send(new CopyObjectCommand(percentCopy)), 404, 'NoSuchKey')
  await client.send(new PutObjectCommand({ Bucket, Key: '100A.txt', Body: 'decoded key' }))
  await client.send(new CopyObjectCommand(percentCopy))
  const decoded = await client.send(new GetObjectCommand(percentCopy))
  assert.equal(await decoded.Body?.transformToString(), 'decoded key')
  const destination = { Bucket: otherBucket, Key: SPECIAL_KEY }
  const cross = await client.send(
    new CopyObjectCommand({
      ...destination,
      CopySource,
      MetadataDirective: 'REPLACE',
      ContentType: 'application/octet-stream',
      Metadata: { other: 'replaced' },
    }),
  )
  assert.equal(cross.CopyObjectResult?.ETag, etag(CONTENT))
  const replaced = await client.send(new GetObjectCommand(destination))
  assert.equal(await replaced.Body?.transformToString(), CONTENT)
  assert.equal(replaced.ContentType, 'application/octet-stream')
  assert.deepEqual(replaced.Metadata, { other: 'replaced' })
  await rejects(
    client.send(new CopyObjectCommand({ ...input, CopySourceIfMatch: STALE_ETAG })),
    412,
    'PreconditionFailed',
  )
  await rejects(
    client.send(new CopyObjectCommand({ ...input, CopySource: `${Bucket}/missing` })),
    404,
    'NoSuchKey',
  )
  await client.send(new CopyObjectCommand({ ...input, CopySource: `${CopySource}?versionId=null` }))
  await rejects(
    client.send(new CopyObjectCommand({ ...input, CopySource: `${CopySource}?versionId=missing` })),
    404,
    'NoSuchVersion',
  )
}

async function deletes({ client, Bucket, missingBucket }: Target): Promise<void> {
  const Keys = ['delete-one', 'delete-many', 'delete-quiet']
  for (const Key of Keys) await client.send(new PutObjectCommand({ Bucket, Key, Body: CONTENT }))
  for (const Key of ['delete-one', 'delete-one']) {
    assert.equal(
      (await client.send(new DeleteObjectCommand({ Bucket, Key }))).$metadata.httpStatusCode,
      204,
    )
  }
  await rejects(
    client.send(new DeleteObjectCommand({ Bucket: missingBucket, Key: 'delete-one' })),
    404,
    'NoSuchBucket',
  )
  for (const [Key, Quiet] of [
    ['delete-many', false],
    ['delete-quiet', true],
  ] as const) {
    const reply = await client.send(
      new DeleteObjectsCommand({ Bucket, Delete: { Objects: [{ Key }], Quiet } }),
    )
    assert.equal(reply.$metadata.httpStatusCode, 200)
    assert.deepEqual(reply.Errors ?? [], [])
    assert.deepEqual(reply.Deleted?.map((row) => row.Key) ?? [], Quiet ? [] : [Key])
  }
  for (const Key of Keys)
    await rejects(client.send(new GetObjectCommand({ Bucket, Key })), 404, 'NoSuchKey')
  for (const Key of ['delete-kept', 'delete-null'])
    await client.send(new PutObjectCommand({ Bucket, Key, Body: CONTENT }))
  const versions = await client.send(
    new DeleteObjectsCommand({
      Bucket,
      Delete: {
        Objects: [
          { Key: 'delete-kept', VersionId: 'missing-version' },
          { Key: 'delete-null', VersionId: 'null' },
        ],
      },
    }),
  )
  assert.deepEqual(
    versions.Errors?.map(({ Key, VersionId, Code }) => ({ Key, VersionId, Code })),
    [{ Key: 'delete-kept', VersionId: 'missing-version', Code: 'NoSuchVersion' }],
  )
  assert.deepEqual(
    versions.Deleted?.map(({ Key, VersionId }) => ({ Key, VersionId })),
    [{ Key: 'delete-null', VersionId: 'null' }],
  )
  assert.equal(
    await (
      await client.send(new GetObjectCommand({ Bucket, Key: 'delete-kept' }))
    ).Body?.transformToString(),
    CONTENT,
  )
  await rejects(client.send(new GetObjectCommand({ Bucket, Key: 'delete-null' })), 404, 'NoSuchKey')
}

async function multipart({ client, Bucket }: Target): Promise<void> {
  const key = { Bucket, Key: 'multipart' }
  const initiated = await client.send(new CreateMultipartUploadCommand(key))
  assert(initiated.UploadId)
  const upload = { ...key, UploadId: initiated.UploadId }
  const first = Buffer.alloc(5 * 1024 * 1024, 'a')
  const second = Buffer.from('end')
  const parts = []
  for (const [index, Body] of [first, second].entries()) {
    const PartNumber = index + 1
    const uploaded = await client.send(new UploadPartCommand({ ...upload, PartNumber, Body }))
    assert.equal(uploaded.$metadata.httpStatusCode, 200)
    assert.equal(uploaded.ETag, etag(Body))
    parts.push({ PartNumber, ETag: uploaded.ETag })
  }
  const completed = await client.send(
    new CompleteMultipartUploadCommand({ ...upload, MultipartUpload: { Parts: parts } }),
  )
  const combined = Buffer.concat([Buffer.from(md5(first), 'hex'), Buffer.from(md5(second), 'hex')])
  assert.equal(completed.$metadata.httpStatusCode, 200)
  assert.equal(completed.ETag, `"${md5(combined)}-2"`)
  const get = await client.send(new GetObjectCommand(key))
  assert.equal(get.ETag, completed.ETag)
  const body = await get.Body?.transformToByteArray()
  assert(body)
  const assembled = Buffer.concat([first, second])
  assert.deepEqual(Buffer.from(body), assembled)
  const destination = { Bucket, Key: 'multipart-copy' }
  const copy = await client.send(
    new CopyObjectCommand({ ...destination, CopySource: `${Bucket}/${key.Key}` }),
  )
  assert.equal(copy.CopyObjectResult?.ETag, etag(assembled))
  assert.equal((await client.send(new HeadObjectCommand(destination))).ETag, etag(assembled))
  const pending = await client.send(new CreateMultipartUploadCommand(key))
  assert(pending.UploadId)
  const aborted = { ...key, UploadId: pending.UploadId }
  const smallParts = []
  for (const PartNumber of [1, 2]) {
    const { ETag } = await client.send(
      new UploadPartCommand({ ...aborted, PartNumber, Body: second }),
    )
    smallParts.push({ PartNumber, ETag })
  }
  await rejects(
    client.send(
      new CompleteMultipartUploadCommand({ ...aborted, MultipartUpload: { Parts: smallParts } }),
    ),
    400,
    'EntityTooSmall',
  )
  assert.equal(
    (await client.send(new AbortMultipartUploadCommand(aborted))).$metadata.httpStatusCode,
    204,
  )
  await rejects(
    client.send(
      new CompleteMultipartUploadCommand({ ...aborted, MultipartUpload: { Parts: parts } }),
    ),
    404,
    'NoSuchUpload',
  )
}

async function read(
  vfs: S3VFS,
  path: PathSpec,
  offset = 0,
  size: number | null = null,
): Promise<string> {
  const chunks: Uint8Array[] = []
  for await (const chunk of ensureStream(await vfs.read(path, undefined, offset, size)))
    chunks.push(chunk)
  return Buffer.concat(chunks).toString()
}

async function vfsOperations({ config, Bucket, otherBucket }: Target): Promise<void> {
  const vfs = new S3VFS({ ...config, bucket: Bucket, keyPrefix: 'vfs/', forcePathStyle: true })
  const other = new S3VFS({
    ...config,
    bucket: otherBucket,
    keyPrefix: 'vfs/',
    forcePathStyle: true,
  })
  const root = PathSpec.fromStrPath('/tree')
  const dir = PathSpec.fromStrPath('/tree/sub')
  const leaf = PathSpec.fromStrPath('/tree/sub/leaf.txt')
  const copy = PathSpec.fromStrPath('/tree/copy.txt')
  const moved = PathSpec.fromStrPath('/tree/moved.txt')
  const cross = PathSpec.fromStrPath('/cross.txt')
  const content = 'one\ntwo\nthree\n'
  await vfs.mkdir(dir, true)
  await vfs.write(leaf, Buffer.from(content))
  const stat = await vfs.stat(leaf)
  assert.equal(stat.name, 'leaf.txt')
  assert.equal(stat.type, FileType.FILE)
  assert.equal(stat.size, content.length)
  const listing = await vfs.readdir(dir)
  assert.deepEqual(
    (listing instanceof DirListing ? listing.entries : listing).map(({ name }) => name),
    ['leaf.txt'],
  )
  assert.equal(await read(vfs, leaf), content)
  assert.equal(await read(vfs, leaf, 4, 3), 'two')
  for (const [options, expected] of [
    [{ firstLines: 2 }, 'one\ntwo\n'],
    [{ lastLines: 1 }, 'three\n'],
  ] as const) {
    const rows = await vfs.readMany([leaf], options)
    assert(rows)
    const data = []
    for await (const row of rows) {
      assert('data' in row)
      assert.equal(row.path.virtual, leaf.virtual)
      data.push(Buffer.from(row.data).toString())
    }
    assert.deepEqual(data, [expected])
  }
  await vfs.copy(leaf, copy)
  assert.equal(await read(vfs, copy), content)
  await other.copyFrom(vfs, copy, cross)
  assert.equal(await read(other, cross), content)
  await vfs.rename(copy, moved)
  assert.equal(await read(vfs, moved), content)
  await assert.rejects(vfs.stat(copy), { code: 'ENOENT' })
  const tree = await vfs.readTree(root)
  assert(tree)
  assert.deepEqual(
    [...tree.values()]
      .filter(({ type }) => type === FileType.FILE)
      .map(({ name }) => name)
      .sort(),
    ['leaf.txt', 'moved.txt'],
  )
  const walked = []
  for await (const batch of vfs.walkTree(root)) {
    for (const [, row] of batch) if (row.type === FileType.FILE) walked.push(row.name)
  }
  assert.deepEqual(walked.sort(), ['leaf.txt', 'moved.txt'])
  assert.equal(await vfs.checksum(leaf, 'md5'), md5(content))
  await vfs.truncate(leaf, 4)
  assert.equal(await read(vfs, leaf), 'one\n')
  await vfs.append(leaf, Buffer.from('new\n'))
  assert.equal(await read(vfs, leaf), 'one\nnew\n')
  await vfs.unlink(leaf)
  await assert.rejects(vfs.stat(leaf), { code: 'ENOENT' })
  await vfs.rmdir(dir)
  await assert.rejects(vfs.stat(dir), { code: 'ENOENT' })
  await vfs.rmR(root)
  await assert.rejects(vfs.stat(root), { code: 'ENOENT' })
  await other.unlink(cross)
}

async function cleanBucket(client: S3Client, Bucket: string): Promise<void> {
  try {
    const uploads = await client.send(new ListMultipartUploadsCommand({ Bucket }))
    for (const { Key, UploadId } of uploads.Uploads ?? []) {
      await client.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }))
    }
    const listed = await client.send(new ListObjectsV2Command({ Bucket }))
    const Objects = listed.Contents?.map(({ Key }) => ({ Key })) ?? []
    if (Objects.length > 0)
      await client.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects } }))
    await client.send(new DeleteBucketCommand({ Bucket }))
  } catch (error) {
    if (!(error instanceof S3ServiceException) || error.name !== 'NoSuchBucket') throw error
  }
}

async function runSuite(label: string, config: Config): Promise<void> {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    forcePathStyle: true,
    maxAttempts: 1,
  })
  const Bucket = `s3-conformance-${randomUUID()}`
  const otherBucket = `${Bucket}-other`
  const target = { client, config, Bucket, otherBucket, missingBucket: `${Bucket}-absent` }
  const groups = [
    buckets,
    objects,
    conditionsAndRanges,
    listings,
    copies,
    deletes,
    multipart,
    vfsOperations,
  ]
  const failures: unknown[] = []
  try {
    for (const name of [Bucket, otherBucket]) {
      await client.send(new CreateBucketCommand({ Bucket: name }))
    }
    for (const group of groups) {
      try {
        await group(target)
      } catch (cause) {
        failures.push(new Error(`${label} ${group.name}`, { cause }))
      }
    }
  } finally {
    for (const name of [Bucket, otherBucket]) {
      try {
        await cleanBucket(client, name)
      } catch (cause) {
        failures.push(new Error(`${label} cleanup ${name}`, { cause }))
      }
    }
    client.destroy()
  }
  if (failures.length > 0) throw new AggregateError(failures, `${label} conformance`)
  console.log(`${label} passed ${String(groups.length)} conformance groups`)
}

async function main(): Promise<void> {
  const { S3_ENDPOINT, S3_REGION, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY } = process.env
  assert(
    S3_ENDPOINT && AWS_ACCESS_KEY_ID && AWS_SECRET_ACCESS_KEY,
    'S3 endpoint and credentials are required',
  )
  const region = S3_REGION ?? 'us-east-1'
  const sim = await start(s3Sim, { port: 0 })
  try {
    const results = await Promise.allSettled([
      runSuite('MinIO', {
        endpoint: S3_ENDPOINT,
        region,
        accessKeyId: AWS_ACCESS_KEY_ID,
        secretAccessKey: AWS_SECRET_ACCESS_KEY,
      }),
      runSuite('Simulator', {
        endpoint: sim.endpoint,
        region,
        accessKeyId: 'testing',
        secretAccessKey: 'testing',
      }),
    ])
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    )
    if (failures.length > 0) throw new AggregateError(failures, 'S3 conformance failed')
  } finally {
    await sim.close()
  }
}

await main().catch((error: unknown) => {
  console.error(inspect(error, { depth: null }))
  process.exitCode = 1
})
