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

import { runWithEgress } from '../gateway.ts'
import { networkRule } from '../network.ts'
import type { Policy } from '../../policy/base.ts'
import { Policies } from '../../policy/policies.ts'
import type { NetworkContext, NetworkResultContext } from '../../policy/types.ts'
import { Limit } from '../../types.ts'
import type * as AsyncContext from '../../utils/async_context.ts'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { watch } from './gateway.ts'
import { watchNetwork } from './network.ts'

// A page cannot tell one task's binding from another's.
vi.mock('../../utils/async_context.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof AsyncContext>()
  return {
    ...actual,
    asyncContextIsolatesTasks: false,
    createAsyncContext: () => new actual.FallbackStorage(),
  }
})

// What the page's fetch was handed, and answers as the test sets.
const sent: { url: string; init: RequestInit | undefined }[] = []
// What passed the fetch the program wrapped before a policy first listened.
const traced: string[] = []
// Where Bun's fetch opened a connection ahead of any request.
const ahead: string[] = []
let answer: () => Response = () => new Response('ok')

// Counts each method's calls and keeps how each request ended.
class Watch implements Policy {
  readonly asked: NetworkContext[] = []
  readonly ended: NetworkResultContext[] = []
  constructor(private readonly limit: Limit | null = null) {}

  preNetwork(ctx: NetworkContext): Limit | null {
    this.asked.push(ctx)
    return this.limit
  }

  postNetwork(ctx: NetworkResultContext): null {
    this.ended.push(ctx)
    return null
  }
}

function judged<T>(policy: Policy, fn: () => Promise<T>): Promise<T> {
  return runWithEgress(null, new Policies([policy]), fn)
}

describe('the page gateway', () => {
  beforeAll(() => {
    vi.stubGlobal('location', { href: 'https://page.test/' })
    const own = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      sent.push({ url: input instanceof Request ? input.url : String(input), init })
      return Promise.resolve(answer())
    }
    const preconnect = (url: string): void => {
      ahead.push(url)
    }
    vi.stubGlobal('fetch', Object.assign(own, { preconnect }))
    watchNetwork()
    const judging = globalThis.fetch
    const tracing: typeof fetch = (input, init) => {
      traced.push(input instanceof Request ? input.url : String(input))
      return judging(input, init)
    }
    vi.stubGlobal('fetch', Object.assign(tracing, judging))
    watch()
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  it('refuses an upload past the Limit before sending it', async () => {
    const policy = new Watch(new Limit({ maxBytes: 10 }))
    sent.length = 0
    await expect(
      judged(policy, () => fetch('https://api.test/up', { method: 'POST', body: 'x'.repeat(100) })),
    ).rejects.toThrow('Failed to fetch')
    expect(sent).toEqual([])
    expect(policy.ended.map((ctx) => [ctx.ended, ctx.bytesSent])).toEqual([['limit', 0]])
  })

  it('refuses a redirect the page would follow, and hands back one it handles', async () => {
    const policy = new Watch()
    answer = () => ({ type: 'opaqueredirect', body: null }) as Response
    await expect(judged(policy, () => fetch('https://api.test/a'))).rejects.toThrow(
      'Failed to fetch',
    )
    const manual = await judged(policy, () => fetch('https://api.test/a', { redirect: 'manual' }))
    expect(manual.type).toBe('opaqueredirect')
    answer = () => new Response('ok')
  })

  it('follows a redirect it can see, asking about each hop', async () => {
    const policy = new Watch()
    const answers = [
      new Response('moved', { status: 302, headers: { location: 'https://next.test/b' } }),
      new Response('there'),
    ]
    answer = () => answers.shift() ?? new Response('ok')
    sent.length = 0
    const response = await judged(policy, () => fetch('https://api.test/a'))
    expect(await response.text()).toBe('there')
    expect(sent.map(({ url }) => url)).toEqual(['https://api.test/a', 'https://next.test/b'])
    expect(policy.asked.map(({ host }) => host)).toEqual(['api.test', 'next.test'])
    expect(policy.ended.map(({ host, ended }) => [host, ended])).toEqual([
      ['api.test', 'closed'],
      ['next.test', 'closed'],
    ])
    answer = () => new Response('ok')
  })

  it('asks no policy about a request the network rule refuses', async () => {
    const policy = new Watch()
    const rule = networkRule({ allowed_domains: ['api.test'] })
    const line = (url: string): Promise<Response> =>
      runWithEgress(rule, new Policies([policy]), () => fetch(url))
    sent.length = 0
    await expect(line('https://other.test/')).rejects.toThrow('Failed to fetch')
    expect([sent, policy.asked, policy.ended]).toEqual([[], [], []])
    await line('https://api.test/')
    expect(policy.asked.map(({ host }) => host)).toEqual(['api.test'])
  })

  it('sends a request through the fetch the program put in place', async () => {
    traced.length = 0
    await judged(new Watch(), () => fetch('https://api.test/a'))
    await judged(new Watch(), () => fetch(new Request('https://api.test/b')))
    expect(traced).toEqual(['https://api.test/a', 'https://api.test/b'])
  })

  it('judges a URL or a Request again when it is used again', async () => {
    const strict = networkRule({ allowed_domains: ['other.test'] })
    for (const asked of [new URL('https://api.test/a'), new Request('https://api.test/a')]) {
      sent.length = 0
      await judged(new Watch(), () => fetch(asked))
      expect(sent.map(({ url }) => url)).toEqual(['https://api.test/a'])
      await expect(runWithEgress(strict, null, () => fetch(asked))).rejects.toThrow(
        'Failed to fetch',
      )
    }
  })

  it('sends a request where the policy was asked about', async () => {
    const policy = new Watch()
    const rule = networkRule({ routes: { 'api.test:80': 'near.test:8080' } })
    const other = networkRule({ routes: { 'near.test:8080': 'far.test:8080' } })
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const lines: Promise<void>[] = []
    // While the policy decides, a line of another workspace starts whose rule
    // would send the request on.
    policy.preNetwork = (ctx) => {
      policy.asked.push(ctx)
      lines.push(runWithEgress(other, null, () => held))
      return null
    }
    sent.length = 0
    try {
      await runWithEgress(rule, new Policies([policy]), () => fetch('http://api.test/'))
    } finally {
      release()
      await Promise.all(lines)
    }
    expect(policy.asked.map(({ host, port }) => [host, port])).toEqual([['near.test', 8080]])
    expect(sent.map(({ url }) => url)).toEqual(['http://near.test:8080/'])
  })

  it('opens no connection ahead of a request while a policy listens', async () => {
    const preconnect = (url: string): void => {
      ;(Reflect.get(fetch, 'preconnect') as (url: string) => void)(url)
    }
    ahead.length = 0
    await judged(new Watch(), () => {
      preconnect('https://api.test/')
      return Promise.resolve()
    })
    expect(ahead).toEqual([])
    preconnect('https://api.test/')
    expect(ahead).toEqual(['https://api.test/'])
  })

  it("keeps a Request's own signal and the response's URL", async () => {
    const policy = new Watch()
    const stop = new AbortController()
    sent.length = 0
    answer = () => {
      const response = new Response('ok')
      Object.defineProperty(response, 'url', { value: 'https://api.test/b' })
      return response
    }
    const response = await judged(policy, () =>
      fetch(new Request('https://api.test/b', { signal: stop.signal })),
    )
    expect(response.url).toBe('https://api.test/b')
    expect(await response.text()).toBe('ok')
    stop.abort()
    expect(sent[0]?.init?.signal?.aborted).toBe(true)
    expect(policy.ended.map((ctx) => [ctx.ended, ctx.bytesReceived])).toEqual([['closed', 2]])
    answer = () => new Response('ok')
  })

  it('hands back a 204 that Chrome gives an empty body', async () => {
    const policy = new Watch()
    answer = () => {
      const response = new Response(null, { status: 204 })
      Object.defineProperty(response, 'body', { value: new ReadableStream() })
      return response
    }
    const response = await judged(policy, () => fetch('https://api.test/c', { method: 'DELETE' }))
    expect(response.status).toBe(204)
    expect(policy.ended.map((ctx) => ctx.ended)).toEqual(['closed'])
    answer = () => new Response('ok')
  })

  it('asks a workspace once when its calls nest', async () => {
    const policy = new Watch()
    const policies = new Policies([policy])
    await runWithEgress(null, policies, () =>
      runWithEgress(null, policies, async () => (await fetch('https://api.test/c')).text()),
    )
    expect(policy.asked).toHaveLength(1)
    expect(policy.ended).toHaveLength(1)
  })
})
