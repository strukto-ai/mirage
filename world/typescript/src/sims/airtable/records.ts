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

import { all, exec, one } from '../../engine/index.ts'
import type { Ctx, JsonValue, Reply } from '../../engine/index.ts'
import { authenticate, baseFor, requireIds, tableOf } from './access.ts'
import { cellValue, compileIn, envOf, isEmpty, renderRecord, scalar } from './cells.ts'
import { MAX_PAGE_SIZE } from './config.ts'
import {
  FormulaError,
  FormulaSyntaxError,
  UnknownFieldsError,
  UnknownFunctionsError,
  evaluate,
  truthy,
} from './formula.ts'
import type { Compiled, FValue } from './formula.ts'
import type { AirtableIterator } from './rows.ts'
import { fieldByRef, recordIn, stringList } from './store.ts'
import type { FieldRow, RecordRow, SortSpec, TableRow, World } from './store.ts'
import {
  INVALID_FORMULA,
  badFormula,
  badOffset,
  badPageSize,
  bodyBool,
  boolParam,
  failedStateCheck,
  guard,
  invalidRequest,
  isListKey,
  isObject,
  iteratorGone,
  listBodyOf,
  listParam,
  modelNotFound,
  nullDirection,
  numberParam,
  offsetParts,
  ok,
  onlyKeys,
  refuse,
  stringFormatArgs,
  textParam,
  unknownField,
  viewNotFound,
} from './wire.ts'
import type { JsonObject } from './wire.ts'
import { mintedId } from './writes.ts'

export interface ListParams {
  pageSize: number | undefined
  maxRecords: number | undefined
  offset: string | undefined
  view: string | undefined
  fields: string[] | undefined
  sort: SortSpec[] | undefined
  filterByFormula: string | undefined
  byId: boolean
  commentCount: boolean
}

const BODY_KEYS = [
  'pageSize',
  'maxRecords',
  'offset',
  'view',
  'fields',
  'sort',
  'filterByFormula',
  'cellFormat',
  'timeZone',
  'userLocale',
  'returnFieldsByFieldId',
  'recordMetadata',
  'includeDateDependencyMetadata',
]

const SORT_KEY_RE = /^sort\[(\d*)\]\[(field|direction)\]$/

// Decided ahead of the base, unlike every other parameter.
function checkStringFormat(args: {
  cellFormat?: JsonValue
  timeZone?: JsonValue
  userLocale?: JsonValue
}): void {
  if (args.cellFormat === 'string' && !(args.timeZone && args.userLocale)) {
    refuse(stringFormatArgs())
  }
}

// Only `json` is served. `string` needs every field type rendered as the UI
// would for a time zone and locale, which this sim does not model.
function checkCellFormat(raw: JsonValue | undefined): void {
  if (raw !== undefined && raw !== null && raw !== 'json') refuse(invalidRequest())
}

function checkMetadata(values: readonly JsonValue[]): boolean {
  for (const v of values) if (v !== 'commentCount') refuse(invalidRequest())
  return values.length > 0
}

function direction(raw: JsonValue | undefined): 'asc' | 'desc' {
  if (raw === undefined || raw === 'asc') return 'asc'
  if (raw === 'desc') return 'desc'
  return refuse(raw === null ? nullDirection() : invalidRequest())
}

// `sort[0][field]=`, or `sort[][field]=` for a single key. Any other spelling
// is refused, and so is a slot that states the same half twice.
function sortFromQuery(query: URLSearchParams): SortSpec[] | undefined {
  const slots = new Map<number, { field?: string; direction?: string }>()
  for (const [key, value] of query) {
    if (key === 'sort' ? value === '' : !key.startsWith('sort[')) continue
    const m = SORT_KEY_RE.exec(key)
    if (m === null) return refuse(invalidRequest())
    const index = Number(m[1])
    const half = m[2] === 'field' ? 'field' : 'direction'
    const slot = slots.get(index) ?? {}
    if (slot[half] !== undefined) return refuse(invalidRequest())
    slot[half] = value
    slots.set(index, slot)
  }
  if (slots.size === 0) return undefined
  return [...slots.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, slot]) => {
      if (slot.field === undefined) return refuse(invalidRequest())
      return { field: slot.field, direction: direction(slot.direction) }
    })
}

// A list is `fields[]=` or `fields[0]=`. One bare `fields=Name` is refused,
// and two, or one beside a list, ask for every field (live Airtable on
// 2026-12-22).
function fieldsFromQuery(query: URLSearchParams): string[] | undefined {
  const bare = query.getAll('fields')
  if (bare.length === 0) return listParam(query, 'fields')
  const listed = [...query.keys()].some((key) => key.startsWith('fields['))
  if (bare.length === 1 && bare[0] !== '' && !listed) return refuse(invalidRequest())
  return undefined
}

export function queryParams(q: URLSearchParams): ListParams {
  checkCellFormat(textParam(q, 'cellFormat'))
  for (const key of q.keys()) {
    for (const name of ['fields', 'recordMetadata']) {
      if (key.startsWith(`${name}[`) && !isListKey(key, name)) refuse(invalidRequest())
    }
  }
  return {
    pageSize: numberParam(q, 'pageSize'),
    maxRecords: numberParam(q, 'maxRecords'),
    offset: textParam(q, 'offset'),
    view: textParam(q, 'view'),
    fields: fieldsFromQuery(q),
    sort: sortFromQuery(q),
    filterByFormula: textParam(q, 'filterByFormula'),
    byId: boolParam(q.get('returnFieldsByFieldId')),
    commentCount: checkMetadata(listParam(q, 'recordMetadata') ?? []),
  }
}

function optNumber(value: JsonValue | undefined): number | undefined {
  if (value === undefined || value === null) return undefined
  return typeof value === 'number' ? value : refuse(invalidRequest())
}

function optStr(value: JsonValue | undefined): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return typeof value === 'string' ? value : refuse(invalidRequest())
}

function optStrings(value: JsonValue | undefined): string[] | undefined {
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value) || !value.every((v) => typeof v === 'string')) {
    return refuse(invalidRequest())
  }
  return value as string[]
}

// POST .../listRecords: the same parameters, in a JSON body, for a formula or
// field list too long for a URL. A type or a key the query would let pass is
// refused here.
export function bodyParams(body: JsonObject): ListParams {
  onlyKeys(body, BODY_KEYS, invalidRequest)
  checkCellFormat(body.cellFormat)
  optStr(body.timeZone)
  optStr(body.userLocale)
  bodyBool(body.includeDateDependencyMetadata)
  let sort: SortSpec[] | undefined
  if (body.sort !== undefined && body.sort !== null) {
    if (!Array.isArray(body.sort)) return refuse(invalidRequest())
    sort = body.sort.map((item) => {
      if (!isObject(item) || typeof item.field !== 'string') return refuse(invalidRequest())
      onlyKeys(item, ['field', 'direction'], invalidRequest)
      return { field: item.field, direction: direction(item.direction) }
    })
  }
  const metadata = body.recordMetadata
  return {
    pageSize: optNumber(body.pageSize),
    maxRecords: optNumber(body.maxRecords),
    offset: optStr(body.offset),
    view: optStr(body.view),
    fields: optStrings(body.fields),
    sort,
    filterByFormula: optStr(body.filterByFormula),
    byId: bodyBool(body.returnFieldsByFieldId),
    commentCount: checkMetadata(
      typeof metadata === 'string' ? [metadata] : (optStrings(metadata) ?? []),
    ),
  }
}

export function compileFilter(table: TableRow, src: string): Compiled {
  try {
    return compileIn(table, src)
  } catch (err: unknown) {
    if (err instanceof UnknownFieldsError) {
      return refuse(badFormula(`Unknown field names: ${err.names.join(', ')}`))
    }
    if (err instanceof UnknownFunctionsError) {
      return refuse(badFormula(`Unknown function names: ${err.names.join(',')}`))
    }
    if (err instanceof FormulaSyntaxError) return refuse(badFormula(INVALID_FORMULA))
    throw err
  }
}

export function passes(world: World, table: TableRow, rec: RecordRow, formula: Compiled): boolean {
  try {
    return truthy(evaluate(formula, envOf(world, table, rec)))
  } catch (err: unknown) {
    if (err instanceof FormulaError) return false
    throw err
  }
}

function choiceIndex(field: FieldRow, name: JsonValue): number {
  const choices = field.options?.choices
  if (!Array.isArray(choices)) return -1
  return choices.findIndex((c) => isObject(c) && c.name === name)
}

function compareScalar(a: FValue, b: FValue): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b)
  const ta = String(a ?? '')
  const tb = String(b ?? '')
  const la = ta.toLowerCase()
  const lb = tb.toLowerCase()
  if (la !== lb) return la < lb ? -1 : 1
  return ta < tb ? -1 : ta > tb ? 1 : 0
}

// Ascending puts empty cells first, as the Airtable UI does, so descending
// puts them last. A select sorts by its options' order, not alphabetically.
function compareCells(
  world: World,
  field: FieldRow,
  a: JsonValue | undefined,
  b: JsonValue | undefined,
): number {
  const ea = isEmpty(a)
  const eb = isEmpty(b)
  if (ea || eb) return ea === eb ? 0 : ea ? -1 : 1
  if (field.type === 'singleSelect' && a !== undefined && b !== undefined) {
    return choiceIndex(field, a) - choiceIndex(field, b)
  }
  if (field.type === 'multipleSelects' && Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
      const d = choiceIndex(field, a[i] ?? null) - choiceIndex(field, b[i] ?? null)
      if (d !== 0) return d
    }
    return a.length - b.length
  }
  return compareScalar(scalar(world, field, a, 1), scalar(world, field, b, 1))
}

// Records the keys leave tied stay in the order they came in.
export function sortRecords(
  world: World,
  table: TableRow,
  rows: readonly RecordRow[],
  keys: ReadonlyArray<{ field: FieldRow; desc: boolean }>,
): RecordRow[] {
  const decorated = rows.map((rec) => ({
    rec,
    values: keys.map((k) => cellValue(world, table, rec, k.field)),
  }))
  decorated.sort((a, b) => {
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]
      if (key === undefined) continue
      const d = compareCells(world, key.field, a.values[i], b.values[i])
      if (d !== 0) return key.desc ? -d : d
    }
    return 0
  })
  return decorated.map((d) => d.rec)
}

async function commentCounts(ctx: Ctx, ids: string[]): Promise<Map<string, number>> {
  const rows = all<{ recordId: string }>(
    ctx.sql,
    'SELECT recordId FROM AirtableComment WHERE tenant = ? AND ' +
      'recordId IN (SELECT value FROM json_each(?))',
    ctx.tenant,
    JSON.stringify(ids),
  )
  const out = new Map<string, number>()
  for (const row of rows) out.set(row.recordId, (out.get(row.recordId) ?? 0) + 1)
  return out
}

function byId(a: RecordRow, b: RecordRow): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

// The order live Airtable leaves a `sort`'s ties in, up or down and through a
// view or not: by the second a record was created in, then by its id, never the
// row order a view shows (2026-12-23).
function byCreation(rows: readonly RecordRow[]): RecordRow[] {
  return [...rows].sort(
    (a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime) || byId(a, b),
  )
}

// A listing under way: its records' ids in order, and the fields it shows.
interface Listing {
  ids: string[]
  only: string[] | null
}

// The listing an offset goes on with, and how many of its records came before.
function resume(ctx: Ctx, table: TableRow, raw: string): Listing & { start: number } {
  const at = offsetParts(raw, 'rec') ?? refuse(badOffset(raw))
  const row = one<AirtableIterator>(
    ctx.sql,
    'SELECT tenant, id, tableId, recordIds, fieldIds FROM AirtableIterator ' +
      'WHERE tenant = ? AND id = ? AND tableId = ?',
    ctx.tenant,
    at.iterator,
    table.id,
  )
  const ids = stringList(row?.recordIds ?? null) ?? []
  const last = ids.indexOf(at.id)
  if (row === null || last === -1) return refuse(iteratorGone('RECORDS'))
  return { ids, only: stringList(row.fieldIds), start: last + 1 }
}

// Its id is drawn from what it holds, so a listing asked for again is kept once.
function keep(ctx: Ctx, table: TableRow, listing: Listing): string {
  const recordIds = JSON.stringify(listing.ids)
  const fieldIds = listing.only === null ? null : JSON.stringify(listing.only)
  const id = mintedId('itr', 0, `${table.id} ${recordIds} ${String(fieldIds)}`)
  exec(
    ctx.sql,
    'INSERT OR IGNORE INTO AirtableIterator (tenant, id, tableId, recordIds, fieldIds) ' +
      'VALUES (?, ?, ?, ?, ?)',
    ctx.tenant,
    id,
    table.id,
    recordIds,
    fieldIds,
  )
  return id
}

// One page of a table (or of a view), in this order:
//   through a view, the table's own row order: the fixture's, with creates
//     appended; with no view, record-id order, which live Airtable answers
//     whatever order its records were created in or its Grid view shows
//     (MCP-Atlas's recorded list and search calls, replayed by
//     integ/airtable_atlas.ts, and a live table on 2026-12-22)
//   minus what the view's filter drops, then what filterByFormula drops
//   sorted by `sort`, else by the view's sort, else left in that order
//   cut at maxRecords, which a negative one counts from the end
// A page holds min(pageSize, 100, the fixture's pageCap) records. A later page
// goes on with the listing the first request made and reads only its own
// pageSize, returnFieldsByFieldId and recordMetadata, though every parameter
// is still checked. A record deleted since leaves its page one short, one that
// no longer passes the filter stays, and one created since is not in it (live
// Airtable on 2026-12-23).
async function listPage(ctx: Ctx, world: World, table: TableRow, p: ListParams): Promise<Reply> {
  const asked = p.pageSize ?? MAX_PAGE_SIZE
  if (asked < 0 || asked > MAX_PAGE_SIZE) return refuse(badPageSize())
  const held = p.offset === undefined ? null : resume(ctx, table, p.offset)
  const view =
    p.view === undefined
      ? undefined
      : (table.views.find((v) => v.id === p.view) ??
        table.views.find((v) => v.name === p.view) ??
        refuse(
          world.tables.some((t) => t.views.some((v) => v.id === p.view))
            ? failedStateCheck()
            : viewNotFound(p.view),
        ))
  const sort = p.sort !== undefined && p.sort.length > 0 ? p.sort : undefined
  const keys = (sort ?? view?.sort ?? []).map((s) => ({
    field: fieldByRef(table, s.field) ?? refuse(unknownField(s.field)),
    desc: s.direction === 'desc',
  }))
  const only =
    p.fields?.map((ref) => (fieldByRef(table, ref) ?? refuse(unknownField(ref))).id) ?? null
  const formula =
    p.filterByFormula === undefined || p.filterByFormula.trim() === ''
      ? null
      : compileFilter(table, p.filterByFormula)
  const fresh = (): Listing => {
    const viewFilter = view?.filter ? compileIn(table, view.filter) : null
    let rows: RecordRow[] = view === undefined ? [...table.records].sort(byId) : table.records
    if (viewFilter !== null) rows = rows.filter((r) => passes(world, table, r, viewFilter))
    if (formula !== null) rows = rows.filter((r) => passes(world, table, r, formula))
    if (keys.length > 0) {
      rows = sortRecords(world, table, sort === undefined ? rows : byCreation(rows), keys)
    }
    return { ids: rows.slice(0, p.maxRecords).map((r) => r.id), only }
  }
  const listing = held ?? fresh()
  const byRecordId = new Map(table.records.map((r) => [r.id, r]))
  const start = held?.start ?? 0
  const stop = start + Math.min(asked, world.pageCap)
  const slice = listing.ids.slice(start, stop)
  const page = slice.flatMap((id) => byRecordId.get(id) ?? [])
  const counts = p.commentCount
    ? await commentCounts(
        ctx,
        page.map((r) => r.id),
      )
    : null
  const shown = listing.only === null ? null : new Set(listing.only)
  const records: JsonValue[] = page.map((rec) => {
    const { fields = {}, ...head } = renderRecord(world, table, rec, p.byId, shown)
    return counts === null
      ? { ...head, fields }
      : { ...head, commentCount: counts.get(rec.id) ?? 0, fields }
  })
  const body: JsonObject = { records }
  const last = slice.at(-1)
  if (last !== undefined && stop < listing.ids.length) {
    body.offset = `${keep(ctx, table, listing)}/${last}`
  }
  return ok(body)
}

export const listRecordsGet = guard(async (ctx: Ctx): Promise<Reply> => {
  requireIds(ctx, [['base', 'app']])
  const who = await authenticate(ctx)
  checkStringFormat(Object.fromEntries(ctx.query))
  const world = await baseFor(ctx, who, ctx.params.base ?? '')
  const table = tableOf(world, ctx.params.table ?? '')
  return listPage(ctx, world, table, queryParams(ctx.query))
})

export const listRecordsPost = guard(async (ctx: Ctx): Promise<Reply> => {
  const body = listBodyOf(ctx)
  requireIds(ctx, [['base', 'app']])
  const who = await authenticate(ctx)
  checkStringFormat(body)
  const world = await baseFor(ctx, who, ctx.params.base ?? '')
  const table = tableOf(world, ctx.params.table ?? '')
  return listPage(ctx, world, table, bodyParams(body))
})

// A record id the named table does not hold is looked for across the whole
// base before it is refused, and answered with its own table's fields: the
// vendor documents that fallback for this one endpoint.
export const getRecord = guard(async (ctx: Ctx): Promise<Reply> => {
  requireIds(ctx, [
    ['base', 'app'],
    ['record', 'rec'],
  ])
  const who = await authenticate(ctx)
  checkStringFormat(Object.fromEntries(ctx.query))
  const world = await baseFor(ctx, who, ctx.params.base ?? '')
  const table = tableOf(world, ctx.params.table ?? '')
  const id = ctx.params.record ?? ''
  const home =
    recordIn(table, id) === undefined
      ? world.tables.find((t) => recordIn(t, id) !== undefined)
      : table
  const rec = home === undefined ? undefined : recordIn(home, id)
  if (home === undefined || rec === undefined) return refuse(modelNotFound())
  checkCellFormat(textParam(ctx.query, 'cellFormat'))
  return ok(renderRecord(world, home, rec, boolParam(ctx.query.get('returnFieldsByFieldId'))))
})
