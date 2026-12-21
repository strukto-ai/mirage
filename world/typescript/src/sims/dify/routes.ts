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
import type { Ctx, JsonValue, Route, Reply } from '../../engine/index.ts'
import { LEGACY_DATASET_IDS } from './config.ts'
import { documentDetail, documentSummary, recordJson } from './views.ts'
import type { DocumentRow, HitRow } from './views.ts'

const DOCS = '/datasets/:datasetId/documents'
const DOC = '/datasets/:datasetId/documents/:docId'
const SEGMENTS = '/datasets/:datasetId/documents/:docId/segments'
const RETRIEVE = '/datasets/:datasetId/retrieve'

const DOCUMENT =
  'SELECT tenant, id, datasetId, name, slug, metadataName, size, createdAt, enabled, archived, ' +
  'indexingStatus, seq FROM DifyDocument'

const SEARCH_METHODS = new Set([
  'semantic_search',
  'full_text_search',
  'hybrid_search',
  'keyword_search',
])

interface SegmentRow {
  content: string
  status: string
  enabled: number
}

interface RetrievalRuleRow {
  id: string
  keywords: string
  searchMethod: string | null
}

interface MetadataCondition {
  name: string
  values: Set<string>
}

interface MetadataFilter {
  operator: 'and' | 'or'
  conditions: MetadataCondition[]
}

interface RetrievalOptions {
  searchMethod?: string
  topK?: number
  scoreThresholdEnabled: boolean
  scoreThreshold: number
  metadataFilter?: MetadataFilter
}

function isRecord(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function notFound(): Reply {
  return { status: 404, body: { message: 'document not found' } }
}

function invalidParam(message: string): Reply {
  return { status: 400, body: { code: 'invalid_param', message, status: 400 } }
}

function datasetIdOf(ctx: Ctx): string {
  return ctx.params.datasetId ?? ''
}

function datasetScopeClause(datasetId: string): string {
  return LEGACY_DATASET_IDS.has(datasetId)
    ? '(datasetId = ? OR datasetId IS NULL)'
    : 'datasetId = ?'
}

// One page of a list as Dify answers it: `page` from 1 and `limit` rows, 20
// unless asked, at most 100.
function paged<T extends JsonValue>(ctx: Ctx, rows: T[]): Reply {
  const asked = (name: string, fallback: number): number => {
    const n = Number.parseInt(ctx.query.get(name) ?? '', 10)
    return Number.isNaN(n) || n < 1 ? fallback : n
  }
  const page = asked('page', 1)
  const limit = Math.min(asked('limit', 20), 100)
  const start = (page - 1) * limit
  return {
    status: 200,
    body: {
      data: rows.slice(start, start + limit),
      has_more: start + limit < rows.length,
      limit,
      total: rows.length,
      page,
    },
  }
}

async function docsOf(ctx: Ctx, datasetId: string): Promise<DocumentRow[]> {
  return all<DocumentRow>(
    ctx.sql,
    `${DOCUMENT} WHERE tenant = ? AND ${datasetScopeClause(datasetId)} ORDER BY seq`,
    ctx.tenant,
    datasetId,
  )
}

async function docById(ctx: Ctx, datasetId: string, id: string): Promise<DocumentRow | null> {
  return one<DocumentRow>(
    ctx.sql,
    `${DOCUMENT} WHERE tenant = ? AND id = ? AND ${datasetScopeClause(datasetId)}`,
    ctx.tenant,
    id,
    datasetId,
  )
}

function isLiveDocument(doc: DocumentRow): boolean {
  return doc.enabled === 1 && doc.archived === 0 && doc.indexingStatus === 'completed'
}

function parseEnabledFilter(raw: string | null): number | null | 'invalid' {
  if (raw === null || raw === '') return null
  const lower = raw.toLowerCase()
  if (lower === 'true') return 1
  if (lower === 'false') return 0
  return 'invalid'
}

function parseMetadataFilter(raw: JsonValue): MetadataFilter | Reply {
  if (!isRecord(raw)) return invalidParam('metadata_filtering_conditions must be an object')
  const rawOp = raw.logical_operator
  let operator: 'and' | 'or' = 'and'
  if (rawOp !== undefined && rawOp !== null) {
    if (rawOp !== 'and' && rawOp !== 'or') {
      return invalidParam('logical_operator must be and or or')
    }
    operator = rawOp
  }
  const rawConditions = raw.conditions
  if (rawConditions === undefined || rawConditions === null) {
    return { operator, conditions: [] }
  }
  if (!Array.isArray(rawConditions)) {
    return invalidParam('metadata_filtering_conditions.conditions must be an array')
  }
  const conditions: MetadataCondition[] = []
  for (const item of rawConditions) {
    if (!isRecord(item)) return invalidParam('metadata condition must be an object')
    if (typeof item.name !== 'string' || item.name === '') {
      return invalidParam('metadata condition name must be a non-empty string')
    }
    if (item.comparison_operator !== 'in') {
      return invalidParam('unsupported comparison_operator')
    }
    if (!Array.isArray(item.value)) {
      return invalidParam('metadata condition value must be an array')
    }
    const values = new Set<string>()
    for (const v of item.value) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        values.add(String(v))
      } else {
        return invalidParam('metadata condition value items must be scalars')
      }
    }
    conditions.push({ name: item.name, values })
  }
  return { operator, conditions }
}

function parseRetrievalOptions(raw: JsonValue | undefined): RetrievalOptions | Reply {
  const options: RetrievalOptions = { scoreThresholdEnabled: false, scoreThreshold: 0 }
  if (raw === undefined || raw === null) return options
  if (!isRecord(raw)) return invalidParam('retrieval_model must be an object')

  if (raw.search_method !== undefined && raw.search_method !== null) {
    if (typeof raw.search_method !== 'string' || !SEARCH_METHODS.has(raw.search_method)) {
      return invalidParam('Invalid search_method')
    }
    options.searchMethod = raw.search_method
  }
  if (raw.top_k !== undefined && raw.top_k !== null) {
    if (typeof raw.top_k !== 'number' || !Number.isInteger(raw.top_k) || raw.top_k < 1) {
      return invalidParam('top_k must be a positive integer')
    }
    options.topK = Math.min(raw.top_k, 100)
  }
  if (raw.score_threshold_enabled !== undefined && raw.score_threshold_enabled !== null) {
    if (typeof raw.score_threshold_enabled !== 'boolean') {
      return invalidParam('score_threshold_enabled must be a boolean')
    }
    options.scoreThresholdEnabled = raw.score_threshold_enabled
  }
  if (
    options.scoreThresholdEnabled &&
    raw.score_threshold !== undefined &&
    raw.score_threshold !== null
  ) {
    if (typeof raw.score_threshold !== 'number' || !Number.isFinite(raw.score_threshold)) {
      return invalidParam('score_threshold must be a finite number')
    }
    options.scoreThreshold = raw.score_threshold
  }
  if (
    raw.metadata_filtering_conditions !== undefined &&
    raw.metadata_filtering_conditions !== null
  ) {
    const parsed = parseMetadataFilter(raw.metadata_filtering_conditions)
    if ('status' in parsed) return parsed
    options.metadataFilter = parsed
  }
  return options
}

// A condition targeting an unknown metadata field does not match (never 400),
// and a document with a null slug never matches a slug condition. Check the
// configured metadataName before falling back to the built-in document_name
// field so a dataset with metadataName === 'document_name' matches its slug.
function matchesMetadataCondition(doc: DocumentRow, cond: MetadataCondition): boolean {
  if (cond.name === doc.metadataName && doc.slug !== null && cond.values.has(doc.slug)) {
    return true
  }
  if (cond.name === 'document_name') return cond.values.has(doc.name)
  return false
}

function matchesMetadataFilter(doc: DocumentRow, filter: MetadataFilter | undefined): boolean {
  if (filter === undefined || filter.conditions.length === 0) return true
  return filter.operator === 'and'
    ? filter.conditions.every((cond) => matchesMetadataCondition(doc, cond))
    : filter.conditions.some((cond) => matchesMetadataCondition(doc, cond))
}

async function listDocuments(ctx: Ctx): Promise<Reply> {
  return paged(ctx, (await docsOf(ctx, datasetIdOf(ctx))).map(documentSummary))
}

async function getDocument(ctx: Ctx): Promise<Reply> {
  const doc = await docById(ctx, datasetIdOf(ctx), ctx.params.docId ?? '')
  return doc === null ? notFound() : { status: 200, body: documentDetail(doc) }
}

async function listSegments(ctx: Ctx): Promise<Reply> {
  const doc = await docById(ctx, datasetIdOf(ctx), ctx.params.docId ?? '')
  if (doc === null) return notFound()
  const enabledFilter = parseEnabledFilter(ctx.query.get('enabled'))
  if (enabledFilter === 'invalid') return invalidParam('Invalid enabled filter')
  const statusFilter = ctx.query.get('status') ?? ''
  const rows = all<SegmentRow>(
    ctx.sql,
    'SELECT content, status, enabled FROM DifySegment WHERE tenant = ? AND documentId = ? ORDER BY seq',
    ctx.tenant,
    doc.id,
  ).filter(
    (r) =>
      (statusFilter === '' || r.status === statusFilter) &&
      (enabledFilter === null || r.enabled === enabledFilter),
  )
  return paged(
    ctx,
    rows.map((r) => ({ content: r.content, status: r.status, enabled: r.enabled === 1 })),
  )
}

// The lowest-seq rule in this dataset whose keywords the query contains (and
// whose optional searchMethod pin matches), which is what an ordered if/elif
// chain over substrings decided before these became rows. A query matching
// nothing answers an empty record list, not a 404.
async function retrieve(ctx: Ctx): Promise<Reply> {
  const datasetId = datasetIdOf(ctx)
  const rawBody = ctx.json()
  const body = isRecord(rawBody) ? rawBody : {}
  const parsed = parseRetrievalOptions(body.retrieval_model)
  if ('status' in parsed) return parsed
  const query = (typeof body.query === 'string' ? body.query : '').toLowerCase()
  const rules = all<RetrievalRuleRow>(
    ctx.sql,
    `SELECT id, keywords, searchMethod FROM DifyRetrievalRule WHERE tenant = ? AND ${datasetScopeClause(datasetId)} ORDER BY seq`,
    ctx.tenant,
    datasetId,
  )
  const rule = rules.find(
    (r) =>
      (r.searchMethod === null || r.searchMethod === parsed.searchMethod) &&
      r.keywords.split(' ').some((k) => k !== '' && query.includes(k)),
  )
  if (rule === undefined) return { status: 200, body: { records: [] } }
  const hits = all<HitRow>(
    ctx.sql,
    'SELECT pk, tenant, ruleId, documentId, content, score, seq FROM DifyRetrievalHit ' +
      'WHERE tenant = ? AND ruleId = ? ORDER BY seq',
    ctx.tenant,
    rule.id,
  )
  const matched: Array<{ hit: HitRow; doc: DocumentRow }> = []
  for (const hit of hits) {
    if (parsed.scoreThresholdEnabled && hit.score < parsed.scoreThreshold) continue
    const doc = await docById(ctx, datasetId, hit.documentId)
    if (doc === null || !isLiveDocument(doc)) continue
    if (!matchesMetadataFilter(doc, parsed.metadataFilter)) continue
    matched.push({ hit, doc })
  }
  matched.sort((a, b) => b.hit.score - a.hit.score || a.hit.seq - b.hit.seq)
  const limited = parsed.topK === undefined ? matched : matched.slice(0, parsed.topK)
  return {
    status: 200,
    body: { records: limited.map(({ hit, doc }) => recordJson(hit, doc)) },
  }
}

export function difyRoutes(): Route[] {
  return [
    route('GET', DOCS, listDocuments),
    route('GET', SEGMENTS, listSegments),
    route('GET', DOC, getDocument),
    route('POST', RETRIEVE, retrieve),
  ]
}
