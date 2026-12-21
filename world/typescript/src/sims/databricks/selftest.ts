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
import { start } from '../../engine/index.ts'
import { databricksSim } from './sim.ts'

const AUTH = { Authorization: 'Bearer selftest-databricks' }
const ROOT = '/Volumes/main/default/test'

interface DirEntry {
  path: string
  name: string
  is_directory: boolean
  file_size?: number
  last_modified?: number
}

interface DirListing {
  contents: DirEntry[]
  next_page_token: string
}

let checks = 0

function check(name: string, fn: () => void): void {
  fn()
  checks += 1
  process.stdout.write(`  ok   ${String(checks).padStart(2, '0')} ${name}\n`)
}

async function putFile(endpoint: string, path: string, content: string): Promise<void> {
  const res = await fetch(`${endpoint}/api/2.0/fs/files${path}`, {
    method: 'PUT',
    headers: AUTH,
    body: content,
  })
  assert.equal(res.status, 200, `PUT ${path} failed: ${String(res.status)}`)
}

async function putDir(endpoint: string, path: string): Promise<void> {
  const res = await fetch(`${endpoint}/api/2.0/fs/directories${path}`, {
    method: 'PUT',
    headers: AUTH,
  })
  assert.equal(res.status, 200, `PUT dir ${path} failed: ${String(res.status)}`)
}

async function listDir(endpoint: string, path: string, query = ''): Promise<Response> {
  const suffix = query === '' ? '' : `?${query}`
  return fetch(`${endpoint}/api/2.0/fs/directories${path}${suffix}`, { headers: AUTH })
}

async function getFile(
  endpoint: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${endpoint}/api/2.0/fs/files${path}`, {
    headers: { ...AUTH, ...headers },
  })
}

export async function selftest(fixtureRoot: string): Promise<void> {
  const started = await start(databricksSim, { port: 0, fixtureRoot, fixture: 'v1' })
  try {
    const base = started.endpoint

    // Seed 5 entries in one directory (3 files + 2 dirs) and 1 sibling dir.
    await putFile(base, `${ROOT}/a.txt`, 'alpha')
    await putDir(base, `${ROOT}/sub1`)
    await putFile(base, `${ROOT}/b.txt`, 'bravo')
    await putDir(base, `${ROOT}/sub2`)
    await putFile(base, `${ROOT}/c.txt`, 'charlie')
    await putFile(base, `${ROOT}/other/x.txt`, '0123456789')

    // 1. Pagination with page_size=2 walks 3 pages (files before dirs, insertion order).
    const seen: string[] = []
    const sizes: number[] = []
    let token = ''
    let firstToken = ''
    for (let pageNum = 0; pageNum < 5; pageNum += 1) {
      const qs =
        token === '' ? 'page_size=2' : `page_size=2&page_token=${encodeURIComponent(token)}`
      const res = await listDir(base, ROOT, qs)
      assert.equal(res.status, 200)
      const body = (await res.json()) as DirListing
      sizes.push(body.contents.length)
      seen.push(...body.contents.map((e) => e.name))
      if (pageNum === 0) firstToken = body.next_page_token
      token = body.next_page_token
      if (token === '') break
    }
    check('listDir paginates 6 items into [2, 2, 2] with files before directories', () => {
      assert.deepEqual(sizes, [2, 2, 2])
      assert.deepEqual(seen, ['a.txt', 'b.txt', 'c.txt', 'sub1', 'sub2', 'other'])
      assert.ok(firstToken !== '')
    })

    // Narrower page_size=1 returns 1 item and a non-empty continuation token.
    const oneRes = await listDir(base, ROOT, 'page_size=1')
    const oneBody = (await oneRes.json()) as DirListing
    check('listDir page_size=1 returns single entry with next_page_token', () => {
      assert.equal(oneRes.status, 200)
      assert.deepEqual(
        oneBody.contents.map((e) => e.name),
        ['a.txt'],
      )
      assert.ok(oneBody.next_page_token !== '')
    })

    // Deleting an already-seen item between pages does not skip or repeat remaining items.
    const delRes = await fetch(`${base}/api/2.0/fs/files${ROOT}/a.txt`, {
      method: 'DELETE',
      headers: AUTH,
    })
    assert.equal(delRes.status, 200)
    const afterDelRes = await listDir(
      base,
      ROOT,
      `page_size=2&page_token=${encodeURIComponent(oneBody.next_page_token)}`,
    )
    const afterDelBody = (await afterDelRes.json()) as DirListing
    check('keyset cursor stays stable when an earlier entry is deleted', () => {
      assert.equal(afterDelRes.status, 200)
      assert.deepEqual(
        afterDelBody.contents.map((e) => e.name),
        ['b.txt', 'c.txt'],
      )
    })

    // Unrecognized legacy token (e.g. injected "next" from unit tests) serves page 1.
    const legacyRes = await listDir(base, ROOT, 'page_size=2&page_token=next')
    const legacyBody = (await legacyRes.json()) as DirListing
    check('unrecognized page_token falls back to page 1', () => {
      assert.equal(legacyRes.status, 200)
      assert.deepEqual(
        legacyBody.contents.map((e) => e.name),
        ['b.txt', 'c.txt'],
      )
    })

    // Cross-directory valid cursor is rejected with 400 INVALID_PARAMETER_VALUE.
    const wrongDirRes = await listDir(
      base,
      `${ROOT}/other`,
      `page_token=${encodeURIComponent(firstToken)}`,
    )
    const wrongDirBody = (await wrongDirRes.json()) as { error_code: string }
    check('cross-directory page_token returns 400 INVALID_PARAMETER_VALUE', () => {
      assert.equal(wrongDirRes.status, 400)
      assert.equal(wrongDirBody.error_code, 'INVALID_PARAMETER_VALUE')
    })

    // page_size=0 and large valid int64 page_size clamp to the maximum.
    for (const valid of ['0', '9007199254740992']) {
      const okRes = await listDir(base, ROOT, `page_size=${valid}`)
      const okBody = (await okRes.json()) as DirListing
      check(`valid page_size=${valid} clamps to max and returns remaining entries`, () => {
        assert.equal(okRes.status, 200)
        assert.deepEqual(
          okBody.contents.map((e) => e.name),
          ['b.txt', 'c.txt', 'sub1', 'sub2', 'other'],
        )
        assert.equal(okBody.next_page_token, '')
      })
    }

    // Invalid page_size values return 400 INVALID_PARAMETER_VALUE.
    for (const bad of ['-1', 'abc', '1.5', '9223372036854775808']) {
      const badRes = await listDir(base, ROOT, `page_size=${bad}`)
      const badBody = (await badRes.json()) as { error_code: string }
      check(`invalid page_size=${bad} returns 400`, () => {
        assert.equal(badRes.status, 400)
        assert.equal(badBody.error_code, 'INVALID_PARAMETER_VALUE')
      })
    }

    // 2. Range handling on /api/2.0/fs/files/*tail.
    const filePath = `${ROOT}/other/x.txt`

    const bounded = await getFile(base, filePath, { Range: 'bytes=1-3' })
    const boundedText = await bounded.text()
    check('bounded range bytes=1-3 returns 206 with Content-Range and Last-Modified', () => {
      assert.equal(bounded.status, 206)
      assert.equal(boundedText, '123')
      assert.equal(bounded.headers.get('content-range'), 'bytes 1-3/10')
      assert.ok(bounded.headers.get('last-modified'))
    })

    const open = await getFile(base, filePath, { Range: 'bytes=7-' })
    const openText = await open.text()
    check('open range bytes=7- returns tail to EOF', () => {
      assert.equal(open.status, 206)
      assert.equal(openText, '789')
      assert.equal(open.headers.get('content-range'), 'bytes 7-9/10')
    })

    const clamped = await getFile(base, filePath, { Range: 'bytes=7-99' })
    const clampedText = await clamped.text()
    check('range past end clamps end to EOF', () => {
      assert.equal(clamped.status, 206)
      assert.equal(clampedText, '789')
      assert.equal(clamped.headers.get('content-range'), 'bytes 7-9/10')
    })

    const suffix = await getFile(base, filePath, { Range: 'bytes=-3' })
    const suffixText = await suffix.text()
    check('suffix range bytes=-3 returns last 3 bytes', () => {
      assert.equal(suffix.status, 206)
      assert.equal(suffixText, '789')
      assert.equal(suffix.headers.get('content-range'), 'bytes 7-9/10')
    })

    const malformed = await getFile(base, filePath, { Range: 'bytes=nope' })
    const malformedText = await malformed.text()
    check('malformed Range header returns 200 full body', () => {
      assert.equal(malformed.status, 200)
      assert.equal(malformedText, '0123456789')
      assert.equal(malformed.headers.get('content-range'), null)
      assert.ok(malformed.headers.get('last-modified'))
    })

    const reversed = await getFile(base, filePath, { Range: 'bytes=5-2' })
    const reversedText = await reversed.text()
    check('reversed Range bytes=5-2 returns 200 full body', () => {
      assert.equal(reversed.status, 200)
      assert.equal(reversedText, '0123456789')
      assert.equal(reversed.headers.get('content-range'), null)
    })

    const pastEof = await getFile(base, filePath, { Range: 'bytes=99-100' })
    const pastEofText = await pastEof.text()
    check('past-EOF Range bytes=99-100 returns 416 with Content-Range */10', () => {
      assert.equal(pastEof.status, 416)
      assert.equal(pastEofText, '')
      assert.equal(pastEof.headers.get('content-range'), 'bytes */10')
      assert.ok(pastEof.headers.get('last-modified'))
    })

    // Suffix range on an empty file returns 416 Content-Range: bytes */0 (never invalid 206).
    await putFile(base, `${ROOT}/other/empty.txt`, '')
    const emptySuffix = await getFile(base, `${ROOT}/other/empty.txt`, { Range: 'bytes=-1' })
    const emptySuffixText = await emptySuffix.text()
    check('suffix range bytes=-1 on empty file returns 416 with Content-Range */0', () => {
      assert.equal(emptySuffix.status, 416)
      assert.equal(emptySuffixText, '')
      assert.equal(emptySuffix.headers.get('content-range'), 'bytes */0')
      assert.ok(emptySuffix.headers.get('last-modified'))
    })

    const head = await fetch(`${base}/api/2.0/fs/files${filePath}`, {
      method: 'HEAD',
      headers: { ...AUTH, Range: 'bytes=1-3' },
    })
    check('HEAD ignores Range and returns 200 with full Content-Length', () => {
      assert.equal(head.status, 200)
      assert.equal(head.headers.get('content-length'), '10')
      assert.ok(head.headers.get('last-modified'))
    })

    process.stdout.write(`databricks selftest: ${String(checks)} checks passed\n`)
  } finally {
    await started.close()
  }
}
