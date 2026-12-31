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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { LangfuseApiError } from './errors.ts'
import { fetchPrompts, fetchTraces, HttpLangfuseTransport } from './transport.ts'
import { answering } from '../../../tests/core/langfuse/fake.ts'

const TRANSPORT = new HttpLangfuseTransport({
  publicKey: 'pk',
  secretKey: 'sk',
  host: 'http://lf/',
})

function answers(body: string, status = 200): ReturnType<typeof vi.fn<typeof fetch>> {
  const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status }))
  vi.stubGlobal('fetch', send)
  return send
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('HttpLangfuseTransport', () => {
  it('signs in and leaves out what is unset', async () => {
    const page = { data: [{ name: 'a b' }], meta: { page: 1, totalPages: 1 } }
    const send = answers(JSON.stringify(page))
    expect(await fetchPrompts(TRANSPORT)).toEqual([{ name: 'a b' }])
    const [url, init] = send.mock.calls[0] ?? []
    expect(url).toBe('http://lf/api/public/v2/prompts?page=1&limit=100')
    expect(init?.headers).toMatchObject({ Authorization: `Basic ${btoa('pk:sk')}` })
  })

  it.each([
    [401, '{"message": "Invalid credentials"}', 'Invalid credentials'],
    [502, '<html>', 'Langfuse API error: HTTP 502'],
    [404, '{"error": "x"}', 'Langfuse API error: HTTP 404'],
  ])('words a %i with the message the API gave, or its status', async (status, body, message) => {
    answers(body, status)
    await expect(fetchPrompts(TRANSPORT)).rejects.toEqual(new LangfuseApiError(message, status))
  })

  it('refuses an answer that is not JSON', async () => {
    answers('<p>')
    await expect(fetchPrompts(TRANSPORT)).rejects.toThrow('Langfuse API: invalid JSON')
  })
})

it.each([
  ['2026-01-01', '2026-01-01T00:00:00.000Z'],
  ['2026-01-01T02:00:00+02:00', '2026-01-01T00:00:00.000Z'],
  ['2026-01-01T00:00:00', '2026-01-01T00:00:00.000Z'],
  ['', undefined],
  [undefined, undefined],
])('sends the lower bound %j as a full time', async (fromTimestamp, sent) => {
  const request = vi.fn().mockResolvedValue({ data: [], meta: {} })
  const { transport } = answering({ request })
  await fetchTraces(transport, { fromTimestamp })
  const query = request.mock.calls[0]?.[1] as Record<string, unknown>
  expect(query.fromStartTime).toBe(sent)
})
