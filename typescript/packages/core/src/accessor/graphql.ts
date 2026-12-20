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

import { ApiError, ResponseTooLargeError } from '../core/api/errors.ts'
import type { GraphQLConfig } from '../core/graphql/config.ts'
import { GraphQLRequestError } from '../core/graphql/errors.ts'
import { compactJsonBytes } from '../core/render/json.ts'
import { MemoryExhausted } from '../io/errors.ts'
import type { JsonObject, JsonValue } from '../types.ts'
import { isRecord } from '../utils/records.ts'
import { HTTPAccessor } from './http.ts'

/** Send a named operation to the account's fixed GraphQL endpoint. */
export class GraphQLAccessor extends HTTPAccessor<GraphQLConfig> {
  /** Return only a complete GraphQL data object. */
  async execute(
    document: string,
    operationId: string,
    variables: JsonObject,
    signal?: AbortSignal,
  ): Promise<Record<string, JsonValue>> {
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
        throw new GraphQLRequestError(`HTTP ${String(error.status)}`)
      }
      throw new GraphQLRequestError('GraphQL request failed')
    }

    let reply: JsonValue
    try {
      reply = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(answer.data as Uint8Array),
      ) as JsonValue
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
  }
}
