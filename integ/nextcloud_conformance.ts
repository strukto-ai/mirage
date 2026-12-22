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
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { ensureStream } from '@struktoai/mirage-core/io/stream'
import { CapacityState, FileType, PathSpec, type FileStat } from '@struktoai/mirage-core/types'
import { NextcloudVFS } from '@struktoai/mirage-node'
import {
  parseXml,
  records,
} from '../typescript/packages/node/src/core/nextcloud/search/response.ts'
import { start } from '../world/typescript/src/engine/index.ts'
import { nextcloudSim } from '../world/typescript/src/sims/nextcloud/sim.ts'

const XML = { 'Content-Type': 'application/xml' }
const ADMIN = { username: 'admin', password: 'admin123' }
const BACKDATED = new Date('2001-09-09T01:46:40Z')
const STALE = { 'If-Unmodified-Since': 'Sat, 01 Jan 2000 00:00:00 GMT' }
const PREFIX = '/remote.php/dav/'
const CONTENT = 'abcdef'
const SHA1 = createHash('sha1').update(CONTENT).digest('hex')
const CHECKSUM = `SHA1:${SHA1}`

interface Endpoint {
  label: string
  config: { url: string; username: string; password: string }
  dav: string
  scope: string
  folder: string
  upload: string
}

function endpoint(label: string, config: Endpoint['config']): Endpoint {
  const url = new URL(config.url)
  const marker = url.pathname.indexOf(PREFIX)
  const scope = url.pathname.slice(marker + PREFIX.length).replace(/\/+$/, '')
  assert(marker >= 0 && /^files\/[^/]+$/.test(scope), 'NEXTCLOUD_URL must name a DAV files root')
  const dav = url.origin + url.pathname.slice(0, marker + PREFIX.length)
  const folder = `conformance-${randomUUID()}`
  return {
    label,
    config: { ...config, url: `${dav}${scope}/` },
    dav,
    scope,
    folder,
    upload: `${dav}uploads/${scope.slice('files/'.length)}/${folder}`,
  }
}

function fileUrl(target: Endpoint, path = ''): string {
  return `${target.config.url}${target.folder}${path}`
}

interface Reply {
  headers: Headers
  body: string
}

async function send(
  target: Endpoint,
  method: string,
  url: string,
  expected: number | readonly number[],
  headers: Record<string, string> = {},
  body?: string,
): Promise<Reply> {
  const authorization =
    'Basic ' + Buffer.from(`${target.config.username}:${target.config.password}`).toString('base64')
  const sent = new Headers({ Authorization: authorization, ...headers })
  if (sent.get('Authorization') === '') sent.delete('Authorization')
  const response = await fetch(url, {
    method,
    headers: sent,
    ...(body === undefined ? {} : { body }),
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  })
  const content = await response.text()
  const statuses = typeof expected === 'number' ? [expected] : expected
  assert(
    statuses.includes(response.status),
    `${method} ${new URL(url).pathname} returned ${String(response.status)}, expected ${statuses.join(' or ')}\n${content.slice(0, 500)}`,
  )
  return { headers: response.headers, body: content }
}

async function multistatus(body: string): Promise<Record<string, unknown>[]> {
  const parsed = (await parseXml(body)) as { multistatus?: unknown }
  assert(parsed.multistatus !== undefined, 'expected DAV multistatus')
  return records(parsed.multistatus).flatMap((group) => records(group.response))
}

function properties(row: Record<string, unknown>, status = 200): Record<string, unknown> {
  return Object.assign(
    {},
    ...records(row.propstat)
      .filter((group) => String(group.status).split(' ')[1] === String(status))
      .flatMap((group) => records(group.prop)),
  )
}

async function localHrefs(target: Endpoint, body: string): Promise<string[]> {
  const root = decodeURIComponent(new URL(fileUrl(target)).pathname)
  return (await multistatus(body)).map((row) => {
    assert.equal(typeof row.href, 'string', 'DAV response must carry an href')
    const path = decodeURIComponent(new URL(String(row.href), target.dav).pathname)
    assert(path === root || path.startsWith(`${root}/`), `out-of-scope href ${path}`)
    return path.slice(root.length).replace(/\/$/, '') || '/'
  })
}

async function onlyProperties(body: string, status = 200): Promise<Record<string, unknown>> {
  const [row, extra] = await multistatus(body)
  assert(row !== undefined && extra === undefined, 'expected one DAV response')
  return properties(row, status)
}

function propfind(...names: string[]): string {
  return (
    '<d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop>' +
    names.map((name) => `<${name}/>`).join('') +
    '</d:prop></d:propfind>'
  )
}

function patchTime(time: Date): string {
  return (
    '<d:propertyupdate xmlns:d="DAV:"><d:set><d:prop>' +
    `<d:lastmodified>${String(time.getTime() / 1000)}</d:lastmodified>` +
    '</d:prop></d:set></d:propertyupdate>'
  )
}

async function authentication(target: Endpoint): Promise<void> {
  const url = target.config.url
  const invalid = `Basic ${Buffer.from(`${target.config.username}:${randomUUID()}`).toString('base64')}`
  for (const Authorization of ['', invalid]) {
    const { headers } = await send(target, 'PROPFIND', url, 401, { Depth: '0', Authorization })
    assert.match(headers.get('www-authenticate') ?? '', /\bBasic\b/i)
  }
  const { headers } = await send(target, 'OPTIONS', url, 200)
  assert((headers.get('dav') ?? '').split(/\s*,\s*/).includes('1'))
  const allowed = (headers.get('allow') ?? '').split(/\s*,\s*/)
  for (const method of ['GET', 'HEAD', 'PUT', 'PROPFIND', 'PROPPATCH', 'COPY', 'MOVE', 'DELETE']) {
    assert(allowed.includes(method), `OPTIONS Allow omitted ${method}`)
  }
}

async function fileMetadata(target: Endpoint): Promise<void> {
  const name = 'space # %23 é.txt'
  const encoded = encodeURIComponent(name)
  const file = fileUrl(target, `/${encoded}`)
  const empty = fileUrl(target, '/empty')
  const missing = fileUrl(target, '/missing')
  await send(target, 'MKCOL', empty, 201)
  await send(target, 'MKCOL', empty, 405)
  await send(target, 'MKCOL', `${missing}/child`, 409)
  const created = await send(
    target,
    'PUT',
    file,
    201,
    {
      'OC-Checksum': CHECKSUM,
      'X-OC-Mtime': String(BACKDATED.getTime() / 1000),
    },
    CONTENT,
  )
  await send(target, 'MKCOL', file, 405)
  await send(target, 'MKCOL', `${file}/child`, 409)
  await send(target, 'PUT', `${missing}/child`, 404, {}, 'bad')
  await send(target, 'PUT', `${file}/child`, 404, {}, 'bad')
  await send(target, 'PUT', empty, 409, {}, 'bad')

  const find = async (url: string, depth: string): Promise<string> =>
    (
      await send(
        target,
        'PROPFIND',
        url,
        207,
        { ...XML, Depth: depth },
        propfind(
          'd:resourcetype',
          'd:getcontentlength',
          'd:getetag',
          'd:getlastmodified',
          'oc:checksums',
        ),
      )
    ).body
  const root = fileUrl(target, '/')
  assert.deepEqual(await localHrefs(target, await find(root, '0')), ['/'])
  const emptyResult = await find(`${empty}/`, '1')
  assert.deepEqual(await localHrefs(target, emptyResult), ['/empty'])
  assert.deepEqual((await onlyProperties(emptyResult)).resourcetype, { collection: '' })
  const nested = 'nested'
  await send(target, 'PUT', `${empty}/nested`, 201, {}, nested)
  assert.deepEqual((await localHrefs(target, await find(root, '1'))).sort(), [
    '/',
    '/empty',
    `/${name}`,
  ])
  const fileResult = await find(file, '1')
  assert.deepEqual(await localHrefs(target, fileResult), [`/${name}`])
  const fileProps = await onlyProperties(fileResult)
  assert.equal(fileProps.resourcetype, '')
  assert.equal(fileProps.getcontentlength, String(CONTENT.length))
  assert.deepEqual(fileProps.checksums, { checksum: CHECKSUM })
  assert.deepEqual(await onlyProperties(await find(`${root}/${encoded}`, '0')), fileProps)
  await send(target, 'PROPFIND', missing, 404, { Depth: '0' })

  const quota = async (url: string): Promise<Record<string, unknown>> =>
    onlyProperties(
      (
        await send(
          target,
          'PROPFIND',
          url,
          207,
          { ...XML, Depth: '0' },
          propfind('d:quota-available-bytes', 'd:quota-used-bytes'),
        )
      ).body,
    )
  const rootQuota = await quota(root)
  assert.match(String(rootQuota['quota-available-bytes']), /^(?:-3|\d+)$/)
  assert.equal(rootQuota['quota-used-bytes'], String(CONTENT.length + nested.length))
  assert.equal((await quota(empty))['quota-used-bytes'], String(nested.length))

  const get = await send(target, 'GET', file, 200)
  const head = await send(target, 'HEAD', file, 200)
  const etag = get.headers.get('etag') ?? ''
  assert.match(etag, /^"[^"]+"$/)
  assert.equal(created.headers.get('etag'), etag)
  assert.equal(head.headers.get('etag'), etag)
  assert.equal(fileProps.getetag, etag)
  assert.equal(head.headers.get('content-length'), String(CONTENT.length))
  assert.equal(head.headers.get('last-modified'), fileProps.getlastmodified)
  assert.equal(Date.parse(String(fileProps.getlastmodified)), BACKDATED.getTime())
  assert.equal(head.body, '')
  assert.equal(get.body, CONTENT)
  await send(target, 'GET', file, 304, { 'If-None-Match': etag })
  for (const [range, contentRange, expected] of [
    ['bytes=2-4', 'bytes 2-4/6', 'cde'],
    ['bytes=4-', 'bytes 4-5/6', 'ef'],
    ['bytes=-2', 'bytes 4-5/6', 'ef'],
    ['bytes=4-99', 'bytes 4-5/6', 'ef'],
  ] as const) {
    const partial = await send(target, 'GET', file, 206, { Range: range })
    assert.equal(partial.headers.get('content-range'), contentRange)
    assert.equal(partial.headers.get('etag'), etag)
    assert.equal(partial.body, expected)
  }
  await send(target, 'GET', file, 416, { Range: 'bytes=99-100' })

  await send(target, 'PUT', file, 204, {}, 'changed')
  const changed = await send(target, 'GET', file, 200, { 'If-None-Match': etag })
  assert.notEqual(changed.headers.get('etag'), etag)
  assert.equal(changed.body, 'changed')
  const changedProperties = await find(file, '0')
  const clearedChecksum = (await onlyProperties(changedProperties)).checksums
  assert.equal(clearedChecksum, undefined)
  assert.equal((await onlyProperties(changedProperties, 404)).checksums, '')
}

async function copyAndMove(target: Endpoint): Promise<void> {
  const url = (path: string): string => fileUrl(target, path)
  const copy = (
    from: string,
    to: string,
    status: number,
    overwrite: 'T' | 'F' = 'F',
  ): Promise<Reply> =>
    send(target, 'COPY', url(from), status, {
      Destination: url(to),
      Depth: 'infinity',
      Overwrite: overwrite,
    })
  const move = (
    from: string,
    to: string,
    status: number,
    overwrite: 'T' | 'F' = 'F',
  ): Promise<Reply> =>
    send(target, 'MOVE', url(from), status, { Destination: url(to), Overwrite: overwrite })

  await send(target, 'MKCOL', url('/source'), 201)
  await send(target, 'MKCOL', url('/source/nested'), 201)
  await send(target, 'PUT', url('/source/nested/leaf'), 201, {}, 'original')
  await copy('/source/nested/leaf', '/file-copy', 201)
  await send(target, 'PUT', url('/file-copy'), 204, {}, 'different')
  await copy('/source/nested/leaf', '/file-copy', 412)
  assert.equal((await send(target, 'GET', url('/file-copy'), 200)).body, 'different')
  await copy('/source/nested/leaf', '/file-copy', 204, 'T')
  await move('/file-copy', '/file-move', 201)
  await send(target, 'GET', url('/file-copy'), 404)
  await send(target, 'PUT', url('/file-move'), 204, {}, 'moved')
  await move('/file-move', '/source/nested/leaf', 412)
  await move('/file-move', '/source/nested/leaf', 204, 'T')
  assert.equal((await send(target, 'GET', url('/source/nested/leaf'), 200)).body, 'moved')
  await send(target, 'GET', url('/file-move'), 404)

  await copy('/source/', '/dir-copy/', 201)
  await send(target, 'MKCOL', url('/dir-dst'), 201)
  await send(target, 'PUT', url('/dir-dst/unrelated'), 201, {}, 'remove on replacement')
  await copy('/source/', '/dir-dst/', 412)
  await copy('/source/', '/dir-dst/', 204, 'T')
  await send(target, 'GET', url('/dir-dst/unrelated'), 404)
  assert.equal((await send(target, 'GET', url('/dir-dst/nested/leaf'), 200)).body, 'moved')
  await move('/dir-copy/', '/dir-move/', 201)
  await send(target, 'PROPFIND', url('/dir-copy/'), 404, { Depth: '0' })
  await move('/dir-move/', '/dir-dst/', 412)
  await move('/dir-move/', '/dir-dst/', 204, 'T')
  await send(target, 'PROPFIND', url('/dir-move/'), 404, { Depth: '0' })
  assert.equal((await send(target, 'GET', url('/dir-dst/nested/leaf'), 200)).body, 'moved')
  assert.equal((await send(target, 'GET', url('/source/nested/leaf'), 200)).body, 'moved')
}

async function preconditions(target: Endpoint): Promise<void> {
  const root = fileUrl(target, '/')
  const parent = fileUrl(target, '/parent/')
  const child = `${parent}child/`
  const leaf = `${child}leaf`
  await send(target, 'MKCOL', parent, 201)
  await send(target, 'MKCOL', child, 201)
  await send(target, 'PUT', leaf, 201, {}, 'keep')
  await send(target, 'PROPPATCH', parent, 412, { ...XML, ...STALE }, patchTime(BACKDATED))
  const { body } = await send(target, 'PROPPATCH', parent, 207, XML, patchTime(BACKDATED))
  assert.equal((await onlyProperties(body)).lastmodified, '')
  const metadata = async (url: string): Promise<Record<string, unknown>> =>
    onlyProperties(
      (
        await send(
          target,
          'PROPFIND',
          url,
          207,
          { ...XML, Depth: '0' },
          propfind('d:getlastmodified', 'd:getetag'),
        )
      ).body,
    )
  const old = BACKDATED.toUTCString()
  assert.equal((await metadata(parent)).getlastmodified, old)
  const earlier = new Date('2001-01-01T00:00:00Z')
  const later = new Date('2002-01-01T00:00:00Z')
  for (const [url, time, ancestorTime] of [
    [leaf, earlier, BACKDATED],
    [leaf, later, later],
    [child, earlier, BACKDATED],
    [child, later, later],
  ] as const) {
    const ancestors = url === leaf ? [child, parent, root] : [parent, root]
    for (const ancestor of ancestors) {
      const patch = await send(target, 'PROPPATCH', ancestor, 207, XML, patchTime(BACKDATED))
      assert.equal((await onlyProperties(patch.body)).lastmodified, '')
    }
    const before = await Promise.all(ancestors.map(metadata))
    const patch = await send(target, 'PROPPATCH', url, 207, XML, patchTime(time))
    assert.equal((await onlyProperties(patch.body)).lastmodified, '')
    assert.equal((await metadata(url)).getlastmodified, time.toUTCString())
    const after = await Promise.all(ancestors.map(metadata))
    for (const [index, { getetag, getlastmodified }] of after.entries()) {
      assert.match(String(getetag), /^"[^"]+"$/)
      assert.notEqual(getetag, before[index]?.getetag, ancestors[index])
      assert.equal(getlastmodified, ancestorTime.toUTCString(), ancestors[index])
    }
  }
  await send(target, 'PUT', leaf, 204, {}, 'changed below parent')
  const current = String((await metadata(parent)).getlastmodified)
  assert(Date.parse(current) > later.getTime())
  await send(target, 'DELETE', parent, 412, { 'If-Unmodified-Since': old })
  await send(target, 'DELETE', leaf, 412, STALE)
  assert.equal((await send(target, 'GET', leaf, 200)).body, 'changed below parent')
  await send(target, 'DELETE', parent, 204, { 'If-Unmodified-Since': current })
  await send(target, 'GET', leaf, 404)
}

async function chunkUpload(target: Endpoint): Promise<void> {
  for (const [suffix, assemble] of [
    ['assembled', true],
    ['aborted', false],
  ] as const) {
    const destination = fileUrl(target, `/${suffix}`)
    const headers = { Destination: destination, 'OC-Total-Length': '6' }
    await send(target, 'MKCOL', target.upload, 201, { Destination: destination })
    if (assemble) await send(target, 'PUT', `${target.upload}/00002`, 201, headers, 'def')
    await send(target, 'PUT', `${target.upload}/00001`, 201, headers, 'abc')
    if (assemble) {
      const collection = fileUrl(target, '/chunk-collection')
      const file = fileUrl(target, '/chunk-file')
      await send(target, 'MKCOL', collection, 201)
      await send(target, 'PUT', file, 201, {}, 'keep')
      const assembly = `${target.upload}/.file`
      for (const [status, badDestination] of [
        [400, collection],
        [409, fileUrl(target, '/missing/child')],
        [415, `${file}/child`],
      ] as const) {
        await send(target, 'MOVE', assembly, status, { ...headers, Destination: badDestination })
      }
      await send(target, 'MOVE', assembly, 201, headers)
      assert.equal((await send(target, 'GET', destination, 200)).body, CONTENT)
    } else {
      await send(target, 'DELETE', target.upload, 204)
      await send(target, 'GET', destination, 404)
    }
    await send(target, 'PROPFIND', target.upload, 404, { Depth: '0' })
  }
}

function searchBody(scope: string, offset: number): string {
  const href = scope.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  return `<d:searchrequest xmlns:d="DAV:" xmlns:sd="https://github.com/icewind1991/SearchDAV/ns">
  <d:basicsearch>
    <d:select><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:select>
    <d:from><d:scope><d:href>${href}</d:href><d:depth>infinity</d:depth></d:scope></d:from>
    <d:where><d:or><d:is-collection/><d:not><d:is-collection/></d:not></d:or></d:where>
    <d:orderby><d:order><d:prop><d:displayname/></d:prop><d:ascending/></d:order></d:orderby>
    <d:limit><d:nresults>2</d:nresults><sd:firstresult>${String(offset)}</sd:firstresult></d:limit>
  </d:basicsearch>
</d:searchrequest>`
}

async function search(target: Endpoint): Promise<void> {
  const root = '/search'
  await send(target, 'MKCOL', fileUrl(target, root), 201)
  await send(target, 'MKCOL', fileUrl(target, `${root}/b-sub`), 201)
  await send(target, 'PUT', fileUrl(target, `${root}/a-top`), 201, {}, 'a')
  await send(target, 'PUT', fileUrl(target, `${root}/b-sub/c-nested`), 201, {}, 'c')
  const scope = `/${decodeURIComponent(target.scope)}/${target.folder}${root}`
  const request = (suffix: string, offset: number, status: number): Promise<Reply> =>
    send(target, 'SEARCH', target.dav, status, XML, searchBody(scope + suffix, offset))
  assert.deepEqual(await localHrefs(target, (await request('', 0, 207)).body), [
    '/search/a-top',
    '/search/b-sub',
  ])
  assert.deepEqual(await localHrefs(target, (await request('', 2, 207)).body), [
    '/search/b-sub/c-nested',
  ])
  assert.deepEqual(await localHrefs(target, (await request('', 4, 207)).body), [])
  await request('/missing', 0, 404)
  await request('/a-top', 0, 500)
}

function statFields({ name, size, type }: FileStat): Pick<FileStat, 'name' | 'size' | 'type'> {
  return { name, size, type }
}

async function vfsOperations(target: Endpoint): Promise<void> {
  const vfs = new NextcloudVFS(target.config)
  const root = `/${target.folder}/vfs`
  const path = (local = ''): PathSpec => PathSpec.fromStrPath(root + local)
  const read = async (file: string, offset = 0, size: number | null = null): Promise<string> => {
    const chunks: Uint8Array[] = []
    for await (const chunk of ensureStream(await vfs.read(path(file), undefined, offset, size))) {
      chunks.push(chunk)
    }
    return Buffer.concat(chunks).toString()
  }
  const leaf = { name: 'leaf.txt', type: FileType.FILE, size: CONTENT.length }
  try {
    await vfs.mkdir(path('/source/sub'), true)
    await vfs.write(path('/source/sub/leaf.txt'), Buffer.from(CONTENT))
    assert.deepEqual(statFields(await vfs.stat(path('/source/sub/leaf.txt'))), leaf)
    assert.deepEqual((await vfs.readdir(path('/source/sub'))).map(statFields), [leaf])
    assert.equal(await read('/source/sub/leaf.txt'), CONTENT)
    assert.equal(await read('/source/sub/leaf.txt', 2, 3), 'cde')
    await vfs.copy(path('/source/sub/leaf.txt'), path('/copy.txt'))
    await vfs.rename(path('/copy.txt'), path('/renamed.txt'))
    await assert.rejects(vfs.stat(path('/copy.txt')), { code: 'ENOENT' })
    assert.equal(await read('/renamed.txt'), CONTENT)
    await vfs.dirCopy(path('/source'), path('/tree'))
    await assert.rejects(vfs.dirCopy(path('/source'), path('/tree')), { code: 'EEXIST' })
    const tree = await vfs.readTree(path('/tree'))
    assert(tree !== null)
    assert.deepEqual([...tree.keys()].sort(), ['sub', 'sub/leaf.txt'])
    const nested = tree.get('sub/leaf.txt')
    assert(nested !== undefined)
    assert.deepEqual(statFields(nested), leaf)
    assert.equal(tree.get('sub')?.type, FileType.DIRECTORY)
    assert.equal(await vfs.readTree(path('/tree/sub/leaf.txt')), null)
    assert.equal(await vfs.readTree(path('/missing')), null)
    const mtime = BACKDATED.toISOString()
    assert.deepEqual(await vfs.setattr(path('/renamed.txt'), { mtime, mode: 0o640 }), {
      mode: 0o640,
    })
    assert.equal(
      Date.parse((await vfs.stat(path('/renamed.txt'))).modified ?? ''),
      BACKDATED.getTime(),
    )
    await send(
      target,
      'PUT',
      fileUrl(target, '/vfs/checksum.txt'),
      201,
      { 'OC-Checksum': CHECKSUM },
      CONTENT,
    )
    assert.equal(await vfs.checksum(path('/checksum.txt'), 'sha1'), SHA1)
    assert.equal(await vfs.checksum(path('/checksum.txt'), 'sha256'), null)
    const capacity = await vfs.capacity()
    if (capacity.state === CapacityState.QUOTA) {
      assert(capacity.used != null && capacity.available != null)
      assert.equal(capacity.total, capacity.used + capacity.available)
    } else {
      assert.equal(capacity.state, CapacityState.ELASTIC)
    }
    await vfs.unlink(path('/renamed.txt'))
    await assert.rejects(vfs.stat(path('/renamed.txt')), { code: 'ENOENT' })
    await assert.rejects(vfs.rmdir(path('/source')), { code: 'ENOTEMPTY' })
    await vfs.unlink(path('/source/sub/leaf.txt'))
    await vfs.rmdir(path('/source/sub'))
    await assert.rejects(vfs.stat(path('/source/sub')), { code: 'ENOENT' })
    await vfs.rmR(path('/tree'))
    await assert.rejects(vfs.stat(path('/tree')), { code: 'ENOENT' })
  } finally {
    await vfs.close()
  }
}

async function runSuite(target: Endpoint): Promise<void> {
  const failures: Error[] = []
  const cases = [
    authentication,
    fileMetadata,
    copyAndMove,
    preconditions,
    chunkUpload,
    search,
    vfsOperations,
  ]
  await send(target, 'MKCOL', fileUrl(target), 201)
  try {
    for (const test of cases) {
      try {
        await test(target)
      } catch (cause) {
        failures.push(new Error(`${target.label} ${test.name}`, { cause }))
      }
    }
  } finally {
    for (const url of [target.upload, fileUrl(target)]) {
      try {
        await send(target, 'DELETE', url, [204, 404])
      } catch (cause) {
        failures.push(new Error(`${target.label} cleanup`, { cause }))
      }
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, `${target.label} conformance`)
  console.log(`${target.label} passed ${String(cases.length)} conformance groups`)
}

async function main(): Promise<void> {
  const url = process.env.NEXTCLOUD_URL
  assert(url, 'NEXTCLOUD_URL is required')
  const real = endpoint('Nextcloud 30', {
    url,
    username: process.env.NEXTCLOUD_USERNAME ?? ADMIN.username,
    password: process.env.NEXTCLOUD_PASSWORD ?? ADMIN.password,
  })
  const sim = await start(nextcloudSim, {
    port: 0,
    fixture: 'v1',
    fixtureRoot: fileURLToPath(new URL('./fixtures', import.meta.url)),
  })
  try {
    // The in-process server always uses its seeded account. The environment
    // overrides apply to the live server.
    const fake = endpoint('Simulator', { ...ADMIN, url: `${sim.endpoint}${PREFIX}files/admin/` })
    const results = await Promise.allSettled([runSuite(real), runSuite(fake)])
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    )
    if (failures.length > 0) throw new AggregateError(failures, 'Nextcloud conformance failed')
  } finally {
    await sim.close()
  }
}

await main().catch((error: unknown) => {
  console.error(inspect(error, { depth: null }))
  process.exitCode = 1
})
