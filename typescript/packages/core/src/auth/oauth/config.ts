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
import { LOOPBACK_HOSTS } from '../../core/api/constants.ts'
import { secretStr } from '../../secrets/schema.ts'

/**
 * Whether a token endpoint may be sent a client secret or a refresh token:
 * over https, or over http to this machine only.
 */
export function carriesCredentials(url: string): boolean {
  // Reject missing hosts, userinfo and empty ports before URL normalization.
  const authority = /^https?:\/\/([^/\\?#@\s]+)(?:[/?#]|$)/i.exec(url)?.[1]
  if (!authority || authority.endsWith(':') || !URL.canParse(url)) return false
  const parsed = new URL(url)
  const host = parsed.hostname.replace(/^\[|\]$/g, '')
  return parsed.port !== '0' && (parsed.protocol === 'https:' || LOOPBACK_HOSTS.has(host))
}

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
    for (const value of [oauth.client_secret, oauth.refresh_token]) {
      if (value != null && !value.trim()) {
        ctx.addIssue({ code: 'custom', message: 'oauth credentials must not be blank' })
      }
    }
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

export type OAuthConfig = z.infer<typeof OAuthConfig>
