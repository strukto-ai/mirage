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

import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { decodeBase64 } from '../../stdlib/base64.ts'
import { carriesCredentials } from './config.ts'
import {
  described,
  GrantTokenManager,
  issuerOf,
  OAuthGrantError,
  resourceMetadataUrls,
  serverMetadataUrls,
  tokenAnswer,
  tokenEndpointOf,
  tokenRequest,
} from './grant.ts'

const text = (value: Uint8Array): string => new TextDecoder().decode(value)
const bytes = (value: string): Uint8Array => new TextEncoder().encode(value)

/**
 * Serve each path's status and JSON body on a free port; 404 for any other
 * path. Runs `use` with the origin; `{origin}` in a body names it.
 */
async function served<T>(
  routes: Record<string, [number, unknown]>,
  use: (origin: string) => Promise<T>,
  located: Record<string, string> = {},
): Promise<T> {
  let origin = ''
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://x').pathname
    const [status, body] = routes[path] ?? [404, { error: 'nope' }]
    const where = located[path]
    response.writeHead(status, {
      'content-type': 'application/json',
      ...(where === undefined ? {} : { location: where.replaceAll('{origin}', origin) }),
    })
    response.end(JSON.stringify(body).replaceAll('{origin}', origin))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`
  try {
    return await use(origin)
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve()
      })
    })
  }
}

describe('tokenRequest', () => {
  it('sends client credentials with the secret as basic auth', () => {
    const [headers, body] = tokenRequest(
      { client_id: 'a b', client_secret: 's:1', scope: 'read write' },
      null,
    )
    expect(text(body)).toBe('grant_type=client_credentials&scope=read%20write')
    expect(text(decodeBase64((headers.Authorization ?? '').replace(/^Basic /, '')))).toBe(
      'a%20b:s%3A1',
    )
    expect(headers['Content-Type']).toBe('application/x-www-form-urlencoded')
  })

  it('names the resource of an MCP token request', () => {
    const [, body] = tokenRequest(
      { client_id: 'c', client_secret: 's' },
      null,
      'https://h.example/mcp',
    )
    expect(text(body)).toBe('grant_type=client_credentials&resource=https%3A%2F%2Fh.example%2Fmcp')
  })

  it('uses a refresh token grant and names a public client', () => {
    const [headers, body] = tokenRequest({ client_id: 'c', refresh_token: 'r' }, 'r2')
    expect(text(body)).toBe('grant_type=refresh_token&refresh_token=r2&client_id=c')
    expect(headers.Authorization).toBeUndefined()
  })
})

describe('tokenAnswer', () => {
  it.each<[string, [string, number, string | null]]>([
    ['{"access_token":"t","expires_in":60}', ['t', 60, null]],
    ['{"access_token":"t","refresh_token":"r2"}', ['t', Number.POSITIVE_INFINITY, 'r2']],
    ['{"access_token":"t","expires_in":true}', ['t', Number.POSITIVE_INFINITY, null]],
  ])('reads %s', (body, answer) => {
    expect(tokenAnswer(bytes(body))).toEqual(answer)
  })

  it.each([
    ['nope', 'the token answer is not JSON'],
    ['[]', 'the token answer is not a JSON object'],
    ['{"token_type":"bearer"}', 'the token answer holds no access_token'],
  ])('refuses %s', (body, error) => {
    expect(() => tokenAnswer(bytes(body))).toThrow(new OAuthGrantError(error))
  })
})

it('refuses an invalid bearer without quoting the token', () => {
  const body = bytes(JSON.stringify({ access_token: 'secret\r\nX-Other: x' }))
  expect(() => tokenAnswer(body)).toThrow(
    new OAuthGrantError('the access_token cannot be sent in a header'),
  )
})

it('a late 401 preserves a new grant with the same token', async () => {
  await served({ '/token': [200, { access_token: 'same' }] }, async (origin) => {
    const grant = new GrantTokenManager({
      client_id: 'c',
      client_secret: 's',
      token_url: `${origin}/token`,
    })
    const [first, previous] = await grant.bearer()
    grant.expire(previous)
    const [second, current] = await grant.bearer()
    expect(first).toBe('Bearer same')
    expect(second).toBe(first)
    expect(current).not.toBe(previous)
    grant.expire(previous)
    expect(await grant.bearer()).toEqual([second, current])
  })
})

describe('metadata', () => {
  it('is tried under the resource path, then at the origin', () => {
    expect(resourceMetadataUrls('https://h.example/v1/mcp/')).toEqual([
      'https://h.example/.well-known/oauth-protected-resource/v1/mcp',
      'https://h.example/.well-known/oauth-protected-resource',
    ])
    expect(resourceMetadataUrls('https://h.example')).toEqual([
      'https://h.example/.well-known/oauth-protected-resource',
    ])
  })

  it.each([
    ['https://user:pass@h.example/mcp', 'https://h.example'],
    ['https://H.example:443/mcp', 'https://h.example'],
    ['http://h.example:8080/mcp', 'http://h.example:8080'],
    ['http://[::1]:9/mcp', 'http://[::1]:9'],
  ])('names the origin of %s without credentials', (url, origin) => {
    expect(resourceMetadataUrls(url).at(-1)).toBe(`${origin}/.well-known/oauth-protected-resource`)
  })

  it('is tried as OAuth, then OpenID Connect', () => {
    expect(serverMetadataUrls('https://accounts.google.com/')).toEqual([
      'https://accounts.google.com/.well-known/oauth-authorization-server',
      'https://accounts.google.com/.well-known/openid-configuration',
    ])
    expect(serverMetadataUrls('https://auth.example/tenant')).toEqual([
      'https://auth.example/.well-known/oauth-authorization-server/tenant',
      'https://auth.example/.well-known/openid-configuration/tenant',
      'https://auth.example/tenant/.well-known/openid-configuration',
    ])
  })

  it('falls back to the origin and OpenID Connect discovery', async () => {
    const routes: Record<string, [number, unknown]> = {
      '/.well-known/oauth-protected-resource': [
        200,
        { authorization_servers: ['{origin}/tenant'] },
      ],
      '/tenant/.well-known/openid-configuration': [
        200,
        { issuer: '{origin}/tenant', token_endpoint: '{origin}/token' },
      ],
    }
    await served(routes, async (origin) => {
      const grant = new GrantTokenManager({ client_id: 'c', client_secret: 's' }, `${origin}/mcp`)
      expect(await grant.endpoint()).toBe(`${origin}/token`)
    })
  })

  it.each([
    ['{origin}/', '{origin}', true],
    ['{origin}', 'https://elsewhere.example', false],
    ['{origin}', null, false],
  ])(
    'counts metadata only for the issuer the resource named (%s, %s)',
    async (named, issuer, found) => {
      const routes: Record<string, [number, unknown]> = {
        '/.well-known/oauth-protected-resource': [200, { authorization_servers: [named] }],
        '/.well-known/oauth-authorization-server': [
          200,
          { token_endpoint: '{origin}/token', ...(issuer === null ? {} : { issuer }) },
        ],
      }
      await served(routes, async (origin) => {
        const grant = new GrantTokenManager({ client_id: 'c', client_secret: 's' }, `${origin}/mcp`)
        if (found) expect(await grant.endpoint()).toBe(`${origin}/token`)
        else await expect(grant.endpoint()).rejects.toThrow(OAuthGrantError)
      })
    },
  )

  it('sends no credentials to a discovered endpoint over plain http', async () => {
    const routes: Record<string, [number, unknown]> = {
      '/.well-known/oauth-protected-resource': [200, { authorization_servers: ['{origin}'] }],
      '/.well-known/oauth-authorization-server': [
        200,
        { issuer: '{origin}', token_endpoint: 'http://auth.example/token' },
      ],
    }
    await served(routes, async (origin) => {
      const grant = new GrantTokenManager({ client_id: 'c', client_secret: 's' }, `${origin}/mcp`)
      await expect(grant.endpoint()).rejects.toThrow(
        new OAuthGrantError(
          'the token endpoint http://auth.example/token is not https; no credentials go to it',
        ),
      )
    })
  })

  it('starts a later grant from the config at the rotated refresh token', async () => {
    const held = ['rotating-ts-1']
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk.toString()))
      request.on('end', () => {
        const sent = new URLSearchParams(body).get('refresh_token')
        if (sent !== held.at(-1)) {
          response.writeHead(400, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: 'invalid_grant' }))
          return
        }
        held.push(`rotating-ts-${String(held.length + 1)}`)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            access_token: `access-${String(held.length)}`,
            expires_in: 3600,
            refresh_token: held.at(-1),
          }),
        )
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const oauth = {
      client_id: 'c',
      refresh_token: 'rotating-ts-1',
      token_url: `http://127.0.0.1:${String(port)}/token`,
    }
    try {
      const earlier = new GrantTokenManager(oauth)
      expect(await new GrantTokenManager(oauth).getToken()).toBe('access-2')
      expect(await new GrantTokenManager(oauth).getToken()).toBe('access-3')
      expect(await earlier.getToken()).toBe('access-4')
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    }
  })

  /** A token endpoint at `/token` that rotates `<prefix>-1` on each use and refuses a token it retired once `refusal` settles; at `/fixed` one that answers only `<prefix>-1`. */
  async function rotating<T>(
    prefix: string,
    refusal: Promise<void>,
    use: (origin: string) => Promise<T>,
  ): Promise<T> {
    const held = [`${prefix}-1`]
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk.toString()))
      request.on('end', () => {
        const sent = new URLSearchParams(body).get('refresh_token')
        const reply = (status: number, value: unknown): void => {
          response.writeHead(status, { 'content-type': 'application/json' })
          response.end(JSON.stringify(value))
        }
        if ((request.url ?? '') === '/fixed') {
          if (sent === `${prefix}-1`) reply(200, { access_token: 'fixed', expires_in: 3600 })
          else reply(400, { error: 'invalid_grant' })
          return
        }
        if (sent !== held.at(-1)) {
          void refusal.then(() => {
            reply(400, { error: 'invalid_grant' })
          })
          return
        }
        held.push(`${prefix}-${String(held.length + 1)}`)
        reply(200, {
          access_token: `access-${String(held.length)}`,
          expires_in: 3600,
          refresh_token: held.at(-1),
        })
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      return await use(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`)
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve()
        })
      })
    }
  }

  it('gives both of two grants refreshing at once a token', async () => {
    let release = (): void => undefined
    const refusal = new Promise<void>((resolve) => {
      release = resolve
    })
    await rotating('racing-ts', refusal, async (origin) => {
      const oauth = { client_id: 'c', refresh_token: 'racing-ts-1', token_url: `${origin}/token` }
      const runs = [
        new GrantTokenManager(oauth).getToken(),
        new GrantTokenManager(oauth).getToken(),
      ]
      await Promise.race(runs).finally(release)
      expect((await Promise.all(runs)).sort()).toEqual(['access-2', 'access-3'])
    })
  })

  it('keeps the rotations of registrations that share a token apart', async () => {
    await rotating('shared-ts', Promise.resolve(), async (origin) => {
      const rotates = new GrantTokenManager({
        client_id: 'c',
        refresh_token: 'shared-ts-1',
        token_url: `${origin}/token`,
      })
      const stays = new GrantTokenManager({
        client_id: 'c',
        refresh_token: 'shared-ts-1',
        token_url: `${origin}/fixed`,
      })
      expect(await rotates.getToken()).toBe('access-2')
      expect(await stays.getToken()).toBe('fixed')
    })
  })

  it.each<[string | null, Record<string, [number, unknown]>, Record<string, string>]>([
    ['http://h.example/mcp', {}, {}],
    [
      null,
      { '/.well-known/oauth-protected-resource': [302, {}] },
      { '/.well-known/oauth-protected-resource': '{origin}/elsewhere' },
    ],
  ])('skips plain-http and redirected discovery (%s)', async (resource, routes, located) => {
    await served(
      routes,
      async (origin) => {
        const grant = new GrantTokenManager(
          { client_id: 'c', client_secret: 's' },
          resource ?? `${origin}/mcp`,
        )
        await expect(grant.endpoint()).rejects.toThrow(/no resource metadata/)
      },
      located,
    )
  })

  it.each([307, 308])(
    'refuses a %i from the token endpoint rather than follow it',
    async (status) => {
      const routes: Record<string, [number, unknown]> = {
        '/token': [status, {}],
        '/elsewhere': [200, { access_token: 'a', expires_in: 60 }],
      }
      await served(
        routes,
        async (origin) => {
          const grant = new GrantTokenManager({
            client_id: 'c',
            client_secret: 's',
            refresh_token: 'r',
            token_url: `${origin}/token`,
          })
          await expect(grant.getToken()).rejects.toThrow(
            new OAuthGrantError(
              `the token endpoint answered ${String(status)}: redirect not followed`,
              status,
            ),
          )
        },
        { '/token': '{origin}/elsewhere' },
      )
    },
  )

  it.each([
    ['https://auth.example/token', true],
    ['http://127.0.0.1:9/token', true],
    ['http://[::1]:9/token', true],
    ['http://localhost/token', true],
    ['http://auth.example/token', false],
    ['https://', false],
    ['https:///token', false],
    ['https://auth.example:/token', false],
    ['https://auth.example\n', false],
    ['http://localhost\n', false],
    ['https://auth.example/tok\ten', false],
    ['https://auth.example/tok en', false],
    ['https://auth.example/tok%20en', true],
    ['https://auth.example:notaport/token', false],
    ['https://auth.example:65536/token', false],
    ['https://auth.example:0/token', false],
    ['https://user@auth.example/token', false],
    ['ftp://auth.example/token', false],
    ['not a url', false],
  ])('sends credentials to %s: %s', (url, carried) => {
    expect(carriesCredentials(url)).toBe(carried)
  })

  it('names every place it looked when none answers', async () => {
    await served({}, async (origin) => {
      const grant = new GrantTokenManager({ client_id: 'c', client_secret: 's' }, `${origin}/mcp`)
      await expect(grant.endpoint()).rejects.toThrow(
        new OAuthGrantError(
          `no resource metadata at ${origin}/.well-known/oauth-protected-resource/mcp or ${origin}/.well-known/oauth-protected-resource`,
        ),
      )
    })
  })

  it('names the issuer and the token endpoint', () => {
    expect(issuerOf(bytes('{"authorization_servers":["https://a"]}'))).toBe('https://a')
    expect(tokenEndpointOf(bytes('{"token_endpoint":"https://a/t"}'))).toBe('https://a/t')
    expect(() => issuerOf(bytes('{"authorization_servers":[]}'))).toThrow(
      'names no authorization server',
    )
    expect(() => tokenEndpointOf(bytes('{}'))).toThrow('names no token endpoint')
  })
})

describe('a refusal', () => {
  it.each([
    [
      '{"error":"invalid_client","error_description":"not found."}',
      ': invalid_client (not found.)',
    ],
    ['{"error":"unsupported_grant_type"}', ': unsupported_grant_type'],
    ['{"error":""}', ''],
    ['[1]', ''],
    ['<html>', ''],
  ])('of %s says its OAuth error', (body, said) => {
    expect(described(body)).toBe(said)
  })

  it.each(['r%2Bsecret', 'r%2bsecret'])(
    'masks a refusal that echoes the token as %s',
    async (echoed) => {
      const routes: Record<string, [number, unknown]> = {
        '/token': [400, { error: 'invalid_grant', error_description: `refresh ${echoed} expired` }],
      }
      await served(routes, async (origin) => {
        const grant = new GrantTokenManager({
          client_id: 'c',
          refresh_token: 'r+secret',
          token_url: `${origin}/token`,
        })
        const error = await grant.getToken().then(
          () => null,
          (caught: unknown) => caught as Error,
        )
        expect(error?.message).not.toContain('secret')
      })
    },
  )

  it('quotes its error and masks the secrets', async () => {
    const routes: Record<string, [number, unknown]> = {
      '/token': [
        400,
        {
          error: 'invalid_grant',
          error_description: 'Basic YzpzLXNlY3JldA== and r-secret',
        },
      ],
    }
    await served(routes, async (origin) => {
      const grant = new GrantTokenManager({
        client_id: 'c',
        client_secret: 's-secret',
        refresh_token: 'r-secret',
        token_url: `${origin}/token`,
      })
      const refused = await grant.getToken().then(
        () => null,
        (error: unknown) => error,
      )
      expect(refused).toBeInstanceOf(OAuthGrantError)
      expect((refused as OAuthGrantError).message).toBe(
        'the token endpoint answered 400: invalid_grant (Basic *** and ***)',
      )
      expect((refused as OAuthGrantError).status).toBe(400)
    })
  })
})
