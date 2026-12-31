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

import { BackendClient } from '../api/base.ts'
import type { GhConfig } from './config.ts'
import { HttpGitHubTransport } from './transport.ts'

/** The GitHub account for a gh install. */
export class GitHubClient extends BackendClient {
  readonly config: GhConfig
  transport: HttpGitHubTransport

  constructor(config: GhConfig) {
    super()
    this.config = structuredClone(config)
    this.transport = new HttpGitHubTransport(config)
  }

  /** The REST base its calls go to: github.com's when none is set. */
  get apiBase(): string {
    return this.transport.baseUrl
  }

  /** Ride an App's tokens with a peer account on the same credential and API base. */
  override join(peers: readonly BackendClient[]): void {
    for (const account of peers) {
      if (
        account instanceof GitHubClient &&
        account.apiBase === this.apiBase &&
        account !== this &&
        this.transport.sameCredentials(account.transport)
      ) {
        this.transport = account.transport
        return
      }
    }
  }

  /** Two accounts on the same API base may reach the same repository. */
  override reaches(peer: BackendClient): boolean {
    return peer instanceof GitHubClient && peer.apiBase === this.apiBase
  }
}
