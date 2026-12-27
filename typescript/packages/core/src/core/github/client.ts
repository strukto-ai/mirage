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

import { HttpGitHubTransport, type GitHubTransport } from './transport.ts'
import type { GhConfig } from './config.ts'
import { API_BASE } from './constants.ts'
import { BackendClient } from '../api/base.ts'
import { rstripSlash } from '../../utils/slash.ts'

/** The GitHub account for a gh install. */
export class GitHubClient extends BackendClient {
  readonly config: GhConfig
  readonly apiBase: string
  transport: GitHubTransport

  constructor(config: GhConfig, transport?: GitHubTransport) {
    super()
    this.config = structuredClone(config)
    this.transport = transport ?? new HttpGitHubTransport(config)
    this.apiBase =
      this.transport instanceof HttpGitHubTransport
        ? this.transport.baseUrl
        : rstripSlash(config.baseUrl ?? API_BASE)
  }

  /** Share a transport and App tokens only across matching accounts. */
  override join(peers: readonly BackendClient[]): void {
    for (const account of peers) {
      if (
        account instanceof GitHubClient &&
        account.apiBase === this.apiBase &&
        account !== this &&
        this.transport instanceof HttpGitHubTransport &&
        account.transport instanceof HttpGitHubTransport &&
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
