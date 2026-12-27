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

export interface LinearTransport {
  graphql(query: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>
}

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

export class HttpLinearTransport implements LinearTransport {
  // Read on each call, so a client built before the host wraps fetch still
  // sends through the wrapper that judges its network rule and policies.
  protected readonly fetch: typeof fetch = (input, init) => globalThis.fetch(input, init)
  private readonly apiKey: string
  private readonly baseUrl: string
  private readonly timeout: number | undefined

  constructor(opts: Pick<LinearConfig, 'apiKey' | 'baseUrl' | 'timeout'>) {
    this.apiKey = opts.apiKey
    this.baseUrl = opts.baseUrl ?? 'https://api.linear.app/graphql'
    this.timeout = opts.timeout
  }

  async graphql(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const answer = await apiRequest('POST', this.baseUrl, {
      fetchFn: this.fetch,
      timeout: this.timeout,
      headers: { Authorization: this.apiKey, 'Content-Type': 'application/json' },
      json: { query, variables },
      errorOf: (response, text) => errorOf(errorBody(text).errors, this.apiKey, response.status),
    })
    return checked(answer, this.apiKey)
  }
}
