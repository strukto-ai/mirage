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

import type { S3Client } from '@aws-sdk/client-s3'
import { liveEgress } from '../../io/gateway.ts'
import { type NetworkRule, networkBound } from '../../io/network.ts'
import { currentRequest } from '../../io/web/request.ts'
import type { S3Config } from '../../vfs/s3/config.ts'
import { BackendClient } from '../api/base.ts'
import { FoundPaths, type ResponseCache } from '../api/responses.ts'
import { getLogger } from '../../utils/log.ts'
import { AWS, CUSTOM, PROVIDER_DOMAINS } from './constants.ts'
import type { S3Provider } from './types.ts'

const logger = getLogger('mirage.core.s3.client')

/** What an SDK client sends its requests over. */
export type S3Connections = S3Client['config']['requestHandler'] & { destroy(): void }

export interface BorrowedConnections {
  readonly connections: S3Connections
  readonly release: () => void
}

/**
 * The endpoint a mount declares: the config's, else AWS_ENDPOINT_URL_S3 or
 * AWS_ENDPOINT_URL unless AWS_IGNORE_CONFIGURED_ENDPOINT_URLS is true. An
 * endpoint set only in an AWS profile is not read, and a host with no process
 * environment has none.
 */
export function declaredEndpoint(config: S3Config): string | undefined {
  if (config.endpoint !== undefined && config.endpoint !== '') return config.endpoint
  const env: Record<string, string | undefined> =
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  if (env.AWS_IGNORE_CONFIGURED_ENDPOINT_URLS?.toLowerCase() === 'true') return undefined
  const endpoint = env.AWS_ENDPOINT_URL_S3 ?? ''
  if (endpoint !== '') return endpoint
  return env.AWS_ENDPOINT_URL !== '' ? env.AWS_ENDPOINT_URL : undefined
}

function providerAt(endpoint: string | undefined): S3Provider {
  if (endpoint === undefined) return AWS
  let host: string
  try {
    host = new URL(endpoint).hostname
  } catch (error) {
    logger.debug?.(`endpoint not parsed: ${endpoint}: ${String(error)}`)
    return CUSTOM
  }
  for (const [domain, provider] of PROVIDER_DOMAINS)
    if (host === domain || host.endsWith(`.${domain}`)) return provider
  return CUSTOM
}

export class S3StorageClient extends BackendClient {
  readonly config: S3Config
  private readonly declared: S3Provider | undefined
  readonly found = new FoundPaths()
  // Apart for each network rule, so none carries a read its rule would refuse.
  private readonly connections = new Map<NetworkRule | null, Promise<S3Connections>>()
  private borrowers = 0
  private closed = false

  /** @param provider how the store differs from S3; left out, the endpoint decides. */
  constructor(config: S3Config, provider?: S3Provider) {
    super()
    this.config = config
    this.declared = provider
  }

  /**
   * Where this client's requests go; undefined for AWS's default. With none in
   * the config, the environment is read each time, as each op's client reads
   * it. Mirrors Python's `endpoint`.
   */
  get endpoint(): string | undefined {
    return declaredEndpoint(this.config)
  }

  /**
   * How the store behind this client differs from S3. A VFS built for one
   * provider, such as `r2`, says so itself. The `s3` VFS goes by its endpoint.
   * Mirrors Python's `provider`.
   */
  get provider(): S3Provider {
    return this.declared ?? providerAt(this.endpoint)
  }

  override caches(): readonly ResponseCache<unknown, unknown>[] {
    return [this.found]
  }

  /**
   * The connections this mount's reads share, to release when done; `open`
   * makes them for the first. Null once the client is closed, where a policy
   * judges each connection, and inside an incoming request, whose sockets an
   * edge runtime does not carry to the next.
   */
  async borrowConnections(open: () => Promise<S3Connections>): Promise<BorrowedConnections | null> {
    for (const egress of liveEgress()) if (await egress.hooked) return null
    if (this.closed || currentRequest() !== null) return null
    const rule = networkBound()
    const opening = this.connections.get(rule) ?? open()
    this.connections.set(rule, opening)
    this.borrowers += 1
    let held = true
    const release = (): void => {
      if (!held) return
      held = false
      this.borrowers -= 1
      this.destroyUnused()
    }
    try {
      return { connections: await opening, release }
    } catch (err) {
      if (this.connections.get(rule) === opening) this.connections.delete(rule)
      release()
      throw err
    }
  }

  /** Close the connections, once the last read under way is done with them. */
  override close(): Promise<void> {
    this.closed = true
    this.destroyUnused()
    return Promise.resolve()
  }

  private destroyUnused(): void {
    if (!this.closed || this.borrowers > 0) return
    for (const opening of this.connections.values()) {
      void opening.then((connections) => {
        connections.destroy()
      })
    }
    this.connections.clear()
  }
}
