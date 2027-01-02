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

import { ApiError, briefError, httpMessage, ResponseTooLargeError } from '../api/errors.ts'
import type { GraphQLConfig } from './config.ts'
import { GraphQLRequestError } from './errors.ts'
import { requestOf } from './request.ts'
import type { GraphQLAnswer, GraphQLOperation } from './types.ts'
import { compactJsonBytes, compactJsonText } from '../render/json.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { failOperation, operationSpan } from '../../observe/trace.ts'
import type { JsonObject, JsonValue } from '../../types.ts'
import { asObject, isRecord } from '../../utils/records.ts'
import { HTTPClient } from '../api/http.ts'
import { strictJson } from '../../utils/json.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.core.graphql.client')

/** The endpoint answered with an error status; its message quotes as much of the reply as a tool's answer does. */
class GraphQLHTTPError extends ApiError {
  override readonly status: number

  constructor(message: string, status: number) {
    super(message, status)
    this.status = status
  }
}

/** What a reply says went wrong, its places in a document the caller never sees left out; null when it says nothing did. */
function errorsIn(reply: JsonValue): string | null {
  const { errors } = asObject(reply)
  if (!Array.isArray(errors) || errors.length === 0) return null
  return compactJsonText(
    (errors as JsonValue[]).map((error) =>
      isRecord(error)
        ? Object.fromEntries(Object.entries(error).filter(([key]) => key !== 'locations'))
        : error,
    ),
  )
}

/** Sends operations to the account's fixed GraphQL endpoint. */
export class GraphQLClient extends HTTPClient<GraphQLConfig> {
  /**
   * Run one operation and return its data, with what the service said went
   * wrong beside it. Throws GraphQLRequestError, whose message says why, for a
   * reply that holds no data.
   */
  async execute(
    operation: GraphQLOperation,
    args: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
  ): Promise<GraphQLAnswer> {
    let request
    try {
      request = await requestOf(operation, args)
    } catch (error) {
      throw new GraphQLRequestError((error as Error).message)
    }
    return this.query(request.document, operation.operationId, request.variables, signal)
  }

  /** Send one GraphQL document. Throws GraphQLRequestError as `execute` does. */
  async query(
    document: string,
    operationName: string,
    variables: JsonObject,
    signal?: AbortSignal,
  ): Promise<GraphQLAnswer> {
    const attributes = { 'mirage.api.kind': 'graphql', 'http.request.method': 'POST' }
    return operationSpan('api.request', attributes, async (span) => {
      let answer, sent
      try {
        ;[answer, sent] = await this.request(
          'POST',
          this.config.baseUrl,
          [],
          {
            'Content-Type': 'application/json',
            Accept: 'application/graphql-response+json, application/json',
          },
          compactJsonBytes({ query: document, operationName, variables }),
          signal,
        )
      } catch (error) {
        if (signal?.aborted || error instanceof MemoryExhausted) throw error
        if (error instanceof GraphQLHTTPError) {
          span.setAttribute('http.response.status_code', error.status)
          throw new GraphQLRequestError(error.message)
        }
        if (error instanceof ResponseTooLargeError) {
          throw new GraphQLRequestError('GraphQL response too large')
        }
        throw new GraphQLRequestError('GraphQL request failed')
      }

      span.setAttribute('http.response.status_code', answer.status)
      let reply: JsonValue
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(answer.data as Uint8Array)
        reply = strictJson(text, true) as JsonValue
      } catch {
        throw new GraphQLRequestError('invalid GraphQL response')
      }
      const said = errorsIn(reply)
      const errors = said === null ? null : `GraphQL errors: ${briefError(this.masked(said, sent))}`
      const { data } = asObject(reply)
      if (isRecord(data)) {
        if (errors !== null) failOperation(span)
        return { data: data as Record<string, JsonValue>, errors }
      }
      throw new GraphQLRequestError(errors ?? 'invalid GraphQL response')
    })
  }

  protected override httpError(
    status: number,
    body: string,
    retryAfter: string | null = null,
    sent: readonly string[] = [],
  ): GraphQLHTTPError {
    let said = body
    try {
      // Reading JSON undoes its escapes, and so may write a credential out.
      said = this.masked(errorsIn(JSON.parse(body) as JsonValue) ?? body, sent)
    } catch {
      logger.debug?.('an error body is not JSON')
    }
    return new GraphQLHTTPError(httpMessage(status, briefError(said), retryAfter), status)
  }
}
