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

import type { JaegerAccessor, ServiceListing } from '../../../accessor/jaeger.ts'
import { soleCommandStarted } from '../../../cache/index/scope.ts'
import { enoent } from '../../../errors/fs.ts'
import { DirListing, FileStat, FileType } from '../../../types.ts'
import { makeReaddir } from '../../hierarchy/fs/readdir.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import { jsonBytes } from '../../render/json.ts'
import { fetchOperations, fetchServices, fetchTraces } from '../client.ts'
import { OPERATIONS_FILE, TOP_LEVEL_DIRS, detectScope } from '../scope.ts'

const MAX_OPERATION_FILES = 8
const MAX_OPERATION_BYTES = 8 * 1024

/**
 * Share a service list and the small files sized while walking it, only for
 * the latest command and for at most the listing trust window. Direct
 * calls and fresh mounts always ask Jaeger.
 */
function services(accessor: JaegerAccessor): Promise<ServiceListing> {
  const fetch = async (): Promise<ServiceListing> => ({
    names: await fetchServices(accessor.transport),
    operations: new Map(),
  })
  const started = soleCommandStarted()
  if (started === null) return fetch()
  if (accessor.servicesStarted !== started) {
    accessor.services.clear()
    accessor.servicesStarted = started
  }
  return accessor.services.get(started, fetch)
}

/**
 * Return the listing that proves this service exists, else throw ENOENT.
 *
 * The operations endpoint answers 200 with an empty list for a service that
 * was never seen, so an unknown service would otherwise look like an empty
 * directory instead of a missing one.
 */
export async function assertService(
  accessor: JaegerAccessor,
  service: string,
  virtual: string,
): Promise<ServiceListing> {
  const listing = await services(accessor)
  if (!listing.names.includes(service)) throw enoent(virtual)
  return listing
}

export async function serviceGuard(
  accessor: JaegerAccessor,
  match: ScopeMatch,
  virtual: string,
): Promise<void> {
  await assertService(accessor, match.slots.service ?? '', virtual)
}

function serviceExtra(match: ScopeMatch): Record<string, string> {
  return { service: match.slots.service ?? '' }
}

function traceExtra(match: ScopeMatch): Record<string, string> {
  return { trace_id: match.slots.trace_id ?? '' }
}

// What each kind's stat carries in `extra`, listed or not.
export const EXTRAS = {
  service: serviceExtra,
  trace: traceExtra,
}

async function listServices(accessor: JaegerAccessor, _match: ScopeMatch): Promise<FileStat[]> {
  const listing = await services(accessor)
  return listing.names.map((service) => new FileStat({ name: service, type: FileType.DIRECTORY }))
}

async function listService(
  accessor: JaegerAccessor,
  match: ScopeMatch,
): Promise<FileStat[] | null> {
  const service = match.slots.service ?? ''
  const listing = await services(accessor)
  if (!listing.names.includes(service)) return null
  // Sizing operations.json already fetched its contents. Keep small
  // bodies with the listing that proved this service exists.
  let body = listing.operations.get(service)
  if (body === undefined) {
    body = jsonBytes(await fetchOperations(accessor.transport, service))
    if (body.byteLength <= MAX_OPERATION_BYTES && listing.operations.size < MAX_OPERATION_FILES) {
      listing.operations.set(service, body)
    }
  }
  return [
    new FileStat({
      name: OPERATIONS_FILE,
      type: FileType.FILE,
      size: body.byteLength,
    }),
    new FileStat({ name: 'traces', type: FileType.DIRECTORY }),
  ]
}

async function listTraces(accessor: JaegerAccessor, match: ScopeMatch): Promise<DirListing> {
  const service = match.slots.service ?? ''
  const configured = accessor.config.defaultTraceLimit ?? 100
  const depth =
    match.limit !== undefined && match.limit > 0 ? Math.min(configured, match.limit) : configured
  const opts: { limit: number; fromTimestamp?: string; toTimestamp?: string } = {
    limit: depth,
  }
  const from = accessor.config.defaultFromTimestamp
  if (from !== undefined && from !== '') opts.fromTimestamp = from
  const to = accessor.config.defaultToTimestamp
  if (to !== undefined && to !== '') opts.toTimestamp = to
  const traces = await fetchTraces(accessor.transport, service, opts)
  const reduced = depth < configured
  const rows: FileStat[] = []
  for (const [traceId, trace] of traces) {
    // The search endpoint returns complete trace documents, so the rendered
    // size is free here. Span order may differ from the by-id fetch, but
    // reordering the same spans leaves the byte length equal.
    rows.push(
      new FileStat({
        name: `${traceId}.json`,
        type: FileType.FILE,
        size: jsonBytes(trace).byteLength,
      }),
    )
    if (reduced && rows.length === depth) break
  }
  // Even a short or empty shallow search can miss traces a deeper one finds.
  return new DirListing({ entries: rows, partial: reduced, window: true })
}

export const readdir = makeReaddir<JaegerAccessor>(detectScope, {
  listers: {
    services: listServices,
    service: listService,
    traces: listTraces,
  },
  staticRoot: TOP_LEVEL_DIRS,
  guards: { traces: serviceGuard },
  extras: EXTRAS,
})
