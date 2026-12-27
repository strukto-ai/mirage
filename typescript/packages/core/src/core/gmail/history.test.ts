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

import { afterEach, expect, it, vi } from 'vitest'
import { TokenManager } from '../google/client.ts'
import { currentHistoryId, listHistory } from './history.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

it.each([{}, { historyId: null }, { historyId: '' }])(
  'requires a profile history ID (%j)',
  async (profile) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(profile)))
    const tm = new TokenManager({ accessToken: 'token' })
    await expect(currentHistoryId(tm)).rejects.toThrow('gmail: the profile names no historyId')
  },
)

it('keeps the last history ID across an empty page', async () => {
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ history: [{ id: '11' }], historyId: 12, nextPageToken: 'next' }),
    )
    .mockResolvedValueOnce(Response.json({ history: null, historyId: null, nextPageToken: '' }))
  vi.stubGlobal('fetch', fetchFn)
  const tm = new TokenManager({ accessToken: 'token' })
  expect(await listHistory(tm, '10')).toEqual([[{ id: '11' }], '12'])
  expect(fetchFn).toHaveBeenCalledTimes(2)
  const url = new URL(new Request(fetchFn.mock.calls[1]?.[0] ?? '').url)
  expect(Object.fromEntries(url.searchParams)).toEqual({
    startHistoryId: '10',
    maxResults: '500',
    pageToken: 'next',
  })
})
