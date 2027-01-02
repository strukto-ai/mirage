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

import { S3StorageClient, declaredEndpoint } from '../../core/s3/client.ts'
import type { S3Provider } from '../../core/s3/types.ts'
import { VFSName } from '../../types.ts'
import { VFSConfigError } from '../errors.ts'
import type { S3Config as S3CoreConfig, S3HttpAgents } from '../s3/config.ts'
import { normalizeKeyPrefix } from '../../utils/key_prefix.ts'
import { S3_FAMILY_RENAME, S3Config as S3CoreConfigSchema } from '../s3/config.ts'
import { S3VFS as CoreS3VFS } from '../s3/s3.ts'
import { s3StorageLocation } from '../s3/storage_id.ts'
import type { RedactedSchema } from '../secrets.ts'
import * as z from 'zod'
import { FIELD_NORMALIZERS, secretStr } from '../secrets.ts'
import type { ConfigState } from '../types.ts'

export interface S3Config extends S3CoreConfig {
  profile?: string
  proxy?: string
}

export const S3Config = S3CoreConfigSchema.extend({
  profile: z
    .string()
    .optional()
    .describe(
      'Named profile in the shared AWS config and credentials files that supplies credentials when no access key pair is given.',
    ),
  proxy: secretStr()
    .optional()
    .describe('Proxy URL for every HTTP and HTTPS request to the endpoint.'),
}).register(FIELD_NORMALIZERS, {
  rename: {
    aws_access_key_id: 'accessKeyId',
    aws_secret_access_key: 'secretAccessKey',
    aws_session_token: 'sessionToken',
    ...S3_FAMILY_RENAME,
  },
})

export class S3VFS extends CoreS3VFS {
  /**
   * The agents a mount's `proxy` sends its requests through, which a host
   * with sockets of its own sets (node); without it, a mount that names a
   * proxy is refused.
   */
  static proxyAgents: ((proxy: string) => S3HttpAgents | Promise<S3HttpAgents>) | null = null

  override readonly name: string = VFSName.S3
  override readonly cachesReads: boolean = true
  override readonly supportsSnapshot: boolean = true
  override readonly sizesAlwaysKnown: boolean = true
  override readonly readRevalidatable: boolean = true
  readonly config: S3Config
  override readonly client: S3StorageClient

  constructor(config: S3Config, provider?: S3Provider) {
    super()
    const normalized = normalizeKeyPrefix(config.keyPrefix)
    const cfg: S3Config = { ...config }
    if (normalized !== undefined) {
      cfg.keyPrefix = normalized
    } else {
      delete cfg.keyPrefix
    }
    this.config = cfg
    const endpoint = declaredEndpoint(cfg)
    const proxy = cfg.proxy
    const agents = S3VFS.proxyAgents
    if (proxy !== undefined && proxy !== '' && agents === null) {
      throw new VFSConfigError('s3: this host cannot send requests through a proxy; drop proxy')
    }
    this.client = new S3StorageClient(
      {
        ...cfg,
        ...(endpoint !== undefined ? { endpoint } : {}),
        ...(proxy !== undefined && proxy !== '' && agents !== null
          ? { httpAgentProvider: () => agents(proxy) }
          : {}),
      },
      provider,
    )
  }

  override storageLocation(): string {
    return s3StorageLocation(this.config)
  }

  override getState(): Promise<ConfigState<RedactedSchema<typeof S3Config>>> {
    return Promise.resolve(this.configState(S3Config, this.config))
  }
}
