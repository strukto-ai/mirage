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
import { TimeoutConfig } from '../api/config.ts'
import { SLACK_API } from './constants.ts'

export const SlackConfig = z.object({
  ...TimeoutConfig.shape,
  token: secretStr().describe(
    'Slack token every API call sends: a bot token (`xoxb-`) or a user token (`xoxp-`).',
  ),
  searchToken: secretStr()
    .optional()
    .describe(
      "User token (`xoxp-`) with `search:read`, used only for Slack's `search.*` methods, which refuse a bot token. Unset searches with `token`.",
    ),
  baseUrl: z.string().optional().meta({
    description: 'Slack Web API root; override to point at a fake or proxy.',
    default: SLACK_API,
  }),
})

export type SlackConfig = ConfigOf<typeof SlackConfig>
