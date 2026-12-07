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
import { MsGraphConfig, optionalText, resolveMsGraphConfig } from '../core/msgraph/config.ts'
import { Accessor } from './base.ts'

export interface OneNoteConfig extends MsGraphConfig {
  userId?: string
}

export const OneNoteConfig = z.object({
  ...MsGraphConfig.shape,
  graphBaseUrl: z
    .string()
    .optional()
    .describe(
      'Full Graph service root, version segment included, for a private endpoint or a test server; Microsoft serves the OneNote API only in the worldwide cloud. Unset uses `https://graph.microsoft.com/v1.0`.',
    ),
  userId: z
    .string()
    .optional()
    .describe(
      "User ID or UPN whose notebooks the mount reads, ones the signed-in user may open; unset reads the signed-in user's.",
    ),
})

export function resolveOneNoteConfig(config: OneNoteConfig) {
  const validated = OneNoteConfig.parse(config)
  return {
    ...resolveMsGraphConfig(config),
    userId: optionalText(validated.userId),
  }
}

export class OneNoteAccessor extends Accessor {
  readonly config: ReturnType<typeof resolveOneNoteConfig>

  constructor(config: OneNoteConfig) {
    super()
    this.config = resolveOneNoteConfig(config)
  }
}
