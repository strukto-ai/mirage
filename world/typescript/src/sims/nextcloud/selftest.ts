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

const TENANT = 'selftest-nextcloud'
const AUTH = `Basic ${Buffer.from('admin:admin123').toString('base64')}`
const DAV = '/remote.php/dav/'
const FILES = `${DAV}files/admin`
const UPLOADS = `${DAV}uploads/admin`
const EPOCH = '2026-03-01T00:00:00Z'
const FENCE_MS = 2000
const XML = { 'Content-Type': 'application/xml' }
const JSON_HEADERS = { 'Content-Type': 'application/json' }
const QUOTA_PROPS = '<d:prop><d:quota-used-bytes/><d:quota-available-bytes/></d:prop>'

let checks = 0

class Client {
  constructor(readonly endpoint: string) {}

  async request(
    method: string,
    path: string,
    expected: number,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<{ headers: Headers; body: string }> {
    const response = await fetch(this.endpoint + path, {
      method,
      headers: { 'x-simworld-tenant': TENANT, Authorization: AUTH, ...headers },
      body: body ?? null,
      signal: AbortSignal.timeout(5000),
    })
    const message = await response.text()
    const label = `${method} ${path} returns ${String(expected)}`
    assert.equal(response.status, expected, `${label}: ${message}`)
    process.stdout.write(`  ok ${String(++checks).padStart(2, '0')} ${label}\n`)
    return { headers: response.headers, body: message }
  }

  async reset(): Promise<void> {
    await this.request(
      'POST',
      '/reset',
      200,
      JSON_HEADERS,
      JSON.stringify({ tenants: [TENANT], fixture: 'v1', epoch: EPOCH }),
    )
  }

  destination(path: string): Record<string, string> {
    return { Destination: this.endpoint + path }
  }

  async propfind(path: string, depth = '0', properties = '<d:allprop/>'): Promise<string> {
    const response = await this.request(
      'PROPFIND',
      path,
      207,
      { ...XML, Depth: depth },
      `<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">${properties}</d:propfind>`,
    )
    assert.match(response.headers.get('Content-Type') ?? '', /xml/i)
    assert.match(response.body, /xmlns(?::[\w-]+)?="DAV:"/)
    assert.match(response.body, /HTTP\/1\.1 200 OK/)
    return response.body
  }
}

function tagValues(xml: string, tag: string): string[] {
  const name = `(?:[\\w-]+:)?${tag}`
  return [...xml.matchAll(new RegExp(`<${name}>([^<]*)</${name}>`, 'g'))].map((match) => match[1]!)
}

function searchBody(scope: string, count: number, offset: number): string {
  const href = decodeURIComponent(scope.slice(DAV.length - 1)).replaceAll('&', '&amp;')
  return `<d:searchrequest xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"
    xmlns:sd="https://github.com/icewind1991/SearchDAV/ns"><d:basicsearch>
    <d:select><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><oc:size/></d:prop></d:select>
    <d:from><d:scope><d:href>${href}</d:href><d:depth>infinity</d:depth></d:scope></d:from>
    <d:where><d:or><d:is-collection/><d:not><d:is-collection/></d:not></d:or></d:where>
    <d:orderby>
      <d:order><d:prop><d:displayname/></d:prop><d:ascending/></d:order>
      <d:order><d:prop><d:getlastmodified/></d:prop><d:ascending/></d:order>
      <d:order><d:prop><oc:size/></d:prop><d:ascending/></d:order>
    </d:orderby>
    <d:limit><d:nresults>${String(count)}</d:nresults><sd:firstresult>${String(offset)}</sd:firstresult></d:limit>
    </d:basicsearch></d:searchrequest>`
}

async function readOnly(client: Client): Promise<void> {
  const scoped = new Client(`${client.endpoint}/_run/nextcloud-read-only`)
  await scoped.request(
    'PUT',
    '/_world/rows',
    200,
    JSON_HEADERS,
    JSON.stringify({ NextcloudUser: [], NextcloudNode: [] }),
  )
  await scoped.request('OPTIONS', DAV, 200)
  await scoped.request('PROPFIND', FILES, 401, { Authorization: '' })
  const root = await scoped.propfind(FILES)
  assert.deepEqual(tagValues(root, 'href'), [`${new URL(scoped.endpoint).pathname}${FILES}/`])
  const get = await scoped.request('GET', FILES, 200)
  const head = await scoped.request('HEAD', FILES, 200)
  assert.ok(get.headers.get('ETag'))
  assert.equal(head.headers.get('ETag'), get.headers.get('ETag'))
  const search = await scoped.request('SEARCH', DAV, 207, XML, searchBody(FILES, 2, 0))
  assert.deepEqual(tagValues(search.body, 'href'), [])
  await scoped.request('PROPFIND', `${UPLOADS}/missing`, 404, { Depth: '0' })
  for (const table of ['NextcloudUser', 'NextcloudNode']) {
    const { body } = await scoped.request('GET', `/_world/rows/${table}`, 200)
    assert.deepEqual(JSON.parse(body), { rows: [] })
  }
  await scoped.request('PUT', `${FILES}/first`, 201, {}, 'first write')
  assert.equal((await scoped.request('GET', `${FILES}/first`, 200)).body, 'first write')
  for (const [table, query] of [
    ['NextcloudUser', 'username=admin'],
    ['NextcloudNode', 'path=%2F'],
  ]) {
    const { body } = await scoped.request('GET', `/_world/rows/${table}?${query}`, 200)
    assert.equal((JSON.parse(body) as { rows: unknown[] }).rows.length, 1)
  }
}

async function files(client: Client): Promise<void> {
  const directory = `${FILES}/docs`
  const file = `${directory}/note.txt`
  const copy = `${directory}/copy.txt`
  const move = `${directory}/moved.txt`
  const contents = 'café\n'
  const checksum = 'SHA1:6faf166142e6fa460e85841f3986681f91bd0ac2'
  const status = await client.request('GET', '/status.php', 200)
  assert.match(status.headers.get('Content-Type') ?? '', /application\/json/)
  assert.equal((JSON.parse(status.body) as { installed: boolean }).installed, true)
  const options = await client.request('OPTIONS', DAV, 200)
  assert.match(options.headers.get('DAV') ?? '', /\b1\b/)
  assert.match(options.headers.get('Allow') ?? '', /\bSEARCH\b/)
  assert.equal(options.headers.get('MS-Author-Via'), 'DAV')

  const refused = await client.request('PROPFIND', FILES, 401, { Authorization: '' })
  assert.match(refused.headers.get('WWW-Authenticate') ?? '', /^Basic\b/i)
  await client.request('PROPFIND', FILES, 401, { Authorization: 'Basic invalid' })

  await client.request('MKCOL', directory, 201)
  await client.request('MKCOL', directory, 405)
  await client.request('MKCOL', `${directory}/absent/child`, 409)
  await client.request('PROPFIND', directory, 403, { Depth: 'infinity' })
  await client.request('PUT', `${directory}/absent/child`, 404, {}, contents)
  await client.request('PUT', directory, 409, {}, contents)
  await client.request('PUT', file, 412, { 'If-Match': '*' }, contents)
  const written = await client.request(
    'PUT',
    file,
    201,
    { 'Content-Type': 'text/plain', 'OC-Checksum': checksum, 'X-OC-Mtime': '1000000000' },
    contents,
  )
  const head = await client.request('HEAD', file, 200)
  const etag = head.headers.get('ETag')
  assert.ok(etag !== null && etag.startsWith('"') && etag.endsWith('"'))
  assert.equal(written.headers.get('OC-ETag'), etag)
  assert.equal(head.headers.get('Content-Length'), String(Buffer.byteLength(contents)))
  assert.match(head.headers.get('Content-Type') ?? '', /^text\/plain\b/)
  assert.equal(head.headers.get('Last-Modified'), new Date(1000000000000).toUTCString())
  assert.equal(head.body, '')
  await client.request('MKCOL', file, 405)
  await client.request('MKCOL', `${file}/child`, 409)
  await client.request('PUT', `${file}/child`, 404, {}, contents)

  const get = await client.request('GET', `${directory}//note.txt`, 200)
  assert.equal(get.body, contents)
  assert.equal(get.headers.get('ETag'), etag)
  await client.request('GET', file, 304, { 'If-None-Match': etag })
  const range = await client.request('GET', file, 206, { Range: 'bytes=0-2' })
  assert.equal(range.headers.get('Content-Range'), 'bytes 0-2/6')
  assert.equal(range.body, 'caf')
  await client.request('GET', file, 416, { Range: 'bytes=20-' })
  await client.request('PUT', file, 412, { 'If-Match': '"stale"' }, 'stale')
  assert.equal((await client.request('GET', file, 200)).body, contents)

  const props =
    '<d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getetag/><oc:checksums/><oc:size/></d:prop>'
  const metadata = await client.propfind(file, '0', props)
  assert.match(metadata, /xmlns(?::[\w-]+)?="http:\/\/owncloud\.org\/ns"/)
  assert.deepEqual(tagValues(metadata, 'href'), [file])
  assert.deepEqual(tagValues(metadata, 'getcontentlength'), [String(Buffer.byteLength(contents))])
  assert.deepEqual(tagValues(metadata, 'size'), [String(Buffer.byteLength(contents))])
  assert.deepEqual(tagValues(metadata, 'checksum'), [checksum])
  assert.deepEqual(
    tagValues(metadata, 'getetag').map((value) => value.replaceAll('&quot;', '"')),
    [etag],
  )
  assert.deepEqual(tagValues(metadata, 'getlastmodified'), [head.headers.get('Last-Modified')])
  const explicit = await client.request(
    'PROPFIND',
    directory,
    207,
    { ...XML, Depth: '0' },
    '<propfind xmlns="DAV:" xmlns:x="urn:test"><prop><displayname/><getcontentlength/><x:displayname/></prop></propfind>',
  )
  assert.match(explicit.body, /<d:displayname>docs<\/d:displayname>/)
  assert.match(explicit.body, /<d:getcontentlength\/><displayname xmlns="urn:test"\/>/)
  assert.match(explicit.body, /HTTP\/1\.1 404 Not Found/)

  await client.request('PUT', file, 204, { 'If-Match': etag }, 'replacement')
  const replacement = await client.request('GET', file, 200)
  assert.equal(replacement.body, 'replacement')
  assert.notEqual(replacement.headers.get('ETag'), etag)
  const overwritten = await client.propfind(file, '0', props)
  assert.deepEqual(tagValues(overwritten, 'checksum'), [])
  assert.match(
    overwritten,
    /<d:propstat><d:prop><oc:checksums\/><\/d:prop><d:status>HTTP\/1\.1 404 Not Found<\/d:status><\/d:propstat>/,
  )
  const found = /<d:propstat>(.*?)<d:status>HTTP\/1\.1 200 OK<\/d:status>/.exec(overwritten)?.[1]
  assert.ok(found)
  assert.doesNotMatch(found, /<oc:checksums\b/)
  const quota = await client.propfind(FILES, '0', QUOTA_PROPS)
  const used = Buffer.byteLength('replacement')
  assert.deepEqual(tagValues(quota, 'quota-used-bytes'), [String(used)])
  assert.deepEqual(tagValues(quota, 'quota-available-bytes'), ['-3'])
  await client.request(
    'PATCH',
    '/_world/rows/NextcloudUser?username=admin',
    200,
    JSON_HEADERS,
    JSON.stringify({ quotaBytes: 100 }),
  )
  const limited = await client.propfind(FILES, '0', QUOTA_PROPS)
  assert.deepEqual(tagValues(limited, 'quota-available-bytes'), [String(100 - used)])

  await client.request('COPY', file, 201, client.destination(copy))
  await client.request('COPY', file, 412, { ...client.destination(copy), Overwrite: 'F' })
  await client.request('COPY', file, 204, { ...client.destination(copy), Overwrite: 'T' })
  await client.request('MOVE', copy, 201, client.destination(move))
  const legacy = await client.request('GET', '/remote.php/webdav/docs/moved.txt', 200)
  assert.equal(legacy.body, 'replacement')
  await client.request('HEAD', copy, 404)
  await client.request('MOVE', file, 412, { ...client.destination(move), Overwrite: 'F' })
  await client.request('MOVE', file, 204, { ...client.destination(move), Overwrite: 'T' })
  await client.request('COPY', file, 404, client.destination(copy))
  await client.request('MOVE', file, 404, client.destination(move))
  await client.request('GET', file, 404)
  await client.request('PROPFIND', file, 404)
  await client.request('DELETE', move, 204)
  await client.request('DELETE', move, 404)
  await client.request('DELETE', FILES, 403)
}

async function traversal(client: Client): Promise<void> {
  const base = `${FILES}/trees`
  const subtree = `${base}/b%25_`
  const neighbor = `${base}/bXX`
  const escaped = `${subtree}/caf%C3%A9%20%26%20a%23.txt`
  const copied = `${base}/copy`
  const moved = `${base}/move`
  for (const dir of [base, subtree, neighbor]) await client.request('MKCOL', dir, 201)
  await client.request('PUT', `${base}/a.txt`, 201, {}, 'top')
  await client.request('PUT', escaped, 201, {}, 'escaped')
  await client.request('PUT', `${neighbor}/safe.txt`, 201, {}, 'retain')

  const listing = await client.propfind(base, '1')
  assert.deepEqual(
    tagValues(listing, 'href').sort(),
    [`${base}/`, `${base}/a.txt`, `${subtree}/`, `${neighbor}/`].sort(),
  )
  const legacy = await client.propfind('/remote.php/webdav/trees', '1')
  assert.ok(tagValues(legacy, 'href').includes('/remote.php/webdav/trees/a.txt'))

  const pages = [
    [`${base}/a.txt`, `${subtree}/`],
    [`${neighbor}/`, escaped],
    [`${neighbor}/safe.txt`],
    [],
  ]
  for (const [page, hrefs] of pages.entries()) {
    const result = await client.request('SEARCH', DAV, 207, XML, searchBody(base, 2, page * 2))
    assert.deepEqual(tagValues(result.body, 'href'), hrefs)
  }
  await client.request('SEARCH', DAV, 404, XML, searchBody(`${base}/missing`, 2, 0))
  const refused = await client.request('SEARCH', DAV, 500, XML, searchBody(escaped, 2, 0))
  assert.match(refused.body, /Search is only supported on directories/)

  await client.request('COPY', subtree, 201, client.destination(copied))
  await client.request('MOVE', subtree, 201, client.destination(moved))
  const suffix = escaped.slice(subtree.length)
  assert.equal((await client.request('GET', copied + suffix, 200)).body, 'escaped')
  assert.deepEqual(tagValues(await client.propfind(copied, '1'), 'href'), [
    `${copied}/`,
    copied + suffix,
  ])
  assert.equal((await client.request('GET', moved + suffix, 200)).body, 'escaped')
  await client.request('GET', escaped, 404)
  await client.request('DELETE', moved, 204)
  await client.request('GET', moved + suffix, 404)
  assert.equal((await client.request('GET', `${neighbor}/safe.txt`, 200)).body, 'retain')
}

async function chunks(client: Client): Promise<void> {
  const folder = `${UPLOADS}/parts`
  const file = `${FILES}/assembled.txt`
  const destination = client.destination(file)
  const headers = { ...destination, 'OC-Total-Length': '8' }
  await client.request('MKCOL', folder, 201, destination)
  await client.request('MKCOL', folder, 405, destination)
  await client.request('PUT', `${folder}/00002`, 201, headers, 'old')
  await client.request('PUT', `${folder}/00002`, 204, headers, 'fin')
  await client.request('PUT', `${folder}/00001`, 201, headers, 'café')
  assert.deepEqual(tagValues(await client.propfind(folder, '1'), 'href').sort(), [
    `${folder}/`,
    `${folder}/00001`,
    `${folder}/00002`,
  ])
  await client.request('MOVE', `${folder}/.file`, 400, { ...headers, 'OC-Total-Length': '9' })
  await client.request('GET', file, 404)
  await client.request('MOVE', `${folder}/.file`, 201, headers)
  assert.equal((await client.request('GET', file, 200)).body, 'caféfin')
  await client.request('PUT', `${folder}/00003`, 404, headers, 'late')

  const abort = `${UPLOADS}/abort`
  const canceled = client.destination(`${FILES}/canceled.txt`)
  await client.request('MKCOL', abort, 201, canceled)
  await client.request('PUT', `${abort}/00001`, 201, canceled, 'discard')
  await client.request('DELETE', abort, 204)
  await client.request('MOVE', `${abort}/.file`, 404, canceled)
  await client.request('GET', `${FILES}/canceled.txt`, 404)
}

async function fence(client: Client): Promise<void> {
  const base = `${FILES}/fence`
  const nested = `${base}/nested`
  const file = `${nested}/new.txt`
  const properties = '<d:prop><d:getlastmodified/><d:getetag/></d:prop>'
  await client.request('MKCOL', base, 201)
  await client.request('MKCOL', nested, 201)
  const initial = await client.propfind(base, '0', properties)
  const modified = tagValues(initial, 'getlastmodified')[0] ?? ''
  const etag = tagValues(initial, 'getetag')[0] ?? ''
  assert.ok(Number.isFinite(Date.parse(modified)))
  assert.ok(etag)
  const now = new Date(Date.parse(modified) + FENCE_MS).toISOString()
  const clock = await client.request(
    'POST',
    '/_world/clock',
    200,
    JSON_HEADERS,
    JSON.stringify({ now }),
  )
  assert.ok(Date.parse((JSON.parse(clock.body) as { now: string }).now) >= Date.parse(now))

  await client.request('PUT', file, 201, {}, 'retained by the fence')
  const current = await client.propfind(base, '0', properties)
  const latest = tagValues(current, 'getlastmodified')[0] ?? ''
  assert.ok(Date.parse(latest) - Date.parse(modified) >= FENCE_MS)
  assert.notEqual(tagValues(current, 'getetag')[0], etag)
  const dated = await client.request('GET', file, 200)
  assert.ok(Date.parse(dated.headers.get('Date') ?? '') >= Date.parse(latest))
  await client.request('DELETE', base, 412, { 'If-Unmodified-Since': modified })

  const patch = `<d:propertyupdate xmlns:d="DAV:"><d:set><d:prop><d:lastmodified>${String(
    Date.parse(modified) / 1000,
  )}</d:lastmodified></d:prop></d:set></d:propertyupdate>`
  await client.request('PROPPATCH', base, 412, { ...XML, 'If-Unmodified-Since': modified }, patch)
  const changed = await client.request(
    'PROPPATCH',
    base,
    207,
    { ...XML, 'If-Unmodified-Since': latest },
    patch,
  )
  assert.match(changed.body, /HTTP\/1\.1 200 OK/)
  assert.deepEqual(tagValues(await client.propfind(base, '0', properties), 'getlastmodified'), [
    modified,
  ])
  assert.equal((await client.request('GET', file, 200)).body, 'retained by the fence')
  await client.request('DELETE', base, 204, { 'If-Unmodified-Since': modified })
  await client.request('GET', file, 404)
}

async function runIsolation(client: Client): Promise<void> {
  const scoped = new Client(`${client.endpoint}/_run/nextcloud-test`)
  const file = `${FILES}/scoped.txt`
  const moved = `${FILES}/scoped-moved.txt`
  await scoped.reset()
  await scoped.request('PUT', file, 201, {}, 'only in this run')
  assert.equal((await scoped.request('GET', file, 200)).body, 'only in this run')
  assert.deepEqual(tagValues(await scoped.propfind(file), 'href'), [`/_run/nextcloud-test${file}`])
  await scoped.request('MOVE', file, 201, scoped.destination(moved))
  assert.equal((await scoped.request('GET', moved, 200)).body, 'only in this run')
  await client.request('GET', moved, 404)
  await scoped.request('GET', `${FILES}/assembled.txt`, 404)
  await scoped.reset()
  await scoped.request('GET', moved, 404)
  await client.request('GET', `${FILES}/assembled.txt`, 200)
  await client.reset()
  await client.request('GET', `${FILES}/assembled.txt`, 404)
  await client.propfind(FILES)
}

async function main(): Promise<void> {
  const child = spawn(TSX, serveArgv('nextcloud', '--port', '0'), {
    cwd: PACKAGE,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const output = createInterface({ input: child.stdout })
  const closed = once(child, 'close')
  try {
    const [line] = await Promise.race([
      once(output, 'line', { signal: AbortSignal.timeout(10000) }),
      closed.then(([code]) => {
        throw new Error(`nextcloud exited before announcing: ${String(code)}`)
      }),
    ])
    assert.ok(typeof line === 'string')
    assert.match(line, ANNOUNCE_RE)
    const client = new Client(line.slice(line.indexOf('=') + 1))
    await client.reset()
    await readOnly(client)
    await files(client)
    await traversal(client)
    await chunks(client)
    await fence(client)
    await runIsolation(client)
    process.stdout.write(`nextcloud selftest: ${String(checks)} HTTP checks passed\n`)
  } finally {
    output.close()
    child.kill('SIGTERM')
    await closed
  }
}

await main()
