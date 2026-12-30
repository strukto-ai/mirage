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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MAX_BODY_BYTES } from '../../io/constants.ts'
import { ResponseTooLargeError } from '../api/errors.ts'
import { ERROR_BODY_BYTES } from '../api/constants.ts'
import { GitHubClient } from './client.ts'
import { API_VERSION } from './constants.ts'
import { login } from './repo.ts'
import { graphqlUrl, HttpGitHubTransport, uploadAttachment } from './transport.ts'
import { GitHubApiError, GitHubConnectionError } from './errors.ts'

interface Seen {
  url: string
  method: string
  body: string | null
  bytes?: number[]
  contentType: string | null
  accept: string | null
  authorization: string | null
  apiVersion: string | null
}

const SEEN: Seen[] = []
let REPLY: { status: number; body: string; reason?: string } = {
  status: 200,
  body: '{"ok":true}',
}
const REAL_FETCH = globalThis.fetch

function transport(): HttpGitHubTransport {
  return new HttpGitHubTransport({ token: 't', baseUrl: 'https://api.example.test' })
}

beforeEach(() => {
  SEEN.length = 0
  REPLY = { status: 200, body: '{"ok":true}' }
  globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init)
    SEEN.push({
      url: req.url,
      method: req.method,
      body: typeof init?.body === 'string' ? init.body : null,
      ...(init?.body instanceof Uint8Array ? { bytes: Array.from(init.body) } : {}),
      contentType: req.headers.get('content-type'),
      accept: req.headers.get('accept'),
      authorization: req.headers.get('authorization'),
      apiVersion: req.headers.get('x-github-api-version'),
    })
    return Promise.resolve(
      new Response(REPLY.body === '' ? null : REPLY.body, {
        status: REPLY.status,
        statusText: REPLY.reason ?? '',
        headers: { 'content-type': 'application/json', 'x-page': 'next' },
      }),
    )
  }) as typeof globalThis.fetch
})

afterEach(() => {
  globalThis.fetch = REAL_FETCH
})

it('shared requests keep the original token and API base', async () => {
  const baseUrl = 'https://ghe.example/api/v3'
  const config = { token: 't', baseUrl }
  const account = new GitHubClient(config)
  const peer = new GitHubClient({ token: 't', baseUrl: `${baseUrl}/` })
  peer.join([account])
  expect(peer.transport).toBe(account.transport)
  config.token = 'other'
  const other = new GitHubClient(config)
  other.join([account])
  expect(account.reaches(other)).toBe(true)
  expect(other.transport).not.toBe(account.transport)
  config.baseUrl = 'https://elsewhere.example'
  expect(account.apiBase).toBe(baseUrl)
  REPLY.body = '{"login":"octo"}'
  expect(await login(peer.transport)).toBe('octo')
  await peer.transport.requestRaw('POST', 'graphql')
  expect(SEEN.map((s) => [s.url, s.authorization])).toEqual([
    ['https://ghe.example/api/v3/user', 'Bearer t'],
    ['https://ghe.example/api/graphql', 'Bearer t'],
  ])
})

// gh's GraphQLEndpoint beside its RESTPrefix (cli/cli internal/ghinstance):
// an Enterprise Server serves GraphQL at /api/graphql, outside /api/v3.
describe('graphqlUrl', () => {
  it.each([
    ['https://api.github.com', 'https://api.github.com/graphql'],
    ['https://ghe.example/api/v3', 'https://ghe.example/api/graphql'],
    ['https://ghe.example/api/v3/', 'https://ghe.example/api/graphql'],
    ['http://127.0.0.1:5098', 'http://127.0.0.1:5098/graphql'],
    ['http://127.0.0.1:5098/api/v3x', 'http://127.0.0.1:5098/api/v3x/graphql'],
  ])('%s answers GraphQL at %s', (base, url) => {
    expect(graphqlUrl(base)).toBe(url)
  })

  it('sends a GraphQL query outside an Enterprise REST base', async () => {
    // A slash-led `/graphql` is a REST path, as `gh api /graphql` is in gh.
    const ghes = new HttpGitHubTransport({ token: 't', baseUrl: 'https://ghe.example/api/v3' })
    await ghes.requestRaw('POST', 'graphql', { query: '{ viewer { login } }' })
    await ghes.requestRaw('GET', '/repos/o/r')
    await ghes.requestRaw('GET', '/graphql')
    expect(SEEN.map((seen) => `${seen.method} ${seen.url}`)).toEqual([
      'POST https://ghe.example/api/graphql',
      'GET https://ghe.example/api/v3/repos/o/r',
      'GET https://ghe.example/api/v3/graphql',
    ])
  })
})

describe('GitHub authentication', () => {
  it('requires a token or an app', () => {
    expect(() => new HttpGitHubTransport({})).toThrow(
      'GitHub auth takes exactly one of token or app; got neither',
    )
  })

  it('refuses both a token and an app', () => {
    const app = { appId: 7, privateKey: 'k', installationId: 42 }
    expect(() => new HttpGitHubTransport({ token: 't', app })).toThrow(
      'GitHub auth takes exactly one of token or app; got both',
    )
  })

  it('rejects a malformed PKCS#1 private key synchronously on construction', () => {
    const app = {
      appId: 7,
      privateKey:
        '-----BEGIN RSA PRIVATE KEY-----\n!!!not-base64!!!\n-----END RSA PRIVATE KEY-----',
      installationId: 42,
    }
    expect(() => new HttpGitHubTransport({ app })).toThrow()
  })

  it('authenticates concurrent cold requests', async () => {
    const client = transport()
    await Promise.all([client.get('/repos/o/r1'), client.get('/repos/o/r2')])
    expect(SEEN.map((seen) => seen.authorization)).toEqual(['Bearer t', 'Bearer t'])
  })

  it.each([
    ['attaching files requires authentication', { token: '' }],
    [
      'attaching files is not supported on GitHub Enterprise Server',
      { token: 'private', baseUrl: 'https://ghe.example/api/v3' },
    ],
  ] as const)('refuses an upload before sending any bytes (%s)', async (message, config) => {
    const client = new HttpGitHubTransport(config)
    await expect(
      uploadAttachment(client, 'a.png', 'image/png', '42', Uint8Array.of(1)),
    ).rejects.toMatchObject({
      status: 0,
      message,
    })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('HttpGitHubTransport', () => {
  it('preserves the endpoint query when appending request parameters', async () => {
    await transport().get('/search/issues?q=repo:o/r', { page: '2' })
    expect(SEEN[0]?.url).toBe('https://api.example.test/search/issues?q=repo%3Ao/r&page=2')
  })

  it('puts params on the query string and leaves the body off a GET', async () => {
    await transport().requestRaw('GET', '/repos/o/r/git/trees/main', undefined, { recursive: '1' })
    expect(SEEN[0]?.url).toBe('https://api.example.test/repos/o/r/git/trees/main?recursive=1')
    expect(SEEN[0]?.accept).toBe('application/vnd.github+json')
    expect(SEEN[0]?.apiVersion).toBe(API_VERSION)
    expect(SEEN[0]?.body).toBeNull()
  })

  it.each([null, 'text', false, 0])('sends an explicit JSON scalar (%j)', async (body) => {
    await transport().requestRaw('POST', '/repos/o/r', body)
    expect(SEEN[0]?.body).toBe(JSON.stringify(body))
    expect(SEEN[0]?.contentType).toContain('application/json')
  })

  it('sends binary input verbatim and respects its content type', async () => {
    const data = new Uint8Array([0, 255])
    const t = transport()
    await t.requestRaw('POST', '/repos/o/r', data)
    await t.requestRaw('POST', '/repos/o/r', data, undefined, { 'content-type': 'image/png' })
    expect(SEEN.map((s) => s.contentType)).toEqual(['application/octet-stream', 'image/png'])
    expect(SEEN.map((s) => s.bytes)).toEqual([
      [0, 255],
      [0, 255],
    ])
  })

  it('sends a body as JSON on a method that carries one', async () => {
    await transport().requestRaw('PATCH', '/repos/o/r', { name: 'after' })
    expect(SEEN[0]?.method).toBe('PATCH')
    expect(SEEN[0]?.body).toBe('{"name":"after"}')
    expect(SEEN[0]?.contentType).toContain('application/json')
  })

  // Real gh sends nothing for a fieldless call; an empty JSON object plus a
  // content type is a different request, and some endpoints read it as one.
  it('sends no body and no content type when there is nothing to send', async () => {
    await transport().requestRaw('DELETE', '/repos/o/r')
    expect(SEEN[0]?.method).toBe('DELETE')
    expect(SEEN[0]?.body).toBeNull()
    expect(SEEN[0]?.contentType).toBeNull()
  })

  // Octokit reads `{...}` in a url as a route-template placeholder and drops
  // the segment when nothing fills it -- silently, with no error. `gh api`
  // takes its endpoint straight from the agent, so a brace must survive as
  // one rather than deleting the path segment it sits in.
  it('keeps a braced path segment instead of letting it vanish', async () => {
    await transport().requestRaw('GET', '/repos/o/r/contents/{tmpl}')
    expect(SEEN[0]?.url).toBe('https://api.example.test/repos/o/r/contents/%7Btmpl%7D')
  })

  // The same for a path's `:name`, Octokit's legacy placeholder: the head of
  // `main...owner:branch` lost `:branch` and asked for another comparison.
  it('keeps a colon in a path instead of reading it as a placeholder', async () => {
    await transport().requestRaw('GET', '/repos/o/r/compare/main...fork-owner:feature')
    expect(SEEN[0]?.url).toBe(
      'https://api.example.test/repos/o/r/compare/main...fork-owner%3Afeature',
    )
  })

  it('percent-encodes a space in a path', async () => {
    await transport().requestRaw('GET', '/repos/o/r/contents/my file.txt')
    expect(SEEN[0]?.url).toBe('https://api.example.test/repos/o/r/contents/my%20file.txt')
  })

  it('retains response metadata and accepts custom headers', async () => {
    const response = await transport().requestRaw('GET', '/repos/o/r', undefined, undefined, {
      accept: 'text/plain',
    })
    expect(SEEN[0]?.accept).toBe('text/plain')
    expect(response.status).toBe(200)
    expect(response.data).toEqual(new TextEncoder().encode(REPLY.body))
    expect(response.headers['x-page']).toBe('next')
  })

  // github.com asks for a second between writes and enforces it as a
  // secondary rate limit; a self-hosted host or a fake imposes no such thing,
  // and paying it there costs a second per written file for nothing.
  it('does not hold writes a second apart against a non-github.com host', async () => {
    const started = Date.now()
    const t = transport()
    await t.requestRaw('PUT', '/repos/o/r/contents/a')
    await t.requestRaw('PUT', '/repos/o/r/contents/b')
    await t.requestRaw('PUT', '/repos/o/r/contents/c')
    expect(Date.now() - started).toBeLessThan(500)
    expect(SEEN).toHaveLength(3)
  })

  // Octokit merges loose parameters into the same object that carries
  // `url`, `method` and `headers`, so a field the agent typed could steer
  // the request instead of riding in it: `gh api X -f url=...` retargeted
  // the call. Body and query travel in their own containers.
  it('does not let a field named url steer the request', async () => {
    await transport().requestRaw('POST', '/repos/o/r/issues', {
      url: 'https://elsewhere.test/x',
      method: 'DELETE',
      title: 'hi',
    })
    expect(SEEN[0]?.url).toBe('https://api.example.test/repos/o/r/issues')
    expect(SEEN[0]?.method).toBe('POST')
    expect(JSON.parse(SEEN[0]?.body ?? '{}')).toEqual({
      url: 'https://elsewhere.test/x',
      method: 'DELETE',
      title: 'hi',
    })
  })

  it('does not let a query field named url steer the request', async () => {
    await transport().requestRaw('GET', '/search/code', undefined, {
      url: 'https://elsewhere.test/x',
      q: 'a',
    })
    expect(SEEN[0]?.url).toBe(
      'https://api.example.test/search/code?url=https%3A%2F%2Felsewhere.test%2Fx&q=a',
    )
  })

  it('reports a failure as a GitHubApiError carrying the status', async () => {
    REPLY = { status: 404, body: '{"message":"Not Found"}' }
    await expect(transport().requestRaw('GET', '/repos/o/r')).rejects.toMatchObject({
      constructor: GitHubApiError,
      status: 404,
      message: 'Not Found',
    })
  })

  // A status no retry is for is asked once: a retry count on every request
  // made plugin-retry's limiter send a 404 or a 422 four times over.
  it.each([404, 422])('sends a request that answers %i once', async (status) => {
    REPLY = { status, body: '{"message":"no"}' }
    await expect(transport().requestRaw('GET', '/repos/o/r')).rejects.toMatchObject({ status })
    expect(SEEN).toHaveLength(1)
  })

  // `gh api -i` prints a failing response's headers as it prints any other's.
  it("carries a failing response's headers", async () => {
    REPLY = { status: 404, body: '{"message":"Not Found"}' }
    await expect(transport().requestRaw('GET', '/repos/o/r')).rejects.toMatchObject({
      headers: { 'content-type': 'application/json', 'x-page': 'next' },
    })
  })

  // gh retries no server error, and a retried 500 is what a refused
  // connection used to cost: three waits, 14 s, before failing anyway.
  it('does not retry a 500', async () => {
    REPLY = { status: 500, body: '{"message":"Server Error"}' }
    await expect(transport().requestRaw('GET', '/repos/o/r')).rejects.toMatchObject({ status: 500 })
    expect(SEEN).toHaveLength(1)
  })

  it.each([
    ['application/zip', new Uint8Array([0x50, 0x4b, 0x05, 0x06, 0xff])],
    ['text/plain', new TextEncoder().encode('line one\n')],
  ] as const)('keeps the original %s bytes', async (contentType, body) => {
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(body, { headers: { 'content-type': contentType } }))
    const response = await transport().requestRaw('GET', '/repos/o/r/actions/runs/1/logs')
    expect(response.data).toEqual(body)
  })
})

// A call that got no response is no status at all: gh names the failure and
// exits at once. Measured against gh 2.85 (2026-09-30): an unknown host reads
// as its printError words it, a refused connection as Go's client reports it.
describe('a call that gets no response', () => {
  function refuse(code: string, extra: Record<string, unknown> = {}): void {
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init)
      SEEN.push({
        url: req.url,
        method: req.method,
        body: null,
        contentType: null,
        accept: null,
        authorization: null,
        apiVersion: null,
      })
      const cause = Object.assign(new Error(`connect ${code}`), { code, ...extra })
      return Promise.reject(new TypeError('fetch failed', { cause }))
    }) as typeof globalThis.fetch
  }

  it('names a refused connection as Go does, without a retry', async () => {
    refuse('ECONNREFUSED', { address: '127.0.0.1', port: 19773 })
    const failure = transport().requestRaw('GET', '/repos/o/r', undefined, { per_page: '1' })
    await expect(failure).rejects.toThrow(GitHubConnectionError)
    await expect(failure).rejects.toThrow(
      'Get "https://api.example.test/repos/o/r?per_page=1": dial tcp 127.0.0.1:19773: connect: connection refused',
    )
    expect(SEEN).toHaveLength(1)
  })

  it('names a host that does not resolve as gh does', async () => {
    refuse('ENOTFOUND')
    await expect(transport().requestRaw('POST', '/repos/o/r/issues', {})).rejects.toThrow(
      'error connecting to api.example.test\ncheck your internet connection or https://githubstatus.com',
    )
  })

  it('reports any other failure as the transport words it', async () => {
    refuse('ECONNRESET')
    await expect(transport().requestRaw('GET', '/repos/o/r')).rejects.toThrow('connect ECONNRESET')
  })
})

it.each([
  'repo:theonion/fartscroll.js+created:2014-09-22',
  'user:theonion',
  'org%3Atheonion',
  'repo:owner/repo+is:issue+label:bug',
])('preserves search qualifiers in an endpoint query: %s', async (query) => {
  await transport().requestRaw('GET', `/search/issues?q=${query}`)
  expect(new URL(SEEN[0]?.url ?? '').searchParams.get('q')).toBe(
    new URLSearchParams(`q=${query}`).get('q'),
  )
})

it.each([
  [' {"message":"Validation Failed", "errors":[{"message":"bad query"}]}\n', 'Validation Failed'],
  ['upstream unavailable\n', 'Unprocessable Entity'],
  ['', 'Unprocessable Entity'],
])('preserves an error response body and request URL: %s', async (body, message) => {
  REPLY = { status: 422, body, reason: 'Unprocessable Entity' }
  await expect(
    transport().requestRaw('GET', '/search/issues', undefined, { q: 'bad query' }),
  ).rejects.toMatchObject({
    status: 422,
    message,
    body,
    url: 'https://api.example.test/search/issues?q=bad+query',
  })
})

describe('bounded GitHub responses', () => {
  it('stops reading a failed response at the shared error limit', async () => {
    const prefix = 'x'.repeat(ERROR_BODY_BYTES)
    const cancel = vi.fn()
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new TextEncoder().encode(prefix + 'discarded'))
      if (pull.mock.calls.length > 1) controller.close()
    })
    const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
    vi.mocked(fetch).mockResolvedValueOnce(new Response(body, { status: 422 }))
    await expect(transport().requestRaw('GET', '/user')).rejects.toMatchObject({
      status: 422,
      body: prefix,
    })
    expect(pull).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it.each(['application/zip', 'application/json'])(
    'bounds %s before decoding and does not replay an oversized response',
    async (contentType) => {
      const part = new Uint8Array(65536).fill(32)
      const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
        controller.enqueue(part)
      })
      const cancel = vi.fn()
      const body = new ReadableStream<Uint8Array>({ pull, cancel }, { highWaterMark: 0 })
      const fakeFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValue(new Response(body, { headers: { 'content-type': contentType } }))
      globalThis.fetch = fakeFetch
      await expect(
        transport().requestRaw('GET', '/repos/o/r/actions/runs/1/logs'),
      ).rejects.toMatchObject({
        constructor: ResponseTooLargeError,
        limit: MAX_BODY_BYTES,
      })
      expect(fakeFetch).toHaveBeenCalledOnce()
      expect(pull).toHaveBeenCalledTimes(MAX_BODY_BYTES / part.length + 1)
      expect(cancel).toHaveBeenCalledOnce()
      expect(body.locked).toBe(false)
    },
  )

  it.each([
    ['application/json', '{"login":"me"}', 'me'],
    [' Application/SCIM+JSON ; charset=utf-8', '{"login":"me"}', 'me'],
    ['application/json', '\ufeff{"login":"me"}', 'me'],
    ['application/json', '{"login":12}', ''],
    ['application/json', 'invalid', ''],
    ['text/plain', '{"login":"me"}', ''],
    ['application/json', '[]', ''],
  ])('reads a login only from a JSON account (%s, %s)', async (contentType, body, expected) => {
    globalThis.fetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(body, { headers: { 'content-type': contentType } }))
    expect(await login(transport())).toBe(expected)
  })

  it.each([204, 205])('keeps a %s response empty', async (status) => {
    globalThis.fetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }))
    const response = await transport().requestRaw('DELETE', '/repos/o/r')
    expect(response.data).toEqual(new Uint8Array())
  })

  it('keeps a successful HEAD response empty', async () => {
    globalThis.fetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null))
    const response = await transport().requestRaw('HEAD', '/repos/o/r')
    expect(response.data).toEqual(new Uint8Array())
  })

  it('propagates a failed binary body instead of silently returning an empty archive', async () => {
    const broken = new Error('body interrupted')
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(broken)
      },
    })
    const fakeFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(body, { headers: { 'content-type': 'application/zip' } }))
    globalThis.fetch = fakeFetch
    await expect(transport().requestRaw('GET', '/repos/o/r/actions/runs/1/logs')).rejects.toBe(
      broken,
    )
    expect(fakeFetch).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })
})
