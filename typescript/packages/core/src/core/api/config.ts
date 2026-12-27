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
import { checkHeaders, HTTPAuth, httpEndpoint } from '../../auth/http.ts'
import { OAuthConfig } from '../../auth/oauth/config.ts'
import { type ConfigOf, secretStr } from '../../secrets/schema.ts'
import { DEFAULT_TIMEOUT, LOOPBACK_HOSTS } from './constants.ts'

const timeoutSeconds = z.number().positive()
const timeoutMetadata = {
  description:
    'Seconds a request may wait to connect, or between two reads of its answer, before it fails; a download that keeps flowing is never cut off.',
  default: DEFAULT_TIMEOUT,
}

export const TimeoutConfig = z.object({ timeout: timeoutSeconds.optional().meta(timeoutMetadata) })
export const defaultRequestTimeout = timeoutSeconds.default(DEFAULT_TIMEOUT).meta(timeoutMetadata)

/** An HTTP API's fixed endpoint, headers and credentials. */
export const HTTPConfig = z
  .strictObject({
    baseUrl: z.string(),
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
    const url = httpEndpoint(config.baseUrl)
    if (url === null || /[?#]/.test(config.baseUrl)) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseUrl'],
        message:
          'base_url must be an http(s) URL with a host and no query, fragment or credentials',
      })
      return
    }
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
