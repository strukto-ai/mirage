import * as z from 'zod'
import type { ConfigOf } from '../../vfs/secrets.ts'
import { secretStr } from '../../vfs/secrets.ts'
import { TimeoutConfig } from '../api/config.ts'

const Name = z
  .string()
  .min(1)
  .regex(/^[^/\\\0]+$/)
  .refine((value) => !['.', '..'].includes(value))

export const WandbConfig = z
  .object({
    ...TimeoutConfig.shape,
    entities: z
      .array(Name)
      .min(1)
      .describe(
        'W&B entities (users or teams) the mount shows as top-level directories; no other entity is reachable.',
      ),
    apiKey: secretStr()
      .default('')
      .describe('W&B API key, sent as HTTP Basic auth. Empty sends no credentials.'),
    baseUrl: z
      .string()
      .default('https://api.wandb.ai')
      .describe(
        'W&B API root. Queries go to its `/graphql`, and only downloads from the same origin carry the key.',
      ),
    pageSize: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(100)
      .describe('Items per GraphQL page, and steps per window when reading `history.jsonl`.'),
    maxPages: z
      .number()
      .int()
      .min(1)
      .default(10000)
      .describe(
        'Maximum pages per listing or history scan. History reads cover at most `pageSize * maxPages` steps. The separate request for the last step can also return the first rows for `head`.',
      ),
  })
  .strict()
export type WandbConfig = ConfigOf<typeof WandbConfig>
