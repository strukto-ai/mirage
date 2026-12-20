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

import { maskValues } from '../../secrets/summary.ts'
import { encodeBase64 } from '../../utils/base64.ts'
import { getLogger } from '../../utils/log.ts'
import { type ApiResponse, apiRequest } from './client.ts'
import type * as z from 'zod'
import { carriesCredentials, type OAuthConfig } from './config.ts'
import { OAUTH_EARLY } from './constants.ts'
import { ApiError } from './errors.ts'
import { TokenManager } from './oauth.ts'

const logger = getLogger('mirage.core.api.grant')

/** A token endpoint, or the metadata naming it, refused or answered with something no token can be read from. */
export class OAuthGrantError extends ApiError {
  constructor(message: string, status: number | null = null) {
    super(message, status)
    this.name = 'OAuthGrantError'
  }
}

/**
 * The OAuth error code a refusal carries and its description (RFC 6749,
 * section 5.2), as `: code (description)`; empty for an answer that carries
 * none.
 */
export function described(text: string): string {
  let answer: unknown
  try {
    answer = JSON.parse(text)
  } catch {
    logger.debug?.("the token endpoint's refusal is not JSON")
    return ''
  }
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) return ''
  const { error: code, error_description: description } = answer as Record<string, unknown>
  if (typeof code !== 'string' || code === '') return ''
  if (typeof description === 'string' && description !== '') return `: ${code} (${description})`
  return `: ${code}`
}

function errorOf(response: Response, text: string): Error {
  return new OAuthGrantError(
    `the token endpoint answered ${String(response.status)}${described(text)}`,
    response.status,
  )
}

function metadataErrorOf(response: Response): Error {
  return new OAuthGrantError(`answered ${String(response.status)}`, response.status)
}

/** Escape a credential for a query or form with RFC 3986 encoding. */
export const encoded = (text: string): string =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )

/**
 * The headers and form body of one token request: the refresh-token grant
 * while a refresh token is held, else client credentials; a client secret
 * goes as basic auth, a public client's id in the body.
 */
export function tokenRequest(
  oauth: z.infer<typeof OAuthConfig>,
  refreshToken: string | null,
  resource: string | null = null,
): [Record<string, string>, Uint8Array] {
  const pairs: [string, string][] =
    refreshToken !== null
      ? [
          ['grant_type', 'refresh_token'],
          ['refresh_token', refreshToken],
        ]
      : [['grant_type', 'client_credentials']]
  if (oauth.scope !== undefined && oauth.scope !== null && oauth.scope !== '') {
    pairs.push(['scope', oauth.scope])
  }
  if (resource !== null) pairs.push(['resource', resource])
  const headers: Record<string, string> = {
    'Content-Type': 'application/x-www-form-urlencoded',
    Accept: 'application/json',
  }
  if (oauth.client_secret === undefined || oauth.client_secret === null) {
    pairs.push(['client_id', oauth.client_id])
  } else {
    const pair = `${encoded(oauth.client_id)}:${encoded(oauth.client_secret)}`
    headers.Authorization = `Basic ${encodeBase64(new TextEncoder().encode(pair))}`
  }
  const body = pairs.map(([name, value]) => `${encoded(name)}=${encoded(value)}`).join('&')
  return [headers, new TextEncoder().encode(body)]
}

function objectOf(body: Uint8Array, what: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(new TextDecoder().decode(body))
  } catch {
    throw new OAuthGrantError(`the ${what} is not JSON`)
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new OAuthGrantError(`the ${what} is not a JSON object`)
  }
  return value as Record<string, unknown>
}

/**
 * What a token endpoint answered: the access token, the seconds it lives
 * (forever without `expires_in`), and a rotated refresh token.
 */
export function tokenAnswer(body: Uint8Array): [string, number, string | null] {
  const answer = objectOf(body, 'token answer')
  const access = answer.access_token
  if (typeof access !== 'string' || access === '') {
    throw new OAuthGrantError('the token answer holds no access_token')
  }
  const expires = answer.expires_in
  const lives = typeof expires === 'number' ? expires : Number.POSITIVE_INFINITY
  const rotated = answer.refresh_token
  return [access, lives, typeof rotated === 'string' && rotated !== '' ? rotated : null]
}

function originAndPath(url: string): [string, string] {
  const parts = new URL(url)
  return [`${parts.protocol}//${parts.host}`, parts.pathname.replace(/\/+$/, '')]
}

/**
 * Where a protected resource's metadata may live (RFC 9728), in the order MCP
 * clients try them: `/.well-known/oauth-protected-resource` with the
 * resource's path after it, then at the origin alone.
 */
export function resourceMetadataUrls(url: string): string[] {
  const [origin, path] = originAndPath(url)
  const root = `${origin}/.well-known/oauth-protected-resource`
  return path === '' ? [root] : [`${root}${path}`, root]
}

/**
 * Where an authorization server's metadata may live, in the order MCP clients
 * try them: OAuth metadata (RFC 8414), then OpenID Connect discovery, each
 * with the issuer's path after the well-known name, then OpenID Connect's own
 * form, the path before it.
 */
export function serverMetadataUrls(issuer: string): string[] {
  const [origin, path] = originAndPath(issuer)
  const server = `${origin}/.well-known/oauth-authorization-server`
  const provider = `${origin}/.well-known/openid-configuration`
  if (path === '') return [server, provider]
  return [
    `${server}${path}`,
    `${provider}${path}`,
    `${origin}${path}/.well-known/openid-configuration`,
  ]
}

/** The first authorization server a protected resource names. */
export function issuerOf(body: Uint8Array): string {
  const servers = objectOf(body, 'resource metadata').authorization_servers
  const first: unknown = Array.isArray(servers) ? servers[0] : undefined
  if (typeof first !== 'string' || first === '') {
    throw new OAuthGrantError('the resource names no authorization server')
  }
  return first
}

/**
 * The token endpoint an authorization server's metadata names; with `issuer`,
 * only from metadata that names that issuer, as RFC 8414 asks, a trailing
 * slash aside: Google's resource metadata names
 * `https://accounts.google.com/`, its own the issuer without it.
 */
export function tokenEndpointOf(body: Uint8Array, issuer: string | null = null): string {
  const document = objectOf(body, 'server metadata')
  const named = document.issuer
  if (
    issuer !== null &&
    (typeof named !== 'string' || named.replace(/\/+$/, '') !== issuer.replace(/\/+$/, ''))
  ) {
    throw new OAuthGrantError(`the authorization server metadata does not name issuer ${issuer}`)
  }
  const endpoint = document.token_endpoint
  if (typeof endpoint !== 'string' || endpoint === '') {
    throw new OAuthGrantError('the authorization server names no token endpoint')
  }
  return endpoint
}

// The refresh token each registration's configured one has rotated to, for
// the process's life, by client, endpoint (or resource) and that token: a
// manager made later from the same config, as an installed CLI is after the
// one that listed its tools, starts from the newest rather than from one the
// provider has already retired.
const ROTATED = new Map<string, string>()

/**
 * Access tokens from an OAuth 2 grant: client credentials, or a refresh token
 * while one is held, at the configured token endpoint or the one `resource`'s
 * metadata names (RFC 9728, then RFC 8414). A rotated refresh token replaces
 * the configured one for the process's life, in every manager made from that
 * config, read again before each refresh so a manager picks up a rotation
 * another one made.
 */
export class GrantTokenManager extends TokenManager {
  readonly oauth: z.infer<typeof OAuthConfig>
  readonly resource: string | null
  readonly rotation: string | null
  tokenUrl: string | null
  refreshToken: string | null

  constructor(oauth: z.infer<typeof OAuthConfig>, resource: string | null = null) {
    super(OAUTH_EARLY)
    this.oauth = oauth
    this.resource = resource
    this.tokenUrl = oauth.token_url ?? null
    const configured = oauth.refresh_token ?? null
    this.rotation =
      configured === null
        ? null
        : JSON.stringify([oauth.client_id, oauth.token_url ?? resource ?? '', configured])
    this.refreshToken = this.rotation === null ? null : (ROTATED.get(this.rotation) ?? configured)
  }

  /**
   * What `read` finds in the first of `urls` that answers with it; a URL that
   * refuses, answers without it, redirects or is not https (or http on this
   * machine) passes to the next, since its answer decides where the
   * credentials go. Throws OAuthGrantError when none answers with it.
   */
  private async first(
    urls: readonly string[],
    read: (body: Uint8Array) => string,
    what: string,
  ): Promise<string> {
    for (const url of urls) {
      try {
        if (!carriesCredentials(url)) throw new OAuthGrantError(`${url} is not https`)
        const answer = (await apiRequest('GET', url, {
          errorOf: metadataErrorOf,
          headers: { Accept: 'application/json' },
          read: 'bytes_response',
          redirect: 'manual',
        })) as ApiResponse
        if (answer.status === 0 || (answer.status >= 300 && answer.status < 400)) {
          throw new OAuthGrantError(
            `${url} answered ${String(answer.status)}: redirect not followed`,
            answer.status,
          )
        }
        return read(answer.data as Uint8Array)
      } catch (error) {
        if (!(error instanceof OAuthGrantError)) throw error
        logger.debug?.(`no ${what} at ${url}: ${error.message}`)
      }
    }
    throw new OAuthGrantError(`no ${what} at ${urls.join(' or ')}`)
  }

  /** The token endpoint: the configured one, else the one the resource's metadata names, found once. */
  async endpoint(): Promise<string> {
    if (this.tokenUrl === null) {
      if (this.resource === null) throw new OAuthGrantError('oauth needs a token_url')
      const issuer = await this.first(
        resourceMetadataUrls(this.resource),
        issuerOf,
        'resource metadata',
      )
      const found = await this.first(
        serverMetadataUrls(issuer),
        (body) => tokenEndpointOf(body, issuer),
        'authorization server metadata',
      )
      if (!carriesCredentials(found)) {
        throw new OAuthGrantError(
          `the token endpoint ${found} is not https; no credentials go to it`,
        )
      }
      this.tokenUrl = found
    }
    return this.tokenUrl
  }

  /**
   * Every credential the grant sends, as held and as the form encodes it, its
   * escapes in either case, so an error that echoes any of these spellings is
   * masked.
   */
  private secrets(): string[] {
    const held = [
      this.refreshToken ?? '',
      this.oauth.client_secret ?? '',
      this.oauth.refresh_token ?? '',
    ]
    return held.flatMap((text) => [
      text,
      encoded(text),
      encoded(text).replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()),
    ])
  }

  /**
   * A new access token and its life, from the newest refresh token any
   * manager of this registration holds; a refusal of a token that another
   * manager rotated meanwhile is tried once more with the replacement.
   */
  protected async refreshPair(): Promise<[string, number]> {
    const url = await this.endpoint()
    if (this.rotation !== null) {
      this.refreshToken = ROTATED.get(this.rotation) ?? this.refreshToken
    }
    const sent = this.refreshToken
    try {
      return await this.exchange(url)
    } catch (error) {
      const newer = this.rotation === null ? undefined : ROTATED.get(this.rotation)
      if (!(error instanceof OAuthGrantError) || newer === undefined || newer === sent) throw error
      this.refreshToken = newer
      return this.exchange(url)
    }
  }

  /**
   * One token request with the refresh token held. A redirect is refused, not
   * followed: a 307 or 308 would send the body, and the refresh token in it,
   * to wherever it points. A browser hands a redirect back as status 0.
   */
  private async exchange(url: string): Promise<[string, number]> {
    const [headers, body] = tokenRequest(this.oauth, this.refreshToken, this.resource)
    let answer: ApiResponse
    try {
      answer = (await apiRequest('POST', url, {
        errorOf,
        headers,
        body: body as unknown as BodyInit,
        read: 'bytes_response',
        redirect: 'manual',
      })) as ApiResponse
    } catch (error) {
      if (!(error instanceof OAuthGrantError)) throw error
      throw new OAuthGrantError(maskValues(error.message, this.secrets()), error.status)
    }
    if (answer.status === 0 || (answer.status >= 300 && answer.status < 400)) {
      throw new OAuthGrantError(
        `the token endpoint answered ${String(answer.status)}: redirect not followed`,
        answer.status,
      )
    }
    const [access, lives, rotated] = tokenAnswer(answer.data as Uint8Array)
    if (rotated !== null) {
      this.refreshToken = rotated
      if (this.rotation !== null) ROTATED.set(this.rotation, rotated)
    }
    return [access, lives]
  }
}
