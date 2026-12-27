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

import { expect, it, vi } from 'vitest'

import { CARD, KEY, TOKEN, TrelloAccount } from '../../../tests/core/trello/account.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { getBoard, getCard, HttpTrelloTransport } from './transport.ts'

it('reports no HTTP error status for an unexpected card body', async () => {
  const trello = new TrelloAccount(await serve('trello'))
  try {
    await trello.reset()
    await trello.run.answerNext('GET', CARD, 200, [])
    const transport = new HttpTrelloTransport({
      apiKey: KEY,
      apiToken: TOKEN,
      baseUrl: trello.run.url + '/',
    })
    await expect(getCard(transport, 'c1')).rejects.toMatchObject({
      message: 'unexpected response for card c1',
      status: null,
    })
  } finally {
    await trello.close()
  }
})

it('masks credentials echoed in a Trello refusal', async () => {
  const transport = new HttpTrelloTransport({ apiKey: 'test-key', apiToken: 'test-token' })
  vi.stubGlobal('fetch', () =>
    Promise.resolve(new Response('invalid test-key and test-token', { status: 401 })),
  )
  try {
    await expect(getBoard(transport, 'b1')).rejects.toThrow(
      'Trello API error (/boards/b1): HTTP 401: invalid *** and ***',
    )
  } finally {
    vi.unstubAllGlobals()
  }
})
