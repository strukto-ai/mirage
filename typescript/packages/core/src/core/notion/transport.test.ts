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
import { commandScope } from '../../cache/index/scope.ts'
import { DEFAULT_READ_SPEC } from '../../types.ts'
import { HttpNotionTransport } from './transport.ts'
import { NotionAPIError } from './errors.ts'

afterEach(() => {
  vi.unstubAllGlobals()
})

interface RecordedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: string | null
}

function makeHttpTransport(
  responses: { status: number; payload: unknown; headers?: Record<string, string> }[],
): {
  transport: HttpNotionTransport
  requests: RecordedRequest[]
} {
  const requests: RecordedRequest[] = []
  const fakeFetch = (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    requests.push({
      url: input instanceof URL ? input.toString() : typeof input === 'string' ? input : input.url,
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : null,
    })
    const next = responses.shift() ?? { status: 200, payload: {} }
    return Promise.resolve(
      new Response(JSON.stringify(next.payload), {
        status: next.status,
        headers: { 'Content-Type': 'application/json', ...next.headers },
      }),
    )
  }
  const transport = new HttpNotionTransport({ apiKey: 'k-123', baseUrl: 'http://mock/v1' })
  vi.stubGlobal('fetch', fakeFetch)
  return { transport, requests }
}

describe('HttpNotionTransport', () => {
  it('maps API-retrieve-a-page to GET /pages/{id} with auth headers', async () => {
    const { transport, requests } = makeHttpTransport([{ status: 200, payload: { id: 'p1' } }])
    const out = await transport.callTool('API-retrieve-a-page', { page_id: 'p1' })
    expect(out).toEqual({ id: 'p1' })
    expect(requests[0]?.url).toBe('http://mock/v1/pages/p1')
    expect(requests[0]?.method).toBe('GET')
    expect(requests[0]?.headers.Authorization).toBe('Bearer k-123')
    expect(requests[0]?.headers['Notion-Version']).toBe('2025-09-03')
  })

  it('maps API-post-search to POST /search with the args as JSON body', async () => {
    const { transport, requests } = makeHttpTransport([{ status: 200, payload: { results: [] } }])
    await transport.callTool('API-post-search', { page_size: 100 })
    expect(requests[0]?.url).toBe('http://mock/v1/search')
    expect(requests[0]?.method).toBe('POST')
    expect(requests[0]?.body).toBe('{"page_size":100}')
  })

  it('maps API-retrieve-block-children to GET with pagination query params', async () => {
    const { transport, requests } = makeHttpTransport([{ status: 200, payload: { results: [] } }])
    await transport.callTool('API-retrieve-block-children', {
      block_id: 'b1',
      page_size: 100,
      start_cursor: 'c2',
    })
    expect(requests[0]?.url).toBe('http://mock/v1/blocks/b1/children?page_size=100&start_cursor=c2')
  })

  it('maps API-patch-block-children to PATCH /blocks/{id}/children with the body', async () => {
    const { transport, requests } = makeHttpTransport([{ status: 200, payload: { results: [] } }])
    await transport.callTool('API-patch-block-children', {
      block_id: 'b1',
      children: [{ type: 'paragraph' }],
    })
    expect(requests[0]?.url).toBe('http://mock/v1/blocks/b1/children')
    expect(requests[0]?.method).toBe('PATCH')
    expect(requests[0]?.body).toBe('{"children":[{"type":"paragraph"}]}')
  })

  it('maps API-create-a-comment to POST /comments with the args as JSON body', async () => {
    const { transport, requests } = makeHttpTransport([{ status: 200, payload: { id: 'c1' } }])
    await transport.callTool('API-create-a-comment', { parent: { page_id: 'p1' } })
    expect(requests[0]?.url).toBe('http://mock/v1/comments')
    expect(requests[0]?.method).toBe('POST')
    expect(requests[0]?.body).toBe('{"parent":{"page_id":"p1"}}')
  })

  it('masks credentials in the error message and code', async () => {
    const { transport } = makeHttpTransport([
      { status: 401, payload: { message: 'invalid k-123 and other-secret', code: 'k-123' } },
    ])
    await expect(
      transport.request({
        method: 'GET',
        path: '/users/me',
        headers: { Authorization: 'Bearer other-secret' },
      }),
    ).rejects.toMatchObject({
      message: 'invalid *** and ***',
      code: '***',
    })
  })

  it('never reuses or replaces default answers for a request with custom headers', async () => {
    const { transport, requests } = makeHttpTransport([
      { status: 200, payload: { id: 'default' } },
      { status: 200, payload: { id: 'other' } },
    ])
    transport.answers.govern(DEFAULT_READ_SPEC)
    const call = { method: 'GET', path: '/users/me' } as const
    await commandScope(async () => {
      expect(await transport.request(call)).toEqual({ id: 'default' })
      const headers = { authorization: 'Bearer alternate' }
      expect(await transport.request({ ...call, headers })).toEqual({ id: 'other' })
      expect(await transport.request(call)).toEqual({ id: 'default' })
    })
    expect(requests).toHaveLength(2)
    expect(new Headers(requests[1]?.headers).get('authorization')).toBe('Bearer alternate')
  })

  it('throws NotionAPIError with status and code on HTTP errors', async () => {
    const { transport } = makeHttpTransport([
      { status: 404, payload: { message: 'not found', code: 'object_not_found' } },
    ])
    const err = await transport
      .callTool('API-retrieve-a-page', { page_id: 'x' })
      .catch((e: unknown) => e)
    expect(err).toBeInstanceOf(NotionAPIError)
    expect((err as NotionAPIError).status).toBe(404)
    expect((err as NotionAPIError).code).toBe('object_not_found')
    expect((err as NotionAPIError).message).toBe('not found')
  })

  it('rejects unsupported tool names', async () => {
    const { transport } = makeHttpTransport([])
    await expect(transport.callTool('API-unknown', {})).rejects.toThrow(/unsupported Notion tool/)
  })
})

it('honors Retry-After and bounds repeated rate limits', async () => {
  vi.useFakeTimers()
  try {
    const { transport, requests } = makeHttpTransport([
      { status: 429, headers: { 'Retry-After': '2' }, payload: { message: 'slow' } },
      { status: 200, payload: { id: 'p' } },
    ])
    const response = transport.callTool('API-retrieve-a-page', { page_id: 'p' })
    await vi.advanceTimersByTimeAsync(1999)
    expect(requests).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await response).toEqual({ id: 'p' })
    expect(requests).toHaveLength(2)
    const limited = makeHttpTransport(
      Array.from({ length: 4 }, () => ({ status: 429, payload: { message: 'slow' } })),
    )
    const refused = expect(
      limited.transport.callTool('API-retrieve-a-page', { page_id: 'p' }),
    ).rejects.toThrow('slow')
    await vi.runAllTimersAsync()
    await refused
    expect(limited.requests).toHaveLength(4)
  } finally {
    vi.useRealTimers()
  }
})
