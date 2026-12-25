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

import { all, exec, insert, one, route, transaction } from '../../engine/index.ts'
import type { Ctx, JsonValue, Handler, Route, Reply } from '../../engine/index.ts'
import { PORTAL, TOKEN } from './config.ts'
import { createdName, isRecord, KINDS, LINK_TYPES, modifiedName, PRIMARY, urlOf } from './kinds.ts'
import type { LinkType } from './kinds.ts'
import { compare, found, limitsBroken } from './search.ts'
import type { Search, Values } from './search.ts'
import { keptValues, refusalOf } from './values.ts'
import type { Pipeline, Property, Refusal, Rules } from './values.ts'

interface Stored {
  id: string
  properties: string
  createdAt: string
  updatedAt: string
}

interface Input {
  id?: string
  properties?: Record<string, string>
  objectWriteTraceId?: string
}

interface Batch {
  inputs: Input[]
  properties?: string[]
}

type Fields = Record<string, JsonValue>

const MAX_LIST = 100
const MAX_SEARCH = 200
const PIPELINE_KINDS = ['tickets', 'deals']
// What HubSpot fills in on a new record.
const DEFAULTS: Record<string, Record<string, string>> = {
  contacts: { lifecyclestage: 'lead' },
  tickets: { hs_pipeline: '0' },
  tasks: { hs_task_status: 'NOT_STARTED' },
}
const CORRELATION = '00000000-0000-4000-8000-000000000000'
const NO_PAGE: Reply = {
  status: 404,
  body: Buffer.from('<html><body><h2>HTTP ERROR 404</h2><p>Resource not found</p></body></html>'),
  headers: { 'Content-Type': 'text/html;charset=iso-8859-1' },
}

function refused(status: number, message: string, more: Fields = {}): Reply {
  return { status, body: { status: 'error', message, correlationId: CORRELATION, ...more } }
}

function invalid(message: string, more: Fields = {}): Reply {
  return refused(400, message, { ...more, category: 'VALIDATION_ERROR' })
}

const unknownType = (kind: string): Reply =>
  refused(400, `Unable to infer object type from: ${kind}`)

function guarded(handler: Handler): Handler {
  return (ctx) => {
    const sent = ctx.headers['content-type']
    if (sent !== undefined && !String(sent).startsWith('application/json')) return { status: 415 }
    if (ctx.headers.authorization === `Bearer ${TOKEN}`) return handler(ctx)
    return refused(
      401,
      'Authentication credentials not found. This API supports OAuth 2.0 authentication and ' +
        'you can find more details at https://developers.hubspot.com/docs/methods/auth/oauth-overview',
      { category: 'INVALID_AUTHENTICATION' },
    )
  }
}

function typed(handler: Handler): Handler {
  return guarded((ctx) => {
    const kind = [ctx.params.kind, ctx.params.to].find((k) => k !== undefined && !(k in KINDS))
    return kind === undefined ? handler(ctx) : unknownType(kind)
  })
}

function settings<T>(ctx: Ctx, kind: string): T[] {
  return all<{ data: string }>(
    ctx.sql,
    'SELECT data FROM HubSpotSetting WHERE tenant = ? AND kind = ? ORDER BY seq',
    ctx.tenant,
    kind,
  ).map((row) => JSON.parse(row.data) as T)
}

function rulesOf(ctx: Ctx, kind: string): Rules {
  const properties = settings<Property>(ctx, `properties/${kind}`)
  return {
    kind,
    properties: new Map(properties.map((property) => [property.name, property])),
    pipelines: settings<Pipeline>(ctx, `pipelines/${kind}`),
    owners: new Set(settings<{ id: string }>(ctx, 'owners').map((owner) => owner.id)),
  }
}

function rows(ctx: Ctx, kind: string): Stored[] {
  return all<Stored>(
    ctx.sql,
    'SELECT id, properties, createdAt, updatedAt FROM HubSpotRecord ' +
      'WHERE tenant = ? AND kind = ? ORDER BY seq',
    ctx.tenant,
    kind,
  )
}

function stored(ctx: Ctx, kind: string, id: string): Stored | null {
  return one<Stored>(
    ctx.sql,
    'SELECT id, properties, createdAt, updatedAt FROM HubSpotRecord ' +
      'WHERE tenant = ? AND kind = ? AND id = ?',
    ctx.tenant,
    kind,
    id,
  )
}

function valuesOf(kind: string, row: Stored): Values {
  return {
    ...(JSON.parse(row.properties) as Values),
    [createdName(kind)]: row.createdAt,
    [modifiedName(kind)]: row.updatedAt,
    hs_object_id: row.id,
    ...(kind === 'tickets' ? { hs_ticket_id: row.id } : {}),
  }
}

// A property the type does not have is left out; one without a value is null.
function shown({ kind, properties }: Rules, row: Stored, asked: string[]): Fields {
  const values = valuesOf(kind, row)
  const wanted = asked.length > 0 ? asked : (KINDS[kind]?.shown ?? [])
  const names = [...wanted, createdName(kind), modifiedName(kind), 'hs_object_id']
  const { id, createdAt, updatedAt } = row
  return {
    id,
    properties: Object.fromEntries(
      [...new Set(names)]
        .filter((name) => properties.has(name))
        .sort()
        .map((name) => [name, values[name] ?? null]),
    ),
    createdAt,
    updatedAt,
    archived: false,
    url: urlOf(kind, id),
  }
}

function paged(results: JsonValue[], next: Fields | null = null, total?: number): Reply {
  return {
    status: 200,
    body: {
      ...(total === undefined ? {} : { total }),
      results,
      ...(next === null ? {} : { paging: { next } }),
    },
  }
}

function list(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  const limit = Number(ctx.query.get('limit') ?? '10')
  if (limit > MAX_LIST) {
    return invalid('You can only request at most 100 objects in one request.', {
      context: { limit: [String(limit)] },
    })
  }
  const after = Number(ctx.query.get('after') ?? '0')
  if (Number.isNaN(after)) return invalid('Invalid paging token provided.')
  const left = rows(ctx, kind).filter((row) => Number(row.id) >= after)
  const asked = (ctx.query.get('properties') ?? '').split(',').filter((name) => name !== '')
  const page = left.slice(0, limit)
  const rules = rulesOf(ctx, kind)
  const results = page.map((row) => shown(rules, row, asked))
  const last = page.at(-1)
  if (last === undefined || left.length <= limit) return paged(results)
  const query = new URLSearchParams(ctx.query)
  query.set('after', String(Number(last.id) + 1))
  const link = `https://api.hubapi.com/crm/v3/objects/${kind}?${query.toString()}`
  return paged(results, { after: String(Number(last.id) + 1), link })
}

function search(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  const asked = ctx.json() as Search
  const limit = asked.limit ?? 10
  if (limit > MAX_SEARCH) {
    return invalid(`limit must be in range [0..${MAX_SEARCH}] (actual value: ${limit})`, {
      context: { limit: [String(limit)] },
    })
  }
  const [broken, ...others] = limitsBroken(asked)
  if (broken !== undefined) {
    if (others.length === 0) return invalid(broken)
    const errors = [broken, ...others].map((message) => ({ message }))
    return invalid('Error validating request.', { errors })
  }
  const rules = rulesOf(ctx, kind)
  const filters = (asked.filterGroups ?? []).flatMap((group) => group.filters)
  if (filters.some((filter) => !rules.properties.has(filter.propertyName))) {
    return refused(400, 'There was a problem with the request.')
  }
  const { searched = [], phones = [] } = KINDS[kind] ?? {}
  const hits = rows(ctx, kind).filter((row) => found(valuesOf(kind, row), asked, searched, phones))
  // Unsorted, HubSpot answers in order of creation, the oldest first.
  const sort = asked.sorts?.[0] ?? { propertyName: createdName(kind), direction: 'ASCENDING' }
  const way = sort.direction === 'DESCENDING' ? -1 : 1
  const key = (row: Stored): string => valuesOf(kind, row)[sort.propertyName] ?? ''
  hits.sort((a, b) => way * compare(key(a), key(b)))
  const start = Number(asked.after ?? '0')
  const end = start + limit
  const page = hits.slice(start, end).map((row) => shown(rules, row, asked.properties ?? []))
  return paged(page, end < hits.length ? { after: String(end) } : null, hits.length)
}

function batch(ctx: Ctx, status: number, results: JsonValue[], errors: JsonValue[] = []): Reply {
  const at = ctx.clock.nowIso()
  const body: Fields = { status: 'COMPLETE', results, startedAt: at, completedAt: at }
  if (errors.length === 0) return { status, body }
  return { status: 207, body: { ...body, errors, numErrors: errors.length } }
}

function failed({ category, message }: Refusal, inputs: Input[], more: Fields = {}): JsonValue {
  const traces = inputs.flatMap((input) => input.objectWriteTraceId ?? [])
  const context = { ...more, ...(traces.length === 0 ? {} : { objectWriteTraceId: traces }) }
  return { status: 'error', category, message, context }
}

function absent(kind: string, inputs: Input[]): JsonValue[] {
  if (inputs.length === 0) return []
  const message =
    `Could not get some ${KINDS[kind]?.legacy ?? ''} objects, ` +
    'they may be deleted or not exist. Check that ids are valid.'
  const ids = inputs.map((input) => input.id ?? '')
  return [failed({ category: 'OBJECT_NOT_FOUND', message }, inputs, { ids })]
}

const sentBatch = (ctx: Ctx): Batch => ctx.json() as unknown as Batch

function batchRead(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  const { inputs, properties } = sentBatch(ctx)
  const rules = rulesOf(ctx, kind)
  const held = inputs.map((input) => stored(ctx, kind, input.id ?? ''))
  return batch(
    ctx,
    200,
    held.flatMap((row) => (row === null ? [] : [shown(rules, row, properties ?? [])])),
    absent(
      kind,
      inputs.filter((_, i) => held[i] === null),
    ),
  )
}

function written(rules: Rules, row: Stored, input: Input): JsonValue {
  const names = Object.keys(JSON.parse(row.properties) as Values)
  const trace = input.objectWriteTraceId
  return {
    ...shown(rules, row, names),
    ...(trace === undefined ? {} : { objectWriteTraceId: trace }),
  }
}

function emailOwner(ctx: Ctx, kind: string, input: Input): string | null {
  const email = input.properties?.email
  if (kind !== 'contacts' || email === undefined || email === '') return null
  const same = (row: Stored): boolean => valuesOf(kind, row).email === email && row.id !== input.id
  return rows(ctx, kind).find(same)?.id ?? null
}

function createRefusal(ctx: Ctx, rules: Rules, input: Input): Refusal | null {
  const { kind } = rules
  const values = input.properties ?? {}
  const bad = refusalOf(values, rules)
  if (bad !== null) return bad
  if (kind === 'tickets' && values.hs_pipeline_stage === undefined) {
    const message =
      'Cannot create object with type: TICKET. ' +
      'The following required properties were missing: [hs_pipeline_stage]'
    return { category: 'VALIDATION_ERROR', message }
  }
  const owner = emailOwner(ctx, kind, input)
  if (owner === null) return null
  return { category: 'CONFLICT', message: `Contact already exists. Existing ID: ${owner}` }
}

// Records that carry trace ids are refused one by one; without them, one bad
// record refuses the batch.
const traced = (inputs: Input[]): boolean =>
  inputs.every((input) => input.objectWriteTraceId !== undefined)

function whole({ category, message, errors }: Refusal): Reply {
  return refused(category === 'CONFLICT' ? 409 : 400, message, {
    ...(errors === undefined ? {} : { errors }),
    category,
  })
}

function batchCreate(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  const { inputs } = sentBatch(ctx)
  const rules = rulesOf(ctx, kind)
  const bad = inputs.map((input) => createRefusal(ctx, rules, input))
  const first = bad.find((refusal) => refusal !== null)
  if (first && !traced(inputs)) return whole(first)
  const errors = inputs.flatMap((input, i) => {
    const refusal = bad[i]
    return refusal ? [failed(refusal, [input])] : []
  })
  const results = transaction(ctx.sql, () =>
    inputs
      .filter((_, i) => bad[i] === null)
      .map((input) => {
        const at = ctx.clock.nowIso()
        const seq = 900000 + ctx.minter.next('record')
        const given = keptValues(input.properties ?? {}, rules)
        const time = isRecord(kind) ? {} : { hs_timestamp: at }
        const properties = JSON.stringify({ ...DEFAULTS[kind], ...time, ...given })
        const row = { id: String(seq), properties, createdAt: at, updatedAt: at }
        insert(ctx.sql, 'HubSpotRecord', { tenant: ctx.tenant, kind, ...row, seq })
        return written(rules, row, input)
      }),
  )
  // HubSpot does not answer new records in the order they were sent.
  return batch(ctx, 201, results.reverse(), errors)
}

function updateRefusal(ctx: Ctx, rules: Rules, input: Input): Refusal | null {
  const bad = refusalOf(input.properties ?? {}, rules)
  const owner = emailOwner(ctx, rules.kind, input)
  if (bad !== null || owner === null) return bad
  const message =
    `Cannot set PropertyValueCoordinates{portalId=${PORTAL}, ` +
    'objectTypeId=ObjectTypeId{legacyObjectType=CONTACT}, propertyName=email, ' +
    `value=${input.properties?.email ?? ''}} on ${input.id ?? ''}. ${owner} already has that value.`
  return { category: 'VALIDATION_ERROR', message }
}

function batchUpdate(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  const { inputs } = sentBatch(ctx)
  const ids = inputs.map((input) => input.id ?? '')
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i)
  if (twice.length > 0) {
    return invalid(
      `Duplicate IDs found in batch input: [${twice.join(', ')}]. IDs must be unique`,
      { context: { ids: twice } },
    )
  }
  const rules = rulesOf(ctx, kind)
  const bad = inputs.map((input) => updateRefusal(ctx, rules, input))
  const first = bad.find((refusal) => refusal !== null)
  // A contact update is refused as a whole even when traced.
  if (first && (kind === 'contacts' || !traced(inputs))) return whole(first)
  const errors = inputs.flatMap((input, i) => {
    const refusal = bad[i]
    return refusal ? [failed(refusal, [input])] : []
  })
  const missing: Input[] = []
  const results = transaction(ctx.sql, () =>
    inputs
      .filter((_, i) => bad[i] === null)
      .flatMap((input) => {
        const held = stored(ctx, kind, input.id ?? '')
        if (held === null) {
          missing.push(input)
          return []
        }
        const given = keptValues(input.properties ?? {}, rules)
        const values = { ...(JSON.parse(held.properties) as Values), ...given }
        const row = { ...held, properties: JSON.stringify(values), updatedAt: ctx.clock.nowIso() }
        exec(
          ctx.sql,
          'UPDATE HubSpotRecord SET properties = ?, updatedAt = ? ' +
            'WHERE tenant = ? AND kind = ? AND id = ?',
          row.properties,
          row.updatedAt,
          ctx.tenant,
          kind,
          row.id,
        )
        return [written(rules, row, input)]
      }),
  )
  return batch(ctx, 200, results, [...errors, ...absent(kind, missing)])
}

function linkedIds(ctx: Ctx, kind: string, id: string, to: string): string[] {
  return all<{ toId: string }>(
    ctx.sql,
    'SELECT toId FROM HubSpotLink WHERE tenant = ? AND fromKind = ? AND fromId = ? ' +
      'AND toKind = ? ORDER BY seq',
    ctx.tenant,
    kind,
    id,
    to,
  ).map((row) => row.toId)
}

function linkTypes(ctx: Ctx, kind: string, id: string, to: string, toId: string): LinkType[] {
  const plain = { typeId: LINK_TYPES[kind]?.[to] ?? 0, label: null }
  const out = to === 'companies'
  const [side, record, company] = out ? [kind, id, toId] : [to, toId, id]
  const primary = out || kind === 'companies' ? PRIMARY[side] : undefined
  if (primary === undefined || linkedIds(ctx, side, record, 'companies')[0] !== company) {
    return [plain]
  }
  return [plain, primary[out ? 0 : 1]].sort((a, b) => a.typeId - b.typeId)
}

function linked(ctx: Ctx): Reply {
  const { kind = '', id = '', to = '' } = ctx.params
  const limit = Number(ctx.query.get('limit') ?? '500')
  const start = Number(ctx.query.get('after') ?? '0')
  const ids = linkedIds(ctx, kind, id, to)
  const page = ids.slice(start, start + limit).map((toId) => ({
    toObjectId: Number(toId),
    associationTypes: linkTypes(ctx, kind, id, to, toId).map((type) => ({
      category: 'HUBSPOT_DEFINED',
      ...type,
      fromObjectTypeId: null,
      toObjectTypeId: null,
    })),
  }))
  return paged(page, start + limit < ids.length ? { after: String(start + limit) } : null)
}

function link(ctx: Ctx): Reply {
  const { kind = '', id = '', to = '', toId = '' } = ctx.params
  const ends: [string, string, string, string][] = [
    [kind, id, to, toId],
    [to, toId, kind, id],
  ]
  if (LINK_TYPES[kind]?.[to] === undefined) {
    const [a, b] = [kind, to].map((k) => `ObjectTypeId{legacyObjectType=${KINDS[k]?.legacy ?? ''}}`)
    const why = `A default association between ${a} and ${b} object types does not exist`
    return invalid('Invalid Association Creation Requests', {
      context: { 'List of invalid requests': [why] },
    })
  }
  const gone = ends.find(([side, record]) => stored(ctx, side, record) === null)
  if (gone !== undefined) {
    const type = KINDS[gone[0]]?.legacy ?? ''
    return invalid('One or more associations are invalid', {
      context: {
        INVALID_OBJECT_IDS: [`${type}=${gone[1]} is not valid`],
        objectId: [gone[1]],
        objectType: [type],
      },
    })
  }
  for (const [fromKind, fromId, toKind, other] of ends) {
    exec(
      ctx.sql,
      'INSERT OR IGNORE INTO HubSpotLink (tenant, fromKind, fromId, toKind, toId, seq) ' +
        'VALUES (?, ?, ?, ?, ?, ?)',
      ctx.tenant,
      fromKind,
      fromId,
      toKind,
      other,
      900000 + ctx.minter.next('link'),
    )
  }
  const made = ends.map(([fromKind, fromId, toKind, other]) => ({
    from: { id: fromId },
    to: { id: other },
    associationSpec: {
      associationCategory: 'HUBSPOT_DEFINED',
      associationTypeId: LINK_TYPES[fromKind]?.[toKind] ?? 0,
    },
  }))
  made.sort((a, b) => a.associationSpec.associationTypeId - b.associationSpec.associationTypeId)
  return batch(ctx, 200, made)
}

function described({ readOnlyValue = false, ...property }: Property): JsonValue {
  return {
    description: '',
    displayOrder: -1,
    calculated: false,
    externalOptions: false,
    hasUniqueValue: false,
    hidden: false,
    hubspotDefined: true,
    modificationMetadata: { archivable: true, readOnlyDefinition: true, readOnlyValue },
    formField: false,
    ...property,
  }
}

function property(ctx: Ctx): Reply {
  const { kind = '', id = '' } = ctx.params
  const held = rulesOf(ctx, kind).properties.get(id)
  if (held !== undefined) return { status: 200, body: described(held) }
  return refused(404, `No property named '${id}' exists.`, {
    context: { name: [id] },
    category: 'OBJECT_NOT_FOUND',
    subCategory: 'Properties.PROPERTY_NOT_FOUND',
  })
}

function pipelines(answer: (held: JsonValue[], ctx: Ctx) => Reply): Handler {
  return typed((ctx) => {
    const kind = ctx.params.kind ?? ''
    if (PIPELINE_KINDS.includes(kind)) return answer(settings(ctx, `pipelines/${kind}`), ctx)
    return invalid(
      'Invalid object type. The supported pipeline object types are tickets and deals.',
      {
        context: { 'object type': [`ObjectTypeId{legacyObjectType=${KINDS[kind]?.legacy ?? ''}}`] },
      },
    )
  })
}

function pipelineOf(held: JsonValue[], ctx: Ctx): (Fields & { stages: JsonValue[] }) | undefined {
  return (held as (Fields & { stages: JsonValue[] })[]).find((row) => row.id === ctx.params.id)
}

export function hubspotRoutes(): Route[] {
  const objects = '/crm/v3/objects/:kind'
  const links = '/crm/v4/objects/:kind/:id/associations'
  const write = { write: true }
  return [
    route(
      'GET',
      '/account-info/v3/details',
      guarded(() => ({ status: 200, body: { portalId: PORTAL, accountType: 'STANDARD' } })),
    ),
    route('GET', objects, typed(list)),
    route('POST', `${objects}/search`, typed(search)),
    route('POST', `${objects}/batch/read`, typed(batchRead)),
    route('POST', `${objects}/batch/create`, typed(batchCreate), write),
    route('POST', `${objects}/batch/update`, typed(batchUpdate), write),
    route('GET', `${links}/:to`, typed(linked)),
    route('PUT', `${links}/default/:to/:toId`, typed(link), write),
    route(
      'GET',
      '/crm/v3/owners',
      guarded((ctx) => {
        const owners = settings<{ id: string }>(ctx, 'owners')
        const limit = Number(ctx.query.get('limit') ?? '100')
        const after = Number(ctx.query.get('after') ?? '0')
        if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(after))
          return invalid('Invalid owner page.')
        const remaining = owners.filter((owner) => Number(owner.id) >= after)
        const next = remaining[limit]
        return paged(remaining.slice(0, limit), next ? { after: next.id } : null)
      }),
    ),
    route(
      'GET',
      '/crm/v3/properties/:kind',
      typed((ctx) =>
        paged(settings<Property>(ctx, `properties/${ctx.params.kind ?? ''}`).map(described)),
      ),
    ),
    route('GET', '/crm/v3/properties/:kind/:id', typed(property)),
    route(
      'GET',
      '/crm/v3/pipelines/:kind',
      pipelines((held) => paged(held)),
    ),
    route(
      'GET',
      '/crm/v3/pipelines/:kind/:id',
      pipelines((held, ctx) => {
        const pipeline = pipelineOf(held, ctx)
        return pipeline === undefined ? NO_PAGE : { status: 200, body: pipeline }
      }),
    ),
    route(
      'GET',
      '/crm/v3/pipelines/:kind/:id/stages',
      pipelines((held, ctx) => {
        const pipeline = pipelineOf(held, ctx)
        return pipeline === undefined ? refused(404, 'resource not found') : paged(pipeline.stages)
      }),
    ),
  ]
}
