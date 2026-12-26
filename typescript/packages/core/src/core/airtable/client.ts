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

import type { AirtableAccessor } from '../../accessor/airtable.ts'
import type { JsonObject } from '../../types.ts'
import { apiRequest, type RetryPolicy, type ErrorOf } from '../api/client.ts'
import { cursorItems, cursorPages, offsetCursor, type PageShape } from '../api/paginate.ts'
import { MAX_BATCH, META_KEY, PAGE_SIZE, WEBHOOK_PAGE_SIZE } from './constants.ts'
import { AirtableApiError, errorParts } from './errors.ts'
import { asRow, asRows } from './normalize.ts'
import { lossyText } from '../../shell/bytes.ts'

export const BASES: PageShape = { itemsKey: 'bases', nextCursor: offsetCursor }
export const RECORDS: PageShape = { itemsKey: 'records', nextCursor: offsetCursor }
export const COMMENTS: PageShape = { itemsKey: 'comments', nextCursor: offsetCursor }

function errorOf(call: string): ErrorOf {
  return (response: Response, text: string): Error => {
    const [kind, message] = errorParts(text)
    const detail = [kind, message].filter((part): part is string => part !== null && part !== '')
    const suffix = detail.length > 0 ? `: ${detail.join(': ')}` : ''
    return new AirtableApiError(
      `Airtable API error (${call}): HTTP ${String(response.status)}${suffix}`,
      response.status,
      kind,
    )
  }
}

// A 429 means either "slow down" (RATE_LIMIT_REACHED) or "this workspace
// spent its monthly calls"; waiting only helps the first.
function retryable(_status: number, text: string): boolean {
  return errorParts(text)[0] !== 'PUBLIC_API_BILLING_LIMIT_EXCEEDED'
}

// After a 429 Airtable refuses every request to the base for 30 seconds, so
// a retry sooner than that is spent inside the penalty; 502 and 503 are
// documented as safe to retry with backoff.
export const RETRY: RetryPolicy = {
  statuses: new Set([429, 502, 503]),
  maxRetries: 2,
  maxBackoff: 30,
  delaySource: 'header',
  retryable,
  minDelays: { 429: 30 },
}

// A write retries only the 429, which Airtable answers before it applies
// anything. A 502 or 503 may come back after the records landed, and a
// retried create would make them twice.
export const WRITE_RETRY: RetryPolicy = { ...RETRY, statuses: new Set([429]) }

type Params = Record<string, string | number | readonly string[]>

interface RequestOptions {
  params?: Params | undefined
  query?: string
  json?: unknown
  retry?: RetryPolicy
}

async function request(
  accessor: AirtableAccessor,
  method: string,
  path: string,
  paceKey: string,
  options: RequestOptions = {},
): Promise<unknown> {
  const send = async (read: 'json' | 'text'): Promise<unknown> => {
    await accessor.limiter.acquire(paceKey)
    const url = `${accessor.baseUrl}${path}`
    const query = options.query ?? ''
    const headers: Record<string, string> = { Authorization: `Bearer ${accessor.config.token}` }
    if (options.json !== undefined) headers['Content-Type'] = 'application/json'
    return apiRequest(method, query === '' ? url : `${url}?${query}`, {
      errorOf: errorOf(`${method} ${path}`),
      headers,
      params: options.params,
      json: options.json,
      retry: options.retry ?? RETRY,
      read,
      fetchFn: accessor.fetchFn,
      timeout: accessor.config.timeout,
    })
  }
  if (method !== 'GET') return accessor.answers.change(() => send('json'))
  return accessor.answers.ask([path, options.params, options.query], send)
}

function get(
  accessor: AirtableAccessor,
  path: string,
  params: Params | undefined,
  paceKey: string,
): Promise<unknown> {
  return request(accessor, 'GET', path, paceKey, { params })
}

const segment = (value: string): string => encodeURIComponent(lossyText(value))

function tablePath(baseId: string, table: string): string {
  return `/${segment(baseId)}/${segment(table)}`
}

function recordPath(baseId: string, table: string, recordId: string): string {
  return `${tablePath(baseId, table)}/${segment(recordId)}`
}

function batches<T>(items: readonly T[]): T[][] {
  const out: T[][] = []
  for (let start = 0; start < items.length; start += MAX_BATCH) {
    out.push(items.slice(start, start + MAX_BATCH))
  }
  return out
}

async function page(
  accessor: AirtableAccessor,
  paceKey: string,
  path: string,
  params: Params,
  cursor: string | null,
): Promise<JsonObject> {
  return asRow(
    await get(accessor, path, cursor !== null ? { ...params, offset: cursor } : params, paceKey),
  )
}

/** Every base the token reaches, narrowed to the configured `baseIds`. */
export async function listBases(accessor: AirtableAccessor): Promise<JsonObject[]> {
  const remaining = accessor.baseIds === null ? null : new Set(accessor.baseIds)
  if (remaining?.size === 0) return []
  const bases: JsonObject[] = []
  for await (const found of cursorPages(
    (cursor) => page(accessor, META_KEY, '/meta/bases', {}, cursor),
    BASES,
  )) {
    for (const base of asRows(found)) {
      if (remaining !== null && (typeof base.id !== 'string' || !remaining.delete(base.id)))
        continue
      bases.push(base)
    }
    if (remaining?.size === 0) break
  }
  return bases
}

/** A base's schema: its tables with their fields and views. */
export async function listTables(
  accessor: AirtableAccessor,
  baseId: string,
): Promise<JsonObject[]> {
  const data = await get(accessor, `/meta/bases/${segment(baseId)}/tables`, undefined, baseId)
  return asRows(asRow(data).tables)
}

/** A base's webhooks, each with `cursorForNextPayload`. Mirrors Python `list_webhooks`. */
export async function listWebhooks(
  accessor: AirtableAccessor,
  baseId: string,
): Promise<JsonObject[]> {
  const data = await get(accessor, `/bases/${segment(baseId)}/webhooks`, undefined, baseId)
  return asRows(asRow(data).webhooks)
}

/**
 * One page of a webhook's payloads from `cursor` (null for the oldest Airtable
 * still keeps): `payloads`, the `cursor` after them, and `mightHaveMore`.
 * Mirrors Python `webhook_payloads`.
 */
export async function webhookPayloads(
  accessor: AirtableAccessor,
  baseId: string,
  webhookId: string,
  cursor: number | null,
): Promise<JsonObject> {
  const params: Record<string, string | number> = { limit: WEBHOOK_PAGE_SIZE }
  if (cursor !== null) params.cursor = cursor
  const path = `/bases/${segment(baseId)}/webhooks/${segment(webhookId)}`
  return asRow(await get(accessor, `${path}/payloads`, params, baseId))
}

interface RecordOptions {
  view?: string
  formula?: string
  maxRecords?: number
  fields?: readonly string[]
  sort?: readonly string[]
}

/** Collect `recordPages` in the same order with the same options. */
export async function collectRecords(
  accessor: AirtableAccessor,
  baseId: string,
  tableId: string,
  options: RecordOptions = {},
): Promise<JsonObject[]> {
  const records: JsonObject[] = []
  for await (const batch of recordPages(accessor, baseId, tableId, options)) {
    for (const record of batch) records.push(record)
  }
  return records
}

/**
 * Yield one page at a time in table or view order. `maxRecords` limits
 * records on the wire and across all pages. Mirrors Python's `record_pages`.
 */
export async function* recordPages(
  accessor: AirtableAccessor,
  baseId: string,
  tableId: string,
  options: RecordOptions = {},
): AsyncGenerator<JsonObject[], void> {
  const params: Params = { pageSize: PAGE_SIZE }
  if (options.view !== undefined) params.view = options.view
  if (options.formula !== undefined) params.filterByFormula = options.formula
  if (options.maxRecords !== undefined) params.maxRecords = options.maxRecords
  if (options.fields?.length) params['fields[]'] = options.fields
  for (const [index, key] of (options.sort ?? []).entries()) {
    const slot = `sort[${String(index)}]`
    params[`${slot}[field]`] = key.replace(/:(?:asc|desc)$/u, '')
    params[`${slot}[direction]`] = key.endsWith(':desc') ? 'desc' : 'asc'
  }
  const path = tablePath(baseId, tableId)
  for await (const found of cursorPages(
    (cursor) => page(accessor, baseId, path, params, cursor),
    RECORDS,
    options.maxRecords,
  )) {
    yield asRows(found)
  }
}

/** One record by id; the table is named by id or by name. */
export async function getRecord(
  accessor: AirtableAccessor,
  baseId: string,
  tableId: string,
  recordId: string,
): Promise<JsonObject> {
  return asRow(await get(accessor, recordPath(baseId, tableId, recordId), undefined, baseId))
}

async function* write(
  accessor: AirtableAccessor,
  method: string,
  baseId: string,
  tableId: string,
  rows: readonly JsonObject[],
  typecast: boolean | undefined,
): AsyncGenerator<JsonObject[]> {
  const path = tablePath(baseId, tableId)
  for (const batch of batches(rows)) {
    const body: JsonObject = { records: batch }
    if (typecast === true) body.typecast = true
    const data = await request(accessor, method, path, baseId, { json: body, retry: WRITE_RETRY })
    yield asRows(asRow(data).records)
  }
}

/**
 * Create records ten to a request, yielding each request's records. Each
 * entry is a new record's cell map, keyed by field name; `typecast` lets
 * Airtable convert string values to the field types. A request that fails
 * throws after every earlier one landed, so the caller holds exactly what
 * was written.
 */
export function createRecords(
  accessor: AirtableAccessor,
  baseId: string,
  tableId: string,
  cells: readonly JsonObject[],
  options: { typecast?: boolean } = {},
): AsyncGenerator<JsonObject[]> {
  const rows = cells.map((fields) => ({ fields }))
  return write(accessor, 'POST', baseId, tableId, rows, options.typecast)
}

/**
 * Patch records ten to a request, yielding each request's records. A
 * PATCH, never a PUT: a cell the update leaves out keeps its value. Each
 * entry is a record id and the cells to change, keyed by field name.
 */
export function updateRecords(
  accessor: AirtableAccessor,
  baseId: string,
  tableId: string,
  updates: readonly (readonly [string, JsonObject])[],
  options: { typecast?: boolean } = {},
): AsyncGenerator<JsonObject[]> {
  const rows = updates.map(([id, fields]) => ({ id, fields }))
  return write(accessor, 'PATCH', baseId, tableId, rows, options.typecast)
}

/**
 * Delete records ten to a request, yielding each request's answer. The ids
 * ride the query string as `records[]`, which is the only place the
 * endpoint reads them from.
 */
export async function* deleteRecords(
  accessor: AirtableAccessor,
  baseId: string,
  tableId: string,
  recordIds: readonly string[],
): AsyncGenerator<JsonObject[]> {
  const path = tablePath(baseId, tableId)
  for (const batch of batches(recordIds)) {
    const query = new URLSearchParams(batch.map((id) => ['records[]', id])).toString()
    const data = await request(accessor, 'DELETE', path, baseId, { query, retry: WRITE_RETRY })
    yield asRows(asRow(data).records)
  }
}

/** A record's comments in the API's order, newest first. */
export async function listComments(
  accessor: AirtableAccessor,
  baseId: string,
  tableId: string,
  recordId: string,
): Promise<JsonObject[]> {
  const path = `${recordPath(baseId, tableId, recordId)}/comments`
  const found = await cursorItems(
    (cursor) => page(accessor, baseId, path, { pageSize: PAGE_SIZE }, cursor),
    undefined,
    COMMENTS,
  )
  return asRows(found)
}

/** Comment on a record as the token's user. */
export async function createComment(
  accessor: AirtableAccessor,
  baseId: string,
  tableId: string,
  recordId: string,
  text: string,
  parent?: string,
): Promise<JsonObject> {
  return asRow(
    await request(accessor, 'POST', `${recordPath(baseId, tableId, recordId)}/comments`, baseId, {
      json: parent === undefined ? { text } : { text, parentCommentId: parent },
      retry: WRITE_RETRY,
    }),
  )
}
