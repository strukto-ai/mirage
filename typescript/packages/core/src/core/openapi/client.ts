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

import { apiRequest } from '../api/client.ts'
import { ApiError, headerSecrets, ResponseTooLargeError } from '../api/errors.ts'
import type { OpenAPIConfig } from './config.ts'
import { METHODS, MULTIPART_MEDIA, OCTET_MEDIA } from './constants.ts'
import { MAX_REPLY } from '../api/constants.ts'
import { OpenAPIHTTPError, OpenAPIRequestError } from './errors.ts'
import { answerText, baseOf, bodyKind, multipartBody, sentType } from './media.ts'
import { requestOf, requiresCli } from './request.ts'
import type { OpenAPIAnswer, OpenAPIFile, OpenAPIOperation, OpenAPIRequest } from './types.ts'
import { compactJsonBytes } from '../render/json.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { operationSpan } from '../../observe/trace.ts'
import type { JsonValue } from '../../types.ts'
import { type IdSource, SYSTEM_IDS } from '../../utils/ids.ts'
import { authHeaders, merged } from '../../auth/http.ts'
import { HTTPClient, joined } from '../api/http.ts'
import type { ApiResponse } from '../api/types.ts'

/** An API an OpenAPI spec describes: its calls go to the configured `baseUrl` with the configured auth; `fetchSpec` reads the spec URL with neither. */
export class OpenAPIClient extends HTTPClient<OpenAPIConfig> {
  /**
   * The spec's text from its URL, fetched without credentials, and with the
   * configured headers only on `baseUrl`'s origin, where a redirect is then
   * refused rather than followed with them; OpenAPIHTTPError for an error
   * status or such a redirect. Stops when `signal` aborts.
   */
  async fetchSpec(signal?: AbortSignal): Promise<string> {
    const shared = new URL(this.config.spec).origin === new URL(this.config.baseUrl).origin
    const headers = shared ? authHeaders(this.config.headers) : {}
    const carried = Object.keys(headers).length > 0
    const answer = (await apiRequest('GET', this.config.spec, {
      errorOf: (response, body) => this.answeredError(response, body, headerSecrets(headers)),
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

  /** Call one operation with its original typed arguments and return its reply as tool text, or as the file it is. */
  async execute(
    operation: OpenAPIOperation,
    args: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
    ids?: IdSource,
  ): Promise<string | OpenAPIFile> {
    signal?.throwIfAborted()
    if (requiresCli(operation)) throw new OpenAPIRequestError('files require the CLI')
    let request: OpenAPIRequest
    try {
      request = requestOf(operation, args)
    } catch (error) {
      throw new OpenAPIRequestError((error as Error).message)
    }
    let answer: OpenAPIAnswer
    try {
      answer = await this.send(operation, request, signal, ids)
    } catch (error) {
      if (signal?.aborted || error instanceof MemoryExhausted) throw error
      if (error instanceof ResponseTooLargeError) {
        throw new OpenAPIRequestError('OpenAPI response too large')
      }
      if (error instanceof OpenAPIHTTPError) throw new OpenAPIRequestError(error.brief)
      if (error instanceof ApiError && error.status !== null)
        throw new OpenAPIRequestError(`HTTP ${String(error.status)}`)
      throw new OpenAPIRequestError('OpenAPI request failed')
    }
    const media = answer.headers['content-type'] ?? ''
    const url = this.config.baseUrl.replace(/\/+$/, '') + request.path
    const mediaType = baseOf(media) || OCTET_MEDIA
    return answerText(media, answer.body) ?? { url, mediaType, data: answer.body }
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
    ids: IdSource = SYSTEM_IDS,
  ): Promise<OpenAPIAnswer> {
    const raw = this.config.baseUrl.replace(/\/+$/, '') + request.path
    const [data, media] = bodyOf(operation, request, ids)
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

  protected override httpError(
    status: number,
    body: string,
    retryAfter: string | null = null,
  ): OpenAPIHTTPError {
    return new OpenAPIHTTPError(status, body, retryAfter)
  }

  private async call(
    method: string,
    raw: string,
    query: readonly (readonly [string, string])[],
    headers: Readonly<Record<string, string>>,
    data: Uint8Array | null,
    signal?: AbortSignal,
  ): Promise<OpenAPIAnswer> {
    const known = METHODS.find((name) => name === method.toLowerCase())
    const attributes = {
      'mirage.api.kind': 'openapi',
      ...(known ? { 'http.request.method': known.toUpperCase() } : {}),
    }
    return operationSpan('api.request', attributes, async (span) => {
      let answer
      try {
        ;[answer] = await this.request(method, raw, query, headers, data, signal)
      } catch (error) {
        if ((error instanceof OpenAPIHTTPError || error instanceof ApiError) && error.status) {
          span.setAttribute('http.response.status_code', error.status)
        }
        throw error
      }
      span.setAttribute('http.response.status_code', answer.status)
      return { body: answer.data as Uint8Array, headers: answer.headers }
    })
  }
}

/** A request's body bytes and the Content-Type they go with; null for a request without a body. */
function bodyOf(
  operation: OpenAPIOperation,
  request: OpenAPIRequest,
  ids: IdSource,
): [Uint8Array | null, string | null] {
  const kind = bodyKind(operation.body)
  if (kind === 'multipart' && request.parts !== null) {
    const bytes = ids.secureBytes(16)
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
