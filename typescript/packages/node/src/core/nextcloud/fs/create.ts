import type { PathSpec } from '@struktoai/mirage-core/types'
import type { NextcloudClient } from '../client.ts'
import { write } from './write.ts'

export function create(client: NextcloudClient, path: PathSpec): Promise<void> {
  return write(client, path, new Uint8Array())
}
