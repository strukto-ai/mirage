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
import { materialize, type ByteSource, type IOResult } from '../../../../../io/types.ts'
import type { CommandFnResult } from '../../../../config.ts'
import type { FlagValue } from '../../../../spec/types.ts'
import { NotionWorkspace } from '../../../../../../tests/core/notion/workspace.ts'
import { serve } from '../../../../../../tests/fixtures/simworld_server.ts'
import { context } from '../../../../../../tests/workspace/fixtures/context.ts'
import { NTN } from '../index.ts'
import { leafVerb } from '../../../../../../tests/fixtures/cli_leaf.ts'

const filesCreate = leafVerb(NTN, 'files create')

const DEC = new TextDecoder()
const ENC = new TextEncoder()
const SEND = '/v1/file_uploads/:id/send'
const COMPLETE = '/v1/file_uploads/:id/complete'
const PART_SIZE = 10 * 1024 * 1024
let origin = ''
let notion: NotionWorkspace

beforeAll(async () => {
  origin = await serve('notion')
})

beforeEach(async () => {
  notion = new NotionWorkspace(origin)
  await notion.reset()
})

afterEach(async () => {
  await notion.close()
})

const SPEC = NTN.spec.subcommands
  .find((group) => group.name === 'files')
  ?.subcommands.find((leaf) => leaf.name === 'create')

function ctx(stdin: Uint8Array | null, flags: Record<string, FlagValue> = {}) {
  return context({ flags, stdin, ...(SPEC ? { spec: SPEC } : {}) })
}

async function run(stdin: Uint8Array | null, flags: Record<string, FlagValue> = {}) {
  const result: CommandFnResult = await filesCreate(notion.accessor(), [], [], ctx(stdin, flags))
  if (result === null) throw new Error('expected a result tuple')
  return result as [ByteSource | null, IOResult]
}

async function json(stdin: Uint8Array | null, flags: Record<string, FlagValue>) {
  const [out] = await run(stdin, { ...flags, json: true })
  if (out === null) throw new Error('expected output')
  return JSON.parse(DEC.decode(await materialize(out))) as Record<string, unknown>
}

it('uploads stdin bytes in one part', async () => {
  const upload = await json(ENC.encode('hello'), { filename: 'a.txt', content_type: 'text/plain' })
  expect([upload.status, upload.filename, upload.content_type, upload.content_length]).toEqual([
    'uploaded',
    'a.txt',
    'text/plain',
    5,
  ])
  expect(await notion.count(SEND, 'POST')).toBe(1)
  expect(await notion.count(COMPLETE, 'POST')).toBe(1)
})

it('prints a row as its text output', async () => {
  const [out] = await run(ENC.encode('hello'))
  const columns = DEC.decode(await materialize(out))
    .replace(/\n$/, '')
    .split('\t')
  // Without a name the upload is `upload.bin`, typed from that name.
  expect(columns.slice(1, 5)).toEqual(['upload.bin', 'uploaded', 'application/octet-stream', '5'])
})

it('sends bytes past a part in numbered parts', async () => {
  const data = new Uint8Array(PART_SIZE + 5).fill(0x78)
  expect((await json(data, { filename: 'big.bin' })).content_length).toBe(data.length)
  expect(await notion.count(SEND, 'POST')).toBe(2)
})

it.each([
  ['a path', 'https://example.com/a/photo.png', undefined, 'photo.png'],
  ['a query and fragment', 'https://example.com/a/photo.png?x=1#top', undefined, 'photo.png'],
  ['no path', 'https://example.com', undefined, 'upload.bin'],
  ['a name given', 'https://example.com/a/photo.png', 'renamed.jpg', 'renamed.jpg'],
])('names an external URL file from %s', async (_name, url, named, expected) => {
  const flags: Record<string, FlagValue> = { external_url: url }
  if (named !== undefined) flags.filename = named
  expect((await json(null, flags)).filename).toBe(expected)
  expect(await notion.count(SEND, 'POST')).toBe(0)
})

it('refuses no bytes on stdin with exit 5', async () => {
  const [, io] = await run(new Uint8Array())
  expect(io.exitCode).toBe(5)
  expect(DEC.decode(await materialize(io.stderr))).toBe(
    'error: No file bytes were received on stdin.\n' +
      '  hint: Redirect a file, for example: `ntn files create < file.png`.\n',
  )
  expect(await notion.count('/v1/file_uploads', 'POST')).toBe(0)
})
