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

import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

import { MountMode, PathSpec, type FileStat } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { DifyVFS } from '../../../vfs/dify/dify.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { DifyDataset, SEGMENTS } from '../../../../tests/core/dify/dataset.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { read, readStream, segmentText } from './read.ts'

const GUIDE = '/knowledge/guides/quickstart'
const decoder = new TextDecoder()
let origin = ''
let dataset: DifyDataset

beforeAll(async () => {
  origin = await serve('dify')
})

beforeEach(async () => {
  dataset = new DifyDataset(origin)
  await dataset.reset()
})

afterEach(async () => {
  await dataset.close()
})

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '/knowledge') })
}

// The row a listing hands a read of the guide.
async function guideRow(): Promise<FileStat> {
  const ws = new Workspace(
    { '/knowledge/': new DifyVFS(dataset.config()) },
    { mode: MountMode.READ },
  )
  try {
    return (await ws.dispatch('stat', GUIDE)) as FileStat
  } finally {
    await ws.close()
  }
}

// Mirrors test_read.py.
it.each([
  { content: null, text: '' },
  { content: false, text: 'false' },
  { content: 12, text: '12' },
  { content: 'é', text: 'é' },
  { content: { x: 1 }, text: '' },
])('renders segment content $content as scalar text', ({ content, text }) => {
  expect(segmentText({ content })).toBe(text)
})

it('validates an empty window without requesting segments', async () => {
  const accessor = dataset.accessor()
  await expect(read(accessor, spec(GUIDE), null, { size: 0 })).rejects.toMatchObject({
    code: 'ENOENT',
  })
  await expect(read(accessor, spec('/knowledge'), null, { size: 0 })).rejects.toMatchObject({
    code: 'EISDIR',
  })
  expect(await dataset.run.params('GET', SEGMENTS)).toEqual([])
})

it('reads a document from its segments', async () => {
  const data = await read(dataset.accessor(), spec(GUIDE), await guideRow())

  expect(decoder.decode(data)).toBe('first\nsecond')
})

it('reads a document with no segments as empty', async () => {
  await dataset.segments('doc-1', [])
  const data = await read(dataset.accessor(), spec(GUIDE), await guideRow())

  expect(decoder.decode(data)).toBe('')
})

it('separates the pages of a stream with one newline', async () => {
  // Dify answers at most 100 segments a page: the stream walks on to the next
  // and joins across the boundary with one newline, as within a page.
  const texts = Array.from({ length: 101 }, (_, n) => `line ${String(n)}`)
  await dataset.segments('doc-1', texts)
  const row = await guideRow()

  const chunks: string[] = []
  for await (const chunk of readStream(dataset.accessor(), spec(GUIDE), row)) {
    chunks.push(decoder.decode(chunk))
  }

  expect(chunks.join('')).toBe(texts.join('\n'))
  expect(chunks.slice(-2)).toEqual(['\n', 'line 100'])
  expect((await dataset.run.params('GET', SEGMENTS)).map((p) => p.page)).toEqual(['1', '2'])
})

it.each([
  { offset: 0, size: 0, pages: [] },
  { offset: 1, size: 4, pages: ['1'] },
  { offset: 0, size: 299, pages: ['1'] },
  { offset: 298, size: 3, pages: ['1', '2'] },
  { offset: 300, size: undefined, pages: ['1', '2'] },
])(
  'reads only the pages needed for byte window $offset, $size',
  async ({ offset, size, pages }) => {
    const texts = Array.from({ length: 101 }, () => 'é')
    await dataset.segments('doc-1', texts)
    const options = size === undefined ? { offset } : { offset, size }
    const data = await read(dataset.accessor(), spec(GUIDE), await guideRow(), options)
    const expected = new TextEncoder().encode(texts.join('\n')).slice(offset)
    expect(data).toEqual(expected.slice(0, size))
    expect((await dataset.run.params('GET', SEGMENTS)).map((p) => p.page)).toEqual(pages)
  },
)
