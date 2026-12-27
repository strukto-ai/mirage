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

import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import * as client from '@struktoai/mirage-core/core/hf_hub/transport'
import { hubFor } from '@struktoai/mirage-core/core/hf_hub/client'
import { handle } from '../../../tests/core/hf_hub/_test_util.ts'
import { COMMIT_CHUNK } from '@struktoai/mirage-core/core/hf_hub/constants'
import {
  LfsRequiredError,
  commit,
  commitUrl,
  payload,
  preupload,
} from '@struktoai/mirage-core/core/hf_hub/commit'

function lines(raw: Uint8Array): Record<string, unknown>[] {
  return new TextDecoder()
    .decode(raw)
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

const bytes = (text: string) => new TextEncoder().encode(text)

let post: MockInstance<typeof client.hubPost>
let ndjson: MockInstance<typeof client.hubPostNdjson>
beforeEach(() => {
  post = vi.spyOn(client, 'hubPost')
  ndjson = vi.spyOn(client, 'hubPostNdjson').mockResolvedValue({})
})
afterEach(() => vi.restoreAllMocks())

it('defaults the commit URL to main', () => {
  expect(commitUrl(handle())).toContain('/api/models/acme/widget/commit/main')
})

it.each([
  ['dev', 'dev'],
  ['feature/foo', 'feature%2Ffoo'],
])('uses the same revision for preupload and commit (%s)', async (revision, segment) => {
  const repo = hubFor(handle().account, 'acme/widget', 'dataset', revision)
  post.mockResolvedValue({ files: [{ path: 'a.txt', uploadMode: 'regular', shouldIgnore: false }] })
  await commit(repo, { additions: [{ path: 'a.txt', data: bytes('hi') }], createPr: true })
  expect(post.mock.calls[0]?.[3]).toEqual({ create_pr: '1' })
  expect(ndjson.mock.calls[0]?.[3]).toEqual({ create_pr: '1' })
  const base = `${repo.endpoint}/api/datasets/acme/widget`
  expect(post.mock.calls[0]?.[1]).toBe(`${base}/preupload/${segment}`)
  expect(ndjson.mock.calls[0]?.[1]).toBe(`${base}/commit/${segment}`)
})

describe('payload', () => {
  it('puts the header first', () => {
    expect(lines(payload([], [], 'msg', 'body'))[0]).toEqual({
      key: 'header',
      value: { summary: 'msg', description: 'body' },
    })
  })

  it('base64-encodes a file', () => {
    const row = lines(payload([{ path: 'a.txt', data: bytes('hi') }], [], 'm'))[1]
    const value = row?.value as Record<string, unknown>
    expect(row?.key).toBe('file')
    expect(value.encoding).toBe('base64')
    expect(Buffer.from(String(value.content), 'base64').toString()).toBe('hi')
  })

  it('spells a deletion as a deleted file', () => {
    expect(lines(payload([], ['a.txt'], 'm'))[1]).toEqual({
      key: 'deletedFile',
      value: { path: 'a.txt' },
    })
  })

  it('ends every operation with a newline', () => {
    const raw = payload([{ path: 'a', data: bytes('x') }], ['b'], 'm')
    expect(raw.at(-1)).toBe(10)
    expect(lines(raw)).toHaveLength(3)
  })
})

describe('preupload', () => {
  it('sends a sample, not the content', async () => {
    post.mockResolvedValue({
      files: [{ path: 'a.txt', uploadMode: 'regular', shouldIgnore: false }],
    })
    const modes = await preupload(handle(), [
      { path: 'a.txt', data: new Uint8Array(2000).fill(120) },
    ])
    const body = post.mock.calls[0]?.[2] as { files: { sample: string; size: number }[] }
    const first = body.files[0] as { sample: string; size: number }
    expect(Buffer.from(first.sample, 'base64').length).toBe(512)
    expect(first.size).toBe(2000)
    expect(modes.get('a.txt')).toEqual({ mode: 'regular', ignore: false })
  })

  it.each([
    ['.gitignore', '# µ\n' + '*.bin\n'.repeat(100)],
    ['.gitignore', ''],
    ['sub/.gitignore', '*'],
  ])('sends root gitignore with every chunk (%s)', async (path, content) => {
    const additions = Array.from({ length: COMMIT_CHUNK }, (_, i) => ({
      path: `part-${String(i)}`,
      data: bytes('x'),
    }))
    additions.push({ path, data: bytes(content) })
    for (const chunk of [additions.slice(0, -1), additions.slice(-1)]) {
      post.mockResolvedValueOnce({
        files: chunk.map((file) => ({
          path: file.path,
          uploadMode: 'regular',
          shouldIgnore: false,
        })),
      })
    }
    await preupload(handle(), additions)
    expect(post).toHaveBeenCalledTimes(2)
    for (const [, , body] of post.mock.calls) {
      if (path === '.gitignore') expect(body).toHaveProperty('gitIgnore', content)
      else expect(body).not.toHaveProperty('gitIgnore')
    }
  })

  it('asks nothing for no additions', async () => {
    expect((await preupload(handle(), [])).size).toBe(0)
    expect(post).not.toHaveBeenCalled()
  })
})

describe('commit', () => {
  it.each([
    null,
    { files: {} },
    { files: [] },
    { files: [null] },
    ...['a', 'unrequested'].map((extra) => ({
      files: ['a', extra].map((path) => ({ path, uploadMode: 'regular', shouldIgnore: false })),
    })),
    { files: [{ path: 'a', shouldIgnore: false }] },
    { files: [{ path: 'a', uploadMode: 'regular' }] },
    { files: [{ path: 'a', uploadMode: 'regular', shouldIgnore: 'false' }] },
  ])('never commits after an invalid preupload reply %j', async (reply) => {
    post.mockResolvedValue(reply)
    await expect(
      commit(handle(), {
        additions: [{ path: 'a', data: bytes('hi') }],
        deletions: ['old'],
      }),
    ).rejects.toThrow(/preupload/)
    expect(ndjson).not.toHaveBeenCalled()
  })

  it('skips an ignored Xet file', async () => {
    post.mockResolvedValue({
      files: [{ path: 'a', uploadMode: 'xet', shouldIgnore: true, oid: null }],
    })
    await expect(
      commit(handle(), { additions: [{ path: 'a', data: bytes('hi') }] }),
    ).resolves.toBeUndefined()
    expect(ndjson).not.toHaveBeenCalled()
  })

  it('refuses a file the Hub wants through LFS', async () => {
    // Committing it anyway would reference content the Hub never received:
    // the file would appear in the tree and every read of it would fail.
    post.mockResolvedValue({ files: [{ path: 'big.bin', uploadMode: 'lfs', shouldIgnore: false }] })
    await expect(
      commit(handle(), { additions: [{ path: 'big.bin', data: bytes('x') }] }),
    ).rejects.toBeInstanceOf(LfsRequiredError)
    expect(ndjson).not.toHaveBeenCalled()
  })

  it('posts ndjson for a regular file', async () => {
    post.mockResolvedValue({
      files: [{ path: 'a.txt', uploadMode: 'regular', shouldIgnore: false }],
    })
    ndjson.mockResolvedValue({ commitOid: 'abc' })
    const result = await commit(handle(), {
      additions: [{ path: 'a.txt', data: bytes('hi') }],
    })
    expect(result).toEqual({ commitOid: 'abc' })
    expect(post.mock.calls[0]?.[3]).toBeUndefined()
    expect(ndjson.mock.calls[0]?.[3]).toBeUndefined()
  })

  it.each([false, true])(
    'skips preupload for a delete-only commit (createPr=%s)',
    async (createPr) => {
      await commit(handle(), { deletions: ['a.txt'], createPr })
      expect(ndjson.mock.calls[0]?.[3]).toEqual(createPr ? { create_pr: '1' } : undefined)
      expect(post).not.toHaveBeenCalled()
    },
  )
})

describe('unchanged uploads', () => {
  it.each([
    ['regular', bytes('hi'), '32f95c0d1244a78b2be1bab8de17906fabb2c4a8'],
    ['lfs', bytes('hi'), '8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4'],
    ['lfs', new Uint8Array(), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391'],
    [
      'regular',
      new Uint8Array([0, 255, ...new Uint8Array(600).fill(120)]),
      'e3e299f367bb91e875a9717da73dc05badb1fe7e',
    ],
  ] as const)('skips a commit for identical %s content', async (mode, data, oid) => {
    post.mockResolvedValue({
      files: [{ path: 'same', uploadMode: mode, shouldIgnore: false, oid }],
    })
    expect(await commit(handle(), { additions: [{ path: 'same', data }] })).toBeUndefined()
    expect(ndjson).not.toHaveBeenCalled()
  })

  it.each([
    {
      paths: ['same', 'changed', 'new', 'ignored'],
      expected: [
        ['file', 'changed'],
        ['file', 'new'],
        ['deletedFile', 'obsolete'],
      ],
    },
    { paths: ['same'], expected: [['deletedFile', 'obsolete']] },
  ])('keeps only changed operations ($paths)', async ({ paths, expected }) => {
    post.mockResolvedValue({
      files: [
        {
          path: 'same',
          uploadMode: 'regular',
          shouldIgnore: false,
          oid: '32f95c0d1244a78b2be1bab8de17906fabb2c4a8',
        },
        { path: 'changed', uploadMode: 'regular', shouldIgnore: false, oid: 'old' },
        { path: 'new', uploadMode: 'regular', shouldIgnore: false },
        { path: 'ignored', uploadMode: 'lfs', shouldIgnore: true },
      ].filter(({ path }) => paths.includes(path)),
    })
    await commit(handle(), {
      additions: paths.map((path) => ({ path, data: bytes('hi') })),
      deletions: ['obsolete'],
    })
    const body = ndjson.mock.calls[0]?.[2]
    if (body === undefined) throw new Error('Expected a commit request')
    const operations = lines(body).slice(1)
    expect(operations.map((op) => [op.key, (op.value as { path: string }).path])).toEqual(expected)
  })
})
