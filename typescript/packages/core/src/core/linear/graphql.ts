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

import { isRecord } from '../../utils/records.ts'
import { apiRequest } from '../api/client.ts'
import { errorBody, maskError } from '../api/errors.ts'
import type { LinearConfig } from './config.ts'
import { LinearApiError } from './errors.ts'
import { LINEAR_API } from './constants.ts'

function errorOf(errors: unknown, key: string, status: number | null = null): LinearApiError {
  const safe = Array.isArray(errors) ? errors.map((item: unknown) => maskError(item, [key])) : []
  const message = isRecord(safe[0]) ? safe[0].message : null
  const fallback = status === null ? 'Linear API error' : `Linear API error: HTTP ${String(status)}`
  return new LinearApiError(
    typeof message === 'string' && message ? message : fallback,
    safe,
    status,
  )
}

/**
 * An answer's data, or the failure it reports. GraphQL reports one in-band: a
 * 200 whose body carries an errors array is still a failed call. Mirrors
 * Python's `_checked`.
 */
function checked(answer: unknown, key: string): Record<string, unknown> {
  if (!isRecord(answer)) throw new LinearApiError('Linear API response has no data object')
  const errors = answer.errors ?? []
  if (!Array.isArray(errors) || errors.length > 0) {
    throw errorOf(errors, key)
  }
  if (!isRecord(answer.data)) {
    throw new LinearApiError('Linear API response has no data object')
  }
  return answer.data
}

/** Send GraphQL requests for one Linear account. */
export class HttpLinearTransport {
  constructor(private readonly config: LinearConfig) {}

  async graphql(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const { apiKey, baseUrl, timeout } = this.config
    const answer = await apiRequest('POST', baseUrl ?? LINEAR_API, {
      timeout,
      headers: { Authorization: apiKey, 'Content-Type': 'application/json' },
      json: { query, variables },
      errorOf: (response, text) => errorOf(errorBody(text).errors, apiKey, response.status),
    })
    return checked(answer, apiKey)
  }
}
