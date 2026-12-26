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
import { GWS, googleApiClient } from './index.ts'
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

const CLIENT = googleApiClient({ clientId: 'cid', refreshToken: 'rt' } as GoogleConfig)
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
    const result = await leaf(CLIENT, [], [], flags({ ...given, dry_run: true }))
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

it('prints JSON for a read even with a table format', async () => {
  vi.spyOn(SheetsClient.prototype, 'readValues').mockImplementation((id: string, range: string) =>
    Promise.resolve(new TextEncoder().encode(`{"range":"${id}!${range}"}`)),
  )
  expect(
    await text(
      await read(CLIENT, [], [], flags({ spreadsheet: 's1', range: 'A1:B2', format: 'table' })),
    ),
  ).toBe('{\n  "range": "s1!A1:B2"\n}\n')
})

it.each([
  ['csv', { values: 'a,b,c' }, [['a', 'b', 'c']]],
  ['empty-cell', { values: '' }, [['']]],
  ['absent', {}, []],
  ['empty-list', { json_values: '[]' }, []],
  ['row', { json_values: '["a","b"]' }, [['a', 'b']]],
  ['json', { json_values: '[["x"],["y"]]' }, [['x'], ['y']]],
  ['json-first', { values: 'ignored', json_values: '[["1","true",""]]' }, [['1', 'true', '']]],
])('takes %s values for append', async (_name, given, values) => {
  mocks.appendValues.mockResolvedValue({ updated: 1 })
  const result = await append(CLIENT, [], [], flags({ spreadsheet: 's1', ...given }))
  if (result === null) throw new Error('expected a result tuple')
  expect(await text(result)).toBe('{\n  "updated": 1\n}\n')
  expect(await result[1].stderrStr()).toBe('')
  expect(mocks.appendValues.mock.calls[0]?.slice(1)).toEqual(['s1', 'A1', values])
})

it.each(['not json', '', '{}', '[[1,true,null]]', '["a",["b"]]'])(
  'warns and sends an empty list for invalid rows %s',
  async (badJson) => {
    mocks.appendValues.mockResolvedValue({})
    const given = flags({ spreadsheet: 's1', values: 'ignored', json_values: badJson })
    const result = await append(CLIENT, [], [], given)
    if (result === null) throw new Error('expected a result tuple')
    expect(result[1].exitCode).toBe(0)
    expect(await result[1].stderrStr()).toBe(
      'Warning: --json-values is not valid JSON; expected an array or array-of-arrays\n',
    )
    expect(mocks.appendValues).toHaveBeenCalledExactlyOnceWith(CLIENT.tokenManager, 's1', 'A1', [])
  },
)

it('appends docs text to the first tab', async () => {
  mocks.appendText.mockResolvedValue({ documentId: 'd1' })
  expect(
    await text(
      await docsWrite(CLIENT, [], [], flags({ document: 'd1', text: 'more', format: 'csv' })),
    ),
  ).toBe('{\n  "documentId": "d1"\n}\n')
  expect(mocks.appendText.mock.calls[0]?.slice(1)).toEqual(['d1', 'more'])
})
