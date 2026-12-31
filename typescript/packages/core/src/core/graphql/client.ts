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

import { ApiError, ResponseTooLargeError } from '../api/errors.ts'
import type { GraphQLConfig } from './config.ts'
import { GraphQLRequestError } from './errors.ts'
import { compactJsonBytes } from '../render/json.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { operationSpan } from '../../observe/trace.ts'
import type { JsonObject, JsonValue } from '../../types.ts'
import { isRecord } from '../../utils/records.ts'
import { HTTPClient } from '../api/http.ts'
import { strictJson } from '../../utils/json.ts'

/** Send a named operation to the account's fixed GraphQL endpoint. */
export class GraphQLClient extends HTTPClient<GraphQLConfig> {
  /** Return only a complete GraphQL data object. */
  async execute(
    document: string,
    operationId: string,
    variables: JsonObject,
    signal?: AbortSignal,
  ): Promise<Record<string, JsonValue>> {
    const attributes = { 'mirage.api.kind': 'graphql', 'http.request.method': 'POST' }
    return operationSpan('api.request', attributes, async (span) => {
      let answer
      try {
        answer = await this.request(
          'POST',
          this.config.baseUrl,
          [],
          {
            'Content-Type': 'application/json',
            Accept: 'application/graphql-response+json, application/json',
          },
          compactJsonBytes({ query: document, operationName: operationId, variables }),
          signal,
        )
      } catch (error) {
        if (signal?.aborted || error instanceof MemoryExhausted) throw error
        if (error instanceof ResponseTooLargeError) {
          throw new GraphQLRequestError('GraphQL response too large')
        }
        if (error instanceof ApiError && error.status !== null) {
          if (error.status) span.setAttribute('http.response.status_code', error.status)
          throw new GraphQLRequestError(`HTTP ${String(error.status)}`)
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
      if (!isRecord(reply)) throw new GraphQLRequestError('invalid GraphQL response')
      if ('errors' in reply) throw new GraphQLRequestError('GraphQL response contains errors')
      if (
        !isRecord(reply.data) ||
        ('extensions' in reply && !isRecord(reply.extensions)) ||
        Object.keys(reply).some((key) => key !== 'data' && key !== 'extensions')
      ) {
        throw new GraphQLRequestError('invalid GraphQL response')
      }
      return reply.data
    })
  }
}
