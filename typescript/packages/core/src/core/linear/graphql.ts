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

import { maskValues } from '../../secrets/summary.ts'
import { CommandAnswers } from '../api/responses.ts'
import { apiRequest } from '../api/client.ts'
import { errorBody } from '../api/errors.ts'
import type { LinearConfig } from './config.ts'
import { LinearApiError } from './errors.ts'

export interface LinearTransport {
  graphql(query: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>
  /** What the running command has already asked, for a mount's client. */
  readonly answers?: CommandAnswers
}

interface GraphQLResponse {
  data?: Record<string, unknown>
  errors?: { message?: string }[] | null
}

/** Redact the decoded message and any details retained on the error. */
function masked(value: unknown, apiKey: string): unknown {
  if (typeof value === 'string') return maskValues(value, [apiKey])
  if (Array.isArray(value)) return value.map((item) => masked(item, apiKey))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [maskValues(key, [apiKey]), masked(item, apiKey)]),
    )
  }
  return value
}

function errorMessage(errors: unknown[]): string | null {
  const message = (errors[0] as { message?: unknown } | undefined)?.message
  return typeof message === 'string' ? message : null
}

function errorOf(response: Response, text: string, apiKey: string): LinearApiError {
  const raw = errorBody(text).errors
  const errors = Array.isArray(raw) ? raw.map((item) => masked(item, apiKey)) : []
  const msg = errorMessage(errors) ?? `Linear API error: HTTP ${String(response.status)}`
  return new LinearApiError(msg, errors, response.status)
}

/**
 * An answer's data, or the failure it reports. GraphQL reports one in-band: a
 * 200 whose body carries an errors array is still a failed call. Mirrors
 * Python's `_checked`.
 */
function checked(answer: unknown, apiKey: string): Record<string, unknown> {
  const data = (answer ?? {}) as GraphQLResponse
  if (data.errors?.length) {
    const errors = data.errors.map((item) => masked(item, apiKey))
    throw new LinearApiError(errorMessage(errors) ?? 'Linear API error', errors)
  }
  if (data.data == null || typeof data.data !== 'object' || Array.isArray(data.data)) {
    throw new LinearApiError('Linear API response has no data object')
  }
  return data.data
}

export class HttpLinearTransport implements LinearTransport {
  readonly answers = new CommandAnswers()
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
    const json = { query, variables }
    const send = (read: 'json' | 'text') =>
      apiRequest('POST', this.baseUrl, {
        fetchFn: this.fetch,
        timeout: this.timeout,
        headers: { Authorization: this.apiKey, 'Content-Type': 'application/json' },
        json,
        read,
        errorOf: (response, text) => errorOf(response, text, this.apiKey),
      })
    const check = (answer: unknown) => checked(answer, this.apiKey)
    return check(
      /\bmutation\b/.test(query)
        ? await this.answers.change(() => send('json'))
        : await this.answers.ask(json, send, check),
    )
  }
}
