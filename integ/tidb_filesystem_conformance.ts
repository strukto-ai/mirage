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
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { ensureStream } from '@struktoai/mirage-core/io/stream'
import { FileType, PathSpec, type FileStat } from '@struktoai/mirage-core/types'
import { TiDBFilesystemVFS } from '@struktoai/mirage-node'
import { start } from '../world/typescript/src/engine/index.ts'
import { DEFAULT_TOKEN } from '../world/typescript/src/sims/drive9/config.ts'
import { drive9Sim } from '../world/typescript/src/sims/drive9/sim.ts'

const INLINE = Buffer.from('abcdef')
const LARGE = Buffer.alloc(60_000, '0123456789')
const PART_SIZE = 8 * 1024 * 1024

interface Endpoint {
  label: string
  host: string
  token: string
  root: string
}

function endpoint(label: string, host: string, token: string): Endpoint {
  return { label, host: host.replace(/\/+$/, ''), token, root: `/conformance-${randomUUID()}` }
}

function fileRoute(target: Endpoint, local = '', query = ''): string {
  const encoded = (target.root + local).split('/').map(encodeURIComponent).join('/')
  return `/v1/fs${encoded}${query}`
}

interface RequestOptions {
  headers?: HeadersInit
  body?: BodyInit
}

async function send(
  method: string,
  url: string,
  expected: number | readonly number[],
  options: RequestOptions = {},
): Promise<Response> {
  const response = await fetch(url, {
    method,
    ...options,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  })
  const statuses = typeof expected === 'number' ? [expected] : expected
  if (!statuses.includes(response.status)) {
    const body = await response.text()
    assert.fail(
      `${method} ${new URL(url).pathname} returned ${String(response.status)}, expected ${statuses.join(' or ')}\n${body.slice(0, 500)}`,
    )
  }
  return response
}

async function api(
  target: Endpoint,
  method: string,
  route: string,
  expected: number | readonly number[],
  options: RequestOptions = {},
): Promise<Response> {
  const headers = new Headers(options.headers)
  if (!headers.has('Authorization')) headers.set('Authorization', `Bearer ${target.token}`)
  if (headers.get('Authorization') === '') headers.delete('Authorization')
  const response = await send(method, target.host + route, expected, { ...options, headers })
  if (method !== 'HEAD' && response.status >= 400) {
    assert.equal(response.headers.get('Content-Type')?.split(';')[0], 'application/json')
    const error = await readJson<{ error: string }>(response.clone())
    assert.deepEqual(Object.keys(error), ['error'])
    assert.equal(typeof error.error, 'string')
    assert(error.error.length > 0)
  }
  return response
}

async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T
}

function json(data: unknown): RequestOptions {
  return { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }
}

async function mkdir(target: Endpoint, local = '', expected = 200): Promise<void> {
  await (await api(target, 'POST', fileRoute(target, local, '?mkdir'), expected)).text()
}

async function putInline(target: Endpoint, local: string, body = INLINE): Promise<void> {
  const response = await api(target, 'PUT', fileRoute(target, local), 200, {
    headers: { 'Content-Type': 'application/octet-stream' },
    body,
  })
  assert.equal((await readJson<{ status: string }>(response)).status, 'ok')
}

async function bytes(response: Response): Promise<Buffer> {
  return Buffer.from(await response.arrayBuffer())
}

async function inlineContent(target: Endpoint, local: string, content = INLINE): Promise<void> {
  assert.deepEqual(await bytes(await api(target, 'GET', fileRoute(target, local), 200)), content)
}

async function head(
  target: Endpoint,
  local: string,
  size: number,
  directory = false,
): Promise<Headers> {
  return checkHead(await api(target, 'HEAD', fileRoute(target, local), 200), size, directory)
}

async function checkHead(response: Response, size: number, directory: boolean): Promise<Headers> {
  assert.equal(response.headers.get('Content-Length'), String(size))
  assert.equal(response.headers.get('X-Dat9-IsDir'), String(directory))
  assert.equal(response.headers.get('X-Dat9-Nlink'), '1')
  assert.match(response.headers.get('X-Dat9-Mtime') ?? '', /^\d+$/)
  assert.equal(await response.text(), '')
  return response.headers
}

interface ListEntry {
  name: string
  isDir: boolean
  size: number
  nlink: number
}

interface Metadata {
  size: number
  isdir: boolean
  nlink: number
  mtime: number
  revision: number
  resource_id: string
}

async function stat(target: Endpoint, local: string): Promise<Metadata> {
  return readJson(await api(target, 'GET', fileRoute(target, local, '?stat=1'), 200))
}

async function list(target: Endpoint, local = ''): Promise<ListEntry[]> {
  const response = await api(target, 'GET', fileRoute(target, local, '?list=1'), 200)
  const { entries } = await readJson<{ entries: ListEntry[] }>(response)
  return entries.map(({ name, isDir, size, nlink }) => ({ name, isDir, size, nlink }))
}

async function remove(
  target: Endpoint,
  local: string,
  query: string,
  expected: number | readonly number[] = 200,
): Promise<void> {
  await (await api(target, 'DELETE', fileRoute(target, local, query), expected)).text()
}

async function healthAndAuth(target: Endpoint): Promise<void> {
  const anonymous = { headers: { Authorization: '' } }
  const invalid = { headers: { Authorization: 'Bearer invalid-conformance-token' } }
  const health = await api(target, 'GET', '/healthz', 200, anonymous)
  assert.deepEqual(await readJson(health), { status: 'ok' })
  const status = await api(target, 'GET', '/v1/status', 200)
  const {
    status: state,
    kind,
    inline_threshold: threshold,
    max_upload_bytes: maxUploadBytes,
  } = await readJson<{
    status: string
    kind: string
    inline_threshold: number
    max_upload_bytes: number
  }>(status)
  assert.equal(state, 'active')
  assert.equal(kind, 'live')
  assert.equal(threshold, 50_000)
  assert.equal(maxUploadBytes, 10 * 1024 ** 3)
  for (const [auth, error] of [
    [anonymous, 'missing or malformed Authorization header'],
    [invalid, 'invalid API key'],
  ] as const) {
    assert.deepEqual(await readJson(await api(target, 'GET', '/v1/status', 401, auth)), {
      error,
    })
    await api(target, 'HEAD', fileRoute(target), 401, auth)
    assert.deepEqual(await readJson(await api(target, 'GET', fileRoute(target), 401, auth)), {
      error,
    })
  }
}

async function conditionalWrites(target: Endpoint): Promise<void> {
  const local = '/conditional.txt'
  const route = fileRoute(target, local)
  const write = (revision: string, body: Buffer<ArrayBuffer>, status: number): Promise<Response> =>
    api(target, 'PUT', route, status, {
      headers: { 'X-Dat9-Expected-Revision': revision },
      body,
    })
  const replacement = Buffer.from('replacement')
  assert.deepEqual(await readJson(await write('0', INLINE, 200)), { status: 'ok', revision: 1 })
  assert.equal((await head(target, local, INLINE.length)).get('X-Dat9-Revision'), '1')
  assert.deepEqual(await readJson(await write('1', replacement, 200)), {
    status: 'ok',
    revision: 2,
  })
  for (const revision of ['0', '1']) {
    assert.deepEqual(await readJson(await write(revision, INLINE, 409)), {
      error: 'revision conflict',
    })
  }
  assert.deepEqual(await readJson(await write('invalid', INLINE, 400)), {
    error: 'invalid X-Dat9-Expected-Revision header',
  })
  assert.equal((await head(target, local, replacement.length)).get('X-Dat9-Revision'), '2')
  await inlineContent(target, local, replacement)
}

async function metadataAndDirectories(target: Endpoint): Promise<void> {
  const rootResponse = await api(target, 'HEAD', '/v1/fs/', 200)
  assert.equal(rootResponse.headers.get('X-Dat9-Nlink'), '2')
  assert.equal(rootResponse.headers.get('Content-Length'), '0')
  assert.equal(rootResponse.headers.get('X-Dat9-IsDir'), 'true')
  const rootHead = rootResponse.headers
  assert.equal(rootHead.get('X-Dat9-Mtime'), '0')
  const root = await readJson<Metadata>(await api(target, 'GET', '/v1/fs/?stat=1', 200))
  assert.deepEqual(
    { size: root.size, isdir: root.isdir, mtime: root.mtime, nlink: root.nlink },
    { size: 0, isdir: true, mtime: 0, nlink: 2 },
  )
  await mkdir(target, '/metadata/nested/leaf')
  await mkdir(target, '/metadata/nested/leaf', 409)
  const dirHead = await head(target, '/metadata/nested/', 0, true)
  assert.equal(dirHead.get('X-Dat9-Revision'), '1')
  assert.equal(dirHead.get('X-Dat9-Mode'), '493')
  const dir = await stat(target, '/metadata/nested/')
  assert.equal(dir.revision, 0)
  assert.deepEqual(
    { size: dir.size, isdir: dir.isdir, mtime: dir.mtime, nlink: dir.nlink },
    { size: 0, isdir: true, mtime: Number(dirHead.get('X-Dat9-Mtime')), nlink: 2 },
  )
  for (const local of ['/metadata/nested', '/metadata/nested/', '/metadata/missing']) {
    assert.deepEqual(await readJson(await api(target, 'GET', fileRoute(target, local), 404)), {
      error: 'not found',
    })
  }
  await putInline(target, '/metadata/nested/leaf')
  const inlineHead = await head(target, '/metadata/nested/leaf', INLINE.length)
  await head(target, '/metadata/nested/leaf/', 0, true)
  await inlineContent(target, '/metadata/nested/leaf/')
  const inline = fileRoute(target, '/metadata/nested/leaf')
  assert.equal(inlineHead.get('X-Dat9-Storage-Type'), 'db9')
  assert.match(inlineHead.get('X-Dat9-Revision') ?? '', /^[1-9]\d*$/)
  assert.deepEqual(
    await bytes(await api(target, 'GET', inline, 200, { headers: { Range: 'bytes=1-3' } })),
    INLINE,
  )
  const { size, isdir, mtime, nlink } = await stat(target, '/metadata/nested/leaf')
  assert.equal(size, INLINE.length)
  assert.equal(isdir, false)
  assert(Number.isInteger(mtime) && mtime > 0)
  assert.equal(nlink, 1)
  const peers = await list(target, '/metadata/nested')
  assert.deepEqual(
    peers.sort((a, b) => Number(a.isDir) - Number(b.isDir)),
    [
      { name: 'leaf', isDir: false, size: INLINE.length, nlink: 1 },
      { name: 'leaf', isDir: true, size: 0, nlink: 1 },
    ],
  )
  assert.deepEqual(await list(target, '/metadata/nested/leaf/'), [])
  assert.deepEqual(await list(target, '/metadata/missing'), [])

  const paths = [
    '/',
    target.root,
    target.root + '/metadata/nested/leaf',
    target.root + '/metadata/missing',
    target.root + '/metadata/nested/leaf/',
  ]
  const response = await api(target, 'POST', '/v1/fs:batch-stat', 200, json({ paths }))
  const { results } = await readJson<{
    results: {
      path: string
      status: number
      isDir: boolean
      size?: number
      nlink?: number
      error?: string
    }[]
  }>(response)
  assert.deepEqual(
    results.map((entry) => entry.path),
    paths,
  )
  assert.deepEqual(
    results.map((entry) => entry.status),
    [200, 200, 200, 404, 200],
  )
  assert.deepEqual(
    results.filter((entry) => entry.status === 200).map((entry) => entry.isDir),
    [true, true, false, true],
  )
  assert.deepEqual(
    results.map((entry) => entry.nlink),
    [2, 1, 1, undefined, 1],
  )
  assert.equal(results[2]?.size, INLINE.length)
  assert.equal(results[3]?.error, 'not found')
  await (await api(target, 'GET', fileRoute(target, '/metadata/missing', '?stat=1'), 404)).text()

  await putInline(target, '/metadata/file-first')
  await mkdir(target, '/metadata/file-first')
  await head(target, '/metadata/file-first', INLINE.length)
  await head(target, '/metadata/file-first/', 0, true)
  await inlineContent(target, '/metadata/file-first/')

  await remove(target, '/metadata/nested', '?kind=dir', 409)
  await remove(target, '/metadata/nested/leaf', '?kind=file')
  await head(target, '/metadata/nested/leaf/', 0, true)
  await remove(target, '/metadata/nested/leaf', '?kind=dir')
  await api(target, 'HEAD', fileRoute(target, '/metadata/nested/leaf'), 404)
}

async function sourceOperation(
  target: Endpoint,
  operation: 'Copy' | 'Rename',
  source: string,
  destination: string,
  encoded: boolean,
  expected = 200,
): Promise<unknown> {
  const path = target.root + source
  const headers = new Headers({
    [`X-Dat9-${operation}-Source`]: encoded ? Buffer.from(path).toString('base64url') : path,
  })
  if (encoded) headers.set('X-Dat9-Path-Encoding', 'base64url')
  const route = fileRoute(target, destination, `?${operation.toLowerCase()}`)
  return readJson(await api(target, 'POST', route, expected, { headers }))
}

async function nfcNormalization(target: Endpoint): Promise<void> {
  for (const [raw, normalized] of [
    ['e\u0301x', 'éx'],
    ['\u212Ak.txt', 'Kk.txt'],
  ] as const) {
    await putInline(target, '/unicode/' + raw)
    for (const name of [raw, normalized]) {
      await inlineContent(target, '/unicode/' + name)
      await head(target, '/unicode/' + name, INLINE.length)
    }
  }
  assert.deepEqual((await list(target, '/unicode')).map(({ name }) => name).sort(), [
    'Kk.txt',
    'éx',
  ])
}

async function copyRenameAndDelete(target: Endpoint): Promise<void> {
  await putInline(target, '/moves/raw')
  const rawStat = await stat(target, '/moves/raw')
  await sourceOperation(target, 'Copy', '/moves/raw', '/moves/copy', false)
  for (const local of ['/moves/raw', '/moves/copy']) {
    const route = fileRoute(target, local)
    const { headers } = await api(target, 'HEAD', route, 200)
    assert.equal(headers.get('X-Dat9-Nlink'), '2')
    const copied = await stat(target, local)
    assert.equal(copied.nlink, 2)
    assert.equal(copied.revision, rawStat.revision)
    assert.equal(copied.mtime, rawStat.mtime)
    assert.equal(copied.resource_id, rawStat.resource_id)
    await inlineContent(target, local)
  }
  assert.deepEqual(
    (await list(target, '/moves')).map(({ name, nlink }) => ({ name, nlink })),
    [
      { name: 'copy', nlink: 2 },
      { name: 'raw', nlink: 2 },
    ],
  )
  const shared = Buffer.from('shared revision')
  await putInline(target, '/moves/copy', shared)
  await inlineContent(target, '/moves/raw', shared)
  const sharedStat = await stat(target, '/moves/raw')
  assert.equal(sharedStat.revision, rawStat.revision + 1)
  const destination = Buffer.from('destination overwrite')
  for (let i = 0; i < 3; i++) await putInline(target, '/moves/renamed', destination)
  const before = await stat(target, '/moves/renamed')
  assert.equal(before.revision, 3)
  const copyConflict = await sourceOperation(
    target,
    'Copy',
    '/moves/raw',
    '/moves/renamed',
    false,
    500,
  )
  assert.deepEqual(copyConflict, { error: 'backend unavailable' })
  assert.deepEqual(await stat(target, '/moves/renamed'), before)
  await inlineContent(target, '/moves/renamed', destination)
  await sourceOperation(target, 'Rename', '/moves/copy', '/moves/renamed', false)
  await api(target, 'HEAD', fileRoute(target, '/moves/copy'), 404)
  const renamed = await stat(target, '/moves/renamed')
  assert.equal(renamed.revision, sharedStat.revision)
  assert.equal(renamed.mtime, sharedStat.mtime)
  assert.equal(renamed.nlink, 2)
  assert.equal(renamed.resource_id, sharedStat.resource_id)
  await inlineContent(target, '/moves/raw', shared)
  await inlineContent(target, '/moves/renamed', shared)
  await remove(target, '/moves/raw', '')
  await api(target, 'HEAD', fileRoute(target, '/moves/raw'), 404)
  await head(target, '/moves/renamed', shared.length)

  const special = '/moves/e\u0301\u212A'
  const canonical = '/moves/éK'
  await putInline(target, special)
  await inlineContent(target, canonical)
  assert((await list(target, '/moves')).some((entry) => entry.name === 'éK'))
  await sourceOperation(target, 'Copy', special, '/moves/é-copy', true)
  await sourceOperation(target, 'Rename', '/moves/é-copy', '/moves/é-renamed', true)
  await inlineContent(target, '/moves/é-renamed')
  await remove(target, special, '?kind=file')
  await api(target, 'HEAD', fileRoute(target, canonical), 404)

  await putInline(target, '/moves/a%_/child')
  await putInline(target, '/moves/abcd/sibling')
  await putInline(target, '/moves/occupied/child')
  await sourceOperation(target, 'Rename', '/moves/a%_/', '/moves/occupied/', true, 409)
  await inlineContent(target, '/moves/a%_/child')
  await mkdir(target, '/moves/empty')
  await sourceOperation(target, 'Rename', '/moves/a%_/', '/moves/empty/', true)
  await api(target, 'HEAD', fileRoute(target, '/moves/a%_/'), 404)
  await inlineContent(target, '/moves/empty/child')
  await inlineContent(target, '/moves/abcd/sibling')
  await api(target, 'HEAD', fileRoute(target, '/moves/new/deep/'), 404)
  await sourceOperation(target, 'Rename', '/moves/empty/', '/moves/new/deep/dir/', false)
  await head(target, '/moves/new/deep/', 0, true)
  await api(target, 'HEAD', fileRoute(target, '/moves/empty/'), 404)
  await inlineContent(target, '/moves/new/deep/dir/child')
  await putInline(target, '/moves/b%_/child')
  await putInline(target, '/moves/broad/sibling')
  await remove(target, '/moves/b%_', '?recursive=1')
  await api(target, 'HEAD', fileRoute(target, '/moves/b%_/child'), 404)
  await inlineContent(target, '/moves/broad/sibling')
}

interface UploadPlan {
  upload_id: string
  part_size: number
  total_parts: number
}

interface Part {
  number: number
  url: string
  size: number
  headers?: Record<string, string>
}

interface RewritePlan {
  upload_id: string
  part_size: number
  upload_parts: (Part & { read_url?: string; read_headers?: Record<string, string> })[]
  copied_parts: number[]
}

function signedHeaders(headers?: Record<string, string>): Headers {
  const result = new Headers(headers)
  result.delete('Host')
  return result
}

async function putPart(
  part: Part,
  content: Buffer<ArrayBuffer>,
): Promise<{ number: number; etag: string }> {
  assert.equal(content.length, part.size)
  const response = await send('PUT', part.url, 200, {
    headers: signedHeaders(part.headers),
    body: content,
  })
  await response.text()
  const etag = response.headers.get('ETag')
  assert(etag, 'part PUT must return an ETag')
  return { number: part.number, etag }
}

async function initiateV2(target: Endpoint, local: string, size: number): Promise<UploadPlan> {
  return readJson(
    await api(
      target,
      'POST',
      '/v2/uploads/initiate',
      202,
      json({ path: target.root + local, total_size: size }),
    ),
  )
}

function presign(
  target: Endpoint,
  upload: string,
  numbers: number[],
  expected = 200,
): Promise<Response> {
  return api(
    target,
    'POST',
    `/v2/uploads/${upload}/presign-batch`,
    expected,
    json({ parts: numbers.map((number) => ({ part_number: number })) }),
  )
}

async function objectResponse(
  target: Endpoint,
  local: string,
  scope: string,
  expected: number,
  range?: string,
): Promise<Response> {
  const route = fileRoute(target, local)
  const options = range === undefined ? {} : { headers: { Range: range } }
  const redirect = await api(target, 'GET', route, 302, options)
  const location = redirect.headers.get('Location')
  assert(location, 'object download must return a redirect location')
  await redirect.text()
  const object = new URL(location, target.host + route)
  assert.equal(object.origin, new URL(target.host).origin)
  assert.match(object.pathname, /^\/s3\/[^/]+\/objects\/blobs\/[^/]+$/)
  assert.equal(object.pathname.split('/')[2], scope)
  return send('GET', object.href, expected, options)
}

async function putV2(
  target: Endpoint,
  local: string,
  content: Buffer<ArrayBuffer>,
): Promise<string> {
  const plan = await initiateV2(target, local, content.length)
  assert.equal(plan.part_size, PART_SIZE)
  assert.equal(plan.total_parts, 2)
  const { parts } = await readJson<{ parts: Part[] }>(await presign(target, plan.upload_id, [1, 2]))
  assert.deepEqual(
    parts.map(({ number, size }) => [number, size]),
    [
      [1, PART_SIZE],
      [2, content.length - PART_SIZE],
    ],
  )
  const scopes = new Set(
    parts.map(({ url, number }) => {
      const object = new URL(url)
      assert.equal(object.origin, new URL(target.host).origin)
      const match = /^\/s3\/([^/]+)\/upload\/[^/]+\/(\d+)$/.exec(object.pathname)
      const scope = match?.[1]
      const part = match?.[2]
      assert(scope, 'part URL must be scoped to a file system')
      assert.equal(part, String(number))
      return scope
    }),
  )
  const [scope] = scopes
  assert(scopes.size === 1 && scope)
  const uploaded = await Promise.all(
    parts.map((part) => {
      const offset = (part.number - 1) * plan.part_size
      return putPart(part, content.subarray(offset, offset + part.size))
    }),
  )
  const response = await api(
    target,
    'POST',
    `/v2/uploads/${plan.upload_id}/complete`,
    200,
    json({ parts: uploaded }),
  )
  assert.equal((await readJson<{ status: string }>(response)).status, 'completed')
  return scope
}

async function finishRewrite(
  target: Endpoint,
  plan: RewritePlan,
  oldTail: Buffer,
  added = Buffer.alloc(0),
): Promise<void> {
  assert.equal(plan.part_size, PART_SIZE)
  assert.deepEqual(plan.copied_parts, [1])
  const [tail, extra] = plan.upload_parts
  assert(tail?.read_url && !extra, 'rewrite must return one dirty part with a read URL')
  assert.equal(tail.number, 2)
  const kept = await bytes(
    await send('GET', tail.read_url, 206, {
      headers: signedHeaders(tail.read_headers),
    }),
  )
  assert.deepEqual(kept, oldTail)
  await putPart(tail, Buffer.concat([kept, added]))
  const response = await api(target, 'POST', `/v1/uploads/${plan.upload_id}/complete`, 200)
  assert.equal((await readJson<{ status: string }>(response)).status, 'ok')
}

async function multipartAndRanges(target: Endpoint): Promise<void> {
  const rejected = await api(target, 'PUT', fileRoute(target, '/plain-large'), 400, {
    body: Buffer.alloc(50_000),
  })
  assert.deepEqual(await readJson(rejected), { error: 'missing X-Dat9-Part-Checksums header' })
  const local = '/multipart/object'
  const first = Buffer.alloc(PART_SIZE, 'x')
  const tail = Buffer.from('tail-data')
  const content = Buffer.concat([first, tail])
  const scope = await putV2(target, local, content)
  const object = (status: number, range?: string): Promise<Response> =>
    objectResponse(target, local, scope, status, range)
  const largeHead = await head(target, local, content.length)
  assert.equal(largeHead.get('X-Dat9-Storage-Type'), 's3')
  assert.equal(largeHead.get('X-Dat9-Revision'), '1')
  assert(largeHead.get('X-Dat9-Resource-ID'))
  assert.deepEqual(await bytes(await object(200)), content)
  const start = PART_SIZE - 2
  const end = PART_SIZE + 3
  const range = await object(206, `bytes=${String(start)}-${String(end)}`)
  assert.equal(
    range.headers.get('Content-Range'),
    `bytes ${String(start)}-${String(end)}/${String(content.length)}`,
  )
  assert.deepEqual(await bytes(range), content.subarray(start, end + 1))
  const eof = String(content.length)
  const clamped = await object(206, `bytes=${String(content.length - 1)}-${eof}`)
  assert.equal(
    clamped.headers.get('Content-Range'),
    `bytes ${String(content.length - 1)}-${String(content.length - 1)}/${eof}`,
  )
  assert.deepEqual(await bytes(clamped), content.subarray(-1))
  for (const ignored of ['bytes=-4', 'bytes=4-', 'bytes=4-3', 'bytes=invalid', 'bytes=0-1,3-4']) {
    const full = await object(200, ignored)
    assert.equal(full.headers.get('Content-Range'), null)
    assert.deepEqual(await bytes(full), content)
  }
  const outside = await object(416, `bytes=${eof}-${eof}`)
  assert.equal(outside.headers.get('Content-Range'), null)
  assert.equal(outside.headers.get('Accept-Ranges'), null)
  assert.equal((await bytes(outside)).length, 0)

  const appendRoute = fileRoute(target, local, '?append')
  const added = Buffer.from(' plus')
  const appendRequest = json({ append_size: added.length, part_size: PART_SIZE })
  const cancelled = await readJson<RewritePlan>(
    await api(target, 'POST', appendRoute, 202, appendRequest),
  )
  const cancelledRoute = `/v1/uploads/${cancelled.upload_id}`
  assert.deepEqual(await readJson(await api(target, 'DELETE', cancelledRoute, 200)), {
    status: 'ok',
  })
  assert.deepEqual(await readJson(await api(target, 'POST', cancelledRoute + '/complete', 409)), {
    error: 'upload is not in UPLOADING state',
  })
  assert.deepEqual(await readJson(await api(target, 'DELETE', cancelledRoute, 500)), {
    error: 'storage backend unavailable; contact support',
  })
  assert.deepEqual(await bytes(await object(200)), content)

  const append = await readJson<RewritePlan & { base_size: number }>(
    await api(target, 'POST', appendRoute, 202, appendRequest),
  )
  assert.notEqual(append.upload_id, cancelled.upload_id)
  assert.equal(append.base_size, content.length)
  await finishRewrite(target, append, tail, added)
  assert.deepEqual(await bytes(await object(200)), Buffer.concat([content, added]))

  const shortened = PART_SIZE + 4
  const patch = await readJson<RewritePlan>(
    await api(
      target,
      'PATCH',
      fileRoute(target, local),
      202,
      json({
        new_size: shortened,
        dirty_parts: [2],
        part_size: PART_SIZE,
      }),
    ),
  )
  await finishRewrite(target, patch, tail.subarray(0, 4))
  await head(target, local, shortened)
  assert.deepEqual(await bytes(await object(200)), content.subarray(0, shortened))
  await abortAndInlineRejections(target)
}

async function abortAndInlineRejections(target: Endpoint): Promise<void> {
  const provision = await readJson<{ api_key: string; tenant_id: string }>(
    await api(target, 'POST', '/v1/provision', 202, { headers: { Authorization: '' } }),
  )
  assert(provision.api_key && provision.tenant_id, 'provision must return a tenant ID and API key')
  const other = { ...target, token: provision.api_key }
  const deadline = Date.now() + 30_000
  for (;;) {
    const { status } = await readJson<{ status: string }>(
      await api(other, 'GET', '/v1/status', 200),
    )
    if (status === 'active') break
    assert.equal(status, 'provisioning')
    assert(Date.now() < deadline, 'second file system never became active')
    await delay(100)
  }

  const local = '/abort/pending'
  const plan = await initiateV2(target, local, LARGE.length)
  const route = `/v2/uploads/${plan.upload_id}/abort`
  assert.deepEqual(
    await readJson(await api(other, 'POST', `/v2/uploads/${randomUUID()}/abort`, 200)),
    { status: 'ok' },
  )
  assert.deepEqual(await readJson(await api(other, 'POST', route, 200)), { status: 'ok' })
  const { parts } = await readJson<{ parts: Part[] }>(await presign(target, plan.upload_id, [1]))
  const [pending] = parts
  assert(pending?.number === 1)
  await putPart(pending, LARGE)
  await (await api(target, 'POST', route, 200)).text()
  await (await api(target, 'POST', route, 200)).text()
  assert.deepEqual(await readJson(await presign(target, plan.upload_id, [1], 409)), {
    error: 'upload is not active',
  })
  await api(target, 'HEAD', fileRoute(target, local), 404)

  await putInline(target, '/abort/inline')
  await (
    await api(
      target,
      'POST',
      fileRoute(target, '/abort/inline', '?append'),
      400,
      json({ append_size: 2 }),
    )
  ).text()
  await (
    await api(
      target,
      'PATCH',
      fileRoute(target, '/abort/inline'),
      400,
      json({ new_size: 2, dirty_parts: [1], part_size: PART_SIZE }),
    )
  ).text()
  await inlineContent(target, '/abort/inline')
}

function statFields({ name, size, type }: FileStat): Pick<FileStat, 'name' | 'size' | 'type'> {
  return { name, size, type }
}

async function vfsOperations(target: Endpoint): Promise<void> {
  await mkdir(target, '/vfs')
  const vfs = await TiDBFilesystemVFS.create({
    host: target.host,
    token: target.token,
    rootPath: target.root + '/vfs',
  })
  const path = PathSpec.fromStrPath
  const read = async (file: string, offset = 0, size: number | null = null): Promise<Buffer> => {
    const chunks: Uint8Array[] = []
    for await (const chunk of ensureStream(await vfs.read(path(file), undefined, offset, size))) {
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }
  try {
    await vfs.mkdir(path('/source/sub'), true)
    await assert.rejects(vfs.mkdir(path('/source/sub')), { code: 'EEXIST' })
    await assert.rejects(vfs.write(path('/missing/child'), INLINE), { code: 'ENOENT' })
    await vfs.create(path('/source/sub/inline'))
    await vfs.write(path('/source/sub/inline'), INLINE)
    await vfs.write(path('/source/sub/object'), LARGE)
    assert.deepEqual((await vfs.readdir(path('/source/sub'))).map(statFields), [
      { name: 'inline', size: INLINE.length, type: FileType.FILE },
      { name: 'object', size: LARGE.length, type: FileType.FILE },
    ])
    for (const [name, content] of [
      ['inline', INLINE],
      ['object', LARGE],
    ] as const) {
      const file = `/source/sub/${name}`
      assert(await vfs.exists(path(file)))
      assert.deepEqual(statFields(await vfs.stat(path(file))), {
        name,
        size: content.length,
        type: FileType.FILE,
      })
      assert.deepEqual(await read(file), content)
      assert.deepEqual(await read(file, 1, 3), content.subarray(1, 4))
      await vfs.append(path(file), Buffer.from('++'))
      assert.deepEqual(
        await read(file, content.length - 2, 4),
        Buffer.concat([content.subarray(-2), Buffer.from('++')]),
      )
      await vfs.truncate(path(file), content.length - 2)
      assert.deepEqual(await read(file), content.subarray(0, -2))
      await vfs.truncate(path(file), content.length)
      assert.deepEqual(await read(file), Buffer.concat([content.subarray(0, -2), Buffer.alloc(2)]))
    }

    await vfs.rename(path('/source/sub/inline'), path('/source/sub/renamed'))
    assert.equal(await vfs.exists(path('/source/sub/inline')), false)
    assert.equal(await vfs.exists(path('/source/sub/renamed')), true)
    await vfs.rename(path('/source'), path('/tree'))
    await assert.rejects(vfs.stat(path('/source')), { code: 'ENOENT' })
    await assert.rejects(vfs.rmdir(path('/tree/sub')), { code: 'ENOTEMPTY' })
    await vfs.unlink(path('/tree/sub/renamed'))
    await assert.rejects(vfs.stat(path('/tree/sub/renamed')), { code: 'ENOENT' })
    await vfs.mkdir(path('/tree/empty'))
    await vfs.rmdir(path('/tree/empty'))
    assert.equal(await vfs.exists(path('/tree/empty')), false)
    await vfs.rmR(path('/tree'))
    await assert.rejects(vfs.stat(path('/tree')), { code: 'ENOENT' })
  } finally {
    await vfs.close()
  }
}

async function runSuite(target: Endpoint): Promise<void> {
  const failures: Error[] = []
  const cases = [
    healthAndAuth,
    conditionalWrites,
    metadataAndDirectories,
    nfcNormalization,
    copyRenameAndDelete,
    multipartAndRanges,
    vfsOperations,
  ]
  await mkdir(target)
  try {
    for (const test of cases) {
      try {
        await test(target)
      } catch (cause) {
        failures.push(new Error(`${target.label} ${test.name}`, { cause }))
      }
    }
  } finally {
    try {
      await remove(target, '', '?recursive=1', [200, 404])
    } catch (cause) {
      failures.push(new Error(`${target.label} cleanup`, { cause }))
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, `${target.label} conformance`)
  console.log(`${target.label} passed ${String(cases.length)} conformance groups`)
}

async function main(): Promise<void> {
  const host = process.env.TIDB_FILESYSTEM_HOST
  const token = process.env.TIDB_FILESYSTEM_TOKEN
  assert(host, 'TIDB_FILESYSTEM_HOST is required')
  assert(token, 'TIDB_FILESYSTEM_TOKEN is required')
  const real = endpoint('Drive9', host, token)
  const sim = await start(drive9Sim, {
    port: 0,
    fixture: 'v1',
    fixtureRoot: fileURLToPath(new URL('./fixtures', import.meta.url)),
  })
  try {
    const fake = endpoint('Simulator', sim.endpoint, DEFAULT_TOKEN)
    const results = await Promise.allSettled([runSuite(real), runSuite(fake)])
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    )
    if (failures.length > 0) throw new AggregateError(failures, 'Drive9 conformance failed')
  } finally {
    await sim.close()
  }
}

await main().catch((error: unknown) => {
  console.error(inspect(error, { depth: null }))
  process.exitCode = 1
})
