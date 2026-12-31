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
import { HEADER_NAME, HEADER_VALUE } from '../core/api/constants.ts'
import { secretStr } from '../secrets/schema.ts'
import { encodeBase64 } from '../stdlib/base64.ts'
import { percentEncoded } from '../utils/encoding.ts'

/** A validated HTTP(S) endpoint without embedded credentials. */
export function httpEndpoint(url: string): URL | null {
  // URL parsers silently remove raw control characters. Validate the
  // original endpoint before comparing the normalized host.
  if (/[\s\p{C}]/u.test(url)) return null
  // Reject missing hosts, userinfo and empty ports before URL normalization.
  const authority = /^https?:\/\/([^/\\?#@\s]+)(?:[/?#]|$)/i.exec(url)?.[1]
  if (!authority || authority.endsWith(':') || !URL.canParse(url)) return null
  const parsed = new URL(url)
  return parsed.port === '0' ? null : parsed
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

export type HTTPAuth = z.infer<typeof HTTPAuth>

/** Header layers merged by name without regard to case, a later layer replacing an earlier one. */
export function merged(...layers: Readonly<Record<string, string>>[]): Record<string, string> {
  const byName = new Map<string, [string, string]>()
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer)) byName.set(name.toLowerCase(), [name, value])
  }
  return Object.fromEntries(byName.values())
}

/** The HTTP Basic Authorization value for a service or an OAuth token endpoint. */
export function basicAuthorization(username: string, password: string): string {
  return `Basic ${encodeBase64(new TextEncoder().encode(`${username}:${password}`))}`
}

/** Configured headers with the credential taking precedence in any case. */
export function authHeaders(
  headers: Readonly<Record<string, string>> | null | undefined,
  auth?: HTTPAuth | null,
): Record<string, string> {
  if (auth === undefined || auth === null || auth.type === 'query') return { ...headers }
  if (auth.type === 'header') return merged(headers ?? {}, { [auth.name ?? '']: auth.token })
  if (auth.type === 'basic') {
    const value = basicAuthorization(auth.username ?? '', auth.token)
    return merged(headers ?? {}, { Authorization: value })
  }
  return merged(headers ?? {}, { Authorization: `Bearer ${auth.token}` })
}

/** The credential as percent-encoded query pairs, if it goes in the URL. */
export function authQuery(auth: HTTPAuth | null | undefined): [string, string][] {
  return auth?.type === 'query'
    ? [[percentEncoded(auth.name ?? ''), percentEncoded(auth.token)]]
    : []
}
