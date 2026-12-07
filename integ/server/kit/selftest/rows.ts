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
import { ROWS_PATH } from '../typescript/reset.ts'
import { start } from '../typescript/serve.ts'
import type { JsonValue } from '../typescript/types.ts'
import { selftestFake } from './fake.ts'

export async function runRowsTests(): Promise<void> {
  const started = await start(selftestFake, 0)
  const at = `${started.endpoint}/_run/a`
  const put = (body: JsonValue, method = 'PUT'): Promise<Response> =>
    fetch(`${at}${ROWS_PATH}`, { method, body: JSON.stringify(body) })
  const titles = async (): Promise<string[]> => {
    const answer = await fetch(`${at}/boards/brd_1/cards`)
    return ((await answer.json()) as { cards: { title: string }[] }).cards.map((c) => c.title)
  }
  try {
    await started.runtime.reset({ run: 'a' })
    assert.deepEqual(await titles(), ['zebra', 'apple', 'mango'])

    const cards = [{ id: 'crd_f', boardId: 'brd_1', title: 'fig' }]
    const answer = await put({ cards })
    assert.equal(answer.status, 200)
    assert.deepEqual(await answer.json(), { Card: 1 })
    assert.deepEqual(await titles(), ['fig'])
    const boards = (await (await fetch(`${at}/boards`)).json()) as { boards: JsonValue[] }
    assert.equal(boards.boards.length, 2, 'a table the body does not name keeps its rows')

    const misspelled = [{ id: 'crd_k', boardId: 'brd_1', titel: 'kiwi' }]
    assert.equal((await put({ cards: [...cards, ...misspelled] })).status, 400)
    assert.deepEqual(await titles(), ['fig'], 'a bad row leaves the table as it was')

    const elsewhere = [{ id: 'crd_o', boardId: 'brd_1', title: 'olive', tenant: 'other' }]
    assert.equal((await put({ cards: elsewhere })).status, 400, 'a row names its own tenant')
    assert.deepEqual(await titles(), ['fig'])
    const raw = await fetch(`${at}${ROWS_PATH}`, { method: 'PUT', body: '{"cards": [' })
    assert.equal(raw.status, 400, 'a body that is not JSON is the caller mistake')

    const board = { id: 'brd_1', name: 'Main', cards: [{ id: 'crd_n', title: 'nested' }] }
    assert.equal((await put({ boards: [board] })).status, 200)
    assert.deepEqual(await titles(), ['nested'], 'nested children replace their own table too')

    assert.equal((await put({ cards: [] })).status, 200)
    assert.deepEqual(await titles(), [])
    assert.equal((await put({ planets: [] })).status, 400)
    assert.equal((await put([])).status, 400)
    assert.equal((await put({}, 'POST')).status, 405)
  } finally {
    await started.close()
  }
}
