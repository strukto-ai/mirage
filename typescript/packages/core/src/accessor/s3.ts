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
import { currentRequest } from '../io/web/request.ts'
import type { S3Config } from '../vfs/s3/config.ts'
import { Accessor } from './base.ts'

/** The variables that decide who signs a client's requests and where they go. */
const CLIENT_ENV = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_SHARED_CREDENTIALS_FILE',
  'AWS_CONFIG_FILE',
  'AWS_ROLE_ARN',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
  'AWS_REGION',
  'AWS_ENDPOINT_URL',
  'AWS_ENDPOINT_URL_S3',
  'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS',
  'AWS_USE_FIPS_ENDPOINT',
  'AWS_USE_DUALSTACK_ENDPOINT',
] as const

function clientEnv(): (string | undefined)[] {
  const env =
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {}
  return CLIENT_ENV.map((name) => env[name])
}

/** One client, destroyed once it is let go and its last borrower is done. */
class SharedClient {
  private readonly env = clientEnv()
  private readonly opening: Promise<S3Client>
  private opened: Partial<S3Client> | null = null
  private borrowers = 0
  private kept = true

  constructor(open: () => Promise<S3Client>) {
    this.opening = open()
  }

  /** Whether a client opened now would sign and send as this one does. */
  isCurrent(): boolean {
    return clientEnv().every((value, i) => value === this.env[i])
  }

  /** Counted before the client opens, so letting go meanwhile strands none. */
  async borrow(): Promise<BorrowedClient> {
    this.borrowers += 1
    const client = await this.opening
    this.opened = client
    let held = true
    return {
      client,
      release: () => {
        if (!held) return
        held = false
        this.borrowers -= 1
        this.destroyUnused()
      },
    }
  }

  letGo(): void {
    this.kept = false
    this.destroyUnused()
  }

  private destroyUnused(): void {
    if (!this.kept && this.borrowers === 0) this.opened?.destroy?.()
  }
}

export interface BorrowedClient {
  readonly client: S3Client
  readonly release: () => void
}

export class S3Accessor extends Accessor {
  readonly config: S3Config
  private shared: SharedClient | null = null
  private closed = false

  constructor(config: S3Config) {
    super()
    this.config = config
  }

  /**
   * The mount's client, so operations reuse its connections; release it when
   * done. `open` runs only when there is none to share. An operation gets a
   * client of its own once the accessor is closed, and inside an incoming
   * request, whose sockets an edge runtime does not carry to the next one.
   *
   * The driver passes `open`, as building a client is a layer above this one.
   */
  async borrow(open: () => Promise<S3Client>): Promise<BorrowedClient> {
    if (this.closed || currentRequest() !== null) {
      const own = new SharedClient(open)
      const borrowed = own.borrow()
      own.letGo()
      return borrowed
    }
    if (this.shared?.isCurrent() === false) this.letGo()
    const shared = (this.shared ??= new SharedClient(open))
    try {
      return await shared.borrow()
    } catch (err) {
      if (this.shared === shared) this.shared = null
      throw err
    }
  }

  /** Let the client go; the last operation under way destroys it. */
  override close(): Promise<void> {
    this.closed = true
    this.letGo()
    return Promise.resolve()
  }

  private letGo(): void {
    this.shared?.letGo()
    this.shared = null
  }
}
