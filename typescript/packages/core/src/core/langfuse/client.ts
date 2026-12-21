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

import { enoent } from '../../errors/fs.ts'
import type { PathSpec } from '../../types.ts'
import { asArray, asObject } from '../../utils/records.ts'
import type { LangfuseConfig } from '../../vfs/langfuse/config.ts'
import { apiRequest, buildUrl } from '../api/client.ts'
import { ApiError } from '../api/errors.ts'
import { cursorPages } from '../api/paginate.ts'
import { PAGE_SIZE } from './constants.ts'

export class LangfuseApiError extends ApiError {
  constructor(
    message: string,
    public readonly errors: readonly unknown[] = [],
    status: number | null = null,
  ) {
    super(message, status)
    this.name = 'LangfuseApiError'
  }
}

/**
 * Await a Langfuse fetch, translating a 404 into ENOENT.
 *
 * Every other status stays a LangfuseApiError: only "this VFS does not
 * exist" is a filesystem-level missing file.
 */
export async function fetchOrEnoent<T>(pending: Promise<T>, path: PathSpec): Promise<T> {
  try {
    return await pending
  } catch (err) {
    if (err instanceof LangfuseApiError && err.status === 404) throw enoent(path)
    throw err
  }
}

export interface LangfuseTransport {
  request(path: string, query?: Record<string, string | number | undefined>): Promise<unknown>
}

// The parse comes before the status check, so a non-JSON error body reports
// as invalid JSON rather than a bare status. The status must land on the
// error either way: fetchOrEnoent keys on it.
function langfuseError(response: Response, text: string): LangfuseApiError {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return new LangfuseApiError(`Langfuse API: invalid JSON: ${msg}`, [], response.status)
  }
  const message =
    body !== null && typeof body === 'object' && 'message' in body
      ? String((body as Record<string, unknown>).message)
      : `Langfuse API error: HTTP ${String(response.status)}`
  return new LangfuseApiError(message, [], response.status)
}

export class HttpLangfuseTransport implements LangfuseTransport {
  // Read on each call, so a client built before the host wraps fetch still
  // sends through the wrapper that judges its network rule and policies.
  protected readonly fetch: typeof fetch = (input, init) => globalThis.fetch(input, init)
  private readonly host: string
  private readonly auth: string
  private readonly timeout: number | undefined

  constructor(opts: Pick<LangfuseConfig, 'publicKey' | 'secretKey' | 'host' | 'timeout'>) {
    this.host = opts.host ?? 'https://cloud.langfuse.com'
    this.auth = btoa(`${opts.publicKey}:${opts.secretKey}`)
    this.timeout = opts.timeout
  }

  async request(
    path: string,
    query: Record<string, string | number | undefined> = {},
  ): Promise<unknown> {
    const text = (await apiRequest('GET', buildUrl(this.host, path, query), {
      fetchFn: this.fetch,
      timeout: this.timeout,
      headers: {
        Authorization: `Basic ${this.auth}`,
        Accept: 'application/json',
      },
      read: 'text',
      errorOf: langfuseError,
    })) as string
    try {
      return JSON.parse(text) as unknown
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new LangfuseApiError(`Langfuse API: invalid JSON: ${msg}`)
    }
  }
}

function getData(body: unknown): Record<string, unknown>[] {
  if (body === null || typeof body !== 'object') return []
  const data = (body as Record<string, unknown>).data
  return asArray(data) as Record<string, unknown>[]
}

// A root observation stands for its trace: v4 keeps no trace entity, and the
// root carries the trace's name, user, session and tags.
const TRACE_FIELDS = 'core,basic'
const OBSERVATION_FIELDS = 'core,basic,time,io,metadata,model,usage,prompt,metrics,trace_context'
const SCORE_FIELDS = 'details,subject'
const EXPERIMENT_FIELDS = 'core,metadata,scores'
// The experiments endpoint requires a lower bound; the epoch asks for all.
const EXPERIMENTS_FROM = '1970-01-01T00:00:00.000Z'

async function collect(
  transport: LangfuseTransport,
  path: string,
  query: Record<string, string | number | undefined>,
  limit?: number,
  accept?: (row: Record<string, unknown>) => boolean,
  maxRows?: number,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = []
  if (limit !== undefined && limit <= 0) return out
  let scanned = 0
  const pages = cursorPages(
    async (cursor) => {
      let size = limit === undefined ? PAGE_SIZE : Math.min(PAGE_SIZE, limit - out.length)
      // After a short prefix, page through duplicate roots in bulk.
      if (maxRows !== undefined) size = Math.min(scanned ? PAGE_SIZE : size, maxRows - scanned)
      const body = await transport.request(path, {
        ...query,
        limit: size,
        cursor: cursor ?? undefined,
      })
      const data = getData(body)
      scanned += data.length
      return {
        results: data,
        next_cursor: asObject(asObject(body).meta).cursor,
        has_more: data.length > 0,
      }
    },
    undefined,
    maxRows,
  )
  for await (const rows of pages) {
    for (const row of rows) {
      const record = row as Record<string, unknown>
      if (accept && !accept(record)) continue
      out.push(record)
      if (limit !== undefined && out.length >= limit) return out
    }
  }
  return out
}

export interface FetchTracesOptions {
  limit?: number
  maxNames?: number | undefined
  nameField?: string
  sessionId?: string | null | undefined
  fromTimestamp?: string | null | undefined
}

/** The root observations of the newest traces, one or more per trace. */
export async function fetchTraces(
  transport: LangfuseTransport,
  opts: FetchTracesOptions = {},
): Promise<Record<string, unknown>[]> {
  const query: Record<string, string | number | undefined> = {
    fields: TRACE_FIELDS,
    isRootObservation: 'true',
  }
  if (opts.sessionId !== undefined && opts.sessionId !== null && opts.sessionId !== '') {
    query.sessionId = opts.sessionId
  }
  if (
    opts.fromTimestamp !== undefined &&
    opts.fromTimestamp !== null &&
    opts.fromTimestamp !== ''
  ) {
    query.fromStartTime = opts.fromTimestamp
  }
  const limit = opts.limit ?? PAGE_SIZE
  if (opts.maxNames === undefined || opts.maxNames >= limit)
    return collect(transport, '/api/public/v2/observations', query, limit)
  const seen = new Set<string>()
  function first(root: Record<string, unknown>): boolean {
    const name = root[opts.nameField ?? 'traceId']
    if (typeof name !== 'string' || !name || name.startsWith('.') || seen.has(name)) return false
    seen.add(name)
    return true
  }
  return collect(transport, '/api/public/v2/observations', query, opts.maxNames, first, limit)
}

function startTime(observation: Record<string, unknown>): string {
  return typeof observation.startTime === 'string' ? observation.startTime : ''
}

/** One trace: its root observation with the rest and its scores added. */
export async function fetchTrace(
  transport: LangfuseTransport,
  traceId: string,
): Promise<Record<string, unknown>> {
  const observations = await collect(transport, '/api/public/v2/observations', {
    traceId,
    fields: OBSERVATION_FIELDS,
  })
  const roots = observations.filter((o) => o.isRootObservation === true)
  const candidates = roots.length > 0 ? roots : observations
  const root = candidates.reduce<Record<string, unknown> | undefined>(
    (best, o) => (best === undefined || startTime(o) < startTime(best) ? o : best),
    undefined,
  )
  if (root === undefined) {
    throw new LangfuseApiError(`trace ${traceId} not found`, [], 404)
  }
  const scores = await collect(transport, '/api/public/v3/scores', {
    traceId,
    fields: SCORE_FIELDS,
  })
  return { ...root, observations: observations.filter((o) => o !== root), scores }
}

/** The distinct sessions of the newest traces, newest first. */
export async function fetchSessions(
  transport: LangfuseTransport,
  opts: {
    limit?: number
    maxNames?: number | undefined
    fromTimestamp?: string | null | undefined
  } = {},
): Promise<string[]> {
  const roots = await fetchTraces(transport, { ...opts, nameField: 'sessionId' })
  const ids = new Set<string>()
  for (const root of roots) {
    const id = root.sessionId
    if (typeof id === 'string' && id !== '') ids.add(id)
  }
  return [...ids]
}

async function* numberedPages(
  transport: LangfuseTransport,
  path: string,
  query: Record<string, string | undefined>,
  limit?: number,
): AsyncGenerator<Record<string, unknown>[]> {
  if (limit !== undefined && limit <= 0) return
  // A numbered page uses (page - 1) * size as its offset, including the final page.
  const size = Math.min(limit ?? PAGE_SIZE, PAGE_SIZE)
  for (let page = 1; ; page++) {
    const body = asObject(await transport.request(path, { ...query, page, limit: size }))
    const meta = asObject(body.meta)
    const total = meta.totalPages
    if (
      !Array.isArray(body.data) ||
      meta.page !== page ||
      typeof total !== 'number' ||
      !Number.isSafeInteger(total)
    )
      throw new LangfuseApiError('invalid Langfuse pagination')
    const rows = getData(body)
    if (!rows.length && page === 1 && (total === 0 || total === 1)) return
    if (total < page || !rows.length) throw new LangfuseApiError('invalid Langfuse pagination')
    yield limit === undefined ? rows : rows.slice(0, limit)
    if (page >= total) return
    if (limit !== undefined) {
      limit -= rows.length
      if (limit <= 0) return
    }
  }
}

export async function fetchPrompts(
  transport: LangfuseTransport,
  name?: string,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []
  for await (const page of numberedPages(transport, '/api/public/v2/prompts', { name }, limit))
    rows.push(...page)
  return rows
}

export async function fetchPrompt(
  transport: LangfuseTransport,
  name: string,
  version?: number | null,
): Promise<Record<string, unknown>> {
  const query: Record<string, string | number | undefined> = {}
  if (version !== undefined && version !== null) query.version = version
  const body = await transport.request(`/api/public/v2/prompts/${encodeURIComponent(name)}`, query)
  return asObject(body)
}

export async function fetchDatasets(
  transport: LangfuseTransport,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []
  for await (const page of numberedPages(transport, '/api/public/v2/datasets', {}, limit))
    rows.push(...page)
  return rows
}

export function datasetItemPages(
  transport: LangfuseTransport,
  datasetName: string,
  limit?: number,
): AsyncGenerator<Record<string, unknown>[]> {
  return numberedPages(transport, '/api/public/dataset-items', { datasetName }, limit)
}

export async function fetchDatasetId(
  transport: LangfuseTransport,
  datasetName: string,
): Promise<string> {
  const dataset = asObject(
    await transport.request(`/api/public/v2/datasets/${encodeURIComponent(datasetName)}`),
  )
  if (typeof dataset.id !== 'string' || !dataset.id)
    throw new LangfuseApiError('invalid Langfuse dataset')
  return dataset.id
}

/** The experiments run on a dataset, or only the one named `runName`. */
export async function fetchDatasetRuns(
  transport: LangfuseTransport,
  datasetName: string,
  {
    runName,
    limit,
    accept,
  }: {
    runName?: string
    limit?: number | undefined
    accept?: (row: Record<string, unknown>) => boolean
  } = {},
): Promise<Record<string, unknown>[]> {
  const datasetId = await fetchDatasetId(transport, datasetName)
  const query: Record<string, string | number | undefined> = {
    fromStartTime: EXPERIMENTS_FROM,
    datasetId,
    fields: EXPERIMENT_FIELDS,
  }
  // The name parameter splits on commas; the filter matches whole names.
  if (runName !== undefined) {
    query.filter = JSON.stringify([
      { type: 'string', column: 'name', operator: '=', value: runName },
    ])
  }
  return collect(transport, '/api/public/experiments', query, limit, accept)
}
