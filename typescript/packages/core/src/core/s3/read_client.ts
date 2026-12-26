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

import type { S3StorageClient } from './client.ts'
import { getLogger } from '../../utils/log.ts'
import { createS3Client, discardBody, openReadConnections } from './transport.ts'
import type { S3SendClient } from './types.ts'
import type { S3Config } from '../../vfs/s3/config.ts'

const logger = getLogger('mirage.core.s3.read_client')

export interface ReadClient {
  readonly send: S3SendClient['send']
  readonly release: () => void
}

/**
 * `sdk.send` over shared connections, with the unread body of an answer the
 * SDK could not parse discarded, so it does not go on holding one.
 */
function sendShared(sdk: S3SendClient): S3SendClient['send'] {
  return async (command, options) => {
    try {
      return await sdk.send(command, options)
    } catch (err) {
      const answer = (err as { $response?: { body?: unknown } } | null)?.$response
      // A body the SDK read for its error may refuse; the read's error stands.
      await discardBody(answer?.body).catch((failure: unknown) => {
        logger.debug?.(`s3: discarding a failed read's answer failed ${String(failure)}`)
      })
      throw err
    }
  }
}

/**
 * Whether a mount's reads may share connections. Not where they go through
 * agents or URLs of the host's own, nor to a directory bucket or an access
 * point of one, whose session the SDK renews in the background, past the read
 * and the mount's close.
 */
function sharesConnections(config: S3Config): boolean {
  return (
    config.presignedUrlProvider === undefined &&
    config.httpAgentProvider === undefined &&
    !/--xa?-s3$/.test(config.bucket)
  )
}

/** A sdk for one read, over the connections the mount's reads share. */
export async function openReadClient(client: S3StorageClient): Promise<ReadClient> {
  const { config } = client
  const borrowed = sharesConnections(config)
    ? await client.borrowConnections(() => openReadConnections(config))
    : null
  if (borrowed === null) {
    const sdk = (await createS3Client(config)) as unknown as S3SendClient
    return { send: sdk.send.bind(sdk), release: () => sdk.destroy?.() }
  }
  try {
    const sdk = await createS3Client(config, borrowed.connections)
    return { send: sendShared(sdk as unknown as S3SendClient), release: borrowed.release }
  } catch (err) {
    borrowed.release()
    throw err
  }
}
