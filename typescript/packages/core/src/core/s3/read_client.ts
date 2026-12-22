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

import type { S3Accessor } from '../../accessor/s3.ts'
import { createS3Client, discardBody, openReadConnections } from './client.ts'
import type { S3SendClient } from './types.ts'

export interface ReadClient {
  readonly send: S3SendClient['send']
  readonly release: () => void
}

/**
 * `client.send`, with the unread body of an answer the SDK could not parse
 * discarded, so a shared connection is not left holding it.
 */
function sending(client: S3SendClient): S3SendClient['send'] {
  return async (command, options) => {
    try {
      return await client.send(command, options)
    } catch (err) {
      await discardBody((err as { $response?: { body?: unknown } }).$response?.body)
      throw err
    }
  }
}

/**
 * A client for one read, over the connections the mount's reads share. A mount
 * whose requests go through agents or URLs of the host's own shares none.
 */
export async function openReadClient(accessor: S3Accessor): Promise<ReadClient> {
  const { config } = accessor
  const borrowed =
    config.presignedUrlProvider === undefined && config.httpAgentProvider === undefined
      ? await accessor.borrowConnections(() => openReadConnections(config))
      : null
  try {
    const client = (await createS3Client(config, borrowed?.connections)) as unknown as S3SendClient
    return { send: sending(client), release: borrowed?.release ?? (() => client.destroy?.()) }
  } catch (err) {
    borrowed?.release()
    throw err
  }
}
