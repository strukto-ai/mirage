import * as z from 'zod'
import type { ConfigOf } from '../../vfs/secrets.ts'
import { secretStr } from '../../vfs/secrets.ts'
import { TimeoutConfig } from '../api/config.ts'

const Name = z
  .string()
  .min(1)
  .regex(/^[^/\\\0]+$/)
  .refine((value) => !['.', '..'].includes(value), 'entity must be a filesystem name')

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
        'Maximum pages per listing. History reads cover at most `pageSize * maxPages` steps. A full read checks the last step before fetching rows. A short `head` preview fetches the last step and first rows together, then follows gaps within the step budget.',
      ),
  })
  .strict()
export type WandbConfig = ConfigOf<typeof WandbConfig>
