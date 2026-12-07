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

import { DropboxConfig as SharedDropboxConfig } from '../dropbox/config.ts'
import * as z from 'zod'
import { secretStr } from '../secrets.ts'

export interface DropboxConfig extends SharedDropboxConfig {
  /** Required when the server uses a refresh token. */
  clientSecret?: string
}

// A confidential client must supply the app secret for a refresh login.
export const DropboxConfig = z
  .object({
    ...SharedDropboxConfig.shape,
    clientSecret: secretStr()
      .optional()
      .describe('Dropbox app secret; needed with `refreshToken`.'),
  })
  .refine(
    ({ accessToken, clientId, clientSecret, refreshToken }) =>
      Boolean(accessToken) || (Boolean(clientId) && Boolean(clientSecret) && Boolean(refreshToken)),
    'DropboxConfig needs accessToken, or clientId, clientSecret and refreshToken',
  )
