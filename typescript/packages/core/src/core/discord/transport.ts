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

import { eacces, enoent } from '../../errors/fs.ts'
import type { PathSpec } from '../../types.ts'
import { mimeTypeFor } from '../../utils/filetype.ts'
import { asObject, stringOf } from '../../utils/records.ts'
import { CommandAnswers } from '../api/responses.ts'
import { NO_RETRY, apiRequest, type ReadMode, type RetryPolicy } from '../api/client.ts'
import { DISCORD_API, GONE_STATUS, MAX_RETRIES, REFUSED_STATUSES } from './constants.ts'
import { ApiError, errorBody, headerSecrets, maskError } from '../api/errors.ts'

const RATE_LIMIT_RETRY: RetryPolicy = {
  ...NO_RETRY,
  statuses: new Set([429]),
  maxRetries: MAX_RETRIES - 1,
  delaySource: 'body',
}

export type DiscordMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

export class DiscordApiError extends ApiError {
  declare readonly status: number
  constructor(
    public readonly endpoint: string,
    status: number,
    public readonly discordError: string,
    public readonly payload?: unknown,
    message = discordError,
  ) {
    super(`Discord API error (${endpoint}): ${message}`, status)
    this.name = 'DiscordApiError'
  }
}

/**
 * Report a channel Discord will not show as permission denied.
 *
 * A 401 or 403 (Missing Access) is Discord declining to show what the path
 * names, never the channel saying it is empty, so the path answers the way a
 * directory the caller may not open does: ls names it and fails, find reports
 * it and walks on. A 404 is the channel gone since it was listed. Any other
 * failure, a 429 that outlasted its retries among them, propagates.
 */
export async function refusalsDenied<T>(pathSpec: PathSpec, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof ApiError && err.status !== null) {
      if (REFUSED_STATUSES.has(err.status)) throw eacces(pathSpec)
      if (err.status === GONE_STATUS) throw enoent(pathSpec)
    }
    throw err
  }
}

function discordError(
  endpoint: string,
  response: Response,
  body: string,
  headers: Record<string, string>,
  retried: boolean,
): DiscordApiError {
  const payload = asObject(maskError(errorBody(body), headerSecrets(headers)))
  if (response.status === 429) {
    const retry = typeof payload.retry_after === 'number' ? payload.retry_after : 1
    const message = retried
      ? `Rate limited after ${String(MAX_RETRIES)} attempts`
      : `Rate limited, retry after ${String(retry)}s`
    return new DiscordApiError(endpoint, response.status, 'rate_limited', payload, message)
  }
  const message = stringOf(payload, 'message') || `http_${String(response.status)}`
  return new DiscordApiError(endpoint, response.status, message, payload)
}

export interface DiscordFile {
  name: string
  data: Uint8Array
}

export interface DiscordTransport {
  call(
    method: DiscordMethod,
    endpoint: string,
    params?: Record<string, string | number>,
    body?: Record<string, unknown>,
  ): Promise<unknown>
  postFiles?(
    endpoint: string,
    body: Record<string, unknown>,
    files: readonly DiscordFile[],
  ): Promise<unknown>
  /** What the running command has already asked, for a mount's client. */
  readonly answers?: CommandAnswers
}

export abstract class HttpDiscordTransport implements DiscordTransport {
  readonly answers = new CommandAnswers()
  // Read on each call, so a client built before the host wraps fetch still
  // sends through the wrapper that judges its network rule and policies.
  protected readonly fetch: typeof fetch = (input, init) => globalThis.fetch(input, init)

  constructor(protected readonly timeout?: number) {}
  protected abstract baseUrl(): string
  protected abstract authHeaders(): Promise<Record<string, string>> | Record<string, string>

  async call(
    method: DiscordMethod,
    endpoint: string,
    params?: Record<string, string | number>,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const base = this.baseUrl().replace(/\/$/, '')
    const auth = await this.authHeaders()
    const headers: Record<string, string> = { ...auth }
    const json = method === 'POST' || method === 'PATCH' ? (body ?? {}) : undefined
    if (json !== undefined) headers['content-type'] = 'application/json'
    const send = (read: ReadMode) =>
      apiRequest(method, base + endpoint, {
        fetchFn: this.fetch,
        timeout: this.timeout,
        headers,
        ...(params !== undefined ? { params } : {}),
        ...(json === undefined ? {} : { json }),
        read,
        retry: method === 'GET' ? RATE_LIMIT_RETRY : NO_RETRY,
        errorOf: (response, text) =>
          discordError(endpoint, response, text, headers, method === 'GET'),
      })
    if (method === 'GET') return this.answers.ask([endpoint, params], send)
    return this.answers.change(() =>
      send(method === 'PUT' || method === 'DELETE' ? 'none' : 'json'),
    )
  }

  /**
   * POST a message with attachments, as Discord takes them: a multipart body
   * whose `payload_json` part is the JSON body and whose `files[n]` parts are
   * the files, each named by an `attachments` entry of the same id.
   */
  async postFiles(
    endpoint: string,
    body: Record<string, unknown>,
    files: readonly DiscordFile[],
  ): Promise<unknown> {
    const base = this.baseUrl().replace(/\/$/, '')
    const form = new FormData()
    const payload = { ...body, attachments: files.map((f, i) => ({ id: i, filename: f.name })) }
    form.set('payload_json', new Blob([JSON.stringify(payload)], { type: 'application/json' }))
    files.forEach((f, i) => {
      form.set(
        `files[${String(i)}]`,
        new Blob([f.data as BlobPart], { type: mimeTypeFor(f.name) }),
        f.name,
      )
    })
    const headers = await this.authHeaders()
    return this.answers.change(() =>
      apiRequest('POST', base + endpoint, {
        fetchFn: this.fetch,
        timeout: this.timeout,
        headers,
        body: form,
        errorOf: (response, text) => discordError(endpoint, response, text, headers, false),
      }),
    )
  }
}

export class NodeDiscordTransport extends HttpDiscordTransport {
  constructor(
    private readonly token: string,
    private readonly base?: string,
    timeout?: number,
  ) {
    super(timeout)
  }
  // base exists so the integ fake can stand in for discord.com; every
  // request must go through it, not the module constant.
  protected baseUrl(): string {
    return this.base ?? DISCORD_API
  }
  protected authHeaders(): Record<string, string> {
    return { Authorization: `Bot ${this.token}` }
  }
}
