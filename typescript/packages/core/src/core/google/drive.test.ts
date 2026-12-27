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

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { materialize } from '../../io/types.ts'
import type * as ClientModule from './client.ts'

vi.mock('./client.ts', async () => {
  const actual = await vi.importActual<typeof ClientModule>('./client.ts')
  return {
    ...actual,
    googleGet: vi.fn(),
    googleGetBytes: vi.fn(),
    googleDelete: vi.fn(),
    googleResumable: vi.fn(),
    googleSendBytes: vi.fn(),
  }
})

import type { TokenManager } from './client.ts'
import * as client from './client.ts'
import {
  deleteFile,
  downloadFile,
  downloadRevision,
  getFile,
  listChanges,
  listFiles,
  listSharedDrives,
  searchFiles,
  startPageToken,
  storageQuota,
  updateFileContent,
  uploadFile,
} from './drive.ts'

const STUB_TOKEN_MANAGER = {
  config: { clientId: 'cid', refreshToken: 'rt' },
} as TokenManager

beforeEach(() => {
  vi.clearAllMocks()
})

describe('listFiles', () => {
  it('sets corpus params when driveId is given', async () => {
    vi.mocked(client.googleGet).mockResolvedValue({ files: [] })
    await listFiles(STUB_TOKEN_MANAGER, { folderId: 'folder123', driveId: 'drive123' })
    const params = vi.mocked(client.googleGet).mock.calls[0]?.[2] as Record<string, unknown>
    expect(params.corpora).toBe('drive')
    expect(params.driveId).toBe('drive123')
    expect(params.includeItemsFromAllDrives).toBe('true')
    expect(params.supportsAllDrives).toBe('true')
  })

  it('omits corpus params when no driveId', async () => {
    vi.mocked(client.googleGet).mockResolvedValue({ files: [] })
    await listFiles(STUB_TOKEN_MANAGER, { folderId: 'folder123' })
    const params = vi.mocked(client.googleGet).mock.calls[0]?.[2] as Record<string, unknown>
    expect(params.corpora).toBeUndefined()
    expect(params.driveId).toBeUndefined()
    expect(params.pageSize).toBe(1000)
  })

  it('stops at an empty token on My Drive', async () => {
    vi.mocked(client.googleGet).mockResolvedValueOnce({ files: null, nextPageToken: '' })
    expect(await listFiles(STUB_TOKEN_MANAGER, { folderId: 'root', driveId: '' })).toEqual([])
    expect(client.googleGet).toHaveBeenCalledTimes(1)
    const params = vi.mocked(client.googleGet).mock.calls[0]?.[2]
    expect(params?.driveId).toBeUndefined()
    expect(params?.corpora).toBeUndefined()
  })

  it('stops at the first matching name when limited to one file', async () => {
    const files = [{ id: 'f1', name: "it's" }]
    vi.mocked(client.googleGet).mockResolvedValueOnce({ files, nextPageToken: 'p2' })
    const found = await listFiles(STUB_TOKEN_MANAGER, {
      folderId: 'root',
      names: ["it's", 'other'],
      limit: 1,
    })
    expect(found).toEqual(files)
    expect(client.googleGet).toHaveBeenCalledTimes(1)
    expect(vi.mocked(client.googleGet).mock.calls[0]?.[2]).toMatchObject({
      pageSize: 1,
      q: "'root' in parents and (name='it\\'s' or name='other') and trashed=false",
    })
  })
})

describe('listSharedDrives', () => {
  it('paginates across pages', async () => {
    vi.mocked(client.googleGet)
      .mockResolvedValueOnce({ drives: [{ id: 'drive1', name: 'Team' }], nextPageToken: 'next' })
      .mockResolvedValueOnce({ drives: [{ id: 'drive2', name: 'Projects' }], nextPageToken: '' })
    const result = await listSharedDrives(STUB_TOKEN_MANAGER)
    expect(result).toEqual([
      { id: 'drive1', name: 'Team' },
      { id: 'drive2', name: 'Projects' },
    ])
    expect(vi.mocked(client.googleGet).mock.calls).toHaveLength(2)
    const firstParams = vi.mocked(client.googleGet).mock.calls[0]?.[2] as Record<string, unknown>
    const secondParams = vi.mocked(client.googleGet).mock.calls[1]?.[2] as Record<string, unknown>
    expect(firstParams.pageToken).toBeUndefined()
    expect(firstParams.pageSize).toBe(100)
    expect(secondParams.pageToken).toBe('next')
  })
})

describe('shared-drive support flags', () => {
  it('downloadFile requests supportsAllDrives', async () => {
    vi.mocked(client.googleGetBytes).mockResolvedValue(new Uint8Array())
    await downloadFile(STUB_TOKEN_MANAGER, 'file123')
    expect(vi.mocked(client.googleGetBytes).mock.calls[0]?.[1]).toContain('supportsAllDrives=true')
  })

  it('deleteFile requests supportsAllDrives', async () => {
    vi.mocked(client.googleDelete).mockResolvedValue(undefined)
    await deleteFile(STUB_TOKEN_MANAGER, 'file123')
    expect(vi.mocked(client.googleDelete).mock.calls[0]?.[1]).toContain('supportsAllDrives=true')
  })
})

describe('the Drive field masks carry both content tokens', () => {
  beforeEach(() => {
    vi.mocked(client.googleGet).mockReset()
  })

  it('asks the listing for them inside files(...)', async () => {
    // The listing is where the freshness probe gets its token: _probe stats
    // with an empty index, so stat misses and warms through the parent
    // readdir, which is this call. Without these the probe's stat falls to
    // modifiedTime while the read stamps an md5.
    //
    // Asserted against the literal `files(` segment rather than the constant,
    // because a constant-identity assertion moves with the constant and none
    // of this repo's gdrive fakes honours a `fields` mask -- so this is the
    // only thing that catches a reverted FIELDS.
    vi.mocked(client.googleGet).mockResolvedValue({ files: [] })
    await listFiles(STUB_TOKEN_MANAGER, { folderId: 'root' })
    const params = vi.mocked(client.googleGet).mock.calls[0]?.[2] as Record<string, unknown>
    const fields = String(params.fields)
    const inner = fields.slice(fields.indexOf('files(') + 'files('.length)
    expect(inner).toContain('md5Checksum')
    expect(inner).toContain('headRevisionId')
  })

  it('asks files.get for them unwrapped', async () => {
    // A files.get answers a bare File resource, so its mask is top-level.
    // Wrapping these would ask for a field the response has no room for and
    // Drive would return neither, silently.
    vi.mocked(client.googleGet).mockResolvedValue({ id: 'f1' })
    await getFile(STUB_TOKEN_MANAGER, 'f1')
    const params = vi.mocked(client.googleGet).mock.calls[0]?.[2] as Record<string, unknown>
    const fields = String(params.fields)
    expect(fields).toContain('md5Checksum')
    expect(fields).toContain('headRevisionId')
    expect(fields).not.toContain('files(')
    expect(fields).toContain('trashed')
  })
})

describe('searchFiles', () => {
  it('asks full text under the parents across every corpus', async () => {
    vi.mocked(client.googleGet)
      .mockResolvedValueOnce({ files: [{ id: 'f1', name: '' }], nextPageToken: 'p2' })
      .mockResolvedValueOnce({
        files: [{ id: 'f2', name: '' }],
        incompleteSearch: true,
        nextPageToken: '',
      })
    const out = await searchFiles(STUB_TOKEN_MANAGER, "it's", ['root', 'f9'])
    expect(out).toEqual({ ids: ['f1', 'f2'], complete: false })
    const first = vi.mocked(client.googleGet).mock.calls[0]?.[2] as Record<string, unknown>
    expect(first.q).toBe(
      "fullText contains 'it\\'s' and trashed=false and ('root' in parents or 'f9' in parents)",
    )
    expect(first.corpora).toBe('allDrives')
    expect(first.pageSize).toBe(1000)
    expect(first.orderBy).toBeUndefined()
    const second = vi.mocked(client.googleGet).mock.calls[1]?.[2] as Record<string, unknown>
    expect(second.pageToken).toBe('p2')
    expect(client.googleGet).toHaveBeenCalledTimes(2)
  })
})

describe('Drive changes', () => {
  it('requires a start token', async () => {
    vi.mocked(client.googleGet).mockResolvedValueOnce({})
    await expect(startPageToken(STUB_TOKEN_MANAGER)).rejects.toThrow('missing startPageToken')
  })

  it('stops before requesting a missing token', async () => {
    vi.mocked(client.googleGet).mockResolvedValueOnce({})
    await expect(listChanges(STUB_TOKEN_MANAGER, 'p1')).rejects.toThrow(
      'missing newStartPageToken or nextPageToken',
    )
    expect(client.googleGet).toHaveBeenCalledTimes(1)
  })

  it.each([
    null,
    { changes: null, newStartPageToken: 'p2' },
    { changes: { fileId: 'f1' }, newStartPageToken: 'p2' },
  ])('rejects a malformed changes page %j', async (page) => {
    vi.mocked(client.googleGet).mockResolvedValueOnce(page)
    await expect(listChanges(STUB_TOKEN_MANAGER, 'p1')).rejects.toThrow('malformed changes page')
  })

  it.each([
    { bad: null },
    { bad: [] },
    { bad: {} },
    { bad: { fileId: 1 } },
    { bad: { fileId: 'f2', removed: 'false' } },
    { bad: { fileId: 'f2', file: [] } },
  ])('stops at a bad row before following the cursor %j', async ({ bad }) => {
    vi.mocked(client.googleGet).mockResolvedValueOnce({
      changes: [{ fileId: 'f1' }, bad],
      nextPageToken: 'p2',
    })
    await expect(listChanges(STUB_TOKEN_MANAGER, 'p1')).rejects.toThrow('malformed change row')
    expect(client.googleGet).toHaveBeenCalledTimes(1)
  })

  it.each([
    { parents: {} },
    { parents: 'root' },
    { parents: null },
    { parents: ['root', null] },
    { parents: [''] },
    { name: null },
    { id: 'other' },
    { trashed: 'false' },
    { mimeType: [] },
    { driveId: 1 },
    { modifiedTime: false },
  ])('rejects bad file metadata on the last page %j', async (fields) => {
    const file = { id: 'f2', name: 'x', parents: ['root'], ...fields }
    vi.mocked(client.googleGet).mockResolvedValueOnce({
      changes: [{ fileId: 'f1' }, { fileId: 'f2', file }],
      newStartPageToken: 'p2',
    })
    await expect(listChanges(STUB_TOKEN_MANAGER, 'p1')).rejects.toThrow('malformed change row')
  })

  it('rejects a checkpoint after a partial walk', async () => {
    vi.mocked(client.googleGet)
      .mockResolvedValueOnce({ changes: [{ fileId: 'f1' }], nextPageToken: 'p2' })
      .mockResolvedValueOnce({ changes: [null, { fileId: 'f2' }], newStartPageToken: 'p3' })
    await expect(listChanges(STUB_TOKEN_MANAGER, 'p1')).rejects.toThrow('malformed change row')
    expect(client.googleGet).toHaveBeenCalledTimes(2)
  })

  it('follows the cursor to the next start token', async () => {
    const drive = { changeType: 'drive' }
    const root = { fileId: 'root', file: { id: 'root', name: 'My Drive' } }
    const orphan = { fileId: 'f0', file: { id: 'f0', name: 'x', parents: [] } }
    const added = { fileId: 'f1', file: { id: 'f1', name: 'y', parents: ['root'] } }
    const removed = { fileId: 'f2', removed: true }
    vi.mocked(client.googleGet)
      .mockResolvedValueOnce({ changes: [drive, root, orphan, added], nextPageToken: 'p2' })
      .mockResolvedValueOnce({ changes: [removed], nextPageToken: 'p3' })
      .mockResolvedValueOnce({ newStartPageToken: 'p4' })
    expect(await listChanges(STUB_TOKEN_MANAGER, 'p1')).toEqual([
      [drive, root, orphan, added, removed],
      'p4',
    ])
    expect(vi.mocked(client.googleGet).mock.calls.map((call) => call[2]?.pageToken)).toEqual([
      'p1',
      'p2',
      'p3',
    ])
  })
})

describe('getFile', () => {
  it('sends the fields a caller names in place of the listing mask', async () => {
    vi.mocked(client.googleGet).mockResolvedValue({ id: 'f1' })
    await getFile(STUB_TOKEN_MANAGER, 'f1', 'headRevisionId,md5Checksum')
    const [, url, params] = vi.mocked(client.googleGet).mock.calls[0] ?? []
    expect(url).toMatch(/\/files\/f1$/)
    expect(params).toEqual({ fields: 'headRevisionId,md5Checksum', supportsAllDrives: 'true' })
  })
})

describe('storageQuota', () => {
  it('asks /about for the storage quota', async () => {
    vi.mocked(client.googleGet).mockResolvedValue({ storageQuota: { limit: '10', usage: '3' } })
    expect(await storageQuota(STUB_TOKEN_MANAGER)).toEqual({ limit: '10', usage: '3' })
    const [, url, params] = vi.mocked(client.googleGet).mock.calls[0] ?? []
    expect(url).toMatch(/\/about$/)
    expect(params).toEqual({ fields: 'storageQuota' })
  })

  it('answers empty when Drive gives no quota', async () => {
    vi.mocked(client.googleGet).mockResolvedValue({ storageQuota: null })
    expect(await storageQuota(STUB_TOKEN_MANAGER)).toEqual({})
  })
})

describe('downloadRevision', () => {
  it('reads the pinned revision over its window', async () => {
    const window = { offset: 3, size: 5 }
    vi.mocked(client.googleGetBytes).mockResolvedValue(new TextEncoder().encode('old'))
    const data = await downloadRevision(STUB_TOKEN_MANAGER, 'f1', 'r1', window)
    expect(new TextDecoder().decode(data)).toBe('old')
    const [, url, sent] = vi.mocked(client.googleGetBytes).mock.calls[0] ?? []
    expect(url).toMatch(/\/files\/f1\/revisions\/r1\?alt=media$/)
    expect(sent).toBe(window)
  })
})

const UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files'
const MIB = 1024 * 1024

async function* pieces(data: Uint8Array): AsyncIterable<Uint8Array> {
  for (let at = 0; at < data.length; at += MIB)
    yield await Promise.resolve(data.subarray(at, at + MIB))
}

// A producer that writes into the buffer it handed on once pulled again:
// `aaaa`, then the same buffer as `bbbb`. A Node Buffer as well as a plain
// array, since `Buffer.slice` shares the memory it slices.
async function* reused(buf: Uint8Array): AsyncGenerator<Uint8Array> {
  yield await Promise.resolve(buf.fill(97))
  yield buf.fill(98)
}

const REUSED: [string, () => Uint8Array][] = [
  ['an array', () => new Uint8Array(4)],
  ['a Buffer', () => Buffer.alloc(4)],
]

describe('drive upload streams', () => {
  it.each(REUSED)(
    'keeps each piece as it was pulled from %s it writes into again',
    async (_kind, made) => {
      vi.mocked(client.googleSendBytes).mockResolvedValue({ id: 'sent' })
      await updateFileContent(STUB_TOKEN_MANAGER, 'f1', reused(made()))
      const body = vi.mocked(client.googleSendBytes).mock.calls[0]?.[3] ?? new Uint8Array()
      expect(new TextDecoder().decode(body)).toBe('aaaabbbb')
    },
  )

  it('closes the rest of the stream when the session fails to open', async () => {
    let closed = false
    async function* source(): AsyncGenerator<Uint8Array> {
      try {
        yield await Promise.resolve(new Uint8Array(5 * MIB).fill(97))
        yield new Uint8Array(1)
      } finally {
        closed = true
      }
    }
    vi.mocked(client.googleResumable).mockRejectedValue(new Error('no session'))
    await expect(uploadFile(STUB_TOKEN_MANAGER, 'a.txt', 'p1', source())).rejects.toThrow(
      'no session',
    )
    expect(closed).toBe(true)
  })
})

// Drive takes at most 5 MB in one multipart or media request (its upload
// guide, not probed), so past 4 MiB an upload goes resumable, from bytes or a
// stream alike.
describe('drive upload protocol', () => {
  it.each(
    [false, true].flatMap((updating) =>
      [false, true].flatMap((streamed) =>
        [4 * MIB, 4 * MIB + 1].map((size) => [updating, streamed, size] as const),
      ),
    ),
  )(
    'a drive upload past 4 MiB goes resumable: update %s, streamed %s, %i bytes',
    async (updating, streamed, size) => {
      const payload = new Uint8Array(size).fill(97)
      const data = streamed ? pieces(payload) : payload
      const resumed: Uint8Array[] = []
      vi.mocked(client.googleResumable).mockImplementation(async (...args) => {
        resumed.push(await materialize(args[4]))
        return { id: 'resumed' }
      })
      vi.mocked(client.googleSendBytes).mockResolvedValue({ id: 'sent' })
      const reply = updating
        ? await updateFileContent(STUB_TOKEN_MANAGER, 'f1', data)
        : await uploadFile(STUB_TOKEN_MANAGER, 'a.txt', 'p1', data)
      if (size <= 4 * MIB) {
        expect(reply).toEqual({ id: 'sent' })
        expect(client.googleResumable).not.toHaveBeenCalled()
        const body = vi.mocked(client.googleSendBytes).mock.calls[0]?.[3] ?? new Uint8Array()
        if (updating) expect(Buffer.compare(body, payload)).toBe(0)
        else expect(Buffer.from(body).includes(Buffer.from(payload))).toBe(true)
        return
      }
      expect(reply).toEqual({ id: 'resumed' })
      expect(client.googleSendBytes).not.toHaveBeenCalled()
      const args = vi.mocked(client.googleResumable).mock.calls[0] ?? []
      expect(args.slice(0, 4)).toEqual(
        updating
          ? [STUB_TOKEN_MANAGER, 'PATCH', `${UPLOAD}/f1`, {}]
          : [STUB_TOKEN_MANAGER, 'POST', UPLOAD, { name: 'a.txt', parents: ['p1'] }],
      )
      // Every byte goes on to the session, the ones read to choose it first.
      expect(resumed).toHaveLength(1)
      expect(Buffer.compare(resumed[0] ?? new Uint8Array(), payload)).toBe(0)
      expect(args[5]).toBe('application/octet-stream')
      expect(args[6]).toEqual({
        supportsAllDrives: 'true',
        fields:
          'id,name,mimeType,driveId,size,quotaBytesUsed,createdTime,modifiedTime,md5Checksum,headRevisionId,parents,trashed',
      })
    },
  )
})
