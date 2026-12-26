import type { PathSpec } from '@struktoai/mirage-core/types'
import type { NextcloudClient } from '../client.ts'
import { remove } from './rm.ts'

/**
 * Remove an empty collection, refusing one that holds a child or gains one
 * before the DELETE lands (`remove`). Mirrors Python's `rmdir`.
 */
export async function rmdir(client: NextcloudClient, path: PathSpec): Promise<void> {
  await remove(client, path, true)
}
