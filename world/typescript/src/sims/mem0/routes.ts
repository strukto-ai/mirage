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

import { all, one, route } from '../../engine/index.ts'
import type { Ctx, JsonValue, Handler, Route, Reply } from '../../engine/index.ts'
import { DEFAULT_PAGE_SIZE } from './config.ts'
import { asObject, floatOf, intOf, memoryJson, scoredJson } from './wire.ts'
import type { MemoryRow } from './wire.ts'

const MEMORY =
  'SELECT tenant, id, userId, agentId, runId, memory, metadataJson, createdAt, updatedAt, ' +
  'score, seq FROM Mem0Memory'

const MAX_FILTER_DEPTH = 8
const MAX_FILTER_NODES = 64
const POSITIVE_INT_RE = /^\d+$/

interface SqlPredicate {
  clause: string
  params: string[]
}

type ParsedFilter = { kind: 'empty' } | { kind: 'invalid' } | { kind: 'sql'; where: SqlPredicate }

function isRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function invalidFilters(): Reply {
  return { status: 400, body: { detail: 'Invalid filters' } }
}

function invalidPagination(): Reply {
  return { status: 400, body: { detail: 'Invalid pagination parameter' } }
}

function parsePositiveIntParam(raw: string | null, fallback: number): number | null {
  if (raw === null) return fallback
  if (!POSITIVE_INT_RE.test(raw)) return null
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 1) return null
  return parsed
}

function compileFilterNode(
  raw: JsonValue,
  depth: number,
  budget: { nodes: number },
  params: string[],
): string | null {
  budget.nodes += 1
  if (depth > MAX_FILTER_DEPTH || budget.nodes > MAX_FILTER_NODES || !isRecord(raw)) return null
  const entries = Object.entries(raw)
  if (entries.length === 0) return null
  const clauses: string[] = []
  for (const [key, value] of entries) {
    if (key === 'user_id' || key === 'agent_id' || key === 'run_id') {
      if (typeof value !== 'string') return null
      const column = key === 'user_id' ? 'userId' : key === 'agent_id' ? 'agentId' : 'runId'
      params.push(value)
      clauses.push(`${column} = ?`)
    } else if (key === 'AND' || key === 'OR') {
      if (!Array.isArray(value) || value.length === 0) return null
      const subClauses: string[] = []
      for (const item of value) {
        const compiled = compileFilterNode(item, depth + 1, budget, params)
        if (compiled === null) return null
        subClauses.push(compiled)
      }
      clauses.push(`(${subClauses.join(` ${key} `)})`)
    } else {
      return null
    }
  }
  return clauses.length === 1 ? (clauses[0] ?? '') : `(${clauses.join(' AND ')})`
}

function parseFilters(raw: JsonValue | undefined): ParsedFilter {
  if (raw === undefined || raw === null) return { kind: 'empty' }
  if (!isRecord(raw)) return { kind: 'invalid' }
  if (Object.keys(raw).length === 0) return { kind: 'empty' }
  const params: string[] = []
  const clause = compileFilterNode(raw, 0, { nodes: 0 }, params)
  return clause === null ? { kind: 'invalid' } : { kind: 'sql', where: { clause, params } }
}

function scoped(ctx: Ctx, body: Record<string, JsonValue>): MemoryRow[] | Reply {
  const parsed = parseFilters(body.filters)
  if (parsed.kind === 'invalid') return invalidFilters()
  if (parsed.kind === 'empty') return []
  return all<MemoryRow>(
    ctx.sql,
    `${MEMORY} WHERE tenant = ? AND (${parsed.where.clause}) ORDER BY seq`,
    ctx.tenant,
    ...parsed.where.params,
  )
}

function pageUrl(ctx: Ctx, page: number, size: number): string {
  const link = new URL(ctx.url.href)
  link.pathname = `${ctx.runPrefix}/v3/memories/`
  link.searchParams.set('page', String(page))
  link.searchParams.set('page_size', String(size))
  return link.toString()
}

function ping(): Reply {
  return {
    status: 200,
    body: {
      user_email: 'integ@example.com',
      org_id: 'org-integ',
      project_id: 'project-integ',
    },
  }
}

async function listMemories(ctx: Ctx): Promise<Reply> {
  const body = asObject(ctx.json())
  const page = parsePositiveIntParam(ctx.query.get('page'), 1)
  const size = parsePositiveIntParam(ctx.query.get('page_size'), DEFAULT_PAGE_SIZE)
  if (page === null || size === null) return invalidPagination()
  const rows = scoped(ctx, body)
  if (!Array.isArray(rows)) return rows
  const start = (page - 1) * size
  const batch = rows.slice(start, start + size)
  const more = start + size < rows.length
  const next = more ? pageUrl(ctx, page + 1, size) : null
  const previous = page > 1 ? pageUrl(ctx, page - 1, size) : null
  return {
    status: 200,
    body: { count: rows.length, next, previous, results: batch.map(memoryJson) },
  }
}

async function searchMemories(ctx: Ctx): Promise<Reply> {
  const body = asObject(ctx.json())
  const rows = scoped(ctx, body)
  if (!Array.isArray(rows)) return rows
  const query = typeof body.query === 'string' ? body.query.toLowerCase() : ''
  const threshold = floatOf(body.threshold ?? 0, 0)
  const topK = intOf(body.top_k ?? 10, 10)
  if (topK <= 0) return { status: 200, body: { results: [] } }
  const hits = rows.filter((row) => {
    const topic = (JSON.parse(row.metadataJson) as { topic?: string }).topic ?? ''
    const text = `${row.memory} ${topic}`.toLowerCase()
    return text.includes(query) && row.score >= threshold
  })
  hits.sort((a, b) => b.score - a.score)
  return { status: 200, body: { results: hits.slice(0, topK).map(scoredJson) } }
}

async function getMemory(ctx: Ctx): Promise<Reply> {
  const row = one<MemoryRow>(
    ctx.sql,
    `${MEMORY} WHERE tenant = ? AND id = ?`,
    ctx.tenant,
    ctx.params.id ?? '',
  )
  if (row === null) return { status: 404, body: { detail: 'Memory not found' } }
  return { status: 200, body: memoryJson(row) }
}

// The mem0 client sends a TRAILING SLASH on every collection URL (`/v1/ping/`,
// `/v3/memories/`), which the aiohttp sim this replaces absorbed with one
// `request.path.rstrip("/")`. The engine router matches a route exactly, on
// purpose -- a vendor answers the path it documents and the permissive
// spelling made every route match both on every service at once -- so a sim
// that genuinely wants both declares both, which is what this does.
function both(method: string, path: string, handler: Handler): Route[] {
  return [route(method, path, handler), route(method, `${path}/`, handler)]
}

export function mem0Routes(): Route[] {
  return [
    ...both('GET', '/v1/ping', ping),
    ...both('POST', '/v3/memories', listMemories),
    ...both('POST', '/v3/memories/search', searchMemories),
    ...both('GET', '/v1/memories/:id', getMemory),
  ]
}
