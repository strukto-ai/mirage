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

import { describe, expect, it, vi } from 'vitest'
import { JaegerAccessor } from '../../../accessor/jaeger.ts'
import { LISTING_TRUST_WINDOW } from '../../../cache/index/constants.ts'
import { commandScope } from '../../../cache/index/scope.ts'
import { PathSpec, ReadPolicy } from '../../../types.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { JaegerApiError, type JaegerTransport } from '../client.ts'
import { read } from './read.ts'
import { readdir } from './readdir.ts'
import type { JaegerConfig } from '../../../vfs/jaeger/config.ts'

const TRACE_A = 'a'.repeat(32)

interface Call {
  path: string
  query?: Record<string, string | number | undefined>
}

class RecordingTransport implements JaegerTransport {
  readonly calls: Call[] = []

  constructor(private readonly bodies: Record<string, unknown>) {}

  request(path: string, query?: Record<string, string | number | undefined>): Promise<unknown> {
    this.calls.push(query === undefined ? { path } : { path, query })
    const body = this.bodies[path]
    if (body === undefined) return Promise.resolve({ operations: [] })
    return Promise.resolve(body)
  }
}

function accessor(transport: JaegerTransport, config: JaegerConfig = {}) {
  return new JaegerAccessor(transport, config)
}

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: stripSlash(virtual) })
}

const DEC = new TextDecoder()
const SERVICES = { '/api/v3/services': { services: ['checkout'] } }

function traceDoc(traceId: string, service: string) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
        scopeSpans: [{ spans: [{ traceId, name: 'GET /cart' }] }],
      },
    ],
  }
}

class ThrowingTransport implements JaegerTransport {
  constructor(private readonly status: number) {}

  request(path: string): Promise<unknown> {
    if (path === '/api/v3/services') return Promise.resolve({ services: ['checkout'] })
    return Promise.reject(new JaegerApiError('boom', this.status))
  }
}

describe('jaeger read', () => {
  it('renders a trace document', async () => {
    const doc = traceDoc(TRACE_A, 'checkout')
    const transport = new RecordingTransport({
      ...SERVICES,
      [`/api/v3/traces/${TRACE_A}`]: { result: doc },
    })
    const bytes = await read(accessor(transport), spec(`/services/checkout/traces/${TRACE_A}.json`))
    expect(JSON.parse(DEC.decode(bytes))).toEqual(doc)
  })

  it('refuses a trace addressed through a service that did not emit it', async () => {
    // stat and ls report this path absent, so cat must agree; reading by id
    // would otherwise serve any trace through any service directory.
    const doc = traceDoc(TRACE_A, 'checkout')
    const transport = new RecordingTransport({
      '/api/v3/services': { services: ['checkout', 'search'] },
      [`/api/v3/traces/${TRACE_A}`]: { result: doc },
    })
    await expect(
      read(accessor(transport), spec(`/services/search/traces/${TRACE_A}.json`)),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a trace under an unknown service', async () => {
    const transport = new RecordingTransport({
      ...SERVICES,
      [`/api/v3/traces/${TRACE_A}`]: { result: traceDoc(TRACE_A, 'nope') },
    })
    await expect(
      read(accessor(transport), spec(`/services/nope/traces/${TRACE_A}.json`)),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('renders the operations list', async () => {
    const ops = [{ name: 'POST /checkout', spanKind: 'server' }]
    const transport = new RecordingTransport({
      ...SERVICES,
      '/api/v3/operations': { operations: ops },
    })
    const bytes = await read(accessor(transport), spec('/services/checkout/operations.json'))
    expect(JSON.parse(DEC.decode(bytes))).toEqual(ops)
  })

  it('treats a malformed trace id as ENOENT without calling the api', async () => {
    const transport = new RecordingTransport(SERVICES)
    await expect(
      read(accessor(transport), spec('/services/checkout/traces/zzz.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(transport.calls.some((c) => c.path.startsWith('/api/v3/traces/'))).toBe(false)
  })

  it('maps a missing trace to ENOENT', async () => {
    await expect(
      read(accessor(new ThrowingTransport(404)), spec(`/services/checkout/traces/${TRACE_A}.json`)),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('lets a server error propagate', async () => {
    // A server fault must not read as "this trace does not exist".
    await expect(
      read(accessor(new ThrowingTransport(500)), spec(`/services/checkout/traces/${TRACE_A}.json`)),
    ).rejects.toBeInstanceOf(JaegerApiError)
  })

  it('raises ENOENT for an unknown service and EISDIR for a directory', async () => {
    const t = new RecordingTransport(SERVICES)
    await expect(read(accessor(t), spec('/services/nope/operations.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    // A matched directory kind is a real node being read as a file.
    await expect(read(accessor(t), spec('/services'))).rejects.toMatchObject({ code: 'EISDIR' })
  })
})

describe('jaeger service discovery', () => {
  it('shares a service list within a command but checks each trace', async () => {
    const traceB = 'b'.repeat(32)
    const doc = traceDoc(TRACE_A, 'checkout')
    const transport = new RecordingTransport({
      '/api/v3/services': { services: ['checkout', 'search'] },
      [`/api/v3/traces/${TRACE_A}`]: { result: doc },
      [`/api/v3/traces/${traceB}`]: {
        result: traceDoc(traceB, 'search'),
      },
    })
    const client = accessor(transport)
    await commandScope(async () => {
      await readdir(client, spec('/services'))
      const first = await read(client, spec(`/services/checkout/traces/${TRACE_A}.json`))
      expect(JSON.parse(DEC.decode(first))).toEqual(doc)
      await expect(
        read(client, spec(`/services/search/traces/${TRACE_A}.json`)),
      ).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(
        read(client, spec(`/services/nope/traces/${traceB}.json`)),
      ).rejects.toMatchObject({ code: 'ENOENT' })
      const second = await read(client, spec(`/services/search/traces/${traceB}.json`))
      expect(JSON.parse(DEC.decode(second))).toEqual(traceDoc(traceB, 'search'))
    })
    expect(transport.calls.map((call) => call.path)).toEqual([
      '/api/v3/services',
      `/api/v3/traces/${TRACE_A}`,
      `/api/v3/traces/${TRACE_A}`,
      `/api/v3/traces/${traceB}`,
    ])
  })

  it.each(
    ['forget', 'fresh', 'expired', 'next', 'direct', 'zero_ttl', 'overlap'].flatMap((drop) =>
      [true, false].map((removed) => ({ drop, removed })),
    ),
  )(
    'refreshes the service list and operations after $drop (removed=$removed)',
    async ({ drop, removed }) => {
      const services = ['checkout']
      const operations: { name: string }[] = []
      const transport = new RecordingTransport({
        '/api/v3/services': { services },
        '/api/v3/operations': { operations },
      })
      const client = accessor(transport)
      if (drop === 'fresh') client.govern?.({ policy: ReadPolicy.FRESH, ttl: 600 })
      if (drop === 'zero_ttl') client.govern?.({ policy: ReadPolicy.BOUNDED, ttl: 0 })
      const check = async () => {
        const body = read(client, spec('/services/checkout/operations.json'))
        if (removed) await expect(body).rejects.toMatchObject({ code: 'ENOENT' })
        else expect(JSON.parse(DEC.decode(await body))).toEqual(operations)
      }
      const clock = vi.spyOn(Date, 'now').mockReturnValue(0)
      try {
        await commandScope(async () => {
          await readdir(client, spec('/services/checkout'))
          if (removed) services.length = 0
          operations.push({ name: 'POST /updated' })
          if (drop === 'forget') client.forget?.()
          if (drop === 'expired') clock.mockReturnValue(LISTING_TRUST_WINDOW * 1000)
          if (drop === 'overlap') await commandScope(check)
          else if (drop !== 'next' && drop !== 'direct') await check()
        })
        if (drop === 'next') await commandScope(check)
        if (drop === 'direct') await check()
      } finally {
        clock.mockRestore()
      }
      expect(transport.calls.map((call) => call.path)).toEqual([
        '/api/v3/services',
        '/api/v3/operations',
        '/api/v3/services',
        ...(removed ? [] : ['/api/v3/operations']),
      ])
    },
  )

  it('bounds small operations files by service and protects them from caller mutation', async () => {
    const services = [
      'large',
      ...Array.from({ length: 9 }, (_, index) => `service${String(index)}`),
    ]
    const operations = [{ name: '' }]
    const transport = new RecordingTransport({
      '/api/v3/services': { services },
      '/api/v3/operations': { operations },
    })
    const client = accessor(transport)
    const operation = (name: string) => ({ name: name === 'large' ? 'x'.repeat(8192) : name })
    await commandScope(async () => {
      for (const name of services) {
        operations[0] = operation(name)
        await readdir(client, spec(`/services/${name}`))
      }
      const copy = await read(client, spec('/services/service0/operations.json'))
      copy.fill(0)
      for (const name of services) {
        operations[0] = operation(name)
        const body = await read(client, spec(`/services/${name}/operations.json`))
        expect(JSON.parse(DEC.decode(body))).toEqual(operations)
      }
    })
    expect(
      transport.calls
        .filter((call) => call.path === '/api/v3/operations')
        .map((call) => call.query?.service),
    ).toEqual([...services, 'large', 'service8'])
  })
})
