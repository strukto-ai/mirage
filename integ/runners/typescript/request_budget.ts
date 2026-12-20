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

import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'
import { isDeepStrictEqual } from 'node:util'
import type { RequestReport } from '../../../world/typescript/src/engine/request.ts'
import {
  worldUrl,
  type ExecResult,
  type RequestExpectation,
  type RequestProbe,
} from './execution.ts'

function reported(row: RequestReport): RequestExpectation {
  const { method, path, query, body } = row
  const request: RequestExpectation = {
    method,
    path,
    query: Object.fromEntries(new URLSearchParams(query)),
  }
  if (body && typeof body === 'object' && !Array.isArray(body) && typeof body.query === 'string') {
    request.operation = /^\s*(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? null
    request.variables = body.variables
  }
  return request
}

async function stopRecording(url: string): Promise<RequestExpectation[]> {
  const stop = await fetch(url, { method: 'DELETE' })
  if (!stop.ok) throw new Error(`request recording did not stop: ${String(stop.status)}`)
  const report = (await stop.json()) as { requests: RequestReport[] }
  return report.requests.map(reported)
}

async function simulator(
  base: string,
  run: () => Promise<ExecResult>,
): Promise<[ExecResult, RequestExpectation[]]> {
  const url = worldUrl(base, 'requests')
  const start = await fetch(url, { method: 'POST' })
  if (!start.ok) throw new Error(`request recording refused: ${String(start.status)}`)
  await start.arrayBuffer()
  let result: ExecResult
  let rows: RequestExpectation[]
  try {
    result = await run()
  } finally {
    rows = await stopRecording(url)
  }
  return [result, rows]
}

// A diagnostics channel is process-wide. Only count fetches in this case's
// async context, even when another target is running on the same worker.
const active = new AsyncLocalStorage<RequestExpectation[]>()

async function mountedClients(
  run: () => Promise<ExecResult>,
): Promise<[ExecResult, RequestExpectation[]]> {
  const rows: RequestExpectation[] = []
  const requests = channel('undici:request:create')
  const observe = (message: unknown): void => {
    if (active.getStore() !== rows) return
    const { request } = message as { request: { method: string; path: string } }
    const url = new URL(request.path, 'http://localhost')
    rows.push({
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
    })
  }
  requests.subscribe(observe)
  try {
    return [await active.run(rows, run), rows]
  } finally {
    requests.unsubscribe(observe)
  }
}

function route(row: RequestExpectation): string {
  return `${row.method} ${row.path}`
}

function byRoute(a: RequestExpectation, b: RequestExpectation): number {
  return route(a) < route(b) ? -1 : route(a) > route(b) ? 1 : 0
}

// Compare counts by endpoint and retain pagination order within each.
// Report keys, never headers, response bodies, or variable values.
export function requestNotes(
  expected: RequestExpectation[],
  actual: RequestExpectation[],
): string[] {
  const wanted = [...expected].sort(byRoute)
  const seen = [...actual].sort(byRoute)
  if (!isDeepStrictEqual(wanted.map(route), seen.map(route))) {
    return [`requests: expected ${wanted.map(route).join(', ')}, got ${seen.map(route).join(', ')}`]
  }
  const notes: string[] = []
  for (const [index, want] of wanted.entries()) {
    const got = seen[index]!
    for (const key of Object.keys(want) as (keyof RequestExpectation)[]) {
      if (!isDeepStrictEqual(want[key], got[key]))
        notes.push(`requests: ${route(want)} #${String(index + 1)} ${key} differs`)
    }
  }
  return notes
}

export const requestBudget: RequestProbe = async (base, expected, run) => {
  const [result, rows] = base === undefined ? await mountedClients(run) : await simulator(base, run)
  return [result, requestNotes(expected, rows)]
}
