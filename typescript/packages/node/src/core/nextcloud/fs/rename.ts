import type { PathSpec } from '@struktoai/mirage-core/types'
import { enoent } from '@struktoai/mirage-core/errors/fs'
import type { NextcloudClient } from '../client.ts'
import { isNotFound, nextcloudKey } from '../util.ts'

export async function rename(
  client: NextcloudClient,
  source: PathSpec,
  destination: PathSpec,
): Promise<void> {
  const op = await client.operator()
  try {
    await op.rename(nextcloudKey(source), nextcloudKey(destination))
  } catch (error) {
    if (isNotFound(error)) throw enoent(source)
    throw error
  }
}
