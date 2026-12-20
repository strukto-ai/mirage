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
import type { LinearConfig } from './config.ts'
import { LinearApiError } from './errors.ts'

export interface LinearTransport {
  graphql(query: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>
}

interface GraphQLResponse {
  data?: Record<string, unknown>
  errors?: { message?: string }[]
}

function errorMessage(errors: { message?: string }[] | undefined): string | null {
  if (errors === undefined || errors.length === 0) return null
  const first = errors[0]
  return first?.message ?? null
}

function errorOf(response: Response, text: string): LinearApiError {
  let errors: { message?: string }[] = []
  try {
    errors = (JSON.parse(text) as GraphQLResponse).errors ?? []
  } catch {
    // a non-JSON error body: fall through to the bare status code
  }
  const msg = errorMessage(errors) ?? `Linear API error: HTTP ${String(response.status)}`
  return new LinearApiError(msg, errors, response.status)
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
    const data = ((await apiRequest('POST', this.baseUrl, {
      fetchFn: this.fetch,
      timeout: this.timeout,
      headers: { Authorization: this.apiKey, 'Content-Type': 'application/json' },
      json: { query, variables },
      errorOf: errorOf,
    })) ?? {}) as GraphQLResponse
    if (data.errors !== undefined && data.errors.length > 0) {
      const msg = errorMessage(data.errors) ?? 'Linear API error'
      throw new LinearApiError(msg, data.errors)
    }
    if (data.data == null || typeof data.data !== 'object' || Array.isArray(data.data)) {
      throw new LinearApiError('Linear API response has no data object')
    }
    return data.data
  }
}
