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
import { DEFAULT_HOST, DEFAULT_TRACE_LIMIT } from '../../core/langfuse/constants.ts'
import type { ConfigOf } from '../secrets.ts'
import * as z from 'zod'
import { secretStr } from '../secrets.ts'

export const LangfuseConfig = z.object({
  ...TimeoutConfig.shape,
  publicKey: z
    .string()
    .refine((value) => value.trim() !== '', 'Langfuse publicKey cannot be empty')
    .describe('Langfuse project public key.'),
  secretKey: secretStr()
    .refine((value) => value.trim() !== '', 'Langfuse secretKey cannot be empty')
    .describe('Langfuse project secret key.'),
  host: z.string().optional().meta({
    description: 'Langfuse API host; override for a self-hosted or regional instance.',
    default: DEFAULT_HOST,
  }),
  defaultTraceLimit: z.number().int().optional().meta({
    description:
      "The most traces one trace listing (`traces/` or a session's traces) shows. An older trace is still readable by its id.",
    default: DEFAULT_TRACE_LIMIT,
  }),
  defaultFromTimestamp: z
    .string()
    .optional()
    .describe(
      'List only traces from this ISO 8601 timestamp on. Unset lists whatever the project holds, up to `defaultTraceLimit`.',
    ),
})

export type LangfuseConfig = ConfigOf<typeof LangfuseConfig>
