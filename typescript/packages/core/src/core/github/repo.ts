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

import type { GitHubAccessor } from '../../accessor/github.ts'
import type { GitHubTransport } from './client.ts'
import { GRAPHQL_PATH } from './constants.ts'

export async function fetchDefaultBranch(
  transport: GitHubTransport,
  owner: string,
  repo: string,
): Promise<string> {
  const data = (await transport.get(`/repos/${owner}/${repo}`)) as { default_branch: string }
  return data.default_branch
}

/** Resolve the default branch once, including concurrent readers. */
export async function ensureDefaultBranch(accessor: GitHubAccessor): Promise<string> {
  if (accessor.defaultBranch !== null) return accessor.defaultBranch
  accessor.branchPending ??= fetchDefaultBranch(
    accessor.account.transport,
    accessor.owner,
    accessor.repo,
  )
    .then((branch) => (accessor.defaultBranch = branch))
    .finally(() => {
      accessor.branchPending = null
    })
  return accessor.branchPending
}

export async function ensureRef(accessor: GitHubAccessor): Promise<string> {
  accessor.ref ??= await ensureDefaultBranch(accessor)
  return accessor.ref
}

/**
 * The authenticated account's login name: for an App, the account the
 * installation is on, read off a repository it reaches, since an
 * installation token cannot ask `/user`.
 *
 * Args:
 *   transport (GitHubTransport): the API client.
 *   app (boolean): whether the transport rides an App installation.
 *
 * Returns:
 *   string: the login, empty when the account reports none.
 */
export async function login(transport: GitHubTransport, app = false): Promise<string> {
  if (app) {
    const listed = (await transport.get('/installation/repositories', { per_page: '1' })) as {
      repositories?: { owner?: { login?: unknown } }[]
    } | null
    const name = listed?.repositories?.[0]?.owner?.login
    if (typeof name !== 'string') {
      throw new Error(
        'a GitHub App installation that reaches no repository has no owner to clone from; use the "OWNER/REPO" format',
      )
    }
    return name
  }
  const me = (await transport.get('/user')) as { login?: string }
  return me.login ?? ''
}

/**
 * Run one GraphQL query and return its data, refusing the way gh does.
 *
 * gh names each error with the path of the field that raised it and joins
 * them: `GraphQL: Could not resolve to a Repository with the name 'o/r'.
 * (repository)`.
 */
export async function graphqlData(
  transport: GitHubTransport,
  query: string,
  variables: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = (await transport.request('POST', GRAPHQL_PATH, { query, variables })) as {
    data?: Record<string, unknown> | null
    errors?: {
      message?: string
      path?: (string | number)[]
    }[]
  }
  if (response.errors !== undefined && response.errors.length > 0) {
    const messages = response.errors.map((error) => {
      const path = (error.path ?? []).map(String).join('.')
      return path === '' ? (error.message ?? '') : `${error.message ?? ''} (${path})`
    })
    throw new Error(`GraphQL: ${messages.join(', ')}`)
  }
  return response.data ?? {}
}
