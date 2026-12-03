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
import type { OpenAPIConfig } from '../core/openapi/config.ts'
import { MAX_REPLY } from '../core/openapi/constants.ts'
import { OpenAPIHTTPError } from '../core/openapi/errors.ts'
import { isForm } from '../core/openapi/form.ts'
import { percentEncoded } from '../core/openapi/request.ts'
import type { OpenAPIOperation, OpenAPIRequest } from '../core/openapi/types.ts'
import { encodeBase64 } from '../utils/base64.ts'
import { Accessor } from './base.ts'

function errorOf(response: Response, body: string): Error {
  return new OpenAPIHTTPError(response.status, body.replace(/\n+$/, ''))
}

/** An API an OpenAPI spec describes: its calls go to the configured `baseUrl` with the configured auth; `fetchSpec` reads the spec URL with neither. */
export class OpenAPIAccessor extends Accessor {
  readonly config: OpenAPIConfig

  constructor(config: OpenAPIConfig) {
    super()
    this.config = config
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
   * status or such a redirect.
   */
  async fetchSpec(): Promise<string> {
    const shared = new URL(this.config.spec).origin === new URL(this.config.baseUrl).origin
    const headers = shared ? this.headers() : {}
    const carried = Object.keys(headers).length > 0
    const answer = (await apiRequest('GET', this.config.spec, {
      errorOf,
      headers,
      read: 'bytes_response',
      maxBodyBytes: MAX_REPLY,
      ...(carried ? { redirect: 'manual' as const } : {}),
    })) as ApiResponse
    if (answer.status === 0 || (answer.status >= 300 && answer.status < 400)) {
      throw new OpenAPIHTTPError(
        answer.status,
        `redirect to ${answer.headers.location ?? ''} not followed`,
      )
    }
    return new TextDecoder().decode(answer.data as Uint8Array)
  }

  /**
   * Send one call and return the answer's body and content type, auth winning
   * over a header or query param of the same name; OpenAPIHTTPError for an
   * error status or a redirect, which is never followed: it could carry the
   * credentials to another origin.
   */
  async send(
    operation: OpenAPIOperation,
    request: OpenAPIRequest,
    signal?: AbortSignal,
  ): Promise<[Uint8Array, string]> {
    const [headers, authQuery] = this.auth()
    const raw = this.config.baseUrl.replace(/\/+$/, '') + request.path
    const url = new URL(raw)
    if (url.origin !== new URL(this.config.baseUrl).origin)
      throw new Error(`${raw} is outside base_url`)
    const authPairs = authQuery.map(([k, v]): [string, string] => [
      percentEncoded(k),
      percentEncoded(v),
    ])
    const taken = new Set(authPairs.map(([name]) => name))
    url.search = joined([...request.query.filter(([name]) => !taken.has(name)), ...authPairs])
    const json = request.hasBody && !isForm(operation.body)
    const answer = (await apiRequest(operation.method, url.toString(), {
      errorOf,
      headers: merged(
        request.headers,
        json || request.form !== null ? { 'Content-Type': operation.body ?? '' } : {},
        this.headers(),
        headers,
      ),
      ...(json ? { json: request.jsonBody } : {}),
      ...(request.form !== null ? { body: joined(request.form) } : {}),
      read: 'bytes_response',
      maxBodyBytes: MAX_REPLY,
      signal,
      redirect: 'manual',
    })) as ApiResponse
    // A browser hands a manual redirect back as status 0, its target hidden.
    if (answer.status === 0 || (answer.status >= 300 && answer.status < 400)) {
      throw new OpenAPIHTTPError(
        answer.status,
        `redirect to ${answer.headers.location ?? ''} not followed`,
      )
    }
    return [answer.data as Uint8Array, answer.headers['content-type'] ?? '']
  }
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
