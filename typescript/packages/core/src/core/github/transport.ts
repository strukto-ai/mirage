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

import { AppTokens, appJwt, type MintedToken } from '../../auth/github_app.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { sortedJson } from '../../stdlib/json.ts'
import type { JsonObject, JsonValue } from '../../types.ts'
import { getLogger } from '../../utils/log.ts'
import { asObject } from '../../utils/records.ts'
import { apiRequest, loweredHeaders, mergeHeaders } from '../api/client.ts'
import type { ApiResponse } from '../api/types.ts'
import type { GhConfig } from './config.ts'
import { API_BASE, API_VERSION, GRAPHQL_PATH } from './constants.ts'
import { GitHubApiError, GitHubConnectionError } from './errors.ts'
import { type GitHubAppAuth } from '../../auth/github_config.ts'

const logger = getLogger('mirage.core.github.transport')

/**
 * The headers an API call carries, an Authorization only with a token.
 *
 * Args:
 *   token (string | null): the token, or null when the caller supplies its own
 *     Authorization.
 */
export function githubHeaders(token: string | null): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': API_VERSION,
    ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
  }
}

/**
 * The GraphQL endpoint of the install whose REST base is `baseUrl`.
 *
 * gh pairs the two by host (internal/ghinstance, GraphQLEndpoint and
 * RESTPrefix): github.com serves REST at https://api.github.com/ and GraphQL
 * at https://api.github.com/graphql, while a GitHub Enterprise Server serves
 * REST at https://HOST/api/v3/ and GraphQL at https://HOST/api/graphql, which
 * is not under the REST base.
 *
 * Args:
 *   baseUrl (string): the REST base the install is configured with.
 *
 * Returns:
 *   string: the URL GraphQL queries are posted to.
 */
export function graphqlUrl(baseUrl: string): string {
  const base = rstripSlash(baseUrl)
  return base.endsWith('/api/v3') ? `${base.slice(0, -'/v3'.length)}/graphql` : `${base}/graphql`
}

/** GitHub REST and GraphQL requests, sharing one App installation's token. */
export class HttpGitHubTransport {
  readonly baseUrl: string
  private readonly fixedToken: string | undefined
  private readonly appTokens: AppTokens | null
  readonly timeout: number | undefined

  constructor(config: Pick<GhConfig, 'token' | 'app' | 'baseUrl' | 'timeout'>) {
    this.baseUrl = rstripSlash(config.baseUrl ?? API_BASE)
    this.timeout = config.timeout
    this.fixedToken = config.token
    this.appTokens = config.app === undefined ? null : new AppTokens(structuredClone(config.app))
  }

  /** Compare the credentials used to send requests and mint tokens on the same API base. */
  sameCredentials(other: HttpGitHubTransport): boolean {
    return (
      this.fixedToken === other.fixedToken &&
      sortedJson(this.appTokens?.app ?? null) === sortedJson(other.appTokens?.app ?? null)
    )
  }

  /** The configured token or the App installation's current token. */
  async token(): Promise<string> {
    if (this.fixedToken !== undefined) return this.fixedToken
    if (this.appTokens === null) throw new Error('GitHub auth takes a token or an app')
    const { app } = this.appTokens
    return this.appTokens.token(() => this.mint(app))
  }

  /**
   * Mint an installation token, narrowed to the App config's repositories and
   * permissions when it names them.
   */
  async mint(app: GitHubAppAuth): Promise<MintedToken> {
    const data = (await apiRequest(
      'POST',
      `${this.baseUrl}/app/installations/${String(app.installationId)}/access_tokens`,
      {
        errorOf,
        headers: {
          ...githubHeaders(await appJwt(app)),
          'Content-Type': 'application/json',
        },
        json: { repositories: app.repositories, permissions: app.permissions },
        timeout: this.timeout,
      },
    )) as { token: string; expires_at: string }
    return [data.token, Date.parse(data.expires_at) / 1000]
  }

  /** Read the JSON object used to resolve a clone's owner. */
  async get(path: string, params?: Record<string, string>): Promise<JsonObject> {
    const raw = await this.requestRaw('GET', path, undefined, params)
    const mime = raw.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
    if (mime !== 'application/json' && mime !== 'application/scim+json') return {}
    return jsonObject(new TextDecoder().decode(raw.data as Uint8Array))
  }

  /**
   * One GitHub call and its body as bytes, for a caller that reads the body by
   * its own rules.
   *
   * Args:
   *   method (string): the HTTP method.
   *   path (string): the endpoint path.
   *   body (JsonValue | Uint8Array): the JSON body, or bytes sent as they are;
   *     omitted sends none.
   *   params (Record<string, string>): query parameters.
   *   headers (Record<string, string>): headers to set over the defaults.
   */
  async requestRaw(
    method: string,
    path: string,
    body?: JsonValue | Uint8Array,
    params?: Record<string, string>,
    headers: Record<string, string> = {},
  ): Promise<ApiResponse> {
    // A caller's own Authorization wins, as gh adds its token only to a
    // request without one, so no token is minted for it.
    const own = Object.keys(headers).some((name) => name.toLowerCase() === 'authorization')
    const defaults = githubHeaders(own ? null : await this.token())
    const verb = method.toUpperCase()
    // `fetch` refuses a body on a GET or HEAD, where GitHub reads none.
    const sent = verb === 'GET' || verb === 'HEAD' ? undefined : body
    const binary = sent instanceof Uint8Array
    if (sent !== undefined) {
      defaults['Content-Type'] = binary ? 'application/octet-stream' : 'application/json'
    }
    return (await apiRequest(
      verb,
      path === GRAPHQL_PATH ? graphqlUrl(this.baseUrl) : this.baseUrl + path,
      {
        errorOf,
        headers: mergeHeaders(defaults, headers),
        params,
        ...(binary ? { body: sent as Uint8Array<ArrayBuffer> } : { json: sent }),
        read: 'bytes_response',
        fetchFn: connect,
        timeout: this.timeout,
      },
    )) as ApiResponse
  }
}

/** `fetch`, a call that gets no response worded as gh words it. */
const connect: typeof fetch = async (input, init) => {
  try {
    return await fetch(input, init)
  } catch (err) {
    if (!unanswered(err)) throw err
    const url = input instanceof Request ? input.url : String(input)
    throw connectionError(err, init?.method ?? 'GET', url)
  }
}

/** Whether a call failed before it was answered: no connection, or a stall. */
function unanswered(err: unknown): err is Error {
  return err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError')
}

/**
 * The error for a call that got no response at all, worded as gh words it.
 * A host that does not resolve reads "error connecting to HOST" with a
 * pointer at GitHub's status page (gh's `printError`), a refused connection
 * reads as Go's client reports one, `Get "URL": dial tcp ADDR: connect:
 * connection refused`, and anything else as the transport said it.
 */
function connectionError(err: Error, method: string, url: string): GitHubConnectionError {
  // A name with several addresses fails with one error for each.
  const reason: unknown = err.cause instanceof AggregateError ? err.cause.errors[0] : err.cause
  if (!(reason instanceof Error)) return new GitHubConnectionError(err.message)
  const { code, address, port } = reason as { code?: unknown; address?: unknown; port?: unknown }
  if (code === 'ECONNREFUSED' && typeof address === 'string') {
    const verb = method.charAt(0) + method.slice(1).toLowerCase()
    const host = address.includes(':') ? `[${address}]` : address
    return new GitHubConnectionError(
      `${verb} "${url}": dial tcp ${host}:${String(port)}: connect: connection refused`,
    )
  }
  if (!['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME'].includes(String(code)))
    return new GitHubConnectionError(reason.message)
  return new GitHubConnectionError(
    `error connecting to ${new URL(url).hostname}
check your internet connection or https://githubstatus.com`,
  )
}

/**
 * Upload one PR artifact attachment to GitHub's fixed upload endpoint.
 *
 * Args:
 *   transport (HttpGitHubTransport): the install that owns the credential.
 *   name (string): the attachment's basename.
 *   contentType (string): the media type of the file.
 *   repositoryId (string): the base repository's numeric ID.
 *   data (Uint8Array): the contents of the file.
 */
export async function uploadAttachment(
  transport: HttpGitHubTransport,
  name: string,
  contentType: string,
  repositoryId: string,
  data: Uint8Array,
): Promise<string> {
  if (transport.baseUrl !== API_BASE)
    throw new GitHubApiError('attaching files is not supported on GitHub Enterprise Server', 0)
  let response: ApiResponse
  try {
    const token = await transport.token()
    if (token === '') throw new GitHubApiError('attaching files requires authentication', 0)
    response = (await apiRequest('POST', 'https://uploads.github.com/user-attachments/assets', {
      errorOf,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
      },
      params: { name, content_type: contentType, repository_id: repositoryId },
      body: data as Uint8Array<ArrayBuffer>,
      read: 'response',
      timeout: transport.timeout,
      redirect: 'manual',
    })) as ApiResponse
  } catch (err) {
    if (unanswered(err)) throw new GitHubConnectionError('error connecting to uploads.github.com')
    throw err
  }
  if (response.status < 200 || response.status >= 300)
    throw new GitHubApiError('redirect not followed', 0)
  const { url } = asObject(response.data)
  if (
    typeof url !== 'string' ||
    !/^https:\/\/github\.com\/user-attachments\/assets\/[a-fA-F0-9-]+$/.test(url)
  )
    throw new GitHubApiError('the server returned no valid asset URL', 0)
  return url
}

function errorOf(response: Response, text: string): GitHubApiError {
  return new GitHubApiError(
    apiMessage(text, response.statusText),
    response.status,
    text,
    response.url,
    loweredHeaders(response.headers),
  )
}

function jsonObject(text: string): JsonObject {
  if (text === '') return {}
  try {
    return asObject(JSON.parse(text))
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err
    logger.debug?.('GitHub response is not JSON')
    return {}
  }
}

/**
 * GitHub's own wording for a failure, or the status reason, the twin of
 * python's `_api_message`.
 */
function apiMessage(body: string, reason: string): string {
  const message = jsonObject(body).message
  return typeof message === 'string' ? message : reason || body
}
