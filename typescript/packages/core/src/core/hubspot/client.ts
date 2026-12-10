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

import type { HubSpotAccessor } from '../../accessor/hubspot.ts'
import type { JsonObject } from '../../types.ts'
import { isRecord } from '../../utils/records.ts'
import { apiRequest, type RetryPolicy } from '../api/client.ts'
import { MAX_BATCH, PAGE_SIZE } from './constants.ts'
import { HubSpotApiError } from './errors.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.core.hubspot.client')

export type Row = JsonObject

export const RETRY: RetryPolicy = {
  statuses: new Set([429, 502, 503, 504]),
  maxRetries: 3,
  maxBackoff: 30,
  delaySource: 'header',
}

// A create that answered 502 may have landed, so a write retries only the
// 429, which HubSpot answers before it applies anything.
export const WRITE_RETRY: RetryPolicy = { ...RETRY, statuses: new Set([429]) }

function errorOf(response: Response, text: string): Error {
  let said = response.statusText
  try {
    const body = JSON.parse(text) as unknown
    if (isRecord(body) && typeof body.message === 'string') said = body.message
  } catch (err) {
    logger.debug?.(`HubSpot error body has no message: ${String(err)}`)
  }
  return new HubSpotApiError(
    `HubSpot API error: ${String(response.status)} ${said}`,
    response.status,
  )
}

/** One call of the account; `path` is below the origin, its parts quoted. */
export async function hubspotCall(
  accessor: HubSpotAccessor,
  method: string,
  path: string,
  options: { params?: Record<string, string>; body?: JsonObject; retry?: RetryPolicy } = {},
): Promise<Row> {
  const headers: Record<string, string> = { Authorization: `Bearer ${accessor.config.token}` }
  if (options.body !== undefined) headers['Content-Type'] = 'application/json'
  return (await apiRequest(method, `${accessor.baseUrl}${path}`, {
    errorOf,
    headers,
    params: options.params,
    json: options.body,
    retry: options.retry ?? RETRY,
    timeout: accessor.config.timeout,
  })) as Row
}

export function segment(value: string): string {
  return encodeURIComponent(value)
}

/** Where the next page of an answer starts, undefined on the last one. */
export function nextCursor(answer: Row): string | undefined {
  return (answer.paging as { next?: { after?: string } } | undefined)?.next?.after
}

/** One page of a type's records, oldest id first. */
export async function listObjects(
  accessor: HubSpotAccessor,
  kind: string,
  limit: number,
  after?: string,
  properties: string[] = [],
): Promise<Row> {
  const params: Record<string, string> = { limit: String(limit) }
  if (after !== undefined) params.after = after
  if (properties.length > 0) params.properties = properties.join(',')
  return hubspotCall(accessor, 'GET', `/crm/v3/objects/${segment(kind)}`, { params })
}

/** One page of a search, with the total it matched. */
export async function searchObjects(
  accessor: HubSpotAccessor,
  kind: string,
  query: JsonObject,
): Promise<Row> {
  return hubspotCall(accessor, 'POST', `/crm/v3/objects/${segment(kind)}/search`, { body: query })
}

/** What a `read`, `create` or `update` batch answers, 100 records a call. */
export interface Batch {
  results: Row[]
  errors: Row[]
}

export async function batchObjects(
  accessor: HubSpotAccessor,
  kind: string,
  verb: string,
  inputs: Row[],
  properties: string[] = [],
): Promise<Batch> {
  const path = `/crm/v3/objects/${segment(kind)}/batch/${verb}`
  const retry = verb === 'read' ? RETRY : WRITE_RETRY
  const found: Batch = { results: [], errors: [] }
  for (let start = 0; start < inputs.length; start += MAX_BATCH) {
    const body: JsonObject = { inputs: inputs.slice(start, start + MAX_BATCH) }
    if (properties.length > 0) body.properties = properties
    const answer = await hubspotCall(accessor, 'POST', path, { body, retry })
    found.results.push(...(answer.results as Row[]))
    found.errors.push(...((answer.errors as Row[] | undefined) ?? []))
  }
  return found
}

/** One page of the records linked to one. */
export async function listAssociations(
  accessor: HubSpotAccessor,
  kind: string,
  record: string,
  toKind: string,
  limit: number = PAGE_SIZE,
  after?: string,
): Promise<Row> {
  const params: Record<string, string> = { limit: String(limit) }
  if (after !== undefined) params.after = after
  const path = `/crm/v4/objects/${segment(kind)}/${segment(record)}/associations/${segment(toKind)}`
  return hubspotCall(accessor, 'GET', path, { params })
}

/** Link two records, each a type and an id, with HubSpot's default association. */
export async function associate(
  accessor: HubSpotAccessor,
  source: [string, string],
  to: [string, string],
): Promise<Row> {
  const from = source.map(segment).join('/')
  const path = `/crm/v4/objects/${from}/associations/default/${to.map(segment).join('/')}`
  return hubspotCall(accessor, 'PUT', path, { body: {}, retry: WRITE_RETRY })
}

/** Every user who can own a record. */
export async function listOwners(accessor: HubSpotAccessor): Promise<Row[]> {
  const found: Row[] = []
  const params: Record<string, string> = { limit: String(PAGE_SIZE) }
  for (;;) {
    const answer = await hubspotCall(accessor, 'GET', '/crm/v3/owners', { params })
    found.push(...(answer.results as Row[]))
    const after = nextCursor(answer)
    if (after === undefined) return found
    params.after = after
  }
}
