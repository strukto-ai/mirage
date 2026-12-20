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

import type { LangfuseAccessor } from '../../../accessor/langfuse.ts'
import { DirListing, FileStat, FileType } from '../../../types.ts'
import { stringOf as pickString } from '../../../utils/records.ts'
import { makeReaddir } from '../../hierarchy/fs/readdir.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import { jsonlBytes } from '../../render/json.ts'
import {
  fetchDatasetId,
  LangfuseApiError,
  fetchDatasetRuns,
  fetchDatasets,
  fetchPrompts,
  fetchSessions,
  fetchTraces,
} from '../client.ts'
import { detectScope, TOP_LEVEL_DIRS } from '../scope.ts'

// Mirrors LangfuseConfig.default_trace_limit in python.
const DEFAULT_TRACE_LIMIT = 100

function sessionExtra(match: ScopeMatch): Record<string, string> {
  return { session_id: match.slots.session_id ?? '' }
}

function promptExtra(match: ScopeMatch): Record<string, string> {
  return { prompt_name: match.slots.prompt_name ?? '' }
}

function datasetExtra(match: ScopeMatch): Record<string, string> {
  return { dataset_name: match.slots.dataset_name ?? '' }
}

// What each kind's stat carries in `extra`, listed or not.
export const EXTRAS = {
  session: sessionExtra,
  prompt: promptExtra,
  dataset: datasetExtra,
}

function dirs(names: readonly string[]): FileStat[] {
  return names.map((name) => new FileStat({ name, type: FileType.DIRECTORY }))
}

// A trace listing is never the directory: it is one page of root
// observations, and a trace whose root never arrived has none. Cached as
// complete it would prove such a trace absent while read fetches it by id.
/**
 * One file per trace, dated by `latestStart`, so `ls -lt` and
 * `find -newermt` read a trace's time from the listing; a trace can hold
 * more than one root observation.
 */
function traceRows(roots: readonly Record<string, unknown>[]): FileStat[] {
  const grouped = new Map<string, Record<string, unknown>[]>()
  for (const root of roots) {
    const traceId = pickString(root, 'traceId')
    grouped.set(traceId, [...(grouped.get(traceId) ?? []), root])
  }
  return [...grouped].map(
    ([id, group]) =>
      new FileStat({ name: `${id}.json`, type: FileType.FILE, modified: latestStart(group) }),
  )
}

/**
 * The start of the latest of a trace's root observations, which dates its
 * file. A listing (newest first, bounded only below) holds a trace's latest
 * root whenever it holds any of its roots, so a listed trace and one
 * fetched by id are dated alike. Starts compare as instants to the
 * millisecond, since a serializer writes some with a fraction and some
 * without; the first of a tie wins.
 */
export function latestStart(roots: readonly Record<string, unknown>[]): string | null {
  let latest: [number, string] | null = null
  for (const root of roots) {
    const start = root.startTime
    const millis = typeof start === 'string' ? millisOf(start) : null
    if (millis !== null && typeof start === 'string' && (latest === null || millis > latest[0]))
      latest = [millis, start]
  }
  return latest === null ? null : latest[1]
}

/** `start` in milliseconds since the epoch, read as UTC when it names no offset; null when it is not an ISO 8601 time. */
function millisOf(start: string): number | null {
  const zoned = /T.*([zZ]|[+-]\d\d(:?\d\d)?)$/.test(start) || !start.includes('T')
  const millis = Date.parse(zoned ? start : `${start}Z`)
  return Number.isNaN(millis) ? null : millis
}

async function listTraces(accessor: LangfuseAccessor, _match: ScopeMatch): Promise<DirListing> {
  // No implicit time window: an unset defaultFromTimestamp lists whatever the
  // project holds, up to defaultTraceLimit. A rolling default would hide
  // traces that read() happily serves, and python applies no window either.
  const traces = await fetchTraces(accessor.transport, {
    limit: accessor.config.defaultTraceLimit ?? DEFAULT_TRACE_LIMIT,
    fromTimestamp: accessor.config.defaultFromTimestamp,
  })
  // The listing carries root observations while a read renders the whole
  // trace with its observations and scores, so a size here would cost one
  // fetchTrace per entry. Traces and prompts stay size-unknown until a read
  // hydrates them.
  return new DirListing({ entries: traceRows(traces), partial: true })
}

async function listSessions(accessor: LangfuseAccessor, _match: ScopeMatch): Promise<DirListing> {
  // The sessions of one page of the newest traces: an older one that drops
  // off it has not been deleted, so the listing evicts nothing.
  const sessions = await fetchSessions(accessor.transport, {
    limit: accessor.config.defaultTraceLimit ?? DEFAULT_TRACE_LIMIT,
    fromTimestamp: accessor.config.defaultFromTimestamp,
  })
  return new DirListing({ entries: dirs(sessions), window: true })
}

async function listSessionTraces(
  accessor: LangfuseAccessor,
  match: ScopeMatch,
): Promise<DirListing> {
  const traces = await fetchTraces(accessor.transport, {
    sessionId: match.slots.session_id ?? '',
    limit: accessor.config.defaultTraceLimit ?? DEFAULT_TRACE_LIMIT,
    fromTimestamp: accessor.config.defaultFromTimestamp,
  })
  return new DirListing({ entries: traceRows(traces), partial: true })
}

async function listPrompts(accessor: LangfuseAccessor, match: ScopeMatch): Promise<DirListing> {
  const prompts = await fetchPrompts(accessor.transport, undefined, match.limit)
  const names = [...new Set(prompts.map((p) => pickString(p, 'name')))]
  return new DirListing({
    entries: dirs(names),
    partial: match.limit !== undefined && prompts.length >= match.limit,
  })
}

async function listPromptVersions(
  accessor: LangfuseAccessor,
  match: ScopeMatch,
): Promise<FileStat[]> {
  const promptName = match.slots.prompt_name ?? ''
  const prompts = await fetchPrompts(accessor.transport, promptName)
  const rows: FileStat[] = []
  for (const p of prompts) {
    if (pickString(p, 'name') !== promptName) continue
    // The list endpoint returns PromptMeta, which carries every version of a
    // prompt in a `versions` array; there is no scalar `version`.
    const versions = Array.isArray(p.versions) ? p.versions.map((entry) => Number(entry)) : []
    for (const version of versions.filter((n) => Number.isFinite(n)).sort((a, b) => a - b)) {
      rows.push(new FileStat({ name: `${String(version)}.json`, type: FileType.FILE }))
    }
  }
  return rows
}

async function listDatasets(accessor: LangfuseAccessor, match: ScopeMatch): Promise<DirListing> {
  const datasets = await fetchDatasets(accessor.transport, match.limit)
  return new DirListing({
    entries: dirs(datasets.map((d) => pickString(d, 'name'))),
    partial: match.limit !== undefined && datasets.length >= match.limit,
  })
}

async function listDataset(
  accessor: LangfuseAccessor,
  match: ScopeMatch,
): Promise<FileStat[] | null> {
  try {
    await fetchDatasetId(accessor.transport, match.slots.dataset_name ?? '')
  } catch (err) {
    if (err instanceof LangfuseApiError && err.status === 404) return null
    throw err
  }
  return [
    new FileStat({ name: 'items.jsonl', type: FileType.FILE }),
    new FileStat({ name: 'runs', type: FileType.DIRECTORY }),
  ]
}

function visibleRun(run: Record<string, unknown>): boolean {
  const name = pickString(run, 'name')
  return name !== '' && !name.startsWith('.')
}

async function listDatasetRuns(accessor: LangfuseAccessor, match: ScopeMatch): Promise<DirListing> {
  const runs = await fetchDatasetRuns(accessor.transport, match.slots.dataset_name ?? '', {
    limit: match.limit,
    accept: visibleRun,
  })
  // The listing already carries the run document read() renders, so each run
  // file's exact size is free here.
  const rows = runs.map(
    (r) =>
      new FileStat({
        name: `${pickString(r, 'name')}.jsonl`,
        type: FileType.FILE,
        size: jsonlBytes([r]).byteLength,
      }),
  )
  return new DirListing({
    entries: rows,
    partial: match.limit !== undefined && rows.length >= match.limit,
    window: true,
  })
}

export const readdir = makeReaddir<LangfuseAccessor>(detectScope, {
  listers: {
    traces: listTraces,
    sessions: listSessions,
    session: listSessionTraces,
    prompts: listPrompts,
    prompt: listPromptVersions,
    datasets: listDatasets,
    dataset: listDataset,
    runs: listDatasetRuns,
  },
  staticRoot: TOP_LEVEL_DIRS,
  extras: EXTRAS,
})
