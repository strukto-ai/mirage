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

import { asArray, asObject, pickString, stringOf } from '../../utils/records.ts'
import type { HttpGitHubTransport } from './transport.ts'

/**
 * The authenticated account's login name: for an App, the account the
 * installation is on, read off a repository it reaches, since an
 * installation token cannot ask `/user`.
 *
 * Args:
 *   transport (HttpGitHubTransport): the API client.
 *   app (boolean): whether the transport rides an App installation.
 *
 * Returns:
 *   string: the login, empty when the account reports none.
 */
export async function login(transport: HttpGitHubTransport, app = false): Promise<string> {
  if (app) {
    const listed = await transport.get('/installation/repositories', { per_page: '1' })
    const repos = asArray(listed.repositories)
    const owner = asObject(repos[0]).owner
    const name = pickString(asObject(owner), 'login')
    if (name === null) {
      throw new Error(
        'a GitHub App installation that reaches no repository has no owner to clone from; use the "OWNER/REPO" format',
      )
    }
    return name
  }
  return stringOf(await transport.get('/user'), 'login')
}
