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
import { apiRequest } from '../api/client.ts'
import { cursorPages } from '../api/paginate.ts'
import { DEFAULT_HOST, PAGE_SIZE } from './constants.ts'
import { LangfuseApiError } from './errors.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { errorBody } from '../api/errors.ts'
import { rfc3339Of } from '../../utils/dates.ts'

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

type Query = Record<string, string | number | undefined>

function langfuseError(response: Response, text: string): LangfuseApiError {
  const { message } = errorBody(text)
  return new LangfuseApiError(
    typeof message === 'string' ? message : `Langfuse API error: HTTP ${String(response.status)}`,
    response.status,
  )
}

/** The project's public API, signed in with its key pair. */
export class HttpLangfuseTransport {
  private readonly host: string
  private readonly auth: string

  constructor(private readonly config: LangfuseConfig) {
    this.host = rstripSlash(config.host ?? DEFAULT_HOST)
    this.auth = btoa(`${config.publicKey}:${config.secretKey}`)
  }

  async request(path: string, query: Query = {}): Promise<unknown> {
    const params = Object.fromEntries(
      Object.entries(query).flatMap(([name, value]) =>
        value === undefined ? [] : [[name, value] as const],
      ),
    )
    const text = (await apiRequest('GET', this.host + path, {
      params,
      timeout: this.config.timeout,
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
const OBSERVATIONS = '/api/public/v2/observations'
const TRACE_FIELDS = 'core,basic'
const OBSERVATION_FIELDS = 'core,basic,time,io,metadata,model,usage,prompt,metrics,trace_context'
const SCORE_FIELDS = 'details,subject'
const EXPERIMENT_FIELDS = 'core,metadata,scores'
// The experiments endpoint requires a lower bound; the epoch asks for all.
const EXPERIMENTS_FROM = '1970-01-01T00:00:00.000Z'

async function collect(
  transport: HttpLangfuseTransport,
  path: string,
  query: Query,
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
  transport: HttpLangfuseTransport,
  opts: FetchTracesOptions = {},
): Promise<Record<string, unknown>[]> {
  // The API takes a full RFC 3339 time and nothing shorter.
  const from = rfc3339Of(opts.fromTimestamp) ?? opts.fromTimestamp
  const query: Query = {
    fields: TRACE_FIELDS,
    isRootObservation: 'true',
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(from ? { fromStartTime: from } : {}),
  }
  const limit = opts.limit ?? PAGE_SIZE
  if (opts.maxNames === undefined || opts.maxNames >= limit)
    return collect(transport, OBSERVATIONS, query, limit)
  const seen = new Set<string>()
  function first(root: Record<string, unknown>): boolean {
    const name = root[opts.nameField ?? 'traceId']
    if (typeof name !== 'string' || !name || name.startsWith('.') || seen.has(name)) return false
    seen.add(name)
    return true
  }
  return collect(transport, OBSERVATIONS, query, opts.maxNames, first, limit)
}

function startTime(observation: Record<string, unknown>): string {
  return typeof observation.startTime === 'string' ? observation.startTime : ''
}

/** One trace: its root observation with the rest and its scores added. */
export async function fetchTrace(
  transport: HttpLangfuseTransport,
  traceId: string,
): Promise<Record<string, unknown>> {
  const observations = await collect(transport, OBSERVATIONS, {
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
    throw new LangfuseApiError(`trace ${traceId} not found`, 404)
  }
  const scores = await collect(transport, '/api/public/v3/scores', {
    traceId,
    fields: SCORE_FIELDS,
  })
  return { ...root, observations: observations.filter((o) => o !== root), scores }
}

/** The distinct sessions of the newest traces, newest first. */
export async function fetchSessions(
  transport: HttpLangfuseTransport,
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
  transport: HttpLangfuseTransport,
  path: string,
  query: Query,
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
  transport: HttpLangfuseTransport,
  name?: string,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []
  for await (const page of numberedPages(transport, '/api/public/v2/prompts', { name }, limit))
    rows.push(...page)
  return rows
}

export async function fetchPrompt(
  transport: HttpLangfuseTransport,
  name: string,
  version?: number | null,
): Promise<Record<string, unknown>> {
  const query: Query = {}
  if (version !== undefined && version !== null) query.version = version
  const body = await transport.request(`/api/public/v2/prompts/${encodeURIComponent(name)}`, query)
  return asObject(body)
}

export async function fetchDatasets(
  transport: HttpLangfuseTransport,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = []
  for await (const page of numberedPages(transport, '/api/public/v2/datasets', {}, limit))
    rows.push(...page)
  return rows
}

export function datasetItemPages(
  transport: HttpLangfuseTransport,
  datasetName: string,
  limit?: number,
): AsyncGenerator<Record<string, unknown>[]> {
  return numberedPages(transport, '/api/public/dataset-items', { datasetName }, limit)
}

export async function fetchDatasetId(
  transport: HttpLangfuseTransport,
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
  transport: HttpLangfuseTransport,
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
  const query: Query = {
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
