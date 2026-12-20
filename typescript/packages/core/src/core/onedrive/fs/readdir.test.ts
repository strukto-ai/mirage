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

import { afterEach, describe, expect, it, vi } from 'vitest'

import { OneDriveAccessor } from '../../../accessor/onedrive.ts'
import { type FileStat, PathSpec } from '../../../types.ts'
import { readdir, readTree } from './readdir.ts'

const NOT_FOUND = (): Response =>
  new Response(JSON.stringify({ error: { code: 'itemNotFound' } }), { status: 404 })
const FILE = (): Response =>
  new Response(JSON.stringify({ id: 'item', name: 'a.txt', size: 3, file: {} }), { status: 200 })

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('OneDrive readdir', () => {
  it('answers each child as stat does, with its cTag', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          value: [
            {
              id: 'item',
              name: 'a.txt',
              size: 3,
              cTag: 'ctag-1',
              eTag: 'etag-1',
              lastModifiedDateTime: '2026-01-01T00:00:00Z',
              file: {},
            },
          ],
        }),
        { status: 200 },
      ),
    )
    vi.stubGlobal('fetch', fetchMock)
    const accessor = new OneDriveAccessor({ accessToken: 'token' })
    const folder = PathSpec.fromStrPath('/od/folder', 'folder')
    const rows = (await readdir(accessor, folder)) as FileStat[]
    expect(rows.map((row) => row.name)).toEqual(['a.txt'])
    expect(rows[0]).toMatchObject({ size: 3, fingerprint: 'ctag-1' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  // Graph 404s the children of a missing name and of a name under a file
  // alike, so only the ancestor walk can tell GNU's "Not a directory" from
  // "No such file or directory".
  const underFile = (href: string): Response =>
    href.endsWith('/root:/a.txt') ? FILE() : NOT_FOUND()
  it.each([
    ['a.txt', 'ENOTDIR', underFile],
    ['a.txt/x', 'ENOTDIR', underFile],
    ['nope/deeper', 'ENOENT', NOT_FOUND],
  ])('lists %s as %s', async (key, code, answer) => {
    vi.stubGlobal(
      'fetch',
      vi.fn((url: unknown) => Promise.resolve(answer(String(url)))),
    )
    const accessor = new OneDriveAccessor({ accessToken: 'token' })
    const path = PathSpec.fromStrPath(`/od/${key}`, key)
    await expect(readdir(accessor, path)).rejects.toMatchObject({ code })
  })

  it('lists in code-point order', async () => {
    // Graph may answer in UTF-16 order, which puts an astral name before a
    // private-use one; the rows come back in code-point order, or a walk
    // reorders grep's output.
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            value: [
              { id: '1', name: '\u{1F600}.txt', size: 1, file: {} },
              { id: '2', name: '\uE000.txt', size: 1, file: {} },
            ],
          }),
          { status: 200 },
        ),
      ),
    )
    const accessor = new OneDriveAccessor({ accessToken: 'token' })
    const rows = (await readdir(accessor, PathSpec.fromStrPath('/od', ''))) as FileStat[]
    expect(rows.map((row) => row.name)).toEqual(['\uE000.txt', '\u{1F600}.txt'])
  })
})

const ME = 'https://graph.microsoft.com/v1.0/me/drive'

function query(url: string, select: string): string {
  const target = new URL(url)
  target.searchParams.set('$select', select)
  return target.toString()
}

// Each URL answers its body, a refused one 403; any other request fails the
// test. Each JSON body sent is kept in `sent`.
function routes(
  bodies: Record<string, unknown>,
  refused: readonly string[] = [],
  sent: unknown[] = [],
): string[] {
  const asked: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn((input: unknown, init?: RequestInit) => {
      const url = String(input)
      asked.push(url)
      if (typeof init?.body === 'string') sent.push(JSON.parse(init.body))
      if (refused.includes(url)) {
        return Promise.resolve(new Response(JSON.stringify({}), { status: 403 }))
      }
      if (!(url in bodies)) throw new Error(`unstubbed request: ${url}`)
      return Promise.resolve(new Response(JSON.stringify(bodies[url]), { status: 200 }))
    }),
  )
  return asked
}

const BATCH = 'https://graph.microsoft.com/v1.0/$batch'

const FEED = [
  { id: 'R', name: 'root', root: {}, folder: {} },
  { id: 'D', name: 'Docs', parentReference: { id: 'R' }, folder: { childCount: 1 } },
  {
    id: 'f',
    name: 'report.docx',
    parentReference: { id: 'D' },
    size: 4,
    file: {},
    cTag: 'c-report',
  },
]

describe('OneDrive readTree', () => {
  it('reads the feed of a personal drive root in one read', async () => {
    routes({
      [query(ME, 'driveType')]: { driveType: 'personal' },
      [query(`${ME}/root`, 'id,folder')]: { id: 'R', folder: {} },
      [`${ME}/root/delta`]: { value: FEED },
    })
    const found = await readTree(
      new OneDriveAccessor({ accessToken: 'token' }),
      PathSpec.fromStrPath('/od', ''),
    )
    expect([...(found?.keys() ?? [])].sort()).toEqual(['Docs', 'Docs/report.docx'])
    expect(found?.get('Docs/report.docx')?.size).toBe(4)
    expect(found?.get('Docs/report.docx')?.fingerprint).toBe('c-report')
  })

  it('reads the feed below the root of a personal drive', async () => {
    const accessor = new OneDriveAccessor({ accessToken: 'token' })
    routes({
      [query(ME, 'driveType')]: { driveType: 'personal' },
      [query(`${ME}/root:/Docs`, 'id,folder')]: { id: 'D', folder: {} },
      [`${ME}/root:/Docs:/delta`]: { value: FEED.slice(1) },
    })
    const found = await readTree(accessor, PathSpec.fromStrPath('/od/Docs', 'Docs'))
    expect([...(found?.keys() ?? [])]).toEqual(['report.docx'])
    expect(accessor.driveType).toBe('personal')
  })

  it.each(['business', 'documentLibrary'])('batches the folders of a %s drive', async (kind) => {
    const sent: unknown[] = []
    routes(
      {
        [query(ME, 'driveType')]: { driveType: kind },
        [`${ME}/root/children`]: { value: [FEED[1]] },
        [BATCH]: { responses: [{ id: '0', status: 200, body: { value: [FEED[2]] } }] },
      },
      [],
      sent,
    )
    const found = await readTree(
      new OneDriveAccessor({ accessToken: 'token' }),
      PathSpec.fromStrPath('/od', ''),
    )
    expect([...(found?.keys() ?? [])].sort()).toEqual(['Docs', 'Docs/report.docx'])
    expect(found?.get('Docs/report.docx')?.fingerprint).toBe('c-report')
    expect(sent).toEqual([
      { requests: [{ id: '0', method: 'GET', url: '/me/drive/root:/Docs:/children' }] },
    ])
  })

  it('batches while the drive type is refused', async () => {
    const accessor = new OneDriveAccessor({ accessToken: 'token' })
    routes({ [`${ME}/root:/Docs:/children`]: { value: [FEED[2]] } }, [query(ME, 'driveType')])
    const found = await readTree(accessor, PathSpec.fromStrPath('/od/Docs', 'Docs'))
    expect([...(found?.keys() ?? [])]).toEqual(['report.docx'])
    expect(accessor.driveType).toBeNull()
  })

  it('batches a personal drive whose feed is refused', async () => {
    routes(
      {
        [query(ME, 'driveType')]: { driveType: 'personal' },
        [query(`${ME}/root:/Docs`, 'id,folder')]: { id: 'D', folder: {} },
        [`${ME}/root:/Docs:/children`]: { value: [FEED[2]] },
      },
      [`${ME}/root:/Docs:/delta`],
    )
    const found = await readTree(
      new OneDriveAccessor({ accessToken: 'token' }),
      PathSpec.fromStrPath('/od/Docs', 'Docs'),
    )
    expect([...(found?.keys() ?? [])]).toEqual(['report.docx'])
  })
})

vi.mock('../../msgraph/paths.ts', () => ({ checkItem: vi.fn().mockResolvedValue(null) }))
