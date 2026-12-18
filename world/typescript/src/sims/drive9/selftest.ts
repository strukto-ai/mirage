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
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { ANNOUNCE_RE } from '../../engine/announce.ts'
import { PACKAGE, TSX, serveArgv } from '../../paths.ts'
import { DEFAULT_FS_ID, DEFAULT_PART_SIZE, DEFAULT_TOKEN } from './config.ts'

const TENANT = 'selftest-drive9'
const EPOCH = '2026-03-01T00:00:00Z'
const FS = '/v1/fs'
const V1 = '/v1/uploads'
const V2 = '/v2/uploads'
const JSON_HEADERS = { 'Content-Type': 'application/json' }
const OCTETS = { 'Content-Type': 'application/octet-stream' }
const ROWS = '/_world/rows'
const LARGE_FILE = '/assembled'
const LARGE = 'drive9-data\n'.repeat(5000)

let checks = 0

interface Entry {
  name: string
  size: number
  isDir: boolean
  mtime: number
}

interface Stat {
  size: number
  isdir: boolean
  revision: number
  resource_id: string
}

interface Upload {
  upload_id: string
  part_size: number
  total_parts: number
}

interface Part {
  number: number
  size: number
  url: string
  headers?: Record<string, string>
  read_url?: string
  read_headers?: Record<string, string>
}

interface Plan {
  upload_id: string
  base_size?: number
  upload_parts: Part[]
}

class Client {
  constructor(
    readonly endpoint: string,
    readonly token = DEFAULT_TOKEN,
    readonly tenant = TENANT,
    readonly run?: string,
  ) {}

  async request(
    method: string,
    path: string,
    expected: number,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<{ headers: Headers; body: string }> {
    const object = URL.canParse(path)
    const response = await fetch(object ? path : this.endpoint + path, {
      method,
      headers: object
        ? headers
        : {
            'x-simworld-tenant': this.tenant,
            ...(this.run === undefined ? {} : { 'x-simworld-run': this.run }),
            Authorization: `Bearer ${this.token}`,
            ...headers,
          },
      body: body ?? null,
      redirect: 'manual',
      signal: AbortSignal.timeout(5000),
    })
    const message = await response.text()
    const label = `${method} ${path} returns ${String(expected)}`
    assert.equal(response.status, expected, `${label}: ${message.slice(0, 500)}`)
    process.stdout.write(`  ok ${String(++checks).padStart(2, '0')} ${label}\n`)
    return { headers: response.headers, body: message }
  }

  async json<T>(method: string, path: string, expected: number, body?: unknown): Promise<T> {
    const reply = await this.request(method, path, expected, JSON_HEADERS, JSON.stringify(body))
    return JSON.parse(reply.body) as T
  }

  async reset(): Promise<void> {
    await this.json('POST', '/reset', 200, { tenants: [this.tenant], fixture: 'v1', epoch: EPOCH })
  }

  async list(path: string): Promise<Entry[]> {
    return (await this.json<{ entries: Entry[] }>('GET', `${FS}${path}?list=1`, 200)).entries
  }

  async put(path: string, contents: string): Promise<{ revision: number }> {
    const reply = await this.request('PUT', FS + path, 200, OCTETS, contents)
    return JSON.parse(reply.body) as { revision: number }
  }

  async initiate(path: string, contents: string): Promise<Upload> {
    return this.json('POST', `${V2}/initiate`, 202, { path, total_size: contents.length })
  }

  async upload(path: string, contents: string): Promise<void> {
    const upload = await this.initiate(path, contents)
    const numbers = Array.from({ length: upload.total_parts }, (_, i) => ({ part_number: i + 1 }))
    const target = `${V2}/${upload.upload_id}`
    const { parts } = await this.json<{ parts: Part[] }>('POST', `${target}/presign-batch`, 200, {
      parts: numbers,
    })
    assert.deepEqual(
      parts.map((part) => part.number),
      numbers.map((part) => part.part_number),
    )
    const completed = []
    for (const part of parts) {
      const start = (part.number - 1) * upload.part_size
      const body = contents.slice(start, start + part.size)
      assert.equal(body.length, part.size)
      const { headers } = await this.request('PUT', part.url, 200, part.headers, body)
      const etag = headers.get('etag')
      assert.ok(etag)
      completed.push({ number: part.number, etag })
    }
    await this.json('POST', `${target}/complete`, 200, { parts: completed })
  }
}

async function readOnly(client: Client): Promise<void> {
  const scoped = new Client(`${client.endpoint}/_run/drive9-read-only`)
  const tables = ['Drive9Token', 'Drive9Node', 'Drive9Upload', 'Drive9UploadPart']
  await scoped.json('PUT', ROWS, 200, Object.fromEntries(tables.map((table) => [table, []])))
  const health = await scoped.request('GET', '/healthz', 200, { Authorization: '' })
  assert.deepEqual(JSON.parse(health.body), { status: 'ok' })
  await scoped.request('HEAD', `${FS}/`, 401, { Authorization: '' })
  await new Client(scoped.endpoint, 'invalid-token').request('HEAD', `${FS}/`, 401)
  const root = await scoped.request('HEAD', `${FS}/`, 200)
  assert.equal(root.headers.get('x-dat9-isdir'), 'true')
  assert.equal(root.body, '')
  assert.equal((await scoped.json<Stat>('GET', `${FS}/?stat`, 200)).isdir, true)
  assert.deepEqual(await scoped.list('/'), [])
  const { results } = await scoped.json<{ results: { status: number }[] }>(
    'POST',
    `${FS}:batch-stat`,
    200,
    { paths: ['/', '/missing'] },
  )
  assert.deepEqual(
    results.map((row) => row.status),
    [200, 404],
  )
  for (const table of tables) {
    assert.deepEqual(await scoped.json('GET', `${ROWS}/${table}`, 200), { rows: [] })
  }
  await scoped.put('/first', 'first write')
  assert.equal((await scoped.request('GET', `${FS}/first`, 200)).body, 'first write')
  const { rows } = await scoped.json<{ rows: unknown[] }>(
    'GET',
    `${ROWS}/Drive9Token?token=${DEFAULT_TOKEN}`,
    200,
  )
  assert.equal(rows.length, 1)
}

async function tokenIsolation(client: Client): Promise<void> {
  const scoped = new Client(`${client.endpoint}/_run/drive9-tokens`)
  type Provisioned = { api_key: string; tenant_id: string }
  await scoped.json('PUT', ROWS, 200, { Drive9Token: [] })
  await scoped.request('GET', '/v1/status', 200)
  const first = await scoped.json<Provisioned>('POST', '/v1/provision', 202)
  const second = await scoped.json<Provisioned>('POST', '/v1/provision', 202)
  assert.ok(first.api_key && second.api_key && first.api_key !== second.api_key)
  assert.notEqual(first.tenant_id, second.tenant_id)
  await scoped.request('GET', '/v1/status', 401)
  await client.json('POST', '/v1/provision', 202)
  await client.request('GET', '/v1/status', 200)
  const alice = new Client(scoped.endpoint, first.api_key)
  const bob = new Client(scoped.endpoint, second.api_key)
  const path = '/same-name'
  await alice.put(path, 'alice')
  await bob.request('GET', FS + path, 404)
  await bob.put(path, 'bob')
  assert.equal((await alice.request('GET', FS + path, 200)).body, 'alice')
  assert.equal((await bob.request('GET', FS + path, 200)).body, 'bob')
  const upload = await alice.initiate('/pending', LARGE)
  const target = `${V2}/${upload.upload_id}`
  await bob.json('POST', `${target}/presign-batch`, 404, { parts: [{ part_number: 1 }] })
  await bob.json('POST', `${target}/complete`, 404, { parts: [] })
  await bob.request('POST', `${target}/abort`, 200)
  await bob.request('POST', `${V2}/unknown/abort`, 200)
  await alice.request('DELETE', `${V1}/${upload.upload_id}`, 404)
  const presigned = await alice.json<{ parts: Part[] }>('POST', `${target}/presign-batch`, 200, {
    parts: [{ part_number: 1 }],
  })
  assert.equal(presigned.parts.length, 1)
  const part = new URL(presigned.parts[0]!.url)
  assert.ok(part.pathname.startsWith(`/_run/drive9-tokens/s3/${first.tenant_id}/upload/`))
  part.pathname = part.pathname.replace(first.tenant_id, second.tenant_id)
  await bob.request('PUT', part.href, 404, OCTETS, LARGE)
  await alice.request('POST', `${target}/abort`, 200)
}

async function inline(client: Client): Promise<void> {
  const dir = '/inline'
  const path = `${dir}/note`
  const contents = 'café\n'
  const size = Buffer.byteLength(contents)
  await client.request('POST', `${FS}${dir}?mkdir`, 200)
  await client.request('POST', `${FS}${dir}?mkdir`, 409)
  const { revision } = await client.put(path, contents)
  assert.ok(revision > 0)
  const get = await client.request('GET', FS + path, 200)
  const head = await client.request('HEAD', FS + path, 200)
  assert.equal(get.body, contents)
  assert.equal(head.body, '')
  assert.equal(head.headers.get('content-length'), String(size))
  assert.equal(head.headers.get('x-dat9-isdir'), 'false')
  assert.match(head.headers.get('x-dat9-mtime') ?? '', /^\d+$/)
  assert.equal(get.headers.get('content-length'), head.headers.get('content-length'))
  const stat = await client.json<Stat>('GET', `${FS}${path}?stat`, 200)
  assert.equal(stat.isdir, false)
  assert.equal(stat.size, size)
  assert.equal(stat.revision, revision)
  assert.ok(stat.resource_id)
  assert.equal(head.headers.get('x-dat9-resource-id'), stat.resource_id)
  const listed = await client.list(dir)
  assert.deepEqual(
    listed.map(({ name, size, isDir }) => ({ name, size, isDir })),
    [{ name: 'note', size, isDir: false }],
  )
  await client.request('HEAD', `${FS}${path}/`, 404)
  await client.request('POST', `${FS}${path}/?mkdir`, 200)
  const dirHead = await client.request('HEAD', `${FS}${path}/`, 200)
  assert.equal(dirHead.headers.get('x-dat9-isdir'), 'true')
  assert.equal(dirHead.headers.get('x-dat9-nlink'), '1')
  assert.equal((await client.request('GET', `${FS}${path}/`, 200)).body, contents)
  assert.equal((await client.request('GET', FS + path, 200)).body, contents)
  const { results } = await client.json<{ results: (Entry & { status: number })[] }>(
    'POST',
    `${FS}:batch-stat`,
    200,
    { paths: [path, `${path}/`, '/missing'] },
  )
  assert.deepEqual(
    results.map((row) => row.status),
    [200, 200, 404],
  )
  assert.equal(results[0]?.isDir, false)
  assert.equal(results[0]?.size, size)
  assert.equal(results[1]?.isDir, true)
  await client.request(
    'PUT',
    FS + path,
    409,
    { ...OCTETS, 'X-Dat9-Expected-Revision': '0' },
    'create only',
  )
  await client.request(
    'PUT',
    FS + path,
    200,
    { ...OCTETS, 'X-Dat9-Expected-Revision': String(revision) },
    'updated',
  )
  await client.request(
    'PUT',
    FS + path,
    409,
    { ...OCTETS, 'X-Dat9-Expected-Revision': String(revision) },
    'stale',
  )
  assert.equal((await client.request('GET', FS + path, 200)).body, 'updated')
  await client.request('DELETE', `${FS}${path}?kind=file`, 200)
  assert.equal(
    (await client.request('HEAD', `${FS}${path}/`, 200)).headers.get('x-dat9-isdir'),
    'true',
  )
}

async function normalization(client: Client): Promise<void> {
  const dir = '/unicode'
  await client.put(`${dir}/e%CC%81`, 'accent')
  await client.put(`${dir}/%E2%84%AA`, 'Kelvin')
  assert.equal((await client.request('GET', `${FS}${dir}/%C3%A9`, 200)).body, 'accent')
  assert.equal((await client.request('GET', `${FS}${dir}/K`, 200)).body, 'Kelvin')
  assert.deepEqual((await client.list(dir)).map((entry) => entry.name).sort(), ['K', 'é'])
}

async function pathValidation(client: Client): Promise<void> {
  await client.put('/paths//controls%0A%09%0D', 'kept')
  assert.equal((await client.request('GET', FS + '/paths/controls%0A%09%0D', 200)).body, 'kept')
  assert.deepEqual(
    (await client.list('/paths')).map(({ name }) => name),
    ['controls\n\t\r'],
  )
  for (const raw of ['/paths/%00', '/paths/%01', '/paths/back%5Cslash', '/paths/.%2Fleaf']) {
    await client.request('PUT', FS + raw, 400, OCTETS, 'invalid')
  }
  const source = '/paths/controls\n\t\r'
  const padded = Buffer.from(source).toString('base64').replaceAll('+', '-').replaceAll('/', '_')
  await client.request('POST', FS + '/paths/copied?copy', 200, {
    'X-Dat9-Path-Encoding': 'base64url',
    'X-Dat9-Copy-Source': padded,
  })
  assert.equal((await client.request('GET', FS + '/paths/copied', 200)).body, 'kept')
  for (const [encoding, value] of [
    ['base64url', '***'],
    ['base64', padded],
  ] as const) {
    await client.request('POST', FS + '/paths/unmoved?rename', 400, {
      'X-Dat9-Path-Encoding': encoding,
      'X-Dat9-Rename-Source': value,
    })
  }
}

function sourceHeaders(
  action: 'Rename' | 'Copy',
  path: string,
  encoded = false,
): Record<string, string> {
  const header = `X-Dat9-${action}-Source`
  return encoded
    ? { [header]: Buffer.from(path).toString('base64url'), 'X-Dat9-Path-Encoding': 'base64url' }
    : { [header]: path }
}

async function traversal(client: Client): Promise<void> {
  const dir = '/trees'
  const source = `${dir}/b%_`
  const sourceUrl = `${dir}/b%25_`
  const neighbor = `${dir}/bXX`
  const copy = `${dir}/copy`
  const moved = `${dir}/moved`
  await client.put(`${sourceUrl}/nested/value`, 'literal path')
  await client.put(`${neighbor}/safe`, 'untouched')
  await client.request(
    'POST',
    `${FS}${copy}/nested/value?copy`,
    200,
    sourceHeaders('Copy', `${source}/nested/value`),
  )
  assert.equal((await client.request('GET', `${FS}${copy}/nested/value`, 200)).body, 'literal path')
  await client.request(
    'POST',
    `${FS}${neighbor}/?rename`,
    409,
    sourceHeaders('Rename', `${source}/`),
  )
  await client.request(
    'POST',
    `${FS}${sourceUrl}/nested/child/?rename`,
    409,
    sourceHeaders('Rename', `${source}/`, true),
  )
  await client.request('POST', `${FS}${moved}/?mkdir`, 200)
  await client.request(
    'POST',
    `${FS}${moved}/?rename`,
    200,
    sourceHeaders('Rename', `${source}/`, true),
  )
  assert.equal(
    (await client.request('GET', `${FS}${moved}/nested/value`, 200)).body,
    'literal path',
  )
  await client.request('GET', `${FS}${sourceUrl}/nested/value`, 404)
  const renamed = `${copy}/café`
  await client.request(
    'POST',
    `${FS}${copy}/caf%C3%A9?rename`,
    200,
    sourceHeaders('Rename', `${copy}/nested/value`),
  )
  await client.request(
    'POST',
    `${FS}${copy}/second?copy`,
    200,
    sourceHeaders('Copy', renamed, true),
  )
  assert.equal((await client.request('GET', `${FS}${copy}/second`, 200)).body, 'literal path')
  const original = await client.json<Stat>('GET', `${FS}${copy}/caf%C3%A9?stat`, 200)
  const copied = await client.json<Stat>('GET', `${FS}${copy}/second?stat`, 200)
  assert.equal(original.resource_id, copied.resource_id)
  await client.request('DELETE', `${FS}${copy}/?kind=dir`, 409)
  await client.request('DELETE', `${FS}${copy}/?recursive=1`, 200)
  await client.request('GET', `${FS}${copy}/second`, 404)
  await client.request('DELETE', `${FS}${moved}/?recursive=1`, 200)
  await client.put(`${sourceUrl}/nested/value`, 'remove this tree')
  await client.request('DELETE', `${FS}${sourceUrl}/?recursive=1`, 200)
  await client.request('GET', `${FS}${sourceUrl}/nested/value`, 404)
  assert.equal((await client.request('GET', `${FS}${neighbor}/safe`, 200)).body, 'untouched')
}

async function objectUrl(client: Client, path: string): Promise<string> {
  const response = await client.request('GET', FS + path, 302)
  const location = response.headers.get('location')
  assert.ok(location)
  return new URL(location, client.endpoint).toString()
}

async function completePatch(client: Client, plan: Plan, append = ''): Promise<void> {
  assert.equal(plan.upload_parts.length, 1)
  const part = plan.upload_parts[0]!
  assert.ok(part.read_url)
  assert.ok(part.read_headers)
  const bytes = await client.request('GET', part.read_url, 206, part.read_headers)
  assert.equal(bytes.body.length + append.length, part.size)
  await client.request('PUT', part.url, 200, part.headers, bytes.body + append)
  await client.request('POST', `${V1}/${plan.upload_id}/complete`, 200)
}

async function multipart(client: Client): Promise<void> {
  const path = LARGE_FILE
  const payload = 'x'.repeat(DEFAULT_PART_SIZE) + LARGE
  const missing = await client.request('PUT', FS + path, 400, OCTETS, LARGE)
  assert.match(missing.body, /X-Dat9-Part-Checksums/i)
  const unsupported = await client.request('PUT', FS + path, 501, {
    ...OCTETS,
    'X-Dat9-Content-Length': String(LARGE.length),
    'X-Dat9-Part-Checksums': 'present',
  })
  assert.deepEqual(JSON.parse(unsupported.body), { error: 'v1 PUT upload not simulated' })
  await client.request('HEAD', FS + path, 404)
  await client.upload(path, payload)
  const object = await objectUrl(client, path)
  assert.ok(
    (await client.request('GET', object, 200)).body === payload,
    'complete joins both parts',
  )
  const start = DEFAULT_PART_SIZE - 3
  const end = DEFAULT_PART_SIZE + 2
  const interval = `${String(start)}-${String(end)}`
  const range = await client.request('GET', object, 206, { Range: `bytes=${interval}` })
  assert.equal(range.body, payload.slice(start, end + 1))
  assert.equal(range.headers.get('content-range'), `bytes ${interval}/${String(payload.length)}`)
  const beyond = String(payload.length)
  await client.request('GET', object, 416, { Range: `bytes=${beyond}-${beyond}` })

  const tail = 'appended'
  const append = await client.json<Plan>('POST', `${FS}${path}?append`, 202, {
    append_size: tail.length,
  })
  assert.equal(append.base_size, payload.length)
  await completePatch(client, append, tail)
  const grown = await objectUrl(client, path)
  assert.ok((await client.request('GET', grown, 200)).body === payload + tail)

  const smaller = payload.length - 5
  const patch = await client.json<Plan>('PATCH', FS + path, 202, {
    new_size: smaller,
    part_size: DEFAULT_PART_SIZE,
    dirty_parts: [2],
  })
  await completePatch(client, patch)
  const shrunk = await objectUrl(client, path)
  assert.ok((await client.request('GET', shrunk, 200)).body === payload.slice(0, smaller))

  const canceled = await client.initiate('/cancel-v2', LARGE)
  const target = `${V2}/${canceled.upload_id}`
  const { parts } = await client.json<{ parts: Part[] }>('POST', `${target}/presign-batch`, 200, {
    parts: [{ part_number: 1 }],
  })
  const part = parts[0]!
  const data = LARGE.slice(0, part.size)
  await client.request('PUT', part.url, 200, part.headers, data)
  await client.request('POST', `${target}/abort`, 200)
  await client.json('POST', `${target}/presign`, 409, { part_number: 1 })
  await client.request('PUT', part.url, 404, part.headers, data)
  assert.deepEqual(
    await client.json('GET', `${ROWS}/Drive9UploadPart?uploadId=${canceled.upload_id}`, 200),
    { rows: [] },
  )
  await client.request('HEAD', `${FS}/cancel-v2`, 404)

  const abandoned = await client.json<Plan>('POST', `${FS}${path}?append`, 202, { append_size: 1 })
  const abandonedPart = abandoned.upload_parts[0]!
  await client.request('DELETE', `${V1}/${abandoned.upload_id}`, 200)
  await client.request('POST', `${V1}/${abandoned.upload_id}/complete`, 409)
  await client.request('DELETE', `${V1}/${abandoned.upload_id}`, 500)
  await client.request('PUT', abandonedPart.url, 404, abandonedPart.headers, 'x')
  assert.ok(
    (await client.request('GET', await objectUrl(client, path), 200)).body ===
      payload.slice(0, smaller),
  )
}

async function extent(client: Client): Promise<void> {
  const scoped = new Client(`${client.endpoint}/_run/drive9-extent`)
  await scoped.json('PUT', ROWS, 200, {
    Drive9Node: [
      {
        fsId: DEFAULT_FS_ID,
        path: '/extent',
        parentPath: '/',
        name: 'extent',
        isDir: false,
        size: 12,
        storageType: 'extent',
        extentIno: 73,
      },
    ],
  })
  const head = await scoped.request('HEAD', `${FS}/extent`, 200)
  assert.equal(head.headers.get('content-length'), '12')
  const read = await scoped.request('GET', `${FS}/extent`, 422)
  assert.equal(read.headers.get('x-dat9-content-layout'), 'extent')
}

async function runIsolation(client: Client): Promise<void> {
  const endpoint = `${client.endpoint}/_run/drive9-test`
  const tenant = 'drive9-test-other-tenant'
  const scoped = new Client(endpoint, DEFAULT_TOKEN, tenant)
  await scoped.reset()
  const path = '/scoped'
  await scoped.upload(path, LARGE)
  const object = await objectUrl(scoped, path)
  assert.match(new URL(object).pathname, /^\/_run\/drive9-test\//)
  assert.ok((await scoped.request('GET', object, 200)).body === LARGE)
  await new Client(endpoint).request('GET', FS + path, 404)
  await new Client(client.endpoint, DEFAULT_TOKEN, tenant).request('GET', FS + path, 404)
  await client.request('GET', FS + path, 404)
  await scoped.request('GET', FS + LARGE_FILE, 404)
  const pending = await scoped.initiate('/reset-pending', LARGE)
  const upload = `${V2}/${pending.upload_id}`
  await scoped.reset()
  await scoped.request('GET', FS + path, 404)
  await scoped.request('GET', object, 404)
  await scoped.json('POST', `${upload}/presign-batch`, 404, { parts: [{ part_number: 1 }] })
  await client.request('GET', FS + LARGE_FILE, 302)
  await client.reset()
  await client.request('GET', FS + LARGE_FILE, 404)
  assert.deepEqual(await client.list('/'), [])
}

async function headerRunIsolation(client: Client): Promise<void> {
  const run = 'drive9-header-run'
  const scoped = new Client(client.endpoint, DEFAULT_TOKEN, TENANT, run)
  const path = '/header-scope'
  await scoped.upload(path, LARGE)
  const redirect = new URL(await objectUrl(scoped, path))
  assert.equal(redirect.searchParams.get('_run'), run)
  assert.equal(redirect.searchParams.get('_tenant'), TENANT)
  assert.equal(redirect.pathname.split('/')[1], 's3')
  assert.ok((await scoped.request('GET', redirect.href, 200)).body === LARGE)
  await client.request('GET', FS + path, 404)
  const wrongFs = new URL(redirect)
  wrongFs.pathname = redirect.pathname.replace(`/s3/${DEFAULT_FS_ID}/`, '/s3/missing/')
  await scoped.request('GET', wrongFs.href, 404)
  redirect.searchParams.delete('_run')
  await scoped.request('GET', redirect.href, 404)
}

async function main(): Promise<void> {
  const child = spawn(TSX, serveArgv('drive9', '--port', '0'), {
    cwd: PACKAGE,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const output = createInterface({ input: child.stdout })
  const closed = once(child, 'close')
  try {
    const [line] = await Promise.race([
      once(output, 'line', { signal: AbortSignal.timeout(10000) }),
      closed.then(([code]) => {
        throw new Error(`drive9 exited before announcing: ${String(code)}`)
      }),
    ])
    assert.ok(typeof line === 'string')
    assert.match(line, ANNOUNCE_RE)
    const client = new Client(line.slice(line.indexOf('=') + 1))
    await client.reset()
    await readOnly(client)
    await tokenIsolation(client)
    await inline(client)
    await normalization(client)
    await pathValidation(client)
    await traversal(client)
    await multipart(client)
    await extent(client)
    await runIsolation(client)
    await headerRunIsolation(client)
    process.stdout.write(`drive9 selftest: ${String(checks)} HTTP checks passed\n`)
  } finally {
    output.close()
    child.kill('SIGTERM')
    await closed
  }
}

await main()
