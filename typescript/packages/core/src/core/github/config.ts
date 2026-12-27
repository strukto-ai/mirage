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
import { GitHubAppAuth } from '../../auth/github_config.ts'
import type { ConfigOf } from '../../vfs/secrets.ts'
import { secretStr } from '../../vfs/secrets.ts'
import { TimeoutConfig } from '../api/config.ts'

export const GhConfig = z
  .object({
    ...TimeoutConfig.shape,
    token: secretStr().optional(),
    app: GitHubAppAuth.optional(),
    baseUrl: z.string().optional(),
    repo: z.string().optional(),
    branch: z.string().optional(),
  })
  .superRefine(({ token, app }, ctx) => {
    if ((token === undefined) === (app === undefined)) {
      const got = token === undefined ? 'neither' : 'both'
      ctx.addIssue({
        code: 'custom',
        message: `GitHub auth takes exactly one of token or app; got ${got}`,
      })
    }
  })

// Derived, not declared twice. The schema is the one doing real work --
// it validates an install's config and carries the `secretStr` marker
// redaction reads -- so a hand-written twin only adds a shape that can
// drift from it, which is how `branch` reached the schema and not the type.
export type GhConfig = ConfigOf<typeof GhConfig>
