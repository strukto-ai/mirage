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
import { ROWS_PATH } from '../rows.ts'
import { start } from '../serve.ts'
import { DEFAULT_TENANT } from '../tenant.ts'
import type { JsonValue } from '../types.ts'
import { FIXTURES, selftestSim } from './sim.ts'

export async function runRowsTests(): Promise<void> {
  const [, argv] = command('selftest', 'worlds')
  assert.equal(
    argv[argv.indexOf('--fixture-root') + 1],
    resolve('worlds'),
    "a relative fixture root is the caller's, whatever folder the sim runs in",
  )
  const started = await start(selftestSim, { fixtureRoot: FIXTURES })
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
    assert.equal((await put({}, 'PATCH')).status, 405)
    assert.equal((await fetch(`${at}${ROWS_PATH}`)).status, 405, 'a read names its table')

    // Rows read, added, changed and removed in place, through the run's own
    // calls: the tenant is the request's and every other row stays.
    const mine = new Run(started.endpoint, {}, 'a')
    try {
      await mine.reset()
      assert.deepEqual(await mine.rows('cards'), [
        { id: 'crd_z', boardId: 'brd_1', title: 'zebra', seq: 0, createdAt: null },
        { id: 'crd_a', boardId: 'brd_1', title: 'apple', seq: 1, createdAt: null },
        { id: 'crd_m', boardId: 'brd_1', title: 'mango', seq: 2, createdAt: null },
      ])
      assert.deepEqual(
        (await mine.rows('Card', { id: ['crd_a', 'crd_m'] })).map((row) => row.title),
        ['apple', 'mango'],
        'a table answers to its own name too, and a list matches any of its values',
      )
      assert.deepEqual(await mine.rows('cards', { seq: 1, boardId: 'brd_1' }), [
        { id: 'crd_a', boardId: 'brd_1', title: 'apple', seq: 1, createdAt: null },
      ])

      await mine.addRows({ cards: [{ id: 'crd_k', boardId: 'brd_1', title: 'kiwi' }] })
      assert.deepEqual(await titles(), ['zebra', 'apple', 'mango', 'kiwi'])
      assert.deepEqual(
        (await mine.rows('cards', { id: 'crd_k' })).map((row) => row.seq),
        [3],
        'an added row that states no seq goes after the last',
      )
      const again = await mine.request('POST', ROWS_PATH, {
        json: {
          cards: [
            { id: 'crd_p', boardId: 'brd_1', title: 'pear' },
            { id: 'crd_k', boardId: 'brd_1', title: 'twin' },
          ],
        },
      })
      assert.equal(again.status, 400, 'a row whose key is taken is refused')
      assert.deepEqual(await titles(), ['zebra', 'apple', 'mango', 'kiwi'], 'and none is added')

      // Rows nested under an added row go after their own table's last too,
      // on one count over every row of that table the call states. A row that
      // states its own seq takes its turn in the count all the same.
      const later = {
        id: 'brd_9',
        name: 'Later',
        cards: [
          { id: 'crd_x', title: 'x' },
          { id: 'crd_y', title: 'y' },
        ],
      }
      await mine.addRows({
        boards: [later],
        cards: [
          { id: 'crd_w', boardId: 'brd_9', title: 'w', seq: 6 },
          { id: 'crd_v', boardId: 'brd_9', title: 'v' },
        ],
      })
      assert.deepEqual(
        (await mine.rows('cards', { boardId: 'brd_9' })).map((row) => [row.id, row.seq]),
        [
          ['crd_x', 4],
          ['crd_y', 5],
          ['crd_w', 6],
          ['crd_v', 7],
        ],
      )
      assert.equal(await mine.removeRows('cards', { boardId: 'brd_9' }), 4)
      assert.equal(await mine.removeRows('boards', { id: 'brd_9' }), 1)

      assert.equal(
        await mine.changeRows('cards', { id: 'crd_k' }, { title: 'kumquat', seq: -1 }),
        1,
      )
      assert.deepEqual(await titles(), ['kumquat', 'zebra', 'apple', 'mango'])
      assert.equal(await mine.changeRows('cards', { id: 'crd_none' }, { title: 'nobody' }), 0)
      assert.equal(await mine.changeRows('cards', { id: 'crd_k' }, { createdAt: '2030-01-01' }), 1)
      assert.equal(await mine.changeRows('cards', { id: 'crd_k' }, { createdAt: null }), 1)
      for (const [where, values, why] of [
        [{ id: 'crd_k' }, { titel: 'typo' }, 'a column the table has not'],
        [{ id: 'crd_k' }, { title: 7 }, 'a value of another type'],
        [{ id: 'crd_k' }, { title: null }, 'no value for a required column'],
        [{ id: 'crd_k' }, { tenant: 'other' }, "another tenant's name"],
        [{ ident: 'crd_k' }, { title: 'x' }, 'a match on a column the table has not'],
        [{ seq: 'first' }, { title: 'x' }, 'a match of another type'],
        [{ tenant: 'default' }, { title: 'x' }, 'a match on the tenant'],
      ] as const) {
        const refused = await mine.request(
          'PATCH',
          `${ROWS_PATH}/cards?${String(new URLSearchParams(where as Record<string, string>))}`,
          { json: values },
        )
        assert.equal(refused.status, 400, `${why} is refused`)
      }
      assert.deepEqual(await titles(), ['kumquat', 'zebra', 'apple', 'mango'])
      assert.equal((await mine.request('GET', `${ROWS_PATH}/planets`)).status, 400)
      assert.equal((await mine.request('POST', `${ROWS_PATH}/cards`, { json: {} })).status, 405)

      assert.equal(await mine.removeRows('cards', { id: ['crd_k', 'crd_z'] }), 2)
      assert.deepEqual(await titles(), ['apple', 'mango'])
      const other = new Run(started.endpoint, { 'x-simworld-tenant': 'other' }, 'a')
      try {
        await other.addRows({ boards: [{ id: 'brd_1', name: 'Theirs' }] })
        await other.addRows({ cards: [{ id: 'crd_a', boardId: 'brd_1', title: 'theirs' }] })
        assert.equal(await other.changeRows('cards', {}, { title: 'still theirs' }), 1)
        assert.equal(await mine.removeRows('cards'), 2, 'every row of the tenant, and no other')
        assert.deepEqual(
          (await other.rows('cards')).map((row) => row.title),
          ['still theirs'],
        )
      } finally {
        await other.close(false)
      }

      const asking = [{ id: 'crd_d', boardId: 'brd_1', title: 'derive me' }]
      const added = await mine.request('POST', ROWS_PATH, { json: { cards: asking } })
      assert.deepEqual(await added.json(), { Card: 1 }, 'what the sim derives is not in the answer')
      assert.deepEqual(
        (await mine.rows('cards')).map((row) => row.createdAt),
        ['derived'],
        "a rows call runs the sim's own step on what it wrote",
      )

      // Rows the sim refuses take the whole call back, with what the sim had
      // derived from them by then.
      const refused = [
        { id: 'crd_e', boardId: 'brd_1', title: 'derive me' },
        { id: 'crd_r', boardId: 'brd_1', title: 'refuse me' },
      ]
      const held = await mine.rows('cards')
      for (const method of ['POST', 'PUT']) {
        const answer = await mine.request(method, ROWS_PATH, { json: { cards: refused } })
        assert.equal(answer.status, 500)
        assert.deepEqual(await mine.rows('cards'), held, `${method} of refused rows writes none`)
      }
      const retitled = await mine.request('PATCH', `${ROWS_PATH}/cards?id=crd_d`, {
        json: { title: 'refuse me' },
      })
      assert.equal(retitled.status, 500)
      assert.deepEqual(await mine.rows('cards'), held, 'a refused change is not made')
      const stuck = await mine.call<{ id: string }>('POST', '/boards/brd_1/cards', {
        json: { title: 'refuse me' },
      })
      const both = await mine.rows('cards')
      assert.equal((await mine.request('DELETE', `${ROWS_PATH}/cards?id=crd_d`)).status, 500)
      assert.deepEqual(await mine.rows('cards'), both, 'a refused removal removes none')
      assert.equal(await mine.removeRows('cards', { id: stuck.id }), 1)

      // A table keyed by a number of its own is changed like any other, and a
      // whole number past the 64 bits SQLite holds is the caller's mistake.
      await mine.addRows({
        tallies: [
          { cardId: 'crd_d', votes: '9007199254740993' },
          { cardId: 'crd_z', votes: 2 },
        ],
      })
      const most = '9223372036854775807'
      assert.equal(await mine.changeRows('tallies', { cardId: 'crd_d' }, { votes: most }), 1)
      assert.deepEqual(await mine.rows('tallies', { votes: most }), [
        { pk: 1, cardId: 'crd_d', votes: most },
      ])
      for (const past of ['9223372036854775808', '-9223372036854775809']) {
        const asked = await mine.request('GET', `${ROWS_PATH}/tallies?votes=${past}`)
        assert.equal(asked.status, 400, `no row is asked for by ${past}`)
        const stating = await mine.request('POST', ROWS_PATH, {
          json: { tallies: [{ cardId: 'crd_p', votes: past }] },
        })
        assert.equal(stating.status, 400, `no row states ${past}`)
      }
      const wide = await mine.request('POST', ROWS_PATH, {
        json: { tallies: [{ cardId: 'crd_p', votes: 2 ** 63 }] },
      })
      assert.equal(wide.status, 400, 'nor as a number, which SQLite would keep as a REAL')
      await mine.addRows({ tallies: [{ cardId: 'crd_m', votes: -(2 ** 63) }] })
      assert.deepEqual(
        (await mine.rows('tallies', { cardId: 'crd_m' })).map((row) => row.votes),
        ['-9223372036854775808'],
        'the least whole number of 64 bits, stated as a number, reads back whole',
      )
      assert.equal(await mine.removeRows('tallies', { cardId: 'crd_m' }), 1)
      await mine.addRows({ tallies: [{ pk: 2 ** 53, cardId: 'crd_w', votes: 2 ** 62 }] })
      assert.equal(
        await mine.changeRows('tallies', { cardId: 'crd_w' }, { votes: 3 }),
        1,
        'a row whose own number passes what a JavaScript number carries is changed too',
      )
      assert.equal(
        await mine.changeRows('tallies', { pk: '9007199254740993' }, { votes: 4 }),
        0,
        'and is not matched by the number one past its own',
      )
      assert.equal(await mine.removeRows('tallies', { pk: '9007199254740992' }), 1)
      assert.equal(await mine.removeRows('tallies'), 2)

      // Tables put in place whole number each list from 0, as a reset does.
      await mine.replaceRows({
        boards: [
          { id: 'brd_1', name: 'One', cards: [{ id: 'crd_1', title: 'one' }] },
          { id: 'brd_2', name: 'Two', cards: [{ id: 'crd_2', title: 'two' }] },
        ],
      })
      assert.deepEqual(
        (await mine.rows('cards')).map((row) => [row.id, row.seq]),
        [
          ['crd_1', 0],
          ['crd_2', 0],
        ],
      )
    } finally {
      await mine.close(false)
    }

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
  const empty = await start(selftestSim, {})
  const root = empty.runtime.fixtureRoot
  const run = new Run(empty.endpoint, {})
  const names = async (): Promise<string[]> =>
    (await run.call<{ boards: { name: string }[] }>('GET', '/boards')).boards.map((b) => b.name)
  try {
    await run.replaceRows({ boards: [{ id: 'brd_1', name: 'Main' }] })
    assert.deepEqual(await names(), ['Main'])
    await run.runClock('2030-01-01T00:00:00.000Z')
    await run.reset()
    assert.deepEqual(await names(), [], 'a reset is back to the world the sim started on')
    const refused = await run.request('POST', '/reset', { json: { fixture: 'other' } })
    assert.equal(refused.status, 400, 'an empty world has no other fixture to name')
  } finally {
    await run.close()
    await empty.close()
  }
  assert.ok(!existsSync(root), 'the empty world goes with the sim')
}
