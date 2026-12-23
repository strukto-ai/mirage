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

import type { Moment } from 'moment-timezone'
import type { JsonValue } from '../../engine/index.ts'
import { MAX_DEPTH } from './config.ts'
import {
  FormulaError,
  FormulaSyntaxError,
  UnknownFieldsError,
  UnknownFunctionsError,
  compile,
  dateOf,
  dateWritten,
  evaluate,
  stored,
  toText,
  valueOf,
  zoneOf,
} from './formula.ts'
import type { Env, FValue, Value } from './formula.ts'
import { fieldById, fieldByRef, optString, recordIn, tableById } from './store.ts'
import type { FieldRow, RecordRow, TableRow, World } from './store.ts'
import {
  apiError,
  badAttachment,
  badChoice,
  badValue,
  computedField,
  isId,
  refuse,
  unread,
} from './wire.ts'
import type { JsonObject } from './wire.ts'
import { arr, isObject } from '../../engine/index.ts'

// The read-only field types. A write naming one is refused whatever the value.
export const COMPUTED = new Set([
  'formula',
  'rollup',
  'lookup',
  'multipleLookupValues',
  'count',
  'autoNumber',
  'createdTime',
  'lastModifiedTime',
  'createdBy',
  'lastModifiedBy',
  'button',
  'aiText',
  'externalSyncSource',
])

// Of those, the ones this sim DERIVES on every read, so a write elsewhere
// keeps them true: a record's own timestamps and number, a link's count and
// lookups through it, and a formula in the subset formula.ts evaluates. The
// rest (rollup, createdBy, button, ...) render whatever the fixture stored.
export const DERIVED = new Set([
  'formula',
  'multipleLookupValues',
  'count',
  'autoNumber',
  'createdTime',
  'lastModifiedTime',
])

// What the API leaves out of `fields` rather than rendering: "", [], false
// and null. 0 is a value.
export function isEmpty(v: JsonValue | undefined): boolean {
  return (
    v === undefined || v === null || v === '' || v === false || (Array.isArray(v) && v.length === 0)
  )
}

function collaborator(world: World, ref: JsonValue | undefined): JsonValue | undefined {
  if (!isObject(ref) || typeof ref.id !== 'string') return undefined
  const user = world.users.get(ref.id)
  return user === undefined ? undefined : { id: user.id, email: user.email, name: user.name }
}

interface LookedUp {
  linked: TableRow
  target: FieldRow
  records: RecordRow[]
}

function lookedUp(
  world: World,
  table: TableRow,
  rec: RecordRow,
  field: FieldRow,
): LookedUp | undefined {
  const link = fieldById(table, optString(field, 'recordLinkFieldId') ?? '')
  if (link === undefined) return undefined
  const linked = tableById(world, optString(link, 'linkedTableId') ?? '')
  const target =
    linked === undefined
      ? undefined
      : fieldById(linked, optString(field, 'fieldIdInLinkedTable') ?? '')
  const ids = rec.cells[link.id]
  if (linked === undefined || target === undefined) return undefined
  const records = arr(ids).flatMap((id) =>
    typeof id === 'string' ? (recordIn(linked, id) ?? []) : [],
  )
  return { linked, target, records }
}

// An empty cell is left out, except an unchecked box, which is null.
function lookupValues(world: World, seen: LookedUp, depth: number): JsonValue[] {
  const { linked, target, records } = seen
  return records.flatMap<JsonValue>((other) => {
    const v = cellValue(world, linked, other, target, depth + 1)
    if (target.type === 'checkbox') return v ?? null
    return (Array.isArray(v) ? v : [v ?? null]).filter((x) => !isEmpty(x))
  })
}

// The text of a collaborator, a barcode, a button, or an AI cell's `value`,
// which Airtable's docs say a formula reads, and an attachment as `name (url)`.
function objectText(v: JsonObject): string {
  if (typeof v.filename === 'string') return `${v.filename} (${String(v.url)})`
  for (const key of ['name', 'text', 'label', 'value']) {
    const s = v[key]
    if (typeof s === 'string') return s
  }
  return ''
}

// The primary field's text, which is what a linked record reads as inside a
// formula (and what Airtable's UI shows in a link cell).
function primaryText(world: World, tableId: string, id: string, depth: number): string {
  const table = tableById(world, tableId)
  const rec = table === undefined ? undefined : recordIn(table, id)
  const primary = table === undefined ? undefined : fieldById(table, table.primaryFieldId)
  if (table === undefined || rec === undefined || primary === undefined) return id
  return textOf(world, table, rec, primary, depth)
}

function textOf(
  world: World,
  table: TableRow,
  rec: RecordRow,
  field: FieldRow,
  depth: number,
): string {
  return toText(scalar(world, field, cellValue(world, table, rec, field, depth + 1), depth + 1))
}

// A cell as one value, for a sort and for the text of a primary field: arrays join with ", " (a
// link by its records' primary values).
export function scalar(
  world: World,
  field: FieldRow,
  v: JsonValue | undefined,
  depth: number,
): FValue {
  if (v === undefined || v === null) return null
  // A date reads as its midnight-UTC instant, compared and joined alike:
  // `{Due} = "2021-02-02T00:00:00.000Z"` and `{Due} & ""` match a 2021-02-02
  // cell as that text, and `{Due} = "2021-02-02"` does not (MCP-Atlas's
  // recorded search_records, replayed by integ/airtable_atlas.ts, and live
  // Airtable on 2026-09-25).
  if (field.type === 'date' && typeof v === 'string') return `${v}T00:00:00.000Z`
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
  if (!Array.isArray(v)) return objectText(v)
  const parts = itemTexts(world, field, v, depth)
  return parts.length === 0 ? null : parts.join(', ')
}

function itemTexts(world: World, field: FieldRow, v: JsonValue[], depth: number): string[] {
  const linkedTable =
    field.type === 'multipleRecordLinks' ? optString(field, 'linkedTableId') : undefined
  return v
    .map((item) => {
      if (linkedTable !== undefined && typeof item === 'string') {
        return primaryText(world, linkedTable, item, depth)
      }
      if (isObject(item)) return objectText(item)
      return typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean'
        ? toText(item)
        : ''
    })
    .filter((s) => s !== '')
}

// A formula is compiled against the table it lives in, where a reference may
// name a field by id (the vendor's own spelling in options.formula) or by name
// in any case, which `fields` and `sort` do not take.
export function compileIn(table: TableRow, src: string): ReturnType<typeof compile> {
  return compile(src, (ref) => {
    const lower = ref.toLowerCase()
    return (fieldByRef(table, ref) ?? table.fields.find((f) => f.name.toLowerCase() === lower))?.id
  })
}

const DATES = new Set(['date', 'dateTime', 'createdTime', 'lastModifiedTime'])

// The types whose empty cell is BLANK(). Any other empty cell is "" (live
// Airtable on 2026-12-23), so an empty date comes before every date.
const NUMBERS = new Set(['number', 'currency', 'percent', 'duration', 'rollup', 'count'])

// The types whose names a formula reads as one text, and through a lookup too.
const NAMES = new Set(['singleSelect', 'multipleSelects', 'multipleRecordLinks'])

function resultType(field: FieldRow): string | undefined {
  const result = field.options?.result
  return isObject(result) && typeof result.type === 'string' ? result.type : undefined
}

function csv(names: string[]): string {
  return names.map((n) => (/[",\n]/.test(n) ? `"${n.replaceAll('"', '""')}"` : n)).join(', ')
}

function lookupInput(world: World, seen: LookedUp, depth: number): Value {
  const { linked, target, records } = seen
  if (NAMES.has(target.type)) {
    return csv(itemTexts(world, target, lookupValues(world, seen, depth), depth))
  }
  const items = records.flatMap<Value>((other) => {
    const v = formulaInput(world, linked, other, target, depth + 1)
    if (target.type === 'checkbox') return v === true
    return v === null || v === '' ? [] : v
  })
  if (items.length > 0) return items
  return NUMBERS.has(resultType(target) ?? target.type) ? null : ''
}

// A field as a formula reads it. A formula field is evaluated rather than
// rendered, so one that breaks breaks the formula reading it, unless ISERROR()
// catches that (https://support.airtable.com/docs/catching-errors-with-logical-functions).
function formulaInput(
  world: World,
  table: TableRow,
  rec: RecordRow,
  field: FieldRow,
  depth: number,
): Value {
  if (depth > MAX_DEPTH) return null
  const src = field.type === 'formula' ? optString(field, 'formula') : undefined
  if (src !== undefined) {
    return stored(evaluate(compileIn(table, src), envOf(world, table, rec, depth)))
  }
  if (field.type === 'multipleLookupValues') {
    const seen = lookedUp(world, table, rec, field)
    return seen === undefined ? '' : lookupInput(world, seen, depth)
  }
  const cell = cellValue(world, table, rec, field, depth)
  if (Array.isArray(cell) && NAMES.has(field.type)) return csv(itemTexts(world, field, cell, depth))
  const v = scalar(world, field, cell, depth)
  if (v === null) return NUMBERS.has(field.type) ? null : ''
  if (!DATES.has(field.type)) return v
  const zone = field.type === 'dateTime' ? optString(field, 'timeZone') : undefined
  return stored(dateOf(v).tz(zoneOf(zone)))
}

// What a formula reads of a record.
export function envOf(world: World, table: TableRow, rec: RecordRow, depth = 0): Env {
  return {
    record: rec,
    now: world.now,
    value: (id) => {
      const field = fieldById(table, id)
      return field === undefined ? null : formulaInput(world, table, rec, field, depth + 1)
    },
  }
}

// A formula's value as its field shows it. A checkbox value is 1 or 0, or
// "true" or "false" where the field's result is text.
function shown(v: Value, textual: boolean): JsonValue {
  if (Array.isArray(v)) return v.map((x) => (x === null || x === '' ? null : shown(x, textual)))
  if (typeof v === 'object' && v !== null) return v.isValid() ? toText(v) : { error: '#ERROR' }
  if (typeof v === 'number' && !Number.isFinite(v)) return { specialValue: String(v) }
  if (textual) return String(v)
  return typeof v === 'boolean' ? Number(v) : v
}

function formulaValue(
  world: World,
  table: TableRow,
  rec: RecordRow,
  field: FieldRow,
  depth: number,
): JsonValue | undefined {
  const src = optString(field, 'formula')
  if (src === undefined) return undefined
  try {
    const v = evaluate(compileIn(table, src), envOf(world, table, rec, depth))
    if (v === null || v === '') return undefined
    return shown(v, resultType(field) === 'singleLineText')
  } catch (err: unknown) {
    if (
      err instanceof FormulaError ||
      err instanceof FormulaSyntaxError ||
      err instanceof UnknownFieldsError ||
      err instanceof UnknownFunctionsError
    ) {
      return { error: '#ERROR!' }
    }
    throw err
  }
}

// One cell as the API renders it (json cellFormat). Derived fields are
// computed here from the record and its links; everything else is the stored
// value, with a collaborator expanded from its id to the full user.
export function cellValue(
  world: World,
  table: TableRow,
  rec: RecordRow,
  field: FieldRow,
  depth = 0,
): JsonValue | undefined {
  if (depth > MAX_DEPTH) return undefined
  switch (field.type) {
    case 'createdTime':
      return rec.createdTime
    case 'lastModifiedTime':
      return rec.modifiedTime === '' ? undefined : rec.modifiedTime
    case 'autoNumber':
      return rec.autoNumber
    case 'count': {
      const ids = rec.cells[optString(field, 'recordLinkFieldId') ?? '']
      return Array.isArray(ids) ? ids.length : 0
    }
    case 'multipleLookupValues': {
      const seen = lookedUp(world, table, rec, field)
      return seen === undefined ? undefined : lookupValues(world, seen, depth)
    }
    case 'formula':
      return formulaValue(world, table, rec, field, depth)
    case 'singleCollaborator':
      return collaborator(world, rec.cells[field.id])
    case 'multipleCollaborators': {
      const refs = rec.cells[field.id]
      if (!Array.isArray(refs)) return undefined
      const out: JsonValue[] = []
      for (const ref of refs) {
        const user = collaborator(world, ref)
        if (user !== undefined) out.push(user)
      }
      return out
    }
    case 'aiText':
      return rec.cells[field.id] ?? nothingRead(world, table, rec, field, depth)
    default:
      return rec.cells[field.id]
  }
}

// An AI field whose every field to read from is empty, which live Airtable
// shows as an error and not as an empty cell (2026-12-22).
function nothingRead(
  world: World,
  table: TableRow,
  rec: RecordRow,
  field: FieldRow,
  depth: number,
): JsonValue | undefined {
  const refs = field.options?.referencedFieldIds
  if (!Array.isArray(refs) || refs.length === 0) return undefined
  const read = refs.map((id) => (typeof id === 'string' ? fieldById(table, id) : undefined))
  const empty = read.every(
    (f) => f !== undefined && isEmpty(cellValue(world, table, rec, f, depth + 1)),
  )
  return empty
    ? { state: 'error', errorType: 'emptyDependency', value: null, isStale: false }
    : undefined
}

export function renderRecord(
  world: World,
  table: TableRow,
  rec: RecordRow,
  byId: boolean,
  only: ReadonlySet<string> | null = null,
): JsonObject {
  const fields: JsonObject = {}
  for (const field of table.fields) {
    if (only !== null && !only.has(field.id)) continue
    const v = cellValue(world, table, rec, field)
    if (v === undefined || isEmpty(v)) continue
    fields[byId ? field.id : field.name] = v
  }
  return { id: rec.id, createdTime: rec.createdTime, fields }
}

// The write side. `mint` hands out ids for what a write creates (a typecast
// select option, an attachment added by URL) and `create` adds the record a
// typecast link names; `seeding` is afterRows reusing this validation on fixture
// cells, where attachments arrive already whole and a cell Airtable would not
// take from a write ("", a rating of 0, a date with a time) is let in. `lost`
// says an attachment had no address to load it from.
export interface WriteCtx {
  world: World
  typecast: boolean
  mint: (kind: 'sel' | 'att') => string
  create: (table: TableRow, cells: JsonObject) => RecordRow
  seeding: boolean
  lost: boolean
}

function choose(w: WriteCtx, field: FieldRow, name: string): string {
  const choices = field.options?.choices
  const list = arr(choices)
  for (const c of list) if (isObject(c) && c.name === name) return name
  if (!w.typecast) return refuse(badChoice(name))
  const options: JsonObject = field.options ?? {}
  options.choices = [...list, { id: w.mint('sel'), name }]
  field.options = options
  field.dirty = true
  return name
}

// The items of a typecast text: `a, "b, c"` is a and `b, c`.
function split(text: string): string[] {
  return [...text.matchAll(/\s*(?:"((?:[^"]|"")*)"|([^,]*))\s*(?:,|$)/g)]
    .map(([, quoted, bare = '']) => quoted?.replaceAll('""', '"') ?? bare.trim())
    .filter((item) => item !== '')
}

function userRef(w: WriteCtx, field: FieldRow, raw: JsonValue): JsonValue {
  const value = w.typecast && typeof raw === 'string' ? { email: raw } : raw
  if (isObject(value)) {
    if (typeof value.id === 'string' && w.world.users.has(value.id)) return { id: value.id }
    if (typeof value.email === 'string') {
      for (const u of w.world.users.values()) if (u.email === value.email) return { id: u.id }
    }
  }
  return refuse(unread(field.name, 'value', value))
}

function recordNamed(w: WriteCtx, linked: TableRow, name: string): string {
  const primary = fieldById(linked, linked.primaryFieldId)
  if (primary === undefined) return refuse(badValue(linked.name))
  // Live Airtable finds no record by its date, and leaves a date it cannot read empty.
  const dated = primary.type === 'date' || primary.type === 'dateTime'
  const found = dated
    ? undefined
    : linked.records.find((r) => textOf(w.world, linked, r, primary, 0) === name)
  if (found !== undefined) return found.id
  const unnamed = dated && !dateIn(w, primary, name).isValid()
  const cell = unnamed ? undefined : coerce(w, primary, name, undefined)
  return w.create(linked, cell === undefined ? {} : { [primary.id]: cell }).id
}

function recordLinks(w: WriteCtx, field: FieldRow, value: JsonValue): JsonValue | undefined {
  const raw = w.typecast && typeof value === 'string' ? split(value) : value
  const linked = tableById(w.world, optString(field, 'linkedTableId') ?? '')
  const bad = (type: string, message: string): never => refuse(apiError(422, type, message))
  if (!Array.isArray(raw) || linked === undefined) {
    return bad('INVALID_VALUE_FOR_COLUMN', 'Value is not an array of record IDs.')
  }
  const out = raw.map((item) => {
    if (typeof item === 'string' && isId('rec', item)) {
      if (recordIn(linked, item) !== undefined) return item
      return bad('ROW_DOES_NOT_EXIST', `Record ID ${item} does not exist`)
    }
    if (w.typecast && typeof item === 'string') return recordNamed(w, linked, item)
    const shown = typeof item === 'string' ? item : JSON.stringify(item)
    return bad('INVALID_RECORD_ID', `Value "${shown}" is not a valid record ID.`)
  })
  if (new Set(out).size < out.length) {
    if (w.typecast || w.seeding) return [...new Set(out)]
    return bad(
      'INVALID_VALUE_FOR_COLUMN',
      `Value "${out.join(',')}" contains duplicate value. Each record ID must appear only once`,
    )
  }
  return out.length === 0 ? undefined : out
}

function lastSegment(url: string): string {
  try {
    const parts = new URL(url).pathname.split('/').filter((p) => p !== '')
    return decodeURIComponent(parts[parts.length - 1] ?? 'attachment')
  } catch {
    return 'attachment'
  }
}

// An attachment write lists the attachments the cell should END with: an
// existing one by its id (kept as it is), a new one by url (and optional
// filename). One whose url is none is left out, and the write goes through. What
// is no list clears the cell. A fixture's are whole objects and kept verbatim.
function attachments(
  w: WriteCtx,
  field: FieldRow,
  value: JsonValue,
  current: JsonValue | undefined,
): JsonValue | undefined {
  if (typeof value === 'string')
    return refuse(
      apiError(
        422,
        'INVALID_ATTACHMENT_OBJECT',
        `Invalid attachment for field ${field.name}: parameters must be objects, not strings`,
      ),
    )
  if (!Array.isArray(value)) return w.seeding ? refuse(badValue(field.name)) : undefined
  const existing = arr(current).filter(isObject)
  const out: JsonValue[] = []
  for (const item of value) {
    if (!isObject(item)) return refuse(badAttachment(field.name, item))
    if (w.seeding) {
      const whole =
        typeof item.id === 'string' &&
        isId('att', item.id) &&
        typeof item.url === 'string' &&
        typeof item.filename === 'string'
      if (!whole) return refuse(badValue(field.name))
      out.push(item)
      continue
    }
    if (typeof item.id === 'string') {
      const kept = existing.find((a) => a.id === item.id)
      if (kept === undefined) return refuse(badAttachment(field.name, item))
      out.push(kept)
      continue
    }
    if (typeof item.url !== 'string') return refuse(badAttachment(field.name, item))
    if (!/^https?:/i.test(item.url) || !URL.canParse(item.url)) {
      w.lost = true
      continue
    }
    const filename = typeof item.filename === 'string' ? item.filename : lastSegment(item.url)
    out.push({ id: w.mint('att'), url: item.url, filename })
  }
  return out.length === 0 ? undefined : out
}

// Typecast turns a number into a long text and into no other.
function text(w: WriteCtx, field: FieldRow, value: JsonValue): JsonValue | undefined {
  if (typeof value === 'string') return value === '' ? undefined : value
  const long = field.type === 'multilineText' || field.type === 'richText'
  if (long && w.typecast && ['number', 'boolean'].includes(typeof value)) return String(value)
  return refuse(long ? unread(field.name, 'value', value) : badValue(field.name))
}

// Typecast reads the digits of a text, whatever stands between them, and clears
// the cell when there are none; an h:mm duration counts its last part in minutes.
function num(w: WriteCtx, field: FieldRow, value: JsonValue): JsonValue | undefined {
  let n = value
  if (w.typecast && typeof value === 'string') {
    if (!/\d/.test(value)) return undefined
    if (field.type === 'duration') {
      const parts = value.replaceAll('-', '').split(':')
      const total = parts.reduce((sum, part) => sum * 60 + (/\d/.test(part) ? valueOf(part) : 0), 0)
      const unit = optString(field, 'durationFormat') === 'h:mm' ? 60 : 1
      n = total * (value.trim().startsWith('-') ? -unit : unit)
    } else {
      n = valueOf(value.replaceAll('%', '')) / (field.type === 'percent' ? 100 : 1)
    }
  }
  if (typeof n !== 'number' || !Number.isFinite(n)) return refuse(badValue(field.name))
  const max = field.options?.max
  const rated = Number.isInteger(n) && n >= 1 && (typeof max !== 'number' || n <= max)
  return field.type === 'rating' && !rated && !w.seeding ? refuse(badValue(field.name)) : n
}

function checkbox(w: WriteCtx, field: FieldRow, value: JsonValue): JsonValue | undefined {
  if (typeof value === 'boolean') return value ? true : undefined
  if (!w.typecast || typeof value !== 'string') return refuse(badValue(field.name))
  return ['false', '0', 'no', ''].includes(value.trim().toLowerCase()) ? undefined : true
}

function dateIn(w: WriteCtx, field: FieldRow, value: string): Moment {
  const zone = field.type === 'dateTime' ? zoneOf(optString(field, 'timeZone')) : 'UTC'
  const format = field.options?.dateFormat
  const name = isObject(format) && typeof format.name === 'string' ? format.name : 'local'
  return dateWritten(value, zone, w.typecast ? name : undefined)
}

// A date takes a time only at midnight UTC, or drops it with typecast; one that
// names no zone is in the field's.
function date(w: WriteCtx, field: FieldRow, value: JsonValue): JsonValue | undefined {
  if (value === '' && w.typecast) return undefined
  if (typeof value !== 'string') {
    return refuse(w.typecast ? unread(field.name, 'date value', value) : badValue(field.name))
  }
  const at = dateIn(w, field, value)
  if (!at.isValid()) return refuse(unread(field.name, 'date value', value))
  const iso = at.toISOString()
  if (field.type === 'dateTime') return iso
  if (!w.typecast && !w.seeding && !iso.endsWith('T00:00:00.000Z'))
    return refuse(badValue(field.name))
  return iso.slice(0, 10)
}

// A cell as a write STORES it, or undefined to clear it. Null clears any
// writable field, and so do "" for a text, [] and false. What each type
// refuses and typecast turns into is from live Airtable (selftest_writes.ts).
export function coerce(
  w: WriteCtx,
  field: FieldRow,
  value: JsonValue,
  current: JsonValue | undefined,
): JsonValue | undefined {
  if (COMPUTED.has(field.type)) {
    // Live Airtable does not call an AI field computed.
    return refuse(field.type === 'aiText' ? badValue(field.name) : computedField(field.name))
  }
  if (value === null || (w.seeding && value === '')) return undefined
  switch (field.type) {
    case 'singleLineText':
    case 'multilineText':
    case 'richText':
    case 'email':
    case 'url':
    case 'phoneNumber':
      return text(w, field, value)
    case 'number':
    case 'percent':
    case 'currency':
    case 'duration':
    case 'rating':
      return num(w, field, value)
    case 'checkbox':
      return checkbox(w, field, value)
    case 'singleSelect':
      if (typeof value !== 'string') return refuse(unread(field.name, 'value'))
      return value === '' && w.typecast ? undefined : choose(w, field, value)
    case 'multipleSelects': {
      const names = w.typecast && typeof value === 'string' ? split(value) : value
      if (!Array.isArray(names)) return refuse(unread(field.name, 'value'))
      const out = new Set<string>()
      for (const name of names) {
        if (typeof name !== 'string') return refuse(unread(field.name, 'value'))
        out.add(choose(w, field, name))
      }
      return out.size === 0 ? undefined : [...out]
    }
    case 'date':
    case 'dateTime':
      return date(w, field, value)
    case 'singleCollaborator':
      return userRef(w, field, value)
    case 'multipleCollaborators': {
      if (!Array.isArray(value)) return refuse(badValue(field.name))
      const out = value.map((v) => userRef(w, field, v))
      return out.length === 0 ? undefined : out
    }
    case 'multipleRecordLinks':
      return recordLinks(w, field, value)
    case 'multipleAttachments':
      return attachments(w, field, value, current)
    case 'barcode':
      if (!isObject(value) || typeof value.text !== 'string') return refuse(badValue(field.name))
      return value
    default:
      return refuse(badValue(field.name))
  }
}
