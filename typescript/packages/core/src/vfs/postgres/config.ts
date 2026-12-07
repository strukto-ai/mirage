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
import { defaultRequestTimeout } from '../../core/api/config.ts'
import { secretStr } from '../secrets.ts'

// `dsn` is the credential, so it carries the secret marker the redactor
// reads; the rest are the knobs python's `PostgresConfig` declares.
export const PostgresConfig = z
  .object({
    timeout: defaultRequestTimeout,
    dsn: secretStr().describe(
      "Postgres connection string. The default browser driver connects over Neon's HTTP transport, so a browser mount needs a Neon connection string.",
    ),
    schemas: z
      .array(z.string())
      .readonly()
      .nullable()
      .default(null)
      .describe(
        'Schemas to show in the tree; others are hidden. Unset shows every schema except `pg_catalog`, `information_schema` and `pg_*`.',
      ),
    defaultRowLimit: z.number().int().default(1000).meta({
      description:
        'Rows a windowed read returns when it passes an offset but no limit, and the rows one page of a streamed `rows.jsonl` fetches.',
      default: 1000,
    }),
    maxReadRows: z.number().int().default(10_000).meta({
      description:
        'Most rows one read returns. A whole read past it is refused, and so is a `head -n` / `tail -n` count past it on a table that long (`File too large`); `wc -l` counts past it.',
      default: 10_000,
    }),
    maxReadBytes: z
      .number()
      .int()
      .default(10 * 1024 * 1024)
      .meta({
        description:
          'Most bytes of `rows.jsonl` one read returns; a whole read past it is refused (`File too large`).',
        default: 10 * 1024 * 1024,
      }),
  })
  .strict()

export type PostgresConfig = z.input<typeof PostgresConfig>
