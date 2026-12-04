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
import { HubSpotAccessor } from '../../accessor/hubspot.ts'
import { hubspotCall, listOwners } from './client.ts'
import { HubSpotConfig } from './config.ts'

const accessor = new HubSpotAccessor(HubSpotConfig.parse({ token: 'pat' }) as HubSpotConfig)

afterEach(() => {
  vi.unstubAllGlobals()
})

it('follows the pages of owners', async () => {
  const pages = [
    { results: [{ id: '1' }], paging: { next: { after: '9' } } },
    { results: [{ id: '2' }] },
  ]
  const asked: string[] = []
  vi.stubGlobal('fetch', (url: string | URL) => {
    asked.push(String(url))
    return Promise.resolve(Response.json(pages.shift()))
  })
  expect((await listOwners(accessor)).map((row) => row.id)).toEqual(['1', '2'])
  expect(asked[1]).toContain('after=9')
})

it('says why a call was refused', async () => {
  const replies = [
    Response.json({ message: 'no scope' }, { status: 403 }),
    new Response('no', { status: 403, statusText: 'Forbidden' }),
  ]
  vi.stubGlobal('fetch', () => Promise.resolve(replies.shift()))
  await expect(hubspotCall(accessor, 'GET', '/x')).rejects.toThrow('403 no scope')
  await expect(hubspotCall(accessor, 'GET', '/x')).rejects.toThrow('403 Forbidden')
})
