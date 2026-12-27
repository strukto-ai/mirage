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

import type { Octokit } from '@octokit/core'
import type { RequestError } from '@octokit/request-error'
import type { ApiResponse } from '../api/client.ts'
import {
  apiRequest,
  apiStream,
  bodyChunks,
  loweredHeaders,
  readBytes,
  stallTimeout,
  wireHeaders,
} from '../api/client.ts'
import { MAX_BODY_BYTES } from '../../io/memory.ts'
import { ApiError } from '../api/errors.ts'
import { AppTokens, appMinter, type MintedToken } from '../../auth/github_app.ts'
import type { GitHubAppAuth } from '../../auth/github_config.ts'
import { API_BASE, API_VERSION, GRAPHQL_PATH, RAW_MEDIA_TYPE } from './constants.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { sortedJson } from '../../utils/sort.ts'
import { rstripChars } from '../../utils/text.ts'

// A rate limit is a wait, not a failure, but an unbounded wait is a hang;
// three attempts is what octokit's own docs use for an unattended client.
// The count rides plugin-retry's own options rather than every request's:
// its limiter re-sends any failed request whose options carry a count, so a
// count there sent a 404 or a 422 four times over before reporting it.
const GITHUB_RETRIES = 3

export interface GitHubTransport {
  get(path: string, params?: Record<string, string>): Promise<unknown>
  request(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>,
    headers?: Record<string, string>,
  ): Promise<unknown>
  requestWithResponse?(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>,
    headers?: Record<string, string>,
  ): Promise<ApiResponse>
  /** A call whose body comes back as its bytes, however it is typed. */
  requestRaw?(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>,
    headers?: Record<string, string>,
  ): Promise<ApiResponse>
  /** Upload a PR artifact attachment to GitHub's fixed upload endpoint. */
  postAttachment?(
    name: string,
    contentType: string,
    repositoryId: string,
    data: Uint8Array,
  ): Promise<ApiResponse>
  /** GET a path's raw media type as its bytes arrive. */
  stream?(path: string): AsyncIterable<Uint8Array>
  /**
   * GET a download URL outside the API as its bytes arrive, with no
   * credential and no API header. A transport without it cannot read a file
   * through an anonymous account on github.com.
   */
  raw?(url: string): AsyncIterable<Uint8Array>
  /**
   * The token calls ride: the configured one, or an App installation's
   * current one, minted when there is none or it is about to expire; null
   * for an anonymous account.
   */
  token?(): Promise<string | null>
}

/**
 * Octokit reads `{name}` in a url as a route-template placeholder, and a path's
 * `:name` as the legacy spelling of one, and drops either when nothing fills
 * it, silently and without an error. Every caller here passes a path that is
 * already final -- `gh api` takes one straight from the agent's command line,
 * and `compare/main...owner:branch` loses its owner's branch. Escape braces,
 * query colons and every path colon Octokit would read before it can.
 *
 * Args:
 *   path (string): the request path as the caller spelled it.
 *
 * Returns:
 *   string: braces and those colons percent-encoded, preserving the URL scheme.
 */
function escapeRoute(path: string): string {
  const escaped = path.replace(/\{/g, '%7B').replace(/\}/g, '%7D')
  const query = escaped.indexOf('?')
  const route = query < 0 ? escaped : escaped.slice(0, query)
  const rest = query < 0 ? '' : `?${escaped.slice(query + 1).replace(/:/g, '%3A')}`
  return route.replace(/:(?=[a-z]\w)/g, '%3A') + rest
}

/**
 * The GraphQL endpoint of the install whose REST base is `baseUrl`.
 *
 * gh pairs the two by host (internal/ghinstance, GraphQLEndpoint and
 * RESTPrefix): github.com serves REST at https://api.github.com/ and GraphQL
 * at https://api.github.com/graphql, while a GitHub Enterprise Server serves
 * REST at https://HOST/api/v3/ and GraphQL at https://HOST/api/graphql, which
 * is not under the REST base. Octokit's own graphql client draws the same
 * line.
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

export class HttpGitHubTransport implements GitHubTransport {
  readonly baseUrl: string
  private kit: Octokit | undefined
  private readonly fetcher: typeof fetch
  private readonly timeout: number | undefined
  private readonly fixedToken: string | undefined
  private readonly appTokens: AppTokens | undefined
  private readonly mint: (() => Promise<MintedToken>) | undefined
  readonly anonymous: boolean

  constructor(opts: { token?: string; app?: GitHubAppAuth; baseUrl?: string; timeout?: number }) {
    if (opts.token !== undefined && opts.app !== undefined) {
      throw new Error('GitHub auth takes at most one of token or app; got both')
    }
    this.baseUrl = rstripSlash(opts.baseUrl ?? API_BASE)
    this.timeout = opts.timeout
    this.fetcher = stallTimeout(opts.timeout)
    this.fixedToken = opts.token
    this.anonymous = opts.token === undefined && opts.app === undefined
    if (opts.app !== undefined) {
      const app = structuredClone(opts.app)
      this.appTokens = new AppTokens(app)
      // Minting rides a client of its own: one through this kit would pass
      // the hook below, which asks for the token being minted.
      this.mint = appMinter(app, async () => {
        const { Octokit } = await import('@octokit/core')
        return new Octokit({ baseUrl: this.baseUrl, request: { fetch: this.fetcher } }).request
      })
    }
  }

  /** Compare the credentials used to send requests and mint tokens on the same API base. */
  sameCredentials(other: HttpGitHubTransport): boolean {
    if (this.fixedToken !== other.fixedToken) return false
    if (this.appTokens === undefined || other.appTokens === undefined)
      return this.appTokens === other.appTokens
    return sortedJson(this.appTokens.app) === sortedJson(other.appTokens.app)
  }

  private async getKit(): Promise<Octokit> {
    if (this.kit !== undefined) return this.kit
    const [{ Octokit }, { retry }, { throttling }] = await Promise.all([
      import('@octokit/core'),
      import('@octokit/plugin-retry'),
      import('@octokit/plugin-throttling'),
    ])
    const kit = new (Octokit.plugin(retry, throttling))({
      baseUrl: this.baseUrl,
      // The statuses plugin-retry leaves alone: its own list, plus 500.
      // Octokit reports a request that got no response at all as a 500, so
      // retrying 500 spent 14 s on a refused connection before failing
      // anyway, and a real 500 is no more worth a retry: gh retries neither.
      retry: { retries: GITHUB_RETRIES, doNotRetry: [400, 401, 403, 404, 410, 422, 451, 500] },
      throttle: {
        // The write limiter holds every non-GET a second apart, which is
        // github.com's own guidance and its secondary rate limit. That limit
        // is github.com's, not the API's: a GHES install does not impose it
        // and a fake certainly does not, so paying it there would add a
        // second per write for nothing.
        enabled: this.baseUrl === API_BASE,
        // Anonymous, a spent limit lifts within the hour, so waiting for it
        // would hang the line; it fails at once, as Python's does.
        onRateLimit: (_after: number, _options: unknown, _kit: unknown, count: number) =>
          !this.anonymous && count < GITHUB_RETRIES,
        onSecondaryRateLimit: (_after: number, _options: unknown, _kit: unknown, count: number) =>
          !this.anonymous && count < GITHUB_RETRIES,
      },
    })
    // The credential rides every request that names none of its own. gh adds
    // its token only to a request without an Authorization, so `gh api -H
    // 'Authorization: ...'` runs as the account the line chose; octokit's
    // own token hook overwrote it. An App's token is minted here, on the
    // first request that needs one. An anonymous transport sends none.
    kit.hook.before('request', async (options) => {
      if (options.headers.authorization !== undefined) return
      const token = await this.token()
      if (token !== null) options.headers.authorization = `token ${token}`
    })
    return (this.kit ??= kit)
  }

  async token(): Promise<string | null> {
    if (this.fixedToken !== undefined) return this.fixedToken
    if (this.appTokens === undefined || this.mint === undefined) return null
    return this.appTokens.token(this.mint)
  }

  get(path: string, params?: Record<string, string>): Promise<unknown> {
    return this.request('GET', path, undefined, params)
  }

  async request(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>,
    headers?: Record<string, string>,
  ): Promise<unknown> {
    return (await this.requestWithResponse(method, path, body, params, headers)).data
  }

  async requestWithResponse(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>,
    headers?: Record<string, string>,
  ): Promise<ApiResponse> {
    const raw = await this.requestRaw(method, path, body, params, headers)
    return { ...raw, data: decoded(raw.data as Uint8Array, raw.headers['content-type'] ?? '') }
  }

  async requestRaw(
    method: string,
    path: string,
    body?: unknown,
    params?: Record<string, string>,
    headers?: Record<string, string>,
  ): Promise<ApiResponse> {
    const r = await this.send(method, path, body, params, headers)
    // Collect outside Octokit's retry policy: exceeding the byte limit
    // is a refusal, never a reason to send the request again.
    const source = r.data === '' ? null : (r.data as Response['body'])
    const data = await readBytes({ body: source, status: r.status }, undefined, MAX_BODY_BYTES)
    const responseHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(r.headers)) {
      if (value !== undefined) responseHeaders[key.toLowerCase()] = String(value)
    }
    return { data, status: r.status, headers: responseHeaders }
  }

  async postAttachment(
    name: string,
    contentType: string,
    repositoryId: string,
    data: Uint8Array,
  ): Promise<ApiResponse> {
    if (this.baseUrl !== API_BASE)
      throw new GitHubApiError('attaching files is not supported on GitHub Enterprise Server', 0)
    try {
      const token = await this.token()
      if (token === null || token === '')
        throw new GitHubApiError('attaching files requires authentication', 0)
      return (await apiRequest('POST', 'https://uploads.github.com/user-attachments/assets', {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/octet-stream',
        },
        params: { name, content_type: contentType, repository_id: repositoryId },
        body: data as Uint8Array<ArrayBuffer>,
        read: 'response',
        errorOf: (response) => new GitHubApiError('attachment upload failed', response.status),
        timeout: this.timeout,
        redirect: 'manual',
      })) as ApiResponse
    } catch (err) {
      if (err instanceof TypeError || (err instanceof Error && err.name === 'TimeoutError'))
        throw new GitHubConnectionError('error connecting to uploads.github.com')
      if (!(err instanceof GitHubApiError)) {
        const { RequestError } = await import('@octokit/request-error')
        if (err instanceof RequestError)
          throw new GitHubConnectionError('error connecting to uploads.github.com')
      }
      throw err
    }
  }

  async *stream(path: string): AsyncGenerator<Uint8Array, void> {
    const r = await this.send('GET', path, undefined, undefined, { accept: RAW_MEDIA_TYPE })
    const body = r.data as ReadableStream<Uint8Array> | null
    if (body !== null) yield* bodyChunks(body)
  }

  // A bare GET, outside Octokit: its API version header would make a page's
  // request one the browser preflights, and the download host answers only
  // a simple request from any origin.
  async *raw(url: string): AsyncGenerator<Uint8Array, void> {
    yield* apiStream(url, {
      errorOf: (response, body) =>
        new GitHubApiError(
          apiMessage(body, response.statusText),
          response.status,
          body,
          response.url || url,
          loweredHeaders(response.headers),
        ),
      ...(this.timeout === undefined ? {} : { timeout: this.timeout }),
    })
  }

  private async send(
    method: string,
    path: string,
    body: unknown,
    params: Record<string, string> | undefined,
    headers: Record<string, string> | undefined,
  ): Promise<Awaited<ReturnType<Octokit['request']>>> {
    let failed: Response | undefined
    try {
      // Octokit reads loose parameters off the same object that carries
      // `url`, `method` and `headers`, so a field the agent typed would
      // steer the request rather than ride in it: `gh api X -f url=...`
      // retargeted the call. The query is spelled into the url and the body
      // travels as `data`, which octokit sends verbatim, so neither can
      // collide with a transport option. A call with neither sends no body
      // at all, which is what a bare DELETE has to look like on the wire.
      const kit = await this.getKit()
      const query = new URLSearchParams(params ?? {}).toString()
      const target = path === GRAPHQL_PATH ? graphqlUrl(this.baseUrl) : path
      return await kit.request({
        method: method.toUpperCase(),
        url:
          escapeRoute(target) + (query === '' ? '' : `${target.includes('?') ? '&' : '?'}${query}`),
        headers: { 'X-GitHub-Api-Version': API_VERSION, ...wireHeaders(headers ?? {}) },
        request: {
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            failed = undefined
            const response = await this.fetcher(input, init)
            if (response.status >= 400) failed = response.clone()
            return response
          },
          parseSuccessResponseBody: false,
        },
        ...(body === undefined ? {} : { data: body }),
      })
    } catch (err) {
      const { RequestError } = await import('@octokit/request-error')
      if (err instanceof RequestError) {
        // Octokit composes its message as `<message> - <documentation_url>`.
        // The suffix is octokit's, not GitHub's: the service says only the
        // message, real gh prints only the message, and the python client
        // reports only the message. Read it off the body rather than
        // trimming the composed string. The body itself travels verbatim,
        // since `gh api` prints it.
        if (err.response === undefined) throw connectionError(err)
        if (failed === undefined) throw new GitHubApiError(err.message, err.status)
        const body = await failed.text()
        throw new GitHubApiError(
          apiMessage(body, failed.statusText),
          err.status,
          body,
          failed.url || err.request.url,
          loweredHeaders(failed.headers),
        )
      }
      throw err
    }
  }
}

/**
 * The error for a call that got no response at all, worded as gh words it.
 * A host that does not resolve reads "error connecting to HOST" with a
 * pointer at GitHub's status page (gh's `printError`), a refused connection
 * reads as Go's client reports one, `Get "URL": dial tcp ADDR: connect:
 * connection refused`, and anything else as the transport said it.
 */
function connectionError(err: RequestError): GitHubConnectionError {
  const reason = (
    err.cause as { cause?: { code?: unknown; address?: unknown; port?: unknown } } | undefined
  )?.cause
  const code = typeof reason?.code === 'string' ? reason.code : ''
  if (code === 'ECONNREFUSED' && typeof reason?.address === 'string') {
    const method = err.request.method
    const verb = method.charAt(0) + method.slice(1).toLowerCase()
    const address = reason.address.includes(':') ? `[${reason.address}]` : reason.address
    return new GitHubConnectionError(
      `${verb} "${err.request.url}": dial tcp ${address}:${String(reason.port)}: connect: connection refused`,
    )
  }
  if (!['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME'].includes(code))
    return new GitHubConnectionError(err.message)
  let host = ''
  try {
    host = new URL(err.request.url).hostname
  } catch (parse) {
    if (!(parse instanceof TypeError)) throw parse
    host = err.request.url
  }
  return new GitHubConnectionError(
    `error connecting to ${host}\ncheck your internet connection or https://githubstatus.com`,
  )
}

/**
 * A GitHub call that got no response: the connection was refused, the host
 * did not resolve, or the transport failed before any status arrived. It is
 * not a `GitHubApiError`, because there is no status to report, and it is
 * never retried.
 */
export class GitHubConnectionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GitHubConnectionError'
  }
}

/** Decode a bounded successful response the same way as Python's _decoded. */
function decoded(body: Uint8Array, contentType: string): unknown {
  if (body.length === 0) return null
  const [type = '', ...parameters] = contentType.split(';')
  const mime = type.trim().toLowerCase()
  const parameter = parameters.find((part) => part.trim().toLowerCase().startsWith('charset='))
  const charset =
    parameter === undefined
      ? undefined
      : rstripChars(parameter.slice(parameter.indexOf('=') + 1).trim(), '"')
          .replace(/^"+/, '')
          .toLowerCase()
  if (mime === '') return new TextDecoder().decode(body)
  if (mime === 'application/json' || mime === 'application/scim+json') {
    const text = new TextDecoder().decode(body)
    try {
      return JSON.parse(text) as unknown
    } catch {
      return text
    }
  }
  if (mime.startsWith('text/') || charset === 'utf-8') return new TextDecoder().decode(body)
  return body
}

/** A response body decoded as JSON, the text itself when it is not JSON. */
function decodedBody(body: string): unknown {
  if (body === '') return null
  try {
    return JSON.parse(body)
  } catch {
    return body
  }
}

/**
 * GitHub's own wording for a failure, or the status reason, the twin of
 * python's `_api_message`.
 */
function apiMessage(body: string, reason: string): string {
  const data = decodedBody(body)
  const message =
    typeof data === 'object' && data !== null ? (data as { message?: unknown }).message : undefined
  return typeof message === 'string' ? message : reason || body
}

/**
 * A GitHub call that answered with a status the caller cannot use.
 *
 * `body` is the response text as it arrived, `data` that text decoded (the
 * text itself when it is not JSON), `url` the final request URL, query
 * included, and `headers` the response's, lowercased, which `gh api -i`
 * prints for a failing response as for any other.
 */
export class GitHubApiError extends ApiError {
  declare readonly status: number
  readonly body: string
  readonly url: string
  readonly data: unknown
  readonly headers: Record<string, string>
  constructor(
    message: string,
    status: number,
    body = '',
    url = '',
    headers: Record<string, string> = {},
  ) {
    super(message, status)
    this.name = 'GitHubApiError'
    this.body = body
    this.url = url
    this.data = decodedBody(body)
    this.headers = headers
  }
}

/** Upload one attachment and accept only GitHub asset URLs as Markdown destinations. */
export async function uploadAttachment(
  transport: GitHubTransport,
  name: string,
  contentType: string,
  repositoryId: string,
  data: Uint8Array,
): Promise<string> {
  if (transport.postAttachment === undefined)
    throw new GitHubApiError('this transport cannot upload attachments', 0)
  const response = await transport.postAttachment(name, contentType, repositoryId, data)
  if (response.status < 200 || response.status >= 300)
    throw new GitHubApiError('redirect not followed', 0)
  const url = (response.data as { url?: unknown } | null)?.url
  if (
    typeof url !== 'string' ||
    !/^https:\/\/github\.com\/user-attachments\/assets\/[a-fA-F0-9-]+$/.test(url)
  )
    throw new GitHubApiError('the server returned no valid asset URL', 0)
  return url
}

export interface GitHubTreeItem {
  path: string
  type: 'blob' | 'tree' | 'commit'
  sha: string
  size?: number
}

export async function fetchBlob(
  transport: GitHubTransport,
  owner: string,
  repo: string,
  sha: string,
): Promise<Uint8Array> {
  const data = (await transport.get(blobPath(owner, repo, sha))) as {
    content: string
    encoding: string
    sha: string
    size: number
  }
  if (data.encoding !== 'base64') {
    throw new GitHubApiError(`unexpected blob encoding: ${data.encoding}`, 0)
  }
  const bin = atob(data.content.replace(/\n/g, ''))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * A blob's bytes as they download, in GitHub's raw media type, or whole from
 * a transport that cannot stream.
 */
export async function* streamBlob(
  transport: GitHubTransport,
  owner: string,
  repo: string,
  sha: string,
): AsyncGenerator<Uint8Array, void> {
  if (transport.stream === undefined) yield await fetchBlob(transport, owner, repo, sha)
  else yield* transport.stream(blobPath(owner, repo, sha))
}

function blobPath(owner: string, repo: string, sha: string): string {
  return `/repos/${owner}/${repo}/git/blobs/${sha}`
}

/**
 * The download URL of `path` at `commit`, each segment of the path
 * percent-encoded. Mirrors Python's `raw_url`.
 *
 * Args:
 *   base (string): the raw host, such as `RAW_BASE`.
 *   owner (string): the repository's owner.
 *   repo (string): the repository.
 *   commit (string): the commit sha the file is read at.
 *   path (string): the file, repo-relative.
 */
export function rawUrl(
  base: string,
  owner: string,
  repo: string,
  commit: string,
  path: string,
): string {
  return `${base}/${owner}/${repo}/${commit}/${path.split('/').map(encodeURIComponent).join('/')}`
}

/**
 * A file's bytes from its download URL as they arrive, asked with no
 * credential and no API header, as a page asks it. Mirrors Python's
 * `stream_raw`.
 *
 * Throws:
 *   Error: the transport cannot download outside the API.
 */
export async function* streamRaw(
  transport: GitHubTransport,
  url: string,
): AsyncGenerator<Uint8Array, void> {
  if (transport.raw === undefined) throw new Error(`this GitHub transport cannot download ${url}`)
  yield* transport.raw(url)
}
