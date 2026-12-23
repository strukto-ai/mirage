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

import { idBytes } from '../../engine/index.ts'
import type { Ctx, JsonValue, Reply } from '../../engine/index.ts'
import { authenticate, baseFor, recordOf, requireIds, requireWrite, tableOf } from './access.ts'
import type { Principal } from './access.ts'
import { COMPUTED, coerce, renderRecord } from './cells.ts'
import type { WriteCtx } from './cells.ts'
import { MAX_BATCH } from './config.ts'
import { notePayloads } from './payloads.ts'
import type { TableChanges } from './payloads.ts'
import { fieldById, fieldByRef, optString, recordIn, saveWorld, tableById } from './store.ts'
import type { FieldRow, RecordRow, TableRow, World } from './store.ts'
import {
  apiError,
  badRecords,
  badUpdate,
  bodyBool,
  bodyOf,
  deleteNotFound,
  guard,
  invalidRequest,
  isId,
  listParam,
  noFields,
  ok,
  onlyKeys,
  refuse,
  rowDoesNotExist,
  twiceInBatch,
  unknownField,
} from './wire.ts'
import type { JsonObject } from './wire.ts'
import { arr, isObject } from '../../engine/index.ts'

const ID_LETTERS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

// The id of the nth of its kind a run creates: the kind and 14 letters and
// digits, as `rec560UJdUtocSouk` in Airtable's docs, the same on either host.
// `from` draws it from something other than the kind.
export function mintedId(kind: string, n: number, from = kind): string {
  const body = [...idBytes(from, n).subarray(0, 14)].map((byte) => ID_LETTERS[byte % 62])
  return `${kind}${body.join('')}`
}

export function mintId(ctx: Ctx, kind: string): string {
  return mintedId(kind, ctx.minter.next(kind))
}

// The field types a performUpsert may merge on, which is the vendor's list:
// number, text, long text, single select, multiple select and date (text
// taken to include its email, url and phone spellings).
const MERGEABLE = new Set([
  'singleLineText',
  'multilineText',
  'email',
  'url',
  'phoneNumber',
  'number',
  'currency',
  'percent',
  'singleSelect',
  'multipleSelects',
  'date',
  'dateTime',
])

type Changes = Record<string, JsonValue | undefined>

interface Batch {
  ctx: Ctx
  world: World
  table: TableRow
  w: WriteCtx
}

// Save a batch, then hand each webhook on the base the records it made,
// changed and destroyed, table by table, as one payload stamped with the
// write's own time, so a write reads the clock once whether or not a webhook
// is listening.
async function persist(b: Batch, stamp: string): Promise<void> {
  for (const table of b.world.tables) {
    for (const rec of table.records) {
      if (rec.createdTime !== '') continue
      rec.createdTime = seconds(stamp)
      if (Object.keys(rec.cells).length > 0) rec.modifiedTime = rec.createdTime
    }
  }
  await saveWorld(b.ctx.sql, b.world)
  const changes: TableChanges = {}
  for (const table of b.world.tables) {
    const created: JsonObject = {}
    const changed: JsonObject = {}
    for (const rec of table.records) {
      if (rec.state === 'new') {
        created[rec.id] = { createdTime: rec.createdTime, cellValuesByFieldId: rec.cells }
      } else if (rec.state === 'dirty') {
        changed[rec.id] = { current: { cellValuesByFieldId: rec.cells } }
      }
    }
    const destroyed = b.world.removed.filter((r) => r.tableId === table.id).map((r) => r.id)
    const entry: JsonObject = {}
    if (Object.keys(created).length > 0) entry.createdRecordsById = created
    if (Object.keys(changed).length > 0) entry.changedRecordsById = changed
    if (destroyed.length > 0) entry.destroyedRecordIds = destroyed
    if (Object.keys(entry).length > 0) changes[table.id] = entry
  }
  await notePayloads(b.ctx.sql, b.world.tenant, b.world.base.id, stamp, changes)
}

async function openBatch(ctx: Ctx, who: Principal, typecast: boolean): Promise<Batch> {
  const world = await baseFor(ctx, who, ctx.params.base ?? '')
  const table = tableOf(world, ctx.params.table ?? '')
  requireWrite(world)
  const create = (linked: TableRow, cells: JsonObject): RecordRow => newRecord(ctx, linked, cells)
  return {
    ctx,
    world,
    table,
    w: { world, typecast, mint: (kind) => mintId(ctx, kind), create, seeding: false, lost: false },
  }
}

// Whole seconds, as live Airtable stamps a record.
function seconds(now: string): string {
  return `${now.slice(0, 19)}.000Z`
}

function linkIds(v: JsonValue | undefined): string[] {
  return arr(v).filter((x): x is string => typeof x === 'string')
}

function touch(rec: RecordRow, now: string): void {
  rec.modifiedTime = seconds(now)
  if (rec.state === 'clean') rec.state = 'dirty'
}

function canon(v: JsonValue | undefined): string {
  return JSON.stringify(v ?? null)
}

function sameCells(a: JsonObject, b: JsonObject): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) if (canon(a[key]) !== canon(b[key])) return false
  return true
}

// A link is two cells, one on each side, and a write to either keeps the
// other true: linking A to B appends A to B's inverse cell, unlinking removes
// it, and B's lastModifiedTime moves with it.
function syncInverse(
  b: Batch,
  rec: RecordRow,
  field: FieldRow,
  before: JsonValue | undefined,
  after: JsonValue | undefined,
  now: string,
): void {
  const linked = tableById(b.world, optString(field, 'linkedTableId') ?? '')
  const inverse =
    linked === undefined
      ? undefined
      : fieldById(linked, optString(field, 'inverseLinkFieldId') ?? '')
  if (linked === undefined || inverse === undefined) return
  const was = linkIds(before)
  const is = linkIds(after)
  for (const id of is) {
    if (was.includes(id)) continue
    const other = recordIn(linked, id)
    const cur = other === undefined ? [] : linkIds(other.cells[inverse.id])
    if (other === undefined || cur.includes(rec.id)) continue
    other.cells[inverse.id] = [...cur, rec.id]
    touch(other, now)
  }
  for (const id of was) {
    if (is.includes(id)) continue
    const other = recordIn(linked, id)
    const cur = other === undefined ? [] : linkIds(other.cells[inverse.id])
    if (other === undefined || !cur.includes(rec.id)) continue
    const kept = cur.filter((x) => x !== rec.id)
    if (kept.length > 0) other.cells[inverse.id] = kept
    else delete other.cells[inverse.id]
    touch(other, now)
  }
}

// The cells a write changes, undefined to clear one, validated but not applied.
// They are no whole record: a link in the same request may change another cell
// of it first. PUT clears every writable field the request leaves out, also one
// that such a link fills.
function prepare(b: Batch, before: JsonObject, fields: JsonObject, destructive: boolean): Changes {
  const changes: Changes = {}
  for (const field of destructive ? b.table.fields : []) {
    if (!COMPUTED.has(field.type)) changes[field.id] = undefined
  }
  for (const [key, value] of Object.entries(fields)) {
    const field = fieldByRef(b.table, key) ?? refuse(unknownField(key))
    changes[field.id] = coerce(b.w, field, value, before[field.id])
  }
  return changes
}

function commit(b: Batch, rec: RecordRow, changes: Changes, now: string): void {
  const before = rec.cells
  const next: JsonObject = {}
  for (const [key, value] of Object.entries({ ...before, ...changes })) {
    if (value !== undefined) next[key] = value
  }
  rec.cells = next
  for (const field of b.table.fields) {
    if (field.type === 'multipleRecordLinks') {
      syncInverse(b, rec, field, before[field.id], next[field.id], now)
    }
  }
  if (!sameCells(before, next)) touch(rec, now)
}

// A record not yet stamped, which persist() does. One made with no cell has not
// been modified, and shows no such time.
function newRecord(ctx: Ctx, table: TableRow, cells: JsonObject = {}): RecordRow {
  const rec: RecordRow = {
    id: mintId(ctx, 'rec'),
    tableId: table.id,
    createdTime: '',
    modifiedTime: '',
    autoNumber: table.autoNumberNext,
    cells,
    seq: table.records.reduce((m, r) => Math.max(m, r.seq), -1) + 1,
    state: 'new',
  }
  table.autoNumberNext += 1
  table.dirty = true
  table.records.push(rec)
  return rec
}

// A write that lost an attachment says so beside what it made.
function written(b: Batch, body: JsonObject): Reply {
  if (!b.w.lost) return ok(body)
  const details = { message: 'partialSuccess', reasons: ['attachmentsFailedUploading'] }
  return ok({ ...body, details })
}

function render(b: Batch, recs: RecordRow[], byId: boolean): JsonValue[] {
  return recs.map((rec) => renderRecord(b.world, b.table, rec, byId))
}

function limited(n: number, done: string): void {
  if (n <= MAX_BATCH) return
  const most = `A maximum of ${String(MAX_BATCH)} records can be ${done} per request`
  refuse(badRecords(`${most} but you have provided ${String(n)}.`))
}

function listed(value: JsonValue | undefined, done: string): JsonValue[] {
  if (!Array.isArray(value)) return refuse(invalidRequest())
  if (value.length === 0) return refuse(badRecords('At least one record is required.'))
  limited(value.length, done)
  return value
}

function fieldsOf(body: JsonObject): JsonObject {
  if (body.fields === undefined) return refuse(noFields())
  return isObject(body.fields) ? body.fields : refuse(invalidRequest())
}

export const createRecords = guard(async (ctx: Ctx): Promise<Reply> => {
  requireIds(ctx, [['base', 'app']])
  const who = await authenticate(ctx)
  const body = bodyOf(ctx)
  onlyKeys(body, ['records', 'fields', 'typecast', 'returnFieldsByFieldId'], invalidRequest)
  const typecast = bodyBool(body.typecast)
  const byId = bodyBool(body.returnFieldsByFieldId)
  const single = body.records === undefined || body.records === null
  if (!single && body.fields !== undefined) {
    return refuse(
      apiError(
        422,
        'MUTUALLY_EXCLUSIVE_PROPERTIES',
        'The "records" and "fields" properties cannot be used at the same time.',
      ),
    )
  }
  const specs = single
    ? [fieldsOf(body)]
    : listed(body.records, 'created').map((item) => {
        if (!isObject(item)) return refuse(invalidRequest())
        onlyKeys(item, ['fields'], invalidRequest)
        return fieldsOf(item)
      })
  const b = await openBatch(ctx, who, typecast)
  const prepared = specs.map((fields) => prepare(b, {}, fields, false))
  const now = ctx.clock.nowIso()
  const created = prepared.map((next) => {
    const rec = newRecord(b.ctx, b.table)
    commit(b, rec, next, now)
    return rec
  })
  await persist(b, now)
  const out = render(b, created, byId)
  const [first] = out
  return written(b, single && isObject(first) ? first : { records: out })
})

interface UpdateSpec {
  id: string | undefined
  fields: JsonObject
}

function mergeFields(b: Batch, refs: string[]): FieldRow[] {
  const fields = refs.map((ref) => fieldByRef(b.table, ref) ?? refuse(unknownField(ref)))
  if (new Set(fields).size < fields.length) {
    return refuse(apiError(400, 'BAD_REQUEST', 'The provided fields to merge on must be unique'))
  }
  if (!fields.every((field) => MERGEABLE.has(field.type))) {
    return refuse(
      apiError(
        422,
        'UNSUPPORTED_FIELD_TYPE_TO_UPSERT',
        'The provided fields to merge on have unsupported types',
      ),
    )
  }
  return fields
}

function badMerge(message: string): Reply {
  return apiError(422, 'INVALID_VALUE_FOR_COLUMN', message)
}

// The existing records an upsert's incoming record is the same record as: every
// merge field's value equal, as it was sent, to the record's cell. An empty one
// is equal to none, and in live Airtable neither is a date with a time.
function matchesOf(b: Batch, merge: FieldRow[], fields: JsonObject): RecordRow[] {
  const wanted = merge.map((field) => {
    const entry = Object.entries(fields).find(([key]) => fieldByRef(b.table, key)?.id === field.id)
    if (entry === undefined) return refuse(badMerge('Record must include columns to merge on'))
    const empty = coerce(b.w, field, entry[1], undefined) === undefined
    return empty || field.type === 'dateTime' ? undefined : entry[1]
  })
  if (wanted.includes(undefined)) return []
  return b.table.records.filter((rec) =>
    merge.every((field, i) => canon(rec.cells[field.id]) === canon(wanted[i])),
  )
}

async function updateMany(ctx: Ctx, destructive: boolean): Promise<Reply> {
  requireIds(ctx, [['base', 'app']])
  const who = await authenticate(ctx)
  const body = bodyOf(ctx)
  onlyKeys(body, ['records', 'typecast', 'returnFieldsByFieldId', 'performUpsert'], invalidRequest)
  const typecast = bodyBool(body.typecast)
  const byId = bodyBool(body.returnFieldsByFieldId)
  let mergeOn: string[] | null = null
  if (body.performUpsert !== undefined && body.performUpsert !== null) {
    const upsert = body.performUpsert
    if (!isObject(upsert)) return refuse(invalidRequest())
    onlyKeys(upsert, ['fieldsToMergeOn'], invalidRequest)
    const refs = upsert.fieldsToMergeOn
    if (!Array.isArray(refs) || !refs.every((r) => typeof r === 'string')) {
      return refuse(invalidRequest())
    }
    if (refs.length < 1 || refs.length > 3) {
      // The stray brace is live Airtable's.
      const message =
        refs.length < 1
          ? 'At least one field to merge on for upsert is required.'
          : 'Exceeded the maximum number of fields to merge on of 3.}'
      return refuse(apiError(422, 'INVALID_FIELDS_TO_MERGE_ON_FOR_UPSERT', message))
    }
    mergeOn = refs as string[]
  }
  const list = listed(body.records, mergeOn === null ? 'updated' : 'created or updated')
  const specs: UpdateSpec[] = list.map((item) => {
    if (!isObject(item) || Object.keys(item).some((k) => k !== 'id' && k !== 'fields')) {
      return refuse(badUpdate())
    }
    const fields = isObject(item.fields) ? item.fields : refuse(badUpdate())
    if (item.id === undefined && mergeOn !== null) return { id: undefined, fields }
    if (typeof item.id !== 'string' || !isId('rec', item.id)) return refuse(badUpdate())
    return { id: item.id, fields }
  })
  const b = await openBatch(ctx, who, typecast)
  const merge = mergeOn === null ? [] : mergeFields(b, mergeOn)
  // Every target is decided and every cell validated before anything is
  // applied, so a refusal part way through leaves the world as it was.
  const taken = new Set<string>()
  const ids = specs.flatMap((spec) => spec.id ?? [])
  if (new Set(ids).size < ids.length) return refuse(twiceInBatch())
  // Every match comes first: live Airtable matches no record a link by name makes here.
  const matches = specs.map((spec) =>
    spec.id === undefined
      ? matchesOf(b, merge, spec.fields)
      : [recordIn(b.table, spec.id) ?? refuse(rowDoesNotExist(spec.id))],
  )
  const steps: Array<{ rec: RecordRow | null; next: Changes }> = specs.map((spec, i) => {
    const found = matches[i] ?? []
    if (found.length > 1) {
      return refuse(badMerge('Cannot update more than one record for fields to merge on'))
    }
    const rec = found[0] ?? null
    const next = prepare(b, rec?.cells ?? {}, spec.fields, destructive && rec !== null)
    // Two new records an upsert would merge into one are one record too.
    const key = rec?.id ?? canon(merge.map((field) => next[field.id] ?? null))
    if (taken.has(key)) return refuse(twiceInBatch())
    taken.add(key)
    return { rec, next }
  })
  const now = ctx.clock.nowIso()
  const created: string[] = []
  const updated: string[] = []
  const touched = steps.map((step) => {
    const rec = step.rec ?? newRecord(b.ctx, b.table)
    commit(b, rec, step.next, now)
    if (step.rec === null) created.push(rec.id)
    else updated.push(rec.id)
    return rec
  })
  await persist(b, now)
  const out: JsonObject = { records: render(b, touched, byId) }
  if (mergeOn !== null) {
    out.createdRecords = created
    out.updatedRecords = updated
  }
  return written(b, out)
}

export const patchRecords = guard((ctx: Ctx) => updateMany(ctx, false))
export const putRecords = guard((ctx: Ctx) => updateMany(ctx, true))

async function updateOne(ctx: Ctx, destructive: boolean): Promise<Reply> {
  requireIds(ctx, [
    ['base', 'app'],
    ['record', 'rec'],
  ])
  const who = await authenticate(ctx)
  const body = bodyOf(ctx)
  onlyKeys(body, ['fields', 'typecast', 'returnFieldsByFieldId'], invalidRequest)
  const typecast = bodyBool(body.typecast)
  const byId = bodyBool(body.returnFieldsByFieldId)
  const batch = await openBatch(ctx, who, typecast)
  const { table, rec } = recordOf(ctx, batch.world)
  const b = { ...batch, table }
  const next = prepare(b, rec.cells, fieldsOf(body), destructive)
  const now = ctx.clock.nowIso()
  commit(b, rec, next, now)
  await persist(b, now)
  return written(b, renderRecord(b.world, b.table, rec, byId))
}

export const patchRecord = guard((ctx: Ctx) => updateOne(ctx, false))
export const putRecord = guard((ctx: Ctx) => updateOne(ctx, true))

// A deleted record leaves every link cell that pointed at it, on any table of
// the base, as the vendor's own cascade does.
function remove(b: Batch, recs: RecordRow[], now: string): void {
  const gone = new Set(recs.map((r) => r.id))
  b.table.records = b.table.records.filter((r) => !gone.has(r.id))
  b.world.removed.push(...recs)
  for (const table of b.world.tables) {
    for (const field of table.fields) {
      if (field.type !== 'multipleRecordLinks') continue
      if (optString(field, 'linkedTableId') !== b.table.id) continue
      for (const rec of table.records) {
        const cur = linkIds(rec.cells[field.id])
        if (!cur.some((id) => gone.has(id))) continue
        const kept = cur.filter((id) => !gone.has(id))
        if (kept.length > 0) rec.cells[field.id] = kept
        else delete rec.cells[field.id]
        touch(rec, now)
      }
    }
  }
}

export const deleteRecords = guard(async (ctx: Ctx): Promise<Reply> => {
  requireIds(ctx, [['base', 'app']])
  const who = await authenticate(ctx)
  const ids = ctx.query.has('records') ? [] : (listParam(ctx.query, 'records') ?? [])
  if (ids.length === 0) {
    return refuse(badRecords('"records" must be a non-empty array of record IDs.'))
  }
  limited(ids.length, 'deleted')
  const bad = ids.find((id) => !isId('rec', id))
  if (bad !== undefined) return refuse(badRecords(`"${bad}" is not a valid record ID.`))
  const b = await openBatch(ctx, who, false)
  const recs = ids.map((id) => recordIn(b.table, id) ?? refuse(deleteNotFound(id)))
  if (new Set(ids).size < ids.length) {
    return refuse(badRecords('The "records" parameter cannot contain duplicates.'))
  }
  const now = ctx.clock.nowIso()
  remove(b, recs, now)
  await persist(b, now)
  return ok({ records: ids.map((id) => ({ id, deleted: true })) })
})

export const deleteRecord = guard(async (ctx: Ctx): Promise<Reply> => {
  requireIds(ctx, [
    ['base', 'app'],
    ['record', 'rec'],
  ])
  const who = await authenticate(ctx)
  const batch = await openBatch(ctx, who, false)
  const { table, rec } = recordOf(ctx, batch.world)
  const b = { ...batch, table }
  const now = ctx.clock.nowIso()
  remove(b, [rec], now)
  await persist(b, now)
  return ok({ id: rec.id, deleted: true })
})
