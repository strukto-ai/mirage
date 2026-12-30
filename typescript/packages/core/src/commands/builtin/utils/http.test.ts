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
import { HttpConnectError, HttpTimeoutError } from '../errors.ts'
import { closeQuietly } from '../../../io/stream.ts'
import { type ByteSource, materialize } from '../../../io/types.ts'
import { delivered, httpFormRequest, httpRequest, isHttpError, registerHostFetch } from './http.ts'
import { CookieJar } from './cookie.ts'
import { setCurrentEvaluation } from '../../../context/session_context.ts'
import { EvaluationContext } from '../../../workspace/evaluation.ts'
import { SessionState } from '../../../workspace/session/session.ts'
import type { HttpResponse } from './types.ts'

const ENC = new TextEncoder()

function makeFetchMock(body: string | Uint8Array = '', status = 200) {
  const bytes = typeof body === 'string' ? ENC.encode(body) : body
  return vi.fn<typeof fetch>(() =>
    Promise.resolve(
      new Response(bytes as BodyInit, {
        status,
        statusText: status === 200 ? 'OK' : 'Error',
      }),
    ),
  )
}

function urlsCalled(mock: ReturnType<typeof makeFetchMock>): string[] {
  return mock.mock.calls.map((call) => {
    const url = call[0]
    if (typeof url === 'string') return url
    if (url instanceof URL) return url.toString()
    return url.url
  })
}

describe('http requests', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends form requests as urlencoded POSTs', async () => {
    const fetchMock = makeFetchMock('ok')
    vi.stubGlobal('fetch', fetchMock)
    await httpFormRequest('https://example.com/submit', { formData: { a: '1' } })
    expect(urlsCalled(fetchMock)).toEqual(['https://example.com/submit'])
    const [, init] = fetchMock.mock.calls[0] as [unknown, RequestInit]
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['Content-Type']).toBe(
      'application/x-www-form-urlencoded',
    )
  })

  it('forwards body and method untouched', async () => {
    const fetchMock = makeFetchMock('ok')
    vi.stubGlobal('fetch', fetchMock)
    const body = ENC.encode('{"x":1}')
    await httpRequest('https://example.com/api', {
      method: 'PUT',
      body,
      headers: { 'Content-Type': 'application/json' },
    })
    const [, init] = fetchMock.mock.calls[0] as [unknown, RequestInit]
    expect(init.method).toBe('PUT')
    expect(init.body).toBe(body)
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json')
  })

  // A non-2xx is data, not an error: curl exits 0 and prints the body for a
  // 404 while wget exits 8, so only the caller can decide. Throwing here is
  // what used to force both tools to fail on any 4xx.
  it('reports a non-2xx response as a status rather than throwing', async () => {
    const fetchMock = makeFetchMock('nope', 502)
    vi.stubGlobal('fetch', fetchMock)
    const resp = await httpRequest('https://example.com/x')
    expect(resp.status).toBe(502)
    expect(isHttpError(resp)).toBe(true)
    expect(new TextDecoder().decode(await materialize(resp.body))).toBe('nope')
  })

  it('wraps a transport failure as HttpConnectError with host and port', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new TypeError('fetch failed'))),
    )
    await expect(httpRequest('http://127.0.0.1:1/x')).rejects.toThrow(HttpConnectError)
    await expect(httpRequest('http://127.0.0.1:1/x')).rejects.toMatchObject({
      host: '127.0.0.1',
      port: 1,
    })
  })
})

describe('http deadlines', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  // The deadline can fire while the body is still arriving: the abort then
  // surfaces from the body read, and it is the same timeout.
  it('reports an abort during the body read as HttpTimeoutError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          status: 200,
          statusText: 'OK',
          headers: new Headers(),
          arrayBuffer: () => Promise.reject(new DOMException('aborted', 'AbortError')),
        } as unknown as Response),
      ),
    )
    await expect(httpRequest('http://127.0.0.1:1/x', { timeoutMs: 50 })).rejects.toThrow(
      HttpTimeoutError,
    )
  })

  // A null deadline is curl's `--max-time 0`: nothing ever aborts.
  it('never aborts when the deadline is null', async () => {
    vi.useFakeTimers()
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'AbortError'))
            })
            setTimeout(() => {
              resolve(new Response('late', { status: 200, statusText: 'OK' }))
            }, 120_000)
          }),
      ),
    )
    const pending = httpRequest('http://127.0.0.1:1/x', { timeoutMs: null })
    await vi.advanceTimersByTimeAsync(120_000)
    const resp = await pending
    expect(new TextDecoder().decode(await materialize(resp.body))).toBe('late')
  })
})

// Redirects are followed by hand so every hop stays observable, the way
// httpx keeps `response.history` for the python twin.
describe('redirect history', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function redirectThen(
    status: number,
    method: string,
    body: string,
  ): ReturnType<typeof vi.fn<typeof fetch>> {
    return vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('302: Found', {
          status,
          statusText: 'Found',
          headers: { Location: '/hello' },
        }),
      )
      .mockResolvedValueOnce(new Response(body, { status: 200, statusText: method }))
  }

  it('keeps each followed redirect in history, in order', async () => {
    const mock = redirectThen(302, 'OK', 'hello')
    vi.stubGlobal('fetch', mock)
    const resp = await httpRequest('http://x.test/redirect', { followRedirects: true })
    expect([resp.status, resp.url]).toEqual([200, 'http://x.test/hello'])
    expect(resp.history.map((h) => [h.status, h.url, new Map(h.headers).get('location')])).toEqual([
      [302, 'http://x.test/redirect', '/hello'],
    ])
    expect(await materialize(resp.history[0]?.body ?? null)).toEqual(new Uint8Array())
    expect(urlsCalled(mock)).toEqual(['http://x.test/redirect', 'http://x.test/hello'])
    // Every hop is asked for by hand, so the platform never hides one.
    expect(mock.mock.calls.map((call) => call[1]?.redirect)).toEqual(['manual', 'manual'])
  })

  it('turns a POST into a GET after a 302 and drops the body', async () => {
    const mock = redirectThen(302, 'OK', 'hello')
    vi.stubGlobal('fetch', mock)
    const resp = await httpRequest('http://x.test/redirect', {
      method: 'POST',
      body: ENC.encode('a=1'),
      followRedirects: true,
    })
    expect(resp.history[0]?.method).toBe('POST')
    expect(resp.method).toBe('GET')
    expect(mock.mock.calls[1]?.[1]?.method).toBe('GET')
    expect(mock.mock.calls[1]?.[1]?.body).toBeUndefined()
  })

  it('keeps the method and body across a 307', async () => {
    const mock = redirectThen(307, 'OK', 'hello')
    vi.stubGlobal('fetch', mock)
    const resp = await httpRequest('http://x.test/redirect', {
      method: 'POST',
      body: ENC.encode('a=1'),
      followRedirects: true,
    })
    expect(resp.method).toBe('POST')
    expect(mock.mock.calls[1]?.[1]?.method).toBe('POST')
    expect(mock.mock.calls[1]?.[1]?.body).toBeDefined()
  })

  it('keeps Authorization on a same-origin hop and drops it when the origin changes', async () => {
    const same = redirectThen(302, 'OK', 'hello')
    vi.stubGlobal('fetch', same)
    await httpRequest('http://x.test/redirect', {
      headers: { Authorization: 'Bearer t' },
      followRedirects: true,
    })
    expect((same.mock.calls[1]?.[1]?.headers as Record<string, string>).Authorization).toBe(
      'Bearer t',
    )
    const away = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('', {
          status: 302,
          statusText: 'Found',
          headers: { Location: 'http://other.test/hello' },
        }),
      )
      .mockResolvedValueOnce(new Response('hello', { status: 200, statusText: 'OK' }))
    vi.stubGlobal('fetch', away)
    const resp = await httpRequest('http://x.test/redirect', {
      headers: { Authorization: 'Bearer t' },
      followRedirects: true,
    })
    expect(resp.url).toBe('http://other.test/hello')
    expect(away.mock.calls[1]?.[1]?.headers).not.toHaveProperty('Authorization')
  })

  it('lets a redirect body go unread', async () => {
    let pulled = 0
    let cancelled = false
    const big = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled === 64) {
          controller.close()
          return
        }
        pulled += 1
        controller.enqueue(new Uint8Array(1 << 20))
      },
      cancel() {
        cancelled = true
      },
    })
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(big, { status: 302, headers: { Location: '/end' } }))
        .mockResolvedValueOnce(new Response('ok', { status: 200 })),
    )
    const resp = await httpRequest('http://x.test/big', { followRedirects: true, stream: true })
    expect(new TextDecoder().decode(await materialize(resp.body))).toBe('ok')
    expect(pulled).toBeLessThanOrEqual(1)
    expect(cancelled).toBe(true)
  })

  it('returns the redirect itself when not following', async () => {
    const mock = redirectThen(302, 'OK', 'hello')
    vi.stubGlobal('fetch', mock)
    const resp = await httpRequest('http://x.test/redirect', { followRedirects: false })
    expect([resp.status, resp.history]).toEqual([302, []])
    expect(mock).toHaveBeenCalledTimes(1)
  })
})

// The host's fetch: every request goes through the fetch the host
// registered, told whether to verify (curl -k), with only the headers the
// caller named; a host that registered none uses fetch.
describe('host fetch', () => {
  afterEach(() => {
    registerHostFetch(null)
    vi.unstubAllGlobals()
  })

  it('sends every request through the registered fetch with its verify', async () => {
    const fetchMock = makeFetchMock('global')
    const host = makeFetchMock('host')
    const asked: [string, boolean, Record<string, string>][] = []
    vi.stubGlobal('fetch', fetchMock)
    registerHostFetch((url, init, verify) => {
      asked.push([url, verify, { ...(init.headers as Record<string, string>) }])
      return host(url, init)
    })
    const skipped = await httpRequest('https://example.com/x', { verify: false })
    const checked = await httpRequest('https://example.com/y', { headers: { Accept: '*/*' } })
    const form = await httpFormRequest('https://example.com/f', { verify: false })
    expect(new TextDecoder().decode(await materialize(skipped.body))).toBe('host')
    expect(new TextDecoder().decode(await materialize(checked.body))).toBe('host')
    expect(new TextDecoder().decode(await materialize(form.body))).toBe('host')
    expect(asked.map(([url, verify]) => [url, verify])).toEqual([
      ['https://example.com/x', false],
      ['https://example.com/y', true],
      ['https://example.com/f', false],
    ])
    expect(asked.slice(0, 2).map(([, , headers]) => headers)).toEqual([{}, { Accept: '*/*' }])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('falls back to fetch when no host registered one', async () => {
    const fetchMock = makeFetchMock('verified')
    vi.stubGlobal('fetch', fetchMock)
    const resp = await httpRequest('https://example.com/x', { verify: false })
    expect(new TextDecoder().decode(await materialize(resp.body))).toBe('verified')
  })
})

// A request with no signal of its own (git's transport) still ends with the
// call it runs in, as an abort rather than a connection failure.
describe("httpRequest and the call's signal", () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('a stopped call ends a request that has no deadline', async () => {
    const stop = new AbortController()
    const evaluation = new EvaluationContext(new SessionState({ sessionId: 's' }))
    evaluation.frame.abortSignal = stop.signal
    vi.stubGlobal(
      'fetch',
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              reject(new DOMException('aborted', 'AbortError'))
            },
            { once: true },
          )
        }),
    )
    const pending = setCurrentEvaluation(evaluation, () =>
      httpRequest('http://127.0.0.1:9/repo.git/info/refs', { timeoutMs: null }),
    )
    await new Promise((resolve) => setTimeout(resolve, 10))
    stop.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('cookies across hops', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function hopThen(location: string, setCookie: string[]): ReturnType<typeof vi.fn<typeof fetch>> {
    return vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('', {
          status: 302,
          statusText: 'Found',
          headers: [
            ['Location', location],
            ...setCookie.map((c): [string, string] => ['Set-Cookie', c]),
          ],
        }),
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200, statusText: 'OK' }))
  }

  function cookieSent(
    mock: ReturnType<typeof vi.fn<typeof fetch>>,
    call: number,
  ): string | undefined {
    return (mock.mock.calls[call]?.[1]?.headers as Record<string, string>).Cookie
  }

  it('sends a cookie a redirect set on the next hop and keeps it', async () => {
    const mock = hopThen('/next', ['h=1; Path=/', 'k=2; Path=/'])
    vi.stubGlobal('fetch', mock)
    const jar = new CookieJar(true)
    await httpRequest('http://x.test/hop', { followRedirects: true, cookies: jar })
    expect([cookieSent(mock, 0), cookieSent(mock, 1)]).toEqual([undefined, 'k=2; h=1'])
    expect(jar.sent).toEqual([null, 'k=2; h=1'])
    expect(jar.cookies.map((c) => c.name)).toEqual(['h', 'k'])
  })

  it('carries nothing across a hop with the engine off', async () => {
    const mock = hopThen('/next', ['h=1; Path=/'])
    vi.stubGlobal('fetch', mock)
    await httpRequest('http://x.test/hop', { followRedirects: true, cookies: new CookieJar(false) })
    expect(cookieSent(mock, 1)).toBeUndefined()
  })

  it('keeps the cookies of a response whose body then fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>(() =>
        Promise.resolve({
          status: 200,
          statusText: 'OK',
          type: 'basic',
          headers: new Headers([['Set-Cookie', 'f=1; Path=/']]),
          arrayBuffer: () => Promise.reject(new DOMException('aborted', 'AbortError')),
        } as unknown as Response),
      ),
    )
    const jar = new CookieJar(true)
    await expect(httpRequest('http://x.test/x', { cookies: jar })).rejects.toBeInstanceOf(
      HttpTimeoutError,
    )
    expect(jar.cookies.map((c) => c.name)).toEqual(['f'])
  })

  it('sends a typed Cookie again once a redirect comes back to the first origin', async () => {
    const mock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('', {
          status: 302,
          statusText: 'Found',
          headers: { Location: 'http://other.test/back' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('', {
          status: 302,
          statusText: 'Found',
          headers: { Location: 'http://x.test/end' },
        }),
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200, statusText: 'OK' }))
    vi.stubGlobal('fetch', mock)
    await httpRequest('http://x.test/hop', {
      headers: { Cookie: 'x=1' },
      followRedirects: true,
      cookies: new CookieJar(false),
    })
    expect([0, 1, 2].map((call) => cookieSent(mock, call))).toEqual(['x=1', undefined, 'x=1'])
  })

  it('sends a typed Cookie to a Unicode host it was typed for', async () => {
    const mock = hopThen('/next', [])
    vi.stubGlobal('fetch', mock)
    await httpRequest('http://bücher.test/hop', {
      headers: { Cookie: 'x=1' },
      followRedirects: true,
      cookies: new CookieJar(false),
    })
    expect([cookieSent(mock, 0), cookieSent(mock, 1)]).toEqual(['x=1', 'x=1'])
  })

  it('puts a typed Cookie after the jar on the first origin only', async () => {
    const same = hopThen('/next', [])
    vi.stubGlobal('fetch', same)
    await httpRequest('http://x.test/hop', {
      headers: { cookie: 'x=1' },
      followRedirects: true,
      cookies: new CookieJar(false, 'y=2'),
    })
    expect([cookieSent(same, 0), cookieSent(same, 1)]).toEqual(['y=2; x=1', 'y=2; x=1'])
    const away = hopThen('http://other.test/next', [])
    vi.stubGlobal('fetch', away)
    await httpRequest('http://x.test/hop', {
      headers: { Cookie: 'x=1' },
      followRedirects: true,
      cookies: new CookieJar(false, 'y=2'),
    })
    expect([cookieSent(away, 0), cookieSent(away, 1)]).toEqual(['y=2; x=1', 'y=2'])
  })
})

describe('delivered', () => {
  const answer = (body: ByteSource): HttpResponse => ({
    status: 200,
    reason: 'OK',
    body,
    url: 'http://x.test/',
    method: 'GET',
    headers: [],
    history: [],
  })

  it('keeps what came of a body that breaks off', async () => {
    const lost = new HttpConnectError('x.test', 80)
    async function* body(): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      yield ENC.encode('abc')
      throw lost
    }
    const received: [number] = [0]
    const cut: HttpConnectError[] = []
    expect(await materialize(delivered(answer(body()), received, cut))).toEqual(ENC.encode('abc'))
    expect([received, cut]).toEqual([[3], [lost]])
  })

  it('lets the connection go when nobody read the body', async () => {
    const closed = vi.fn(() => Promise.resolve({ done: true as const, value: undefined }))
    const body: AsyncIterableIterator<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return this
      },
      next: () => Promise.reject(new Error('read a body nobody asked for')),
      return: closed,
    }
    await closeQuietly(delivered(answer(body), [0], []))
    expect(closed).toHaveBeenCalled()
  })
})

it('sends a raw byte as curl does', async () => {
  // `%FF` in the URL, the byte itself in a header, and encoded in a form.
  const mock = makeFetchMock('ok')
  vi.stubGlobal('fetch', mock)
  try {
    await httpRequest('http://x.test/n\udcff?q=\udcff', { headers: { X: 'a\udcff' } })
    await httpFormRequest('http://x.test/f', { formData: { 'k\udcff': 'a b\udcff' } })
  } finally {
    vi.unstubAllGlobals()
  }
  const [typed, form] = mock.mock.calls
  expect(typed?.[0]).toBe('http://x.test/n%FF?q=%FF')
  expect(new Headers(typed?.[1]?.headers).get('X')).toBe('a\xff')
  expect(form?.[1]?.body).toEqual(ENC.encode('k%FF=a+b%FF'))
})
