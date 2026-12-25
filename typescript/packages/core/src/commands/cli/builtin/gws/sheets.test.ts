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

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { GoogleConfig } from '../../../../core/google/config.ts'
import { SheetsClient } from '../../../../core/gsheets/api.ts'
import { materialize } from '../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import { GWS, googleApiAccessor } from './index.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'

const docsWrite = leafVerb(GWS, 'docs +write')
const append = leafVerb(GWS, 'sheets +append')
const read = leafVerb(GWS, 'sheets +read')

const mocks = vi.hoisted(() => ({
  appendValues: vi.fn(),
  appendText: vi.fn(),
}))

vi.mock('../../../../core/gsheets/write.ts', () => ({
  appendValues: mocks.appendValues,
}))

vi.mock('../../../../core/gdocs/write.ts', () => ({ appendText: mocks.appendText }))

const ACCESSOR = googleApiAccessor({ clientId: 'cid', refreshToken: 'rt' } as GoogleConfig)
const DEC = new TextDecoder()

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset()
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function text(result: CommandFnResult): Promise<string> {
  if (result === null) throw new Error('expected a result tuple')
  return DEC.decode(await materialize(result[0]))
}

function flags(values: Context['flags']): Context {
  return context({ flags: values })
}

it('previews ranges and insertions without calling the service', async () => {
  const cells = vi.spyOn(SheetsClient.prototype, 'readValues').mockResolvedValue(new Uint8Array())
  const preview = async (leaf: typeof read, given: Context['flags']) => {
    const result = await leaf(ACCESSOR, [], [], flags({ ...given, dry_run: true }))
    if (result === null) throw new Error('expected a result tuple')
    expect(result[1].exitCode).toBe(0)
    return JSON.parse(await text(result)) as unknown
  }
  expect(await preview(read, { spreadsheet: 's', range: 'A1:B2' })).toMatchObject({
    dry_run: true,
    method: 'GET',
    url: 'https://sheets.googleapis.com/v4/spreadsheets/s/values/A1%3AB2',
    body: null,
  })
  expect(await preview(append, { spreadsheet: 's', values: 'x,y' })).toMatchObject({
    dry_run: true,
    url: 'https://sheets.googleapis.com/v4/spreadsheets/s/values/A1:append',
    query_params: [['valueInputOption', 'USER_ENTERED']],
    body: { values: [['x', 'y']] },
  })
  expect(await preview(docsWrite, { document: 'd', text: 'note' })).toMatchObject({
    dry_run: true,
    url: 'https://docs.googleapis.com/v1/documents/d:batchUpdate',
    body: {
      requests: [{ insertText: { endOfSegmentLocation: { segmentId: '' }, text: 'note' } }],
    },
  })
  expect(cells).not.toHaveBeenCalled()
  expect(mocks.appendValues).not.toHaveBeenCalled()
  expect(mocks.appendText).not.toHaveBeenCalled()
})

it('hands back the values of a read as the API answered', async () => {
  vi.spyOn(SheetsClient.prototype, 'readValues').mockImplementation((id: string, range: string) =>
    Promise.resolve(new TextEncoder().encode(`{"range":"${id}!${range}"}`)),
  )
  expect(
    await text(await read(ACCESSOR, [], [], flags({ spreadsheet: 's1', range: 'A1:B2' }))),
  ).toBe('{"range":"s1!A1:B2"}')
})

it.each([
  ['csv', { values: 'a,b,c' }, [['a', 'b', 'c']]],
  ['json', { json_values: '[["x"],["y"]]' }, [['x'], ['y']]],
  ['json-first', { values: 'ignored', json_values: '[[1,true,null]]' }, [[1, true, null]]],
])('takes %s values for append', async (_name, given, values) => {
  const fake = (_tm: unknown, _id: string, _range: string, rows: unknown) =>
    Promise.resolve({ updated: 1, values: rows })
  mocks.appendValues.mockImplementation(fake)
  const out = await text(await append(ACCESSOR, [], [], flags({ spreadsheet: 's1', ...given })))
  expect(JSON.parse(out)).toEqual({ updated: 1, values })
  expect(mocks.appendValues.mock.calls[0]?.slice(1)).toEqual(['s1', 'A1', values])
})

it.each(['not json', '{oops'])(
  'refuses malformed JSON %s before sending a request',
  async (badJson) => {
    const given = flags({ spreadsheet: 's1', values: 'ignored', json_values: badJson })
    await expect(append(ACCESSOR, [], [], given)).rejects.toThrow(/^Invalid JSON: /)
    expect(mocks.appendValues).not.toHaveBeenCalled()
  },
)

it('needs values to append', async () => {
  await expect(append(ACCESSOR, [], [], flags({ spreadsheet: 's1' }))).rejects.toThrow(
    '--values or --json-values',
  )
})

it('appends docs text to the first tab', async () => {
  mocks.appendText.mockResolvedValue({ documentId: 'd1' })
  expect(
    JSON.parse(
      await text(await docsWrite(ACCESSOR, [], [], flags({ document: 'd1', text: 'more' }))),
    ),
  ).toEqual({ documentId: 'd1' })
  expect(mocks.appendText.mock.calls[0]?.slice(1)).toEqual(['d1', 'more'])
})
