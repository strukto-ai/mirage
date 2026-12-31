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

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { TrelloClient } from '../../../../core/trello/client.ts'
import { materialize } from '../../../../io/types.ts'
import { BOARDS, TrelloAccount } from '../../../../../tests/core/trello/account.ts'
import { serve } from '../../../../../tests/fixtures/simworld_server.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import { TRELLO } from './index.ts'
import { type CommandFn } from '../../../types.ts'

const DEC = new TextDecoder()

const BOARD_READS = ['board show', 'board members', 'list list', 'label list']

let origin = ''
let trello: TrelloAccount

beforeAll(async () => {
  origin = await serve('trello')
})

beforeEach(async () => {
  trello = new TrelloAccount(origin)
  await trello.reset()
})

afterEach(async () => {
  await trello.close()
})

function leaf(path: string): CommandFn {
  const fn = TRELLO.handlers[path]?.fn
  if (fn === null || fn === undefined) throw new Error(`trello ${path} has no handler`)
  return fn
}

async function run(path: string, client: TrelloClient, texts: string[]): Promise<string> {
  const result = await leaf(path)(client, [], texts, context())
  if (result === null) throw new Error(`trello ${path} returned nothing`)
  return DEC.decode(await materialize(result[0]))
}

// Mirrors python's tests/commands/cli/builtin/trello/test_reads.py.
describe('trello reads hold the configured scope', () => {
  it('refuses bad operands before the first request', async () => {
    const client = trello.client()
    for (const path of [...BOARD_READS, 'card list', 'card show', 'card comments']) {
      for (const args of [[], [''], ['b1', 'extra']]) {
        await expect(run(path, client, args)).rejects.toThrow('expected one')
      }
    }
    await expect(run('board list', client, ['extra'])).rejects.toThrow('expected no arguments')
    expect(await trello.run.requests()).toEqual([])
  })

  it('a board read inside the scope is answered', async () => {
    const client = trello.client()
    const board = JSON.parse(await run('board show', client, ['b1'])) as { board_name: string }
    const members = JSON.parse(await run('board members', client, ['b1'])) as unknown[]
    const lists = JSON.parse(await run('list list', client, ['b1'])) as unknown[]
    const labels = JSON.parse(await run('label list', client, ['b1'])) as unknown[]
    const cards = JSON.parse(await run('card list', client, ['l1'])) as unknown[]
    const comments = JSON.parse(await run('card comments', client, ['c1'])) as unknown[]
    expect(board.board_name).toBe('Roadmap')
    expect(members).toHaveLength(2)
    expect(lists).toHaveLength(2)
    expect(labels).toHaveLength(1)
    expect(cards).toHaveLength(3)
    expect(comments).toHaveLength(2)
  })

  it('board list shows only the boards the scope covers', async () => {
    const client = trello.client({ workspaceId: 'w1', boardIds: ['b1'] })
    const boards = JSON.parse(await run('board list', client, [])) as {
      board_name: string
    }[]
    expect(boards.map((b) => b.board_name)).toEqual(['Roadmap'])
    expect(await trello.paths(BOARDS)).toEqual(['/organizations/w1/boards'])
  })

  // The refusal comes before any read: the fake sees no request at all.
  for (const path of BOARD_READS) {
    it(`${path} refuses a board outside the scope`, async () => {
      const client = trello.client({ boardIds: ['b1'] })
      await expect(run(path, client, ['b3'])).rejects.toThrow(
        /^board b3 is outside the configured scope$/,
      )
      expect(await trello.run.requests()).toEqual([])
    })
  }

  it('card list refuses a list on a board outside the scope', async () => {
    const client = trello.client({ boardIds: ['b1'] })
    await expect(run('card list', client, ['l9'])).rejects.toThrow(
      /^list l9 is outside the configured scope$/,
    )
  })

  for (const path of ['card show', 'card comments']) {
    it(`${path} refuses a card on a board outside the scope`, async () => {
      const client = trello.client({ workspaceId: 'w1' })
      await expect(run(path, client, ['c5'])).rejects.toThrow(
        /^card c5 is outside the configured scope$/,
      )
    })
  }

  it('a card read inside the scope is answered', async () => {
    const client = trello.client({ boardIds: ['b1'] })
    const card = JSON.parse(await run('card show', client, ['c1'])) as {
      card_name: string
    }
    expect(card.card_name).toBe('fix bug')
  })
})
