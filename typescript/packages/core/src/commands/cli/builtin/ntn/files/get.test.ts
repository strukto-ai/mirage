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
import { NotionAccessor } from '../../../../../accessor/notion.ts'
import { HttpNotionTransport } from '../../../../../core/notion/client.ts'
import type { ByteSource, IOResult } from '../../../../../io/types.ts'
import type { JsonValue } from '../../../../../types.ts'
import type { CommandFnResult } from '../../../../config.ts'
import type { CommandSpec } from '../../../../spec/types.ts'
import { NotionWorkspace } from '../../../../../../tests/core/notion/workspace.ts'
import { serve } from '../../../../../../tests/fixtures/simworld_server.ts'
import { context } from '../../../../../../tests/workspace/fixtures/context.ts'
import { NTN } from '../index.ts'
import { leafVerb } from '../../../../../../tests/fixtures/cli_leaf.ts'

const filesGet = leafVerb(NTN, 'files get')

const DEC = new TextDecoder()
// The accessor of the lines refused before any call reaches Notion.
const ACCESSOR = new NotionAccessor(new HttpNotionTransport({ apiKey: 'k' }), { apiKey: 'k' })
const UPLOAD = '/v1/file_uploads/:id'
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

function unwrap(result: CommandFnResult): [ByteSource | null, IOResult] {
  if (result === null) throw new Error('expected a result tuple')
  return result
}

function filesGetSpec(): CommandSpec {
  const spec = NTN.spec.subcommands
    .find((group) => group.name === 'files')
    ?.subcommands.find((leaf) => leaf.name === 'get')
  if (spec === undefined) throw new Error('ntn has no files get')
  return spec
}

const SPEC = filesGetSpec()

it('prints the object under --json', async () => {
  const upload = await notion.run.call<Record<string, JsonValue>>('POST', '/v1/file_uploads', {
    json: {},
  })
  const id = upload.id as string
  const [out] = unwrap(
    await filesGet(notion.accessor(), [], [id], context({ flags: { json: true }, spec: SPEC })),
  )
  expect(await notion.paths(UPLOAD)).toEqual([`/v1/file_uploads/${id}`])
  expect(JSON.parse(DEC.decode(out as Uint8Array))).toEqual(upload)
})

it('refuses a missing id', async () => {
  const [, io] = unwrap(await filesGet(ACCESSOR, [], [], context({ spec: SPEC })))
  expect(io.exitCode).toBe(2)
  expect(DEC.decode(io.stderr as Uint8Array)).toContain('upload id is required')
})
