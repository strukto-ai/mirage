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

import type { JsonObject } from '../../types.ts'
import { asObject, records, stringOf } from '../../utils/records.ts'
import type { JaegerConfig } from '../../vfs/jaeger/config.ts'
import { apiRequest, buildUrl } from '../api/client.ts'
import { ApiError } from '../api/errors.ts'

const TRACE_ID_RE = /^[0-9a-f]{16}$|^[0-9a-f]{32}$/i

// Jaeger's own query service self-instruments, so a `jaeger` service shows up
// in listings alongside the ones a user actually sent.
export class JaegerApiError extends ApiError {
  constructor(message: string, status: number | null = null) {
    super(message, status)
    this.name = 'JaegerApiError'
  }
}

/**
 * Report whether a name is a syntactically valid Jaeger trace id.
 *
 * Checked before calling the API so a malformed id becomes ENOENT instead of
 * the API's 400 "invalid length for TraceID".
 */
export function isTraceId(value: string): boolean {
  return TRACE_ID_RE.test(value)
}

export interface JaegerTransport {
  request(path: string, query?: Record<string, string | number | undefined>): Promise<unknown>
}

function errorOf(response: Response, text: string): JaegerApiError {
  const fallback = `Jaeger API error: HTTP ${String(response.status)}`
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return new JaegerApiError(fallback, response.status)
  }
  const error = asObject(asObject(body).error)
  return new JaegerApiError(stringOf(error, 'message') || fallback, response.status)
}

export class HttpJaegerTransport implements JaegerTransport {
  // Read on each call, so a client built before the host wraps fetch still
  // sends through the wrapper that judges its network rule and policies.
  protected readonly fetch: typeof fetch = (input, init) => globalThis.fetch(input, init)
  private readonly host: string
  private readonly timeout: number | undefined

  constructor(opts: Pick<JaegerConfig, 'host' | 'timeout'> = {}) {
    this.host = opts.host ?? 'http://localhost:16686'
    this.timeout = opts.timeout
  }

  async request(
    path: string,
    query: Record<string, string | number | undefined> = {},
  ): Promise<unknown> {
    const text = (await apiRequest('GET', buildUrl(this.host, path, query), {
      fetchFn: this.fetch,
      headers: { Accept: 'application/json' },
      timeout: this.timeout,
      read: 'text',
      errorOf: errorOf,
    })) as string
    try {
      return JSON.parse(text) as unknown
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new JaegerApiError(`Jaeger API: invalid JSON: ${msg}`)
    }
  }
}

/**
 * A single OTLP scope can carry spans from several traces. A distributed
 * trace can span multiple resources. Keep envelope order and share the
 * original span objects while grouping each trace under its own id.
 */
function traceDocuments(payload: unknown): Map<string, { resourceSpans: JsonObject[] }> {
  const resources = asObject(asObject(payload).result).resourceSpans
  if (!Array.isArray(resources)) throw new JaegerApiError('Jaeger response missing resourceSpans')
  const traces = new Map<string, { resourceSpans: JsonObject[] }>()
  for (const resource of records(resources)) {
    const scopes = new Map<string, JsonObject[]>()
    for (const scope of records(resource.scopeSpans)) {
      const spans = new Map<string, JsonObject[]>()
      for (const span of records(scope.spans)) {
        const id = stringOf(span, 'traceId').toLowerCase()
        if (!isTraceId(id)) continue
        const group = spans.get(id) ?? []
        group.push(span)
        spans.set(id, group)
      }
      for (const [id, group] of spans) {
        const grouped = scopes.get(id) ?? []
        grouped.push({ ...scope, spans: group })
        scopes.set(id, grouped)
      }
    }
    for (const [id, grouped] of scopes) {
      const trace = traces.get(id) ?? { resourceSpans: [] }
      trace.resourceSpans.push({ ...resource, scopeSpans: grouped })
      traces.set(id, trace)
    }
  }
  return traces
}

export async function fetchServices(transport: JaegerTransport): Promise<string[]> {
  const { services } = asObject(await transport.request('/api/v3/services'))
  if (!Array.isArray(services)) throw new JaegerApiError('Jaeger response missing services')
  return services.filter((name): name is string => typeof name === 'string')
}

export async function fetchOperations(
  transport: JaegerTransport,
  service: string,
): Promise<Record<string, unknown>[]> {
  const { operations } = asObject(await transport.request('/api/v3/operations', { service }))
  if (!Array.isArray(operations)) throw new JaegerApiError('Jaeger response missing operations')
  return records(operations)
}

export interface FetchTracesOptions {
  limit?: number
  fromTimestamp?: string
  toTimestamp?: string
}

/** Search a service's complete traces within the v3 query window. */
export async function fetchTraces(
  transport: JaegerTransport,
  service: string,
  opts: FetchTracesOptions = {},
): Promise<Map<string, { resourceSpans: JsonObject[] }>> {
  try {
    return traceDocuments(
      await transport.request('/api/v3/traces', {
        'query.service_name': service,
        'query.search_depth': opts.limit ?? 100,
        'query.start_time_min': opts.fromTimestamp ?? '1970-01-01T00:00:00Z',
        'query.start_time_max': opts.toTimestamp ?? new Date().toISOString(),
      }),
    )
  } catch (err) {
    if (err instanceof JaegerApiError && err.status === 404 && err.message === 'No traces found')
      return new Map()
    throw err
  }
}

export async function fetchTrace(
  transport: JaegerTransport,
  traceId: string,
): Promise<Record<string, unknown>> {
  const traces = traceDocuments(
    await transport.request(`/api/v3/traces/${encodeURIComponent(traceId)}`),
  )
  const key = traceId.toLowerCase()
  const trace = traces.get(key) ?? traces.get(key.padStart(32, '0'))
  if (trace === undefined) throw new JaegerApiError('trace not found', 404)
  return trace
}
