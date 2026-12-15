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

import { CARD, TrelloAccount } from '../../../../../tests/core/trello/account.ts'
import { serve } from '../../../../../tests/fixtures/simworld_server.ts'
import { requireBoard, requireCard, requireList } from './scope.ts'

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

// Mirrors python's tests/commands/cli/builtin/trello/test_scope.py.
describe('trello id scope guards', () => {
  it('admit every id on an unnarrowed install without a call', async () => {
    const accessor = trello.accessor()
    await requireBoard(accessor, 'b_any')
    await requireList(accessor, 'l_any')
    await requireCard(accessor, 'c_any')
    expect(await trello.run.requests()).toEqual([])
  })

  it('admit an id on a board in scope', async () => {
    const accessor = trello.accessor({ boardIds: ['b1'] })
    await requireBoard(accessor, 'b1')
    await requireList(accessor, 'l1')
    await requireCard(accessor, 'c1')
    expect(await trello.run.requests()).toEqual(['GET /lists/l1', 'GET /cards/c1'])
  })

  // Trello names every card's board; an answer without one is refused rather
  // than taken for a card in scope.
  it('refuse a record without a board', async () => {
    await trello.run.answerNext('GET', CARD, 200, { id: 'c1' })
    const accessor = trello.accessor({ boardIds: ['b1'] })
    await expect(requireCard(accessor, 'c1')).rejects.toThrow(
      /^card c1 is outside the configured scope$/,
    )
  })
})
