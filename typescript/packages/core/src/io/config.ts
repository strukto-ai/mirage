import * as z from 'zod'
import { CHUNK_SIZE } from './constants.ts'
import { PIPE_CAPACITY } from './constants.ts'

/** Workspace limits for each in-flight byte queue. */
export class IOConfig {
  readonly bufferBytes: number

  constructor(config: { readonly bufferBytes?: number } = {}) {
    const parsed = z
      .object({
        bufferBytes: z
          .number()
          .int()
          .min(CHUNK_SIZE)
          .max(Number.MAX_SAFE_INTEGER)
          .default(PIPE_CAPACITY),
      })
      .strict()
      .parse(config)
    this.bufferBytes = parsed.bufferBytes
    Object.freeze(this)
  }
}
