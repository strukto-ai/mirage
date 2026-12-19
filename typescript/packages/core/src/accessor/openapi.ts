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
import { GrantTokenManager } from '../core/api/grant.ts'
import type { OpenAPIConfig } from '../core/openapi/config.ts'
import { MAX_REPLY, MULTIPART_MEDIA } from '../core/openapi/constants.ts'
import { OpenAPIHTTPError } from '../core/openapi/errors.ts'
import { bodyKind, multipartBody, sentType } from '../core/openapi/media.ts'
import { percentEncoded } from '../core/openapi/request.ts'
import type { OpenAPIAnswer, OpenAPIOperation, OpenAPIRequest } from '../core/openapi/types.ts'
import { compactJsonBytes } from '../core/render/json.ts'
import { encodeBase64 } from '../utils/base64.ts'
import { Accessor } from './base.ts'

function errorOf(response: Response, body: string): Error {
  return new OpenAPIHTTPError(response.status, body.replace(/\n+$/, ''))
}

/** An API an OpenAPI spec describes: its calls go to the configured `baseUrl` with the configured auth; `fetchSpec` reads the spec URL with neither. */
export class OpenAPIAccessor extends Accessor {
  readonly config: OpenAPIConfig

  readonly grant: GrantTokenManager | null

  constructor(config: OpenAPIConfig) {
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
   * The spec's text from its URL, fetched without credentials, and with the
   * configured headers only on `baseUrl`'s origin, where a redirect is then
   * refused rather than followed with them; OpenAPIHTTPError for an error
   * status or such a redirect. Stops when `signal` aborts.
   */
  async fetchSpec(signal?: AbortSignal): Promise<string> {
    const shared = new URL(this.config.spec).origin === new URL(this.config.baseUrl).origin
    const headers = shared ? this.headers() : {}
    const carried = Object.keys(headers).length > 0
    const answer = (await apiRequest('GET', this.config.spec, {
      errorOf,
      headers,
      read: 'bytes_response',
      maxBodyBytes: MAX_REPLY,
      signal,
      ...(carried ? { redirect: 'manual' as const } : {}),
    })) as ApiResponse
    if (answer.status === 0 || (answer.status >= 300 && answer.status < 400)) {
      throw new OpenAPIHTTPError(answer.status, 'redirect not followed')
    }
    return new TextDecoder().decode(answer.data as Uint8Array)
  }

  /**
   * Send one call and return what it answered, auth winning over a header or
   * query param of the same name; OpenAPIHTTPError for an error status or a
   * redirect, which is never followed: it could carry the credentials to
   * another origin.
   */
  async send(
    operation: OpenAPIOperation,
    request: OpenAPIRequest,
    signal?: AbortSignal,
  ): Promise<OpenAPIAnswer> {
    const raw = this.config.baseUrl.replace(/\/+$/, '') + request.path
    const [data, media] = bodyOf(operation, request)
    return this.call(
      operation.method,
      raw,
      request.query,
      merged(request.headers, media === null ? {} : { 'Content-Type': media }),
      data,
      signal,
    )
  }

  /**
   * GET the next page at an absolute URL an answer named, with the first
   * page's header params (`headers`, cookies among them) and the same auth;
   * only on `baseUrl`'s origin.
   */
  async follow(
    url: string,
    signal?: AbortSignal,
    headers: Readonly<Record<string, string>> = {},
  ): Promise<OpenAPIAnswer> {
    const target = new URL(url)
    const query = target.search
      .slice(1)
      .split('&')
      .filter((pair) => pair !== '')
      .map((pair): [string, string] => {
        const cut = pair.indexOf('=')
        return cut === -1 ? [pair, ''] : [pair.slice(0, cut), pair.slice(cut + 1)]
      })
    target.search = ''
    target.hash = ''
    return this.call('GET', target.toString(), query, headers, null, signal)
  }

  /**
   * Send one request; with `oauth`, carrying the grant's token, renewed and
   * sent once more when the service answers 401.
   */
  private async call(
    method: string,
    raw: string,
    query: readonly (readonly [string, string])[],
    headers: Readonly<Record<string, string>>,
    data: Uint8Array | null,
    signal?: AbortSignal,
  ): Promise<OpenAPIAnswer> {
    const grant = this.grant
    if (grant === null) return this.sent(method, raw, query, headers, data, {}, signal)
    const bearer = async (): Promise<Record<string, string>> => ({
      Authorization: `Bearer ${await grant.getToken(signal)}`,
    })
    try {
      return await this.sent(method, raw, query, headers, data, await bearer(), signal)
    } catch (error) {
      if (!(error instanceof OpenAPIHTTPError) || error.status !== 401) throw error
    }
    grant.expire()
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
  ): Promise<OpenAPIAnswer> {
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
      errorOf,
      headers: merged(headers, this.headers(), authHeaders, bearer),
      ...(data !== null ? { body: data as unknown as BodyInit } : {}),
      read: 'bytes_response',
      maxBodyBytes: MAX_REPLY,
      signal,
      redirect: 'manual',
    })) as ApiResponse
    // A browser hands a manual redirect back as status 0, its target hidden.
    if (answer.status === 0 || (answer.status >= 300 && answer.status < 400)) {
      throw new OpenAPIHTTPError(answer.status, 'redirect not followed')
    }
    return { body: answer.data as Uint8Array, headers: answer.headers }
  }
}

/** A request's body bytes and the Content-Type they go with; null for a request without a body. */
function bodyOf(
  operation: OpenAPIOperation,
  request: OpenAPIRequest,
): [Uint8Array | null, string | null] {
  const kind = bodyKind(operation.body)
  if (kind === 'multipart' && request.parts !== null) {
    const bytes = crypto.getRandomValues(new Uint8Array(16))
    const boundary = `mirage-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`
    return [multipartBody(request.parts, boundary), `${MULTIPART_MEDIA}; boundary=${boundary}`]
  }
  if (kind === 'raw' && request.raw !== null) return [request.raw, sentType(operation.body ?? '')]
  if (kind === 'form' && request.form !== null) {
    return [new TextEncoder().encode(joined(request.form)), operation.body]
  }
  if (kind === 'json' && request.hasBody) {
    return [compactJsonBytes(request.jsonBody), operation.body]
  }
  return [null, null]
}

/** Percent-encoded pairs as a query string or form body. */
function joined(pairs: readonly (readonly [string, string])[]): string {
  return pairs.map(([name, value]) => `${name}=${value}`).join('&')
}

/** Header layers merged by name without regard to case, a later layer replacing an earlier one. */
function merged(...layers: Readonly<Record<string, string>>[]): Record<string, string> {
  const byName = new Map<string, [string, string]>()
  for (const layer of layers) {
    for (const [name, value] of Object.entries(layer)) byName.set(name.toLowerCase(), [name, value])
  }
  return Object.fromEntries(byName.values())
}
