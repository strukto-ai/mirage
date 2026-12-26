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

import { eacces } from '../../errors/fs.ts'
import { maskValues } from '../../secrets/summary.ts'
import type { PathSpec } from '../../types.ts'
import { asObject } from '../../utils/records.ts'
import { windowFor } from '../../utils/ranges.ts'
import { CommandAnswers } from '../api/responses.ts'
import { apiRequest, apiStream } from '../api/client.ts'
import { ApiError, errorBody, headerSecrets, maskError } from '../api/errors.ts'

export const REFUSED_ERRORS: ReadonlySet<string> = new Set([
  'not_in_channel',
  'channel_not_found',
  'missing_scope',
  'is_archived',
  'not_authed',
])

export interface SlackResponse {
  ok: boolean
  error?: string
  needed?: string
  provided?: string
  [key: string]: unknown
}

export class SlackApiError extends ApiError {
  constructor(
    public readonly endpoint: string,
    public readonly slackError: string,
    public readonly needed: string | null = null,
    public readonly provided: string | null = null,
    status: number | null = null,
    public readonly payload: SlackResponse | null = null,
  ) {
    super(formatSlackErrorMessage(endpoint, slackError, needed, provided), status)
    this.name = 'SlackApiError'
  }
}

/**
 * Report a conversation Slack will not show as permission denied.
 *
 * `not_in_channel`, `missing_scope` and the rest are Slack declining to show
 * what the path names, never the conversation saying it is empty, so the path
 * answers the way a directory the caller may not open does: ls names it and
 * fails, find reports it and walks on.
 */
export async function refusalsDenied<T>(pathSpec: PathSpec, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof SlackApiError && REFUSED_ERRORS.has(err.slackError)) throw eacces(pathSpec)
    throw err
  }
}

function formatSlackErrorMessage(
  endpoint: string,
  slackError: string,
  needed: string | null,
  provided: string | null,
): string {
  const base = `Slack API error (${endpoint}): ${slackError}`
  if (slackError !== 'missing_scope' || needed === null || needed === '') return base
  const providedRepr = provided !== null && provided !== '' ? provided : '(none)'
  return `${base} (needed: ${needed}; provided: ${providedRepr})`
}

// Slack reports failures as ok:false payloads, usually with a 200; a
// non-2xx that still carries one keeps Slack's own wording.
function errorOf(
  endpoint: string,
  response: Response,
  text: string,
  secrets: readonly string[],
): SlackApiError {
  const payload = maskError(errorBody(text), secrets) as SlackResponse
  if ('ok' in payload) {
    return new SlackApiError(
      endpoint,
      payload.error ?? 'unknown_error',
      payload.needed ?? null,
      payload.provided ?? null,
      response.status,
      payload,
    )
  }
  return new SlackApiError(endpoint, `HTTP ${String(response.status)}`, null, null, response.status)
}

function checked(endpoint: string, raw: unknown, secrets: readonly string[]): SlackResponse {
  const response = asObject(raw)
  if (response.ok !== true) {
    const data = maskError(response, secrets) as SlackResponse
    throw new SlackApiError(
      endpoint,
      data.error ?? 'unknown_error',
      data.needed ?? null,
      data.provided ?? null,
      null,
      data,
    )
  }
  return response as SlackResponse
}

export interface SlackTransport {
  call(endpoint: string, params?: Record<string, string>, body?: unknown): Promise<SlackResponse>
  mask?(text: string): string
  downloadFile?(url: string, offset?: number, size?: number | null): Promise<Uint8Array>
  downloadFileStream?(url: string, signal?: AbortSignal): AsyncIterable<Uint8Array>
  uploadBytes?(url: string, data: Uint8Array): Promise<void>
  // Whether this transport's credentials can reach search.* at all. Slack
  // rejects a bot token there, so a doomed call is worth not making; the
  // python twin is `search_available(config)`. A transport that cannot tell
  // (the browser one holds no token, the proxy does) leaves it unimplemented
  // and callers read that as "try it".
  searchAvailable?(): boolean
  // The transport search runs through when that is another user than this
  // one's (a separate search token): that user sees every public channel but
  // only the private ones they are in. null when search runs as this
  // transport's user; unimplemented reads the same. The python twin compares
  // `search_token`.
  searcher?(): SlackTransport | null
  /** What the running command has already asked, for a mount's client. */
  readonly answers?: CommandAnswers
}

export abstract class HttpSlackTransport implements SlackTransport {
  readonly answers = new CommandAnswers()
  // Indirection so tests can inject a fake fetch without subclass plumbing,
  // read on each call so a client built before the host wraps fetch still
  // sends through the wrapper that judges its network rule and policies.
  protected readonly fetch: typeof fetch = (input, init) => globalThis.fetch(input, init)

  constructor(protected readonly timeout?: number) {}

  protected abstract baseUrl(): string
  protected abstract authHeaders(
    endpoint?: string,
  ): Promise<Record<string, string>> | Record<string, string>

  protected credentials(auth: Record<string, string>): string[] {
    return headerSecrets(auth)
  }

  async call(
    endpoint: string,
    params?: Record<string, string>,
    body?: unknown,
  ): Promise<SlackResponse> {
    const base = this.baseUrl().replace(/\/$/, '')
    const auth = await this.authHeaders(endpoint)
    const secrets = this.credentials(auth)
    const check = (value: unknown) => checked(endpoint, value, secrets)
    const form = body instanceof URLSearchParams
    const contentType = form
      ? 'application/x-www-form-urlencoded'
      : 'application/json; charset=utf-8'
    const send = (read: 'json' | 'text') =>
      apiRequest(body === undefined ? 'GET' : 'POST', `${base}/${endpoint}`, {
        errorOf: (response, text) => errorOf(endpoint, response, text, secrets),
        headers: { 'Content-Type': contentType, ...auth },
        ...(params === undefined ? {} : { params }),
        ...(form ? { body: body.toString() } : { json: body }),
        read,
        fetchFn: this.fetch,
        timeout: this.timeout,
      })
    const raw =
      body === undefined
        ? await this.answers.ask([endpoint, params], send, check)
        : await this.answers.change(() => send('json'))
    return check(raw)
  }

  // Takes the window rather than a prepared header so the answer can be
  // checked against it: Slack serves files from a CDN, and a server is free
  // to ignore Range and reply 200 with the whole file, which the kit's
  // window handling then trims.
  async downloadFile(url: string, offset = 0, size: number | null = null): Promise<Uint8Array> {
    const auth = await this.authHeaders()
    const window = windowFor(offset, size)
    const data = await apiRequest('GET', url, {
      errorOf: (response) =>
        new ApiError(
          `slack: download failed (${String(response.status)}): ${url}`,
          response.status,
        ),
      headers: auth,
      read: 'bytes',
      ...(window === undefined ? {} : { window }),
      fetchFn: this.fetch,
      timeout: this.timeout,
    })
    return data as Uint8Array
  }

  // The URL files.getUploadURLExternal issues is presigned, so the request
  // carries no token.
  async uploadBytes(url: string, data: Uint8Array): Promise<void> {
    await apiRequest('POST', url, {
      errorOf: (response) =>
        new ApiError(`slack: upload failed (${String(response.status)}): ${url}`, response.status),
      body: data as Uint8Array<ArrayBuffer>,
      read: 'none',
      fetchFn: this.fetch,
      timeout: this.timeout,
    })
  }

  async *downloadFileStream(url: string, signal?: AbortSignal): AsyncGenerator<Uint8Array, void> {
    yield* apiStream(url, {
      errorOf: (response) =>
        new ApiError(
          `slack: download failed (${String(response.status)}): ${url}`,
          response.status,
        ),
      headers: await this.authHeaders(),
      fetchFn: this.fetch,
      timeout: this.timeout,
      ...(signal === undefined ? {} : { signal }),
    })
  }
}

export class NodeSlackTransport extends HttpSlackTransport {
  constructor(
    private readonly token: string,
    private readonly searchToken?: string,
    private readonly baseUrlOverride?: string,
    timeout?: number,
  ) {
    super(timeout)
  }
  protected baseUrl(): string {
    return this.baseUrlOverride !== undefined && this.baseUrlOverride !== ''
      ? this.baseUrlOverride
      : 'https://slack.com/api'
  }
  protected authHeaders(endpoint?: string): Record<string, string> {
    const token =
      endpoint?.startsWith('search.') === true &&
      this.searchToken !== undefined &&
      this.searchToken !== ''
        ? this.searchToken
        : this.token
    return { Authorization: `Bearer ${token}` }
  }
  protected override credentials(): string[] {
    return [this.token, this.searchToken ?? '']
  }
  mask(text: string): string {
    return maskValues(text, this.credentials())
  }
  searchAvailable(): boolean {
    if (this.searchToken !== undefined && this.searchToken !== '') return true
    return this.token.startsWith('xoxp-')
  }
  searcher(): SlackTransport | null {
    if (this.searchToken === undefined || this.searchToken === '') return null
    return new NodeSlackTransport(this.searchToken, undefined, this.baseUrlOverride, this.timeout)
  }
}

/** A Slack-hosted file's bytes, or `size` of them from `offset`. Mirrors Python's `download_file`. */
export async function downloadFile(
  transport: SlackTransport,
  url: string,
  offset = 0,
  size: number | null = null,
): Promise<Uint8Array> {
  if (transport.downloadFile === undefined) {
    throw new Error('slack transport does not support file downloads')
  }
  return transport.downloadFile(url, offset, size)
}
