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

import * as z from 'zod'
import type { ConfigOf } from '../../vfs/secrets.ts'
import { secretStr } from '../../vfs/secrets.ts'
import { DEFAULT_TIMEOUT, HEADER_NAME, HEADER_VALUE, LOOPBACK_HOSTS } from './constants.ts'

/**
 * Whether a token endpoint may be sent a client secret or a refresh token:
 * over https, or over http to this machine only.
 */
export function carriesCredentials(url: string): boolean {
  if (!URL.canParse(url)) return false
  const parsed = new URL(url)
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  return parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(host))
}

/** Headers a config sends on every request: an issue for a name or a value no header can carry. */
export function checkHeaders(headers: Record<string, string>, ctx: z.RefinementCtx): void {
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME.test(name)) {
      ctx.addIssue({ code: 'custom', path: [name], message: `'${name}' is not a header name` })
    } else if (!HEADER_VALUE.test(value)) {
      ctx.addIssue({
        code: 'custom',
        path: [name],
        message: `header '${name}' holds a character no header carries`,
      })
    }
  }
}

const timeoutSeconds = z.number().positive()
const timeoutMetadata = {
  description:
    'Seconds a request may wait to connect, or between two reads of its answer, before it fails; a download that keeps flowing is never cut off.',
  default: DEFAULT_TIMEOUT,
}

export const TimeoutConfig = z.object({ timeout: timeoutSeconds.optional().meta(timeoutMetadata) })
export const defaultRequestTimeout = timeoutSeconds.default(DEFAULT_TIMEOUT).meta(timeoutMetadata)

/**
 * OAuth 2 credentials Mirage trades for an access token, which every request
 * then carries as `Authorization: Bearer`; Mirage renews it before it
 * expires, and once more when the server answers 401. With a `refresh_token`
 * it uses the refresh-token grant, else the client-credentials grant. No
 * browser takes part. A client secret goes as basic auth; a public client
 * with a refresh token needs none. A rotated refresh token replaces the
 * configured one for the process's life. An MCP server's `token_url`, when
 * unset, is the one its protected-resource metadata names.
 */
// Its keys keep the config's own spelling: a nested block is not renamed.
export const OAuthConfig = z
  .strictObject({
    client_id: z.string(),
    client_secret: secretStr().nullish(),
    refresh_token: secretStr().nullish(),
    token_url: z.string().nullish(),
    scope: z.string().nullish(),
  })
  .superRefine((oauth, ctx) => {
    const none = (value: unknown): boolean => value === undefined || value === null
    if (none(oauth.client_secret) && none(oauth.refresh_token)) {
      ctx.addIssue({
        code: 'custom',
        message: 'oauth needs a client_secret, a refresh_token, or both',
      })
    }
    if (!none(oauth.token_url) && !carriesCredentials(oauth.token_url ?? '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['token_url'],
        message: 'token_url must be an https URL, or http on this machine',
      })
    }
  })

export type OAuthConfig = ConfigOf<typeof OAuthConfig>

/**
 * How a request authenticates, as one flat block: `bearer` sends
 * `Authorization: Bearer <token>`, `header` sends `<name>: <token>`, `query`
 * adds `<name>=<token>`, `basic` sends `<username>:<token>` as basic auth.
 *
 * One flat strict object, not a union: the snapshot redaction never walks a
 * union's members, so a union would save the token.
 */
export const HTTPAuth = z
  .strictObject({
    type: z.enum(['bearer', 'header', 'query', 'basic']),
    token: secretStr(),
    name: z.string().nullish(),
    username: z.string().nullish(),
  })
  .superRefine((auth, ctx) => {
    const named = auth.type === 'header' || auth.type === 'query'
    const hasName = auth.name !== undefined && auth.name !== null
    if (named !== hasName) {
      ctx.addIssue({
        code: 'custom',
        path: ['name'],
        message: named ? `${auth.type} auth needs a name` : `${auth.type} auth takes no name`,
      })
    }
    const basic = auth.type === 'basic'
    if (basic !== (auth.username !== undefined && auth.username !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['username'],
        message: basic ? 'basic auth needs a username' : `${auth.type} auth takes no username`,
      })
    }
    if ((auth.type === 'bearer' || auth.type === 'header') && !HEADER_VALUE.test(auth.token)) {
      ctx.addIssue({
        code: 'custom',
        path: ['token'],
        message: 'the token holds a character no header carries',
      })
    }
    if (auth.username?.includes(':') === true) {
      ctx.addIssue({
        code: 'custom',
        path: ['username'],
        message: "a basic auth username cannot hold ':'",
      })
    }
    if (auth.type === 'header' && hasName && !HEADER_NAME.test(auth.name ?? '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['name'],
        message: `'${String(auth.name)}' is not a header name`,
      })
    }
  })

export type HTTPAuth = ConfigOf<typeof HTTPAuth>

/** An HTTP API's fixed endpoint, headers and credentials. */
export const HTTPConfig = z
  .strictObject({
    baseUrl: z.string().refine(
      (value) => {
        if (!URL.canParse(value)) return false
        const url = new URL(value)
        return (
          (url.protocol === 'http:' || url.protocol === 'https:') &&
          url.hostname !== '' &&
          url.search === '' &&
          url.hash === '' &&
          url.username === '' &&
          url.password === ''
        )
      },
      {
        message:
          'base_url must be an http(s) URL with a host and no query, fragment or credentials',
      },
    ),
    /** Headers sent with each call. Credentials take precedence over headers of the same name. */
    headers: z.record(z.string(), secretStr()).superRefine(checkHeaders).nullish(),
    auth: HTTPAuth.nullish(),
    /** OAuth 2 credentials traded for the bearer token every call carries; exclusive with `auth`. */
    oauth: OAuthConfig.nullish(),
  })
  .superRefine((config, ctx) => {
    if ((config.auth ?? null) !== null && (config.oauth ?? null) !== null) {
      ctx.addIssue({ code: 'custom', message: 'set auth or oauth, not both' })
    }
    if (!URL.canParse(config.baseUrl)) return
    const url = new URL(config.baseUrl)
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const local = LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')
    const sends =
      (config.auth !== undefined && config.auth !== null) ||
      (config.oauth !== undefined && config.oauth !== null) ||
      Object.keys(config.headers ?? {}).length > 0
    if (url.protocol === 'http:' && !local && sends) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseUrl'],
        message: 'auth and headers need an https base_url unless its host is local',
      })
    }
  })

export type HTTPConfig = ConfigOf<typeof HTTPConfig>
