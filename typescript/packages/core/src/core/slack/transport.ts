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
import { getLogger } from '../../utils/log.ts'
import { asObject } from '../../utils/records.ts'
import { windowFor } from '../../utils/ranges.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { CommandAnswers } from '../api/responses.ts'
import { apiRequest, apiStream, statusError } from '../api/client.ts'
import { errorBody, maskError } from '../api/errors.ts'
import { SlackApiError } from './errors.ts'
import type { SlackResponse } from './types.ts'
import { type SlackConfig } from './config.ts'
import { SLACK_API } from './constants.ts'

const logger = getLogger('mirage.core.slack.transport')

export const REFUSED_ERRORS: ReadonlySet<string> = new Set([
  'not_in_channel',
  'channel_not_found',
  'missing_scope',
  'is_archived',
  'not_authed',
])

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
    if (err instanceof SlackApiError && REFUSED_ERRORS.has(err.slackError)) {
      logger.debug?.(`slack ${pathSpec.virtual} refused: ${err.message}`)
      throw eacces(pathSpec)
    }
    throw err
  }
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

/** HTTP calls and per-command responses for one Slack account. */
export class HttpSlackTransport {
  readonly answers = new CommandAnswers()

  constructor(protected readonly config: SlackConfig) {}

  protected baseUrl(): string {
    const { baseUrl } = this.config
    return baseUrl === undefined || baseUrl === '' ? SLACK_API : baseUrl
  }

  protected authHeaders(endpoint = ''): Promise<Record<string, string>> | Record<string, string> {
    const { token, searchToken } = this.config
    const used = endpoint.startsWith('search.') && searchToken ? searchToken : token
    return { Authorization: `Bearer ${used}` }
  }

  protected credentials(_auth: Record<string, string> = {}): string[] {
    return [this.config.token, this.config.searchToken ?? '']
  }

  mask(text: string): string {
    return maskValues(text, this.credentials())
  }

  /**
   * Whether this transport's credentials can reach `search.*` at all. Slack
   * refuses a bot token there, so a doomed call is worth not making.
   */
  searchAvailable(): boolean {
    return !!this.config.searchToken || this.config.token.startsWith('xoxp-')
  }

  /**
   * The transport search runs through when that is another user than this
   * one's (a separate search token): that user sees every public channel but
   * only the private ones they are in. null when search runs as this
   * transport's user.
   */
  searcher(): HttpSlackTransport | null {
    const { searchToken, ...config } = this.config
    return searchToken ? new HttpSlackTransport({ ...config, token: searchToken }) : null
  }

  async call(
    endpoint: string,
    params?: Record<string, string>,
    body?: unknown,
  ): Promise<SlackResponse> {
    const base = rstripSlash(this.baseUrl())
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
        timeout: this.config.timeout,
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
      errorOf: statusError,
      headers: auth,
      read: 'bytes',
      ...(window === undefined ? {} : { window }),
      timeout: this.config.timeout,
    })
    return data as Uint8Array
  }

  async *downloadFileStream(url: string, signal?: AbortSignal): AsyncGenerator<Uint8Array, void> {
    yield* apiStream(url, {
      errorOf: statusError,
      headers: await this.authHeaders(),
      timeout: this.config.timeout,
      ...(signal === undefined ? {} : { signal }),
    })
  }
}

/** A Slack-hosted file's bytes, or `size` of them from `offset`. */
export function downloadFile(
  transport: HttpSlackTransport,
  url: string,
  offset = 0,
  size: number | null = null,
): Promise<Uint8Array> {
  return transport.downloadFile(url, offset, size)
}
