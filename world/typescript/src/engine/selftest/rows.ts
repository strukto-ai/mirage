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
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { command } from '../../client/process.ts'
import { Run } from '../../client/run.ts'
import { ROWS_PATH } from '../reset.ts'
import { start } from '../serve.ts'
import { DEFAULT_TENANT } from '../tenant.ts'
import type { JsonValue } from '../types.ts'
import { FIXTURES, selftestFake } from './fake.ts'

export async function runRowsTests(): Promise<void> {
  const [, argv] = command('selftest', 'worlds')
  assert.equal(
    argv[argv.indexOf('--fixture-root') + 1],
    resolve('worlds'),
    "a relative fixture root is the caller's, whatever folder the fake runs in",
  )
  const started = await start(selftestFake, { fixtureRoot: FIXTURES })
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

    const typed = [{ id: 'crd_t', boardId: 'brd_1', title: 7 }]
    assert.equal((await put({ cards: typed })).status, 400, 'a text column takes text')
    const short = [{ id: 'crd_s', title: 'no board' }]
    assert.equal((await put({ cards: short })).status, 400, 'a row states its required columns')
    assert.deepEqual(await titles(), ['fig'])

    const board = { id: 'brd_1', name: 'Main', cards: [{ id: 'crd_n', title: 'nested' }] }
    assert.equal((await put({ boards: [board] })).status, 200)
    assert.deepEqual(await titles(), ['nested'], 'nested children replace their own table too')
    const twice = { ...board, cards: [{ id: 'crd_n', boardId: 'brd_2', title: 'nested' }] }
    assert.equal((await put({ boards: [twice] })).status, 400, 'a nested row is under one parent')
    assert.equal((await put({ boards: [{ ...board, cards: [] }] })).status, 200)
    assert.deepEqual(
      await titles(),
      [],
      'an empty nested list clears its table as a top-level one does',
    )

    assert.equal((await put({ cards: [] })).status, 200)
    assert.deepEqual(await titles(), [])
    assert.equal((await put({ planets: [] })).status, 400)
    assert.equal((await put([])).status, 400)
    assert.equal((await put({}, 'POST')).status, 405)

    // Rows into a run nothing has touched yet: the tenant is seeded and has
    // its state, so a snapshot taken now keeps it.
    const fresh = await fetch(`${started.endpoint}/_run/b${ROWS_PATH}`, {
      method: 'PUT',
      body: JSON.stringify({ cards }),
    })
    assert.equal(fresh.status, 200)
    const state = started.runtime.state('b')
    assert.ok(state.isSeeded(DEFAULT_TENANT))
    assert.deepEqual(state.names(), [DEFAULT_TENANT], 'a seeded tenant is one a snapshot keeps')
  } finally {
    await started.close()
  }

  // No fixture root is an empty world, which a run's own helpers fill.
  const empty = await start(selftestFake, {})
  const root = empty.runtime.fixtureRoot
  const run = new Run(empty.endpoint, {})
  const names = async (): Promise<string[]> =>
    (await run.call<{ boards: { name: string }[] }>('GET', '/boards')).boards.map((b) => b.name)
  try {
    await run.replaceRows({ boards: [{ id: 'brd_1', name: 'Main' }] })
    assert.deepEqual(await names(), ['Main'])
    await run.runClock('2030-01-01T00:00:00.000Z')
    await run.reset()
    assert.deepEqual(await names(), [], 'a reset is back to the world the fake started on')
    const refused = await run.request('POST', '/reset', { json: { fixture: 'other' } })
    assert.equal(refused.status, 400, 'an empty world has no other fixture to name')
  } finally {
    await run.close()
    await empty.close()
  }
  assert.ok(!existsSync(root), 'the empty world goes with the fake')
}
