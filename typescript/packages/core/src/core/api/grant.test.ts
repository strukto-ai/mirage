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
import { decodeBase64 } from '../../utils/base64.ts'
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
): Promise<T> {
  let origin = ''
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? '/', 'http://x').pathname
    const [status, body] = routes[path] ?? [404, { error: 'nope' }]
    response.writeHead(status, { 'content-type': 'application/json' })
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
    expect(resourceMetadataUrls(url).at(-1)).toBe(
      `${origin}/.well-known/oauth-protected-resource`,
    )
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
      '/tenant/.well-known/openid-configuration': [200, { token_endpoint: '{origin}/token' }],
    }
    await served(routes, async (origin) => {
      const grant = new GrantTokenManager({ client_id: 'c', client_secret: 's' }, `${origin}/mcp`)
      expect(await grant.endpoint()).toBe(`${origin}/token`)
    })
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

  it('quotes its error and masks the secrets', async () => {
    const routes: Record<string, [number, unknown]> = {
      '/token': [400, { error: 'invalid_grant', error_description: 'refresh r-secret expired' }],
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
        'the token endpoint answered 400: invalid_grant (refresh *** expired)',
      )
      expect((refused as OAuthGrantError).status).toBe(400)
    })
  })
})
