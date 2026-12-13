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

import { PathSpec } from '../../types.ts'
import { unsearchedText } from '../../utils/record_search.ts'
import { DOING, TrelloAccount } from '../../../tests/core/trello/account.ts'
import { serve, type JsonValue } from '../../../tests/fixtures/simworld_server.ts'
import { normalizeCard, SEARCHED_FIELDS } from './normalize.ts'
import { SEARCH_LIMIT, filesContaining } from './search.ts'

const WRITE_NOTES: Record<string, unknown> = {
  id: 'c2',
  name: 'Write notes',
  desc: '',
  idBoard: 'b1',
  idList: 'l1',
  url: 'https://trello.test/c/c2/2-ship-it',
}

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

function scope(vfsPath = ''): PathSpec {
  const virtual = vfsPath === '' ? '/trello' : `/trello/${vfsPath}`
  return new PathSpec({ virtual, directory: virtual, vfsPath })
}

// The search's hits over a fresh mount, and each word it asked Trello for;
// `answers` are Trello's replies, in order, in place of the fake's own.
async function ask(
  text: string,
  under = scope(),
  answers: (JsonValue | Uint8Array)[] = [],
): Promise<[PathSpec[] | null, string[]]> {
  await trello.run.recordRequests()
  await trello.answerSearches(...answers)
  const out = await filesContaining(trello.accessor(), text, [under])
  return [out, await trello.searches()]
}

// Twin of python/tests/core/trello/test_search.py.
describe('trello filesContaining', () => {
  it('leaves the name and description out of the unsearched text', () => {
    const kept = unsearchedText(Object.entries(normalizeCard(WRITE_NOTES)), SEARCHED_FIELDS)
    expect(kept).toContain('ship')
    expect(kept).toContain('c2')
    expect(kept).not.toContain('notes')
    expect(kept).not.toContain('write')
  })

  // Trello names the card whose description holds the word; the other holds
  // it inside a link, which Trello's search does not read.
  it('answers what Trello names and what the listing kept', async () => {
    const [out, searched] = await ask('ship')
    expect(out?.map((p) => p.vfsPath)).toEqual([
      `${DOING}/cards/fix_bug__c1/card.json`,
      `${DOING}/cards/Write_notes__c2/card.json`,
    ])
    expect(searched).toEqual(['ship'])
  })

  // Trello's search misses a word inside a link, so the listing keeps it, and
  // each word of a phrase is found in either place.
  it('keeps a word inside a link in the listing', async () => {
    const [out, searched] = await ask('visit wombat')
    expect(out?.map((p) => p.vfsPath)).toEqual([`${DOING}/cards/Docs__c3/card.json`])
    expect(searched).toEqual(['visit', 'wombat'])
  })

  // A read fetches the card as it is now, so the kept text is checked against
  // listings made for the search, not the ones the command walked; a card gone
  // since is not read.
  it('finds a text changed since the listing', async () => {
    const accessor = trello.accessor()
    const named = { cards: [{ id: 'c1' }] }
    const search = async () => {
      await trello.answerSearches(named)
      return filesContaining(accessor, 'numbat', [scope()])
    }
    await search()
    await trello.updateCard('c2', { desc: 'See numbat.io' })
    let out = await search()
    expect(out?.map((p) => p.vfsPath)).toEqual([
      `${DOING}/cards/fix_bug__c1/card.json`,
      `${DOING}/cards/Write_notes__c2/card.json`,
    ])
    await trello.run.execute("DELETE FROM TrelloCard WHERE id IN ('c2', 'c3')")
    out = await search()
    expect(out?.map((p) => p.vfsPath)).toEqual([`${DOING}/cards/fix_bug__c1/card.json`])
  })

  it('names a card scope its own card.json', async () => {
    const [out] = await ask('login', scope(`${DOING}/cards/fix_bug__c1`))
    expect(out?.map((p) => p.vfsPath)).toEqual([`${DOING}/cards/fix_bug__c1/card.json`])
  })

  it.each([
    ['desc', ['c1']],
    ['true', ['c1']],
    ['q4', ['c1']],
    ['login', []],
    ['login', Array.from({ length: SEARCH_LIMIT }, (_, i) => `x${String(i)}`)],
  ])('reads every file for %j', async (text, named) => {
    const [out] = await ask(text, scope(), [{ cards: named.map((id) => ({ id })) }])
    expect(out).toBeNull()
  })

  // A reply that is not a list of cards, or not JSON, is a failed search:
  // c2's link holds "ship", but Trello may have named c1 too.
  it.each<[JsonValue | Uint8Array]>([
    [{ cards: {} }],
    [{}],
    [{ cards: [{ name: 'fix bug' }] }],
    [new TextEncoder().encode('<html>')],
  ])('reads every file for the garbled reply %#', async (reply) => {
    const [out] = await ask('ship', scope(), [reply])
    expect(out).toBeNull()
  })
})
