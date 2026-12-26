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
import { MsGraphConfig, optionalText, resolveMsGraphConfig } from '../msgraph/config.ts'
import { BackendClient } from '../api/base.ts'

export interface OutlookConfig extends MsGraphConfig {
  userId?: string
  maxMessages?: number
}

export const OutlookConfig = z.object({
  ...MsGraphConfig.shape,
  userId: z
    .string()
    .optional()
    .describe(
      "User ID or UPN whose mailbox the mount reads, under app-only auth; unset reads the signed-in user's.",
    ),
  maxMessages: z
    .number()
    .int()
    .min(1)
    .default(1000)
    .describe(
      "How many of a folder's newest messages the mount lists and `grep` searches; a day directory or a glob over days lists at most this many of its own.",
    ),
})

export function resolveOutlookConfig(config: OutlookConfig) {
  const validated = OutlookConfig.parse(config)
  return {
    ...resolveMsGraphConfig(config),
    userId: optionalText(validated.userId),
    maxMessages: validated.maxMessages,
  }
}

export class OutlookClient extends BackendClient {
  readonly config: ReturnType<typeof resolveOutlookConfig>
  /**
   * Whether the mount walks under a `walkLimit`, asked when a listing runs,
   * since the mount settles its own once mounted; a listing then keeps each
   * message's text for the search.
   */
  readonly capped: () => boolean

  constructor(config: OutlookConfig, capped: () => boolean = () => true) {
    super()
    this.config = resolveOutlookConfig(config)
    this.capped = capped
  }
}
