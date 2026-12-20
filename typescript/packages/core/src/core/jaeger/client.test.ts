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

import { describe, expect, it } from 'vitest'
import {
  HttpJaegerTransport,
  JaegerApiError,
  fetchTraces,
  fetchOperations,
  fetchServices,
  fetchTrace,
  isTraceId,
  type JaegerTransport,
} from './client.ts'

// Captures the fetch init so the request deadline can be asserted, and never
// settles on its own so only the abort can end the request.
class StalledTransport extends HttpJaegerTransport {
  init: RequestInit | undefined
  protected override readonly fetch: typeof fetch = (_url, init) => {
    this.init = init
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new Error('aborted by deadline'))
      })
    })
  }
}

class ResponseTransport extends HttpJaegerTransport {
  constructor(private readonly response: Response) {
    super()
  }

  protected override readonly fetch: typeof fetch = () => Promise.resolve(this.response)
}

class RecordingTransport implements JaegerTransport {
  readonly calls: { path: string; query?: Record<string, string | number | undefined> }[] = []

  constructor(
    private readonly body: unknown,
    private readonly error?: JaegerApiError,
  ) {}

  request(path: string, query?: Record<string, string | number | undefined>): Promise<unknown> {
    this.calls.push({ path, ...(query !== undefined ? { query } : {}) })
    if (this.error !== undefined) return Promise.reject(this.error)
    return Promise.resolve(this.body)
  }
}

describe('jaeger isTraceId', () => {
  it.each([
    ['a'.repeat(32), true],
    ['a'.repeat(16), true],
    ['A'.repeat(32), true],
    ['zzz', false],
    ['a'.repeat(31), false],
    ['a'.repeat(33), false],
    ['', false],
  ])('%s -> %s', (value, valid) => {
    expect(isTraceId(value)).toBe(valid)
  })
})

describe('jaeger fetchTraces window', () => {
  it('always sends an explicit time window', async () => {
    const transport = new RecordingTransport({ result: { resourceSpans: [] } })
    await fetchTraces(transport, 'checkout', { limit: 7 })
    const call = transport.calls[0]
    expect(call?.path).toBe('/api/v3/traces')
    expect(call?.query?.['query.service_name']).toBe('checkout')
    expect(call?.query?.['query.search_depth']).toBe(7)
    expect(call?.query?.['query.start_time_min']).toBe('1970-01-01T00:00:00Z')
    expect(Date.parse(String(call?.query?.['query.start_time_max']))).toBeGreaterThan(0)
  })

  it('forwards the ISO time window', async () => {
    const transport = new RecordingTransport({ result: { resourceSpans: [] } })
    await fetchTraces(transport, 'checkout', {
      fromTimestamp: '2026-01-01T00:00:00Z',
      toTimestamp: '2026-01-02T00:00:00Z',
    })
    expect(transport.calls[0]?.query?.['query.start_time_min']).toBe('2026-01-01T00:00:00Z')
    expect(transport.calls[0]?.query?.['query.start_time_max']).toBe('2026-01-02T00:00:00Z')
  })

  it('propagates api errors', async () => {
    const transport = new RecordingTransport(null, new JaegerApiError('bad request', 400))
    await expect(fetchTraces(transport, 'checkout')).rejects.toBeInstanceOf(JaegerApiError)
  })
})

describe('jaeger request deadline', () => {
  it('aborts a stalled request after the configured timeout', async () => {
    const transport = new StalledTransport({ timeout: 0.01 })
    await expect(transport.request('/api/v3/services')).rejects.toMatchObject({
      name: 'TimeoutError',
    })
    expect(transport.init?.signal).toBeInstanceOf(AbortSignal)
  })
})

describe('jaeger trace documents', () => {
  it('groups by trace id and preserves resources and scopes', async () => {
    const a = 'a'.repeat(32)
    const b = 'b'.repeat(32)
    const first = { traceId: a, name: 'GET /checkout' }
    const second = { traceId: b, name: 'POST /checkout' }
    const child = { traceId: a, name: 'charge-card' }
    const scope = { scope: { name: 'server' }, spans: [first, second, {}, { traceId: 'invalid' }] }
    const checkout = { resource: { attributes: [] }, scopeSpans: [scope] }
    const billing = { scopeSpans: [{ spans: [child] }] }
    const transport = new RecordingTransport({ result: { resourceSpans: [checkout, billing] } })
    const docs = await fetchTraces(transport, 'checkout')
    expect([...docs.keys()]).toEqual([a, b])
    expect(docs.get(a)).toEqual({
      resourceSpans: [{ ...checkout, scopeSpans: [{ ...scope, spans: [first] }] }, billing],
    })
    expect(docs.get(b)).toEqual({
      resourceSpans: [{ ...checkout, scopeSpans: [{ ...scope, spans: [second] }] }],
    })
    expect(await fetchTrace(transport, a)).toEqual(docs.get(a))
  })

  it('distinguishes an empty search from an unavailable route', async () => {
    const empty = new ResponseTransport(
      Response.json({ error: { httpCode: 404, message: 'No traces found' } }, { status: 404 }),
    )
    expect(await fetchTraces(empty, 'checkout')).toEqual(new Map())
    const missing = new ResponseTransport(new Response('page not found', { status: 404 }))
    await expect(fetchTraces(missing, 'checkout')).rejects.toMatchObject({ status: 404 })
  })

  it('distinguishes incomplete responses from empty folders', async () => {
    await expect(fetchServices(new RecordingTransport({}))).rejects.toThrow('services')
    await expect(
      fetchOperations(new RecordingTransport({ operations: {} }), 'checkout'),
    ).rejects.toThrow('operations')
    await expect(fetchTraces(new RecordingTransport({ result: {} }), 'checkout')).rejects.toThrow(
      'resourceSpans',
    )
  })

  it('allows an empty operation list for a known service', async () => {
    const transport = new RecordingTransport({ operations: [] })
    expect(await fetchOperations(transport, 'checkout')).toEqual([])
    expect(transport.calls).toEqual([
      { path: '/api/v3/operations', query: { service: 'checkout' } },
    ])
  })

  it('accepts padded trace ids and refuses unrelated spans', async () => {
    const short = 'a'.repeat(16)
    const doc = {
      resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: short.padStart(32, '0') }] }] }],
    }
    const transport = new RecordingTransport({ result: doc })
    expect(await fetchTrace(transport, short)).toEqual(doc)
    await expect(fetchTrace(transport, 'b'.repeat(32))).rejects.toMatchObject({ status: 404 })
  })
})
