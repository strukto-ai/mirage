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

import { type ApiResponse, apiRequest } from '../core/api/client.ts'
import type { HTTPConfig } from '../core/api/config.ts'
import { MAX_REPLY } from '../core/api/constants.ts'
import { ApiError } from '../core/api/errors.ts'
import { GrantTokenManager } from '../core/api/grant.ts'
import { encodeBase64 } from '../utils/base64.ts'
import { percentEncoded } from '../utils/encoding.ts'
import { Accessor } from './base.ts'

/** Only a service's first HTTP 401 authorizes a replay. */
class RenewGrant extends Error {}

/** Authenticated, bounded calls to a configured HTTP origin. */
export abstract class HTTPAccessor<Config extends HTTPConfig> extends Accessor {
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

  /** The headers and query pairs `auth` adds to every call. */
  auth(): [Record<string, string>, [string, string][]] {
    const auth = this.config.auth
    if (auth === undefined || auth === null) return [{}, []]
    const token = auth.token
    if (auth.type === 'bearer') return [{ Authorization: `Bearer ${token}` }, []]
    if (auth.type === 'header') return [{ [auth.name ?? '']: token }, []]
    if (auth.type === 'query') return [{}, [[auth.name ?? '', token]]]
    const pair = encodeBase64(new TextEncoder().encode(`${auth.username ?? ''}:${token}`))
    return [{ Authorization: `Basic ${pair}` }, []]
  }

  /** The configured headers. */
  headers(): Record<string, string> {
    return { ...(this.config.headers ?? {}) }
  }

  /**
   * Send one request; with `oauth`, carrying the grant's token, renewed and
   * sent once more when the service answers 401.
   */
  protected async request(
    method: string,
    raw: string,
    query: readonly (readonly [string, string])[],
    headers: Readonly<Record<string, string>>,
    data: Uint8Array | null,
    signal?: AbortSignal,
  ): Promise<ApiResponse> {
    const grant = this.grant
    if (grant === null) return this.sent(method, raw, query, headers, data, {}, signal)
    const bearer = async (): Promise<Record<string, string>> => ({
      Authorization: `Bearer ${await grant.getToken(signal)}`,
    })
    const initial = await bearer()
    try {
      return await this.sent(method, raw, query, headers, data, initial, signal, true)
    } catch (error) {
      if (!(error instanceof RenewGrant)) throw error
      grant.expire()
    }
    return this.sent(method, raw, query, headers, data, await bearer(), signal)
  }

  private async sent(
    method: string,
    raw: string,
    query: readonly (readonly [string, string])[],
    headers: Readonly<Record<string, string>>,
    data: Uint8Array | null,
    bearer: Readonly<Record<string, string>>,
    signal?: AbortSignal,
    renew = false,
  ): Promise<ApiResponse> {
    const [authHeaders, authQuery] = this.auth()
    const url = new URL(raw)
    if (url.origin !== new URL(this.config.baseUrl).origin)
      throw new Error(`${raw} is outside base_url`)
    const authPairs = authQuery.map(([k, v]): [string, string] => [
      percentEncoded(k),
      percentEncoded(v),
    ])
    const taken = new Set(authPairs.map(([name]) => name))
    url.search = joined([...query.filter(([name]) => !taken.has(name)), ...authPairs])
    const answer = (await apiRequest(method, url.toString(), {
      errorOf: (response, body) =>
        renew && response.status === 401
          ? new RenewGrant()
          : this.httpError(response.status, body.replace(/\n+$/, '')),
      headers: merged(headers, this.headers(), authHeaders, bearer),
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

  protected httpError(status: number, _body: string): Error {
    return new ApiError(`HTTP ${String(status)}`, status)
  }
}

/** Percent-encoded pairs as a query string or form body. */
export function joined(pairs: readonly (readonly [string, string])[]): string {
  return pairs.map(([name, value]) => `${name}=${value}`).join('&')
}

/** Header layers merged by name without regard to case, a later layer replacing an earlier one. */
export function merged(...layers: Readonly<Record<string, string>>[]): Record<string, string> {
  const byName = new Map<string, [string, string]>()
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer)) byName.set(name.toLowerCase(), [name, value])
  }
  return Object.fromEntries(byName.values())
}
