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

import { apiRequest } from './client.ts'
import type { HTTPConfig } from './config.ts'
import { MAX_REPLY, MIN_SECRET_CHARS } from './constants.ts'
import { ApiError, headerSecrets, withoutSecrets } from './errors.ts'
import { GrantTokenManager } from '../../auth/oauth/grant.ts'
import { authHeaders, authQuery, merged } from '../../auth/http.ts'
import { BackendClient } from './base.ts'
import type { ApiResponse } from './types.ts'

/** Only a service's first HTTP 401 authorizes a replay. */
class RenewGrant extends Error {}

/** Authenticated, bounded calls to a configured HTTP origin. */
export abstract class HTTPClient<Config extends HTTPConfig> extends BackendClient {
  readonly config: Config

  readonly grant: GrantTokenManager | null

  constructor(config: Config) {
    super()
    this.config = config
    this.grant =
      config.oauth === undefined || config.oauth === null
        ? null
        : new GrantTokenManager(config.oauth)
  }

  /**
   * Send one request; with `oauth`, carrying the grant's token, renewed and
   * sent once more when the service answers 401. Returns what it answered, and
   * the credentials sent, which it may quote.
   */
  protected async request(
    method: string,
    raw: string,
    query: readonly (readonly [string, string])[],
    headers: Readonly<Record<string, string>>,
    data: Uint8Array | null,
    signal?: AbortSignal,
  ): Promise<[ApiResponse, readonly string[]]> {
    const url = new URL(raw)
    if (url.origin !== new URL(this.config.baseUrl).origin)
      throw new Error(`${raw} is outside base_url`)
    const authPairs = authQuery(this.config.auth)
    const taken = new Set(authPairs.map(([name]) => name))
    url.search = joined([...query.filter(([name]) => !taken.has(name)), ...authPairs])
    const outgoing = merged(headers, authHeaders(this.config.headers, this.config.auth))
    const grant = this.grant
    if (grant === null) {
      const sent = headerSecrets(outgoing)
      return [await this.sent(method, url, outgoing, data, sent, signal), sent]
    }
    const [bearer, generation] = await grant.bearer(signal)
    const carried = merged(outgoing, { Authorization: bearer })
    const sent = headerSecrets(carried)
    try {
      return [await this.sent(method, url, carried, data, sent, signal, true), sent]
    } catch (error) {
      if (!(error instanceof RenewGrant)) throw error
      grant.expire(generation)
    }
    const [renewed] = await grant.bearer(signal)
    const again = merged(outgoing, { Authorization: renewed })
    const both = [...sent, ...headerSecrets(again)]
    return [await this.sent(method, url, again, data, both, signal), both]
  }

  private async sent(
    method: string,
    url: URL,
    headers: Readonly<Record<string, string>>,
    data: Uint8Array | null,
    sent: readonly string[],
    signal?: AbortSignal,
    renew = false,
  ): Promise<ApiResponse> {
    const answer = (await apiRequest(method, url.toString(), {
      errorOf: (response, body) =>
        renew && response.status === 401
          ? new RenewGrant()
          : this.answeredError(response, body, sent),
      headers,
      ...(data !== null ? { body: data as unknown as BodyInit } : {}),
      read: 'bytes_response',
      maxBodyBytes: MAX_REPLY,
      signal,
      redirect: 'manual',
    })) as ApiResponse
    // A browser hands a manual redirect back as status 0, its target hidden.
    if (answer.status === 0 || (answer.status >= 300 && answer.status < 400)) {
      throw this.httpError(answer.status, 'redirect not followed')
    }
    return answer
  }

  /** A service's words without the credentials it may echo: those configured, and those its request carried in `sent`. */
  protected masked(text: string, sent: readonly string[]): string {
    const { auth, headers } = this.config
    const secrets = Object.values(headers ?? {}).filter((one) => one.length >= MIN_SECRET_CHARS)
    if (auth !== undefined && auth !== null) secrets.push(auth.token)
    return withoutSecrets(text, [...secrets, ...headerSecrets(authHeaders(headers, auth)), ...sent])
  }

  /** The error a reply with an error status is, in the service's own words. */
  protected answeredError(response: Response, body: string, sent: readonly string[]): Error {
    const wait = response.headers.get('retry-after')
    return this.httpError(
      response.status,
      this.masked(body.replace(/\n+$/, ''), sent),
      wait === null ? null : this.masked(wait, sent),
      sent,
    )
  }

  protected httpError(
    status: number,
    _body: string,
    _retryAfter: string | null = null,
    _sent: readonly string[] = [],
  ): Error {
    return new ApiError(`HTTP ${String(status)}`, status)
  }
}

/** Percent-encoded pairs as a query string or form body. */
export function joined(pairs: readonly (readonly [string, string])[]): string {
  return pairs.map(([name, value]) => `${name}=${value}`).join('&')
}
