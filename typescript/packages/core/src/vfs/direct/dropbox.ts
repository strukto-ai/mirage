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

import { TimeoutConfig } from '../../core/api/config.ts'
import { secretSchema, secretStr, z } from '../secrets.ts'

// Stricter than core's DropboxConfig on purpose: a server is a confidential
// client and python requires the secret too, while the browser refreshes as a
// PKCE public client that has none. The class in core takes either.
export interface DropboxConfig {
  timeout?: number
  clientId?: string
  clientSecret?: string
  refreshToken?: string
  accessToken?: string
  rootPath?: string
  endpoint?: string
  refreshFn?: (refreshToken: string) => Promise<{ accessToken: string; expiresIn: number }>
}

export const DropboxConfig = z
  .object({
    ...TimeoutConfig.shape,
    clientId: z.string().optional().describe('Dropbox app key; needed with `refreshToken`.'),
    clientSecret: secretStr()
      .optional()
      .describe('Dropbox app secret; needed with `refreshToken`.'),
    refreshToken: secretStr()
      .optional()
      .describe('Long-lived OAuth refresh token; mirage mints short-lived access tokens from it.'),
    accessToken: secretStr()
      .optional()
      .describe(
        'Dropbox access token, used as is with no refresh; it expires after about four hours. It wins over the refresh token.',
      ),
    rootPath: z
      .string()
      .optional()
      .describe(
        'Dropbox folder the mount uses as its root, such as `/Projects`; unset or `/` is the account root. `..` segments are rejected.',
      ),
    endpoint: z
      .string()
      .optional()
      .describe(
        "Base URL that replaces Dropbox's OAuth, API and content hosts, such as a test server. Unset uses Dropbox's hosts.",
      ),
    // Declared so parse keeps it, marked secret so no snapshot carries it.
    refreshFn: secretSchema(
      z.custom<NonNullable<DropboxConfig['refreshFn']>>((value) => typeof value === 'function'),
    )
      .optional()
      .describe(
        "Function that takes the refresh token and returns `{ accessToken, expiresIn }` (seconds), called instead of Dropbox's token endpoint, for example so the app secret stays on a backend.",
      ),
  })
  .refine(
    ({ accessToken, clientId, clientSecret, refreshToken }) =>
      accessToken !== undefined ||
      (Boolean(clientId) && clientSecret !== undefined && refreshToken !== undefined),
    'DropboxConfig needs accessToken, or clientId, clientSecret and refreshToken',
  )
