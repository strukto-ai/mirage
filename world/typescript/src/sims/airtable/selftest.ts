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

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { ANNOUNCE_RE, loadFixture, start, writeFixture } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { airtableSim } from './sim.ts'
import { compile, evaluate, toText } from './formula.ts'
import {
  LIVE_FIELD_FORMULAS,
  LIVE_FORMULAS,
  LIVE_ITEMS,
  LIVE_RELEASES,
} from './selftest_formulas.ts'
import { LIVE_WRITES } from './selftest_writes.ts'
import { mintedId as NEW } from './writes.ts'
import { fixtures } from '../../paths.ts'
import { announced, check, passed, serving, urlIn } from '../../testkit.ts'

const FIXTURES = fixtures()

// Every route the sim serves and every refusal it answers, against the v1
// fixture, each in its own run so no section sees another's writes. The error
// bodies are compared whole: a battery case prints them, and a reworded one is
// a behaviour change.

type Json = Record<string, JsonValue>

const FULL = 'patIntegFullAccess.fake'
const ROADMAP_ONLY = 'patIntegRoadmapOnly.fake'
const ROADMAP = 'appRoadmapBase001'
const OPS = 'appOpsFinance0002'
const ARCHIVE = 'appArchive0000003'
const FEATURES = 'tblFeatures000001'
const RELEASES = 'tblReleases000002'
const ADA = 'usrAdaPark0000001'
const BEN = 'usrBenOrtiz000002'

const F = (n: number): string => `recFeat${String(n).padStart(10, '0')}`
const REL = (n: number): string => `recRel${String(n).padStart(11, '0')}`

const NOT_FOUND = { error: 'NOT_FOUND' }
const AUTH = { error: { type: 'AUTHENTICATION_REQUIRED', message: 'Authentication required' } }
const MODEL = {
  error: {
    type: 'INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND',
    message:
      'Invalid permissions, or the requested model was not found. Check that both your user and your token have the required permissions, and that the model names and/or ids are correct.',
  },
}
const PERMISSION = {
  error: {
    type: 'INVALID_PERMISSIONS',
    message: 'You are not permitted to perform this operation',
  },
}
const INVALID = {
  error: {
    type: 'INVALID_REQUEST_UNKNOWN',
    message: 'Invalid request: parameter validation failed. Check your request data.',
  },
}
const BODY = { error: { type: 'INVALID_REQUEST_BODY', message: 'Could not parse request body' } }
const MISSING_ID = 'recZZZZZZZZZZZZZZ'
const ROW_MISSING = {
  error: {
    type: 'ROW_DOES_NOT_EXIST',
    message: `Record ID ${MISSING_ID} does not exist in this table`,
  },
}
const DELETE_MISSING = {
  error: { type: 'NOT_FOUND', message: `Could not find a record with ID "${MISSING_ID}".` },
}
const BAD_PARENT = {
  error: {
    type: 'INVALID_ROOT_ROW_COMMENT',
    message: 'The specified parent comment does not exist or is itself a reply.',
  },
}
const COMMENT_MISSING = { error: { type: 'ROW_COMMENT_DOES_NOT_EXIST' } }
const fault = (type: string, message: string): Json => ({ error: { type, message } })
const badRecords = (message: string): Json => fault('INVALID_RECORDS', message)
const UPDATE_RECORDS = badRecords(
  'You must provide an array of up to 25 record objects, each with an "id" ID field and a "fields" object for cell values.',
)
const NO_RECORDS = badRecords('At least one record is required.')
const TWICE = badRecords('You cannot update the same record multiple times in a single request.')
const DELETE_RECORDS = badRecords('"records" must be a non-empty array of record IDs.')
const NO_FIELDS = fault(
  'INVALID_REQUEST_MISSING_FIELDS',
  'Could not find field "fields" in the request body',
)
const badCell = (message: string): Json => fault('INVALID_VALUE_FOR_COLUMN', message)
const unknownField = (name: string): Json => ({
  error: { type: 'UNKNOWN_FIELD_NAME', message: `Unknown field name: "${name}"` },
})
const computed = (name: string): Json => ({
  error: {
    type: 'INVALID_VALUE_FOR_COLUMN',
    message: `Field "${name}" cannot accept a value because the field is computed`,
  },
})
const badValue = (name: string): Json => ({
  error: {
    type: 'INVALID_VALUE_FOR_COLUMN',
    message: `Field "${name}" cannot accept the provided value`,
  },
})
const badChoice = (v: string): Json => ({
  error: {
    type: 'INVALID_MULTIPLE_CHOICE_OPTIONS',
    message: `Insufficient permissions to create new select option "${JSON.stringify(v)}"`,
  },
})
const badOffset = (v: string): Json => ({
  error: { type: 'INVALID_OFFSET_VALUE', message: `The value of offset ${v} is invalid` },
})
const NO_ITERATOR = { error: { type: 'LIST_RECORDS_ITERATOR_NOT_AVAILABLE' } }
const PAGE_SIZE_RANGE = {
  error: {
    type: 'INVALID_PAGE_SIZE_ARGUMENT',
    message: 'Page size argument should be between 0 and 100',
  },
}
const STRING_FORMAT = {
  error: {
    type: 'INVALID_REQUEST',
    message: 'timeZone and userLocale must be specified when using the string cellFormat',
  },
}
const noView = (v: string): Json => ({
  error: { type: 'VIEW_NAME_NOT_FOUND', message: `View ${v} not found` },
})
const VIEW_ID_MISSING = {
  error: { type: 'VIEW_ID_NOT_FOUND', message: 'View viwZZZZZZZZZZZZZZ not found' },
}
const FOREIGN_VIEW = { error: { type: 'FAILED_STATE_CHECK' } }
const invalidFormula = (detail: string): Json => ({
  error: {
    type: 'INVALID_FILTER_BY_FORMULA',
    message: `The formula for filtering records is invalid: ${detail}`,
  },
})
const FORMULA_INVALID = invalidFormula('Invalid formula. Please check your formula text.')
const formulaUnknown = (names: string): Json => invalidFormula(`Unknown field names: ${names}`)

function eq(name: string, got: JsonValue | undefined, want: JsonValue | undefined): void {
  const same = isDeepStrictEqual(got, want)
  check(name, same, same ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`)
}

interface Res {
  status: number
  body: JsonValue
  type: string | null
}

interface Opts {
  method?: string
  token?: string | null
  auth?: string
  json?: JsonValue
  raw?: string
  contentType?: string
}

async function http(url: string, opts: Opts = {}): Promise<Res> {
  const headers: Record<string, string> = {}
  const token = opts.token === undefined ? FULL : opts.token
  if (token !== null) headers.Authorization = `Bearer ${token}`
  if (opts.auth !== undefined) headers.Authorization = opts.auth
  let body: string | undefined
  if (opts.json !== undefined) {
    body = JSON.stringify(opts.json)
    headers['Content-Type'] = 'application/json'
  } else if (opts.raw !== undefined) {
    body = opts.raw
    if (opts.contentType !== undefined) headers['Content-Type'] = opts.contentType
  }
  const r = await fetch(url, {
    method: opts.method ?? 'GET',
    headers,
    ...(body === undefined ? {} : { body }),
  })
  const text = await r.text()
  return {
    status: r.status,
    body: text === '' ? null : (JSON.parse(text) as JsonValue),
    type: r.headers.get('content-type'),
  }
}

// Asserts status and body together, so a failure shows both.
async function expect(
  name: string,
  url: string,
  opts: Opts,
  status: number,
  want: JsonValue,
): Promise<void> {
  const r = await http(url, opts)
  eq(name, { status: r.status, body: r.body }, { status, body: want })
}

function obj(v: JsonValue | undefined): Json {
  if (typeof v !== 'object' || v === null || Array.isArray(v))
    throw new Error(`not an object: ${JSON.stringify(v)}`)
  return v
}

function list(v: JsonValue | undefined): JsonValue[] {
  if (!Array.isArray(v)) throw new Error(`not a list: ${JSON.stringify(v)}`)
  return v
}

function qs(params: Array<[string, string]>): string {
  return params.length === 0 ? '' : `?${new URLSearchParams(params).toString()}`
}

function ids(records: JsonValue[]): string[] {
  return records.map((r) => String(obj(r).id))
}

interface Pages {
  ids: string[]
  sizes: number[]
  records: Json[]
  lastOffset: JsonValue | undefined
}

// Follows `offset` to the end, re-sending the same parameters each time, as a
// client does.
async function listAll(
  url: string,
  params: Array<[string, string]> = [],
  token = FULL,
): Promise<Pages> {
  const out: Pages = { ids: [], sizes: [], records: [], lastOffset: undefined }
  let offset: string | undefined
  for (let guardPages = 0; guardPages < 50; guardPages += 1) {
    const page = await http(
      `${url}${qs(offset === undefined ? params : [...params, ['offset', offset]])}`,
      { token },
    )
    if (page.status !== 200)
      throw new Error(`list ${url} answered ${String(page.status)} ${JSON.stringify(page.body)}`)
    const body = obj(page.body)
    const records = list(body.records).map(obj)
    out.sizes.push(records.length)
    out.records.push(...records)
    out.ids.push(...ids(records))
    out.lastOffset = body.offset
    if (typeof body.offset !== 'string') return out
    offset = body.offset
  }
  throw new Error('pagination did not terminate')
}

async function reset(origin: string, run: string, body: JsonValue = {}): Promise<Res> {
  const r = await http(`${origin}/_run/${run}/reset`, { method: 'POST', json: body, token: null })
  if (r.status !== 200)
    throw new Error(`reset ${run}: ${String(r.status)} ${JSON.stringify(r.body)}`)
  return r
}

function fieldsOf(record: JsonValue | undefined): Json {
  return obj(obj(record).fields)
}

async function meta(origin: string): Promise<void> {
  const v0 = `${origin}/_run/meta/v0`
  await reset(origin, 'meta')
  await expect('whoami names the token owner', `${v0}/meta/whoami`, {}, 200, {
    id: ADA,
    email: 'ada@example.com',
  })
  await expect(
    'whoami for the restricted token',
    `${v0}/meta/whoami`,
    { token: ROADMAP_ONLY },
    200,
    {
      id: BEN,
      email: 'ben@example.com',
    },
  )
  await expect('no token is 401', `${v0}/meta/bases`, { token: null }, 401, AUTH)
  await expect('an unknown token is 401', `${v0}/meta/bases`, { token: 'patNope.fake' }, 401, AUTH)
  await expect('a Basic header is 401', `${v0}/meta/bases`, { auth: `Basic ${FULL}` }, 401, AUTH)
  await expect('list bases, full token', `${v0}/meta/bases`, {}, 200, {
    bases: [
      { id: ROADMAP, name: 'Product Roadmap', permissionLevel: 'create' },
      { id: OPS, name: 'Ops / Finance ✓', permissionLevel: 'edit' },
      { id: ARCHIVE, name: 'Archive', permissionLevel: 'read' },
    ],
  })
  await expect(
    'list bases, restricted token sees its grant only',
    `${v0}/meta/bases`,
    { token: ROADMAP_ONLY },
    200,
    {
      bases: [{ id: ROADMAP, name: 'Product Roadmap', permissionLevel: 'create' }],
    },
  )
  await expect('a garbage bases offset is refused', `${v0}/meta/bases?offset=zzz`, {}, 422, INVALID)
  await expect(
    'a bases offset never handed out names no iterator',
    `${v0}/meta/bases${qs([['offset', 'itrZZZZZZZZZZZZZZ/appZZZZZZZZZZZZZZ']])}`,
    {},
    422,
    { error: { type: 'LIST_BASES_ITERATOR_NOT_AVAILABLE' } },
  )
  for (const path of ['bases?offset=', 'bases?x=1', 'whoami?x=1', `bases/${ROADMAP}/tables?x=1`]) {
    eq(
      `an unknown or empty parameter is ignored: ${path}`,
      (await http(`${v0}/meta/${path}`)).status,
      200,
    )
  }
  await expect(
    'the scheme is Bearer, in that case',
    `${v0}/meta/bases`,
    { auth: `bearer ${FULL}` },
    401,
    AUTH,
  )
  await expect(
    'an unknown base comes before a bad include',
    `${v0}/meta/bases/appZZZZZZZZZZZZZZ/tables?include[]=x`,
    {},
    403,
    MODEL,
  )

  const r = await http(`${v0}/meta/bases`)
  eq('responses are json; charset=utf-8', r.type, 'application/json; charset=utf-8')

  const schema = obj((await http(`${v0}/meta/bases/${ROADMAP}/tables`)).body)
  const tables = list(schema.tables).map(obj)
  eq(
    'schema lists the tables in order',
    tables.map((t) => t.name ?? null),
    ['Features', 'Releases', 'Backlog'],
  )
  const features = tables[0] ?? {}
  eq(
    'a table renders id, name, description, primaryFieldId, fields, views',
    Object.keys(features),
    ['id', 'name', 'description', 'primaryFieldId', 'fields', 'views'],
  )
  eq('Features primary field', features.primaryFieldId, 'fldFeatName000001')
  const fields = list(features.fields).map(obj)
  eq(
    'Features field names, in order',
    fields.map((f) => f.name ?? null),
    [
      'Name',
      'Notes',
      'Status',
      'Tags',
      'Priority',
      'Shipped',
      'Due',
      'Kickoff',
      'Owner',
      'Release',
      'Mockups',
      'Ticket',
      'Created',
      'Number',
      'Release date',
      'Last modified',
    ],
  )
  eq('a field renders type and options ahead of id and name', Object.keys(fields[2] ?? {}), [
    'type',
    'options',
    'id',
    'name',
  ])
  eq('a field with a description and no options', fields[0], {
    id: 'fldFeatName000001',
    name: 'Name',
    type: 'singleLineText',
    description: 'Short feature title',
  })
  eq('a formula field carries its options', fields[11], {
    id: 'fldFeatTicket0012',
    name: 'Ticket',
    type: 'formula',
    options: {
      formula: '"FT-" & {fldFeatNumber0014}',
      isValid: true,
      referencedFieldIds: ['fldFeatNumber0014'],
      result: { type: 'singleLineText' },
    },
  })
  eq('views carry no visibleFieldIds unless asked', features.views, [
    { id: 'viwFeatGrid000001', name: 'Grid view', type: 'grid' },
    { id: 'viwFeatDone000002', name: 'Done', type: 'grid' },
    { id: 'viwFeatByOwner003', name: 'By owner / priority', type: 'kanban' },
  ])
  const withVisible = obj(
    (await http(`${v0}/meta/bases/${ROADMAP}/tables${qs([['include[]', 'visibleFieldIds']])}`))
      .body,
  )
  const views = list(obj(list(withVisible.tables)[0]).views).map(obj)
  eq('a grid view with no list shows every field', list(views[0]?.visibleFieldIds).length, 16)
  eq('a grid view lists its visible fields', views[1]?.visibleFieldIds, [
    'fldFeatName000001',
    'fldFeatStatus0003',
    'fldFeatPriority05',
    'fldFeatShipped006',
    'fldFeatOwner00009',
  ])
  eq('a kanban view never carries visibleFieldIds', views[2]?.visibleFieldIds, undefined)
  await expect(
    'include takes only visibleFieldIds',
    `${v0}/meta/bases/${ROADMAP}/tables?include[]=x`,
    {},
    422,
    INVALID,
  )
  await expect(
    'a malformed base id is 404 before auth',
    `${v0}/meta/bases/appShort/tables`,
    { token: null },
    404,
    NOT_FOUND,
  )
  await expect(
    'an unknown base is 403',
    `${v0}/meta/bases/appZZZZZZZZZZZZZZ/tables`,
    {},
    403,
    MODEL,
  )
  await expect(
    'an ungranted base is the same 403',
    `${v0}/meta/bases/${OPS}/tables`,
    { token: ROADMAP_ONLY },
    403,
    MODEL,
  )
  const ops = obj((await http(`${v0}/meta/bases/${OPS}/tables`)).body)
  eq(
    'a table name may hold a slash',
    list(ops.tables).map((t) => obj(t).name ?? null),
    ['Q3 / Budget'],
  )
}

async function reads(origin: string): Promise<void> {
  const v0 = `${origin}/_run/reads/v0`
  const features = `${v0}/${ROADMAP}/${FEATURES}`
  await reset(origin, 'reads')
  const all = await listAll(features)
  eq(
    'with no view, records come in record-id order, paged by the fixture pageCap',
    all.ids,
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(F),
  )
  eq('pageCap 4 splits ten records 4/4/2', all.sizes, [4, 4, 2])
  eq('the last page carries no offset', all.lastOffset, undefined)
  const first = obj((await http(features)).body)
  check(
    "a page offset is an iterator and the page's last record",
    /^itr[0-9A-Za-z]{14}\/rec[0-9A-Za-z]{14}$/.test(String(first.offset)) &&
      String(first.offset).endsWith(`/${F(4)}`),
    String(first.offset),
  )
  const byName = await listAll(`${v0}/${ROADMAP}/Features`)
  eq('a table is reachable by name', byName.ids, all.ids)
  const lower = await listAll(`${v0}/${ROADMAP}/features`)
  eq('a table name matches in any case', lower.ids, all.ids)
  const backlog = await listAll(`${v0}/${ROADMAP}/Backlog`)
  eq('Backlog holds 25 records over seven pages', backlog.sizes, [4, 4, 4, 4, 4, 4, 1])
  const capped = await listAll(`${v0}/${ROADMAP}/Backlog`, [['maxRecords', '21']])
  eq('maxRecords caps the total across pages', capped.sizes, [4, 4, 4, 4, 4, 1])
  eq('no offset once maxRecords is reached', capped.lastOffset, undefined)
  const three = obj((await http(`${v0}/${ROADMAP}/Backlog${qs([['maxRecords', '3']])}`)).body)
  eq('maxRecords below a page', [list(three.records).length, three.offset ?? null], [3, null])
  const small = await listAll(features, [['pageSize', '3']])
  eq('pageSize below the cap', small.sizes, [3, 3, 3, 1])
  for (const bad of ['-1', '101', '100.5']) {
    await expect(
      `pageSize=${bad} is refused`,
      `${features}?pageSize=${bad}`,
      {},
      422,
      PAGE_SIZE_RANGE,
    )
  }
  await expect('pageSize=0 is an empty page', `${features}?pageSize=0`, {}, 200, { records: [] })
  const sized: Array<[string, number]> = [
    ['pageSize=x', 4],
    ['pageSize=', 4],
    ['pageSize=2&pageSize=3', 4],
    ['pageSize=2.5', 2],
    ['maxRecords=0', 0],
    ['maxRecords=', 4],
    ['maxRecords=x', 4],
    ['maxRecords=2.9', 2],
    ['maxRecords=-8', 2],
    ['colour=red', 4],
    ['view=', 4],
    ['offset=', 4],
    ['sort=', 4],
    ['fields=', 4],
    ['fields=Name&fields[]=Status', 4],
    ['sort[][field]=Name', 4],
    ['cellFormat=', 4],
  ]
  for (const [query, want] of sized) {
    const page = obj((await http(`${features}?${query}`)).body)
    eq(`${query} answers ${String(want)} records`, list(page.records).length, want)
  }
  await expect('a garbage offset is refused', `${features}?offset=nope`, {}, 422, badOffset('nope'))
  await expect(
    'an offset of the wrong kind is refused',
    `${features}${qs([['offset', 'itr00000000000004/appRoadmapBase001']])}`,
    {},
    422,
    badOffset('itr00000000000004/appRoadmapBase001'),
  )
  await expect(
    'an offset of an iterator never handed out',
    `${features}${qs([['offset', 'itr00000000000004/recFeat0000000004']])}`,
    {},
    422,
    NO_ITERATOR,
  )
  const [iterator = ''] = String(first.offset).split('/')
  await expect(
    'an offset past a record the listing never held',
    `${features}${qs([['offset', `${iterator}/${MISSING_ID}`]])}`,
    {},
    422,
    NO_ITERATOR,
  )
  await expect(
    "an offset of another table's listing",
    `${v0}/${ROADMAP}/Backlog${qs([['offset', String(first.offset)]])}`,
    {},
    422,
    NO_ITERATOR,
  )
  const maybe = obj((await http(`${features}?returnFieldsByFieldId=maybe`)).body)
  eq(
    'a boolean that is neither true nor 1 is false',
    fieldsOf(list(maybe.records)[0]).Name,
    'Full-text search',
  )
  const cased = obj((await http(`${features}?returnFieldsByFieldId=TRUE`)).body)
  eq(
    'a boolean is true in any case',
    fieldsOf(list(cased.records)[0]).fldFeatName000001,
    'Full-text search',
  )
  await expect(
    'a formula of spaces is refused, where an empty one is none',
    `${features}?filterByFormula=%20`,
    {},
    422,
    FORMULA_INVALID,
  )
  await http(`${features}?pageSize=1`)
  const named = [
    ['fields[]', 'Name'],
    ['pageSize', '1'],
  ] satisfies Array<[string, string]>
  const start = obj((await http(`${features}${qs(named)}`)).body)
  const next = obj(
    (await http(`${features}${qs([['offset', String(start.offset)], ...named])}`)).body,
  )
  eq(
    'two listings of the same records keep their own fields',
    Object.keys(fieldsOf(list(next.records)[0])),
    ['Name'],
  )
  const pinned = obj(
    (
      await http(
        `${features}${qs([
          ['view', 'Done'],
          ['sort[0][field]', 'Name'],
          ['fields[]', 'Name'],
          ['maxRecords', '3'],
          ['pageSize', '1'],
        ])}`,
      )
    ).body,
  )
  const rest = (extra: Array<[string, string]>): Promise<Res> =>
    http(`${features}${qs([['offset', String(pinned.offset)], ...extra])}`)
  eq('an offset alone goes on with the first request', (await rest([])).body, {
    records: [
      { id: F(1), createdTime: '2026-04-01T09:00:00.000Z', fields: { Name: 'Full-text search' } },
      { id: F(7), createdTime: '2026-04-07T09:00:00.000Z', fields: { Name: 'Onboarding tour' } },
    ],
  })
  eq(
    'a later page reads its own pageSize and returnFieldsByFieldId, and no other parameter',
    list(
      obj(
        (
          await rest([
            ['view', 'By owner / priority'],
            ['maxRecords', '1'],
            ['filterByFormula', '0'],
            ['fields[]', 'Status'],
            ['pageSize', '1'],
            ['returnFieldsByFieldId', '1'],
          ])
        ).body,
      ).records,
    ).map(fieldsOf),
    [{ fldFeatName000001: 'Full-text search' }],
  )
  eq('a later page still checks them', (await rest([['view', 'Nope']])).body, noView('Nope'))
  await expect(
    'cellFormat=string needs a zone and a locale',
    `${features}?cellFormat=string&timeZone=UTC`,
    {},
    422,
    STRING_FORMAT,
  )
  await expect(
    'cellFormat=string is not modelled',
    `${features}?cellFormat=string&timeZone=UTC&userLocale=en`,
    {},
    422,
    INVALID,
  )
  for (const bad of [
    'fields=Name',
    'fields[x]=Name',
    'sort=Name',
    'sort[field]=Name',
    'sort[0][field]=Name&sort[0][x]=1',
    'sort[0][field]=Name&sort[0][direction]=',
    'sort[][field]=Name&sort[][field]=Status',
    'view=Done&view=Done',
    'offset=a&offset=b',
    'filterByFormula=1&filterByFormula=1',
    'cellFormat=json&cellFormat=json',
  ]) {
    await expect(`${bad} is refused`, `${features}?${bad}`, {}, 422, INVALID)
  }
  // What each pair answers says which of the two is checked first.
  const both: Array<[string, Json]> = [
    ['cellFormat=string&pageSize=101', STRING_FORMAT],
    ['fields=Name&pageSize=101', INVALID],
    ['pageSize=101&offset=x', PAGE_SIZE_RANGE],
    ['offset=x&view=Nope', badOffset('x')],
    ['view=Nope&sort[0][field]=Zip', noView('Nope')],
    ['sort[0][field]=Zip&fields[]=Nope', unknownField('Zip')],
    ['fields[]=Nope&filterByFormula=1%2B', unknownField('Nope')],
  ]
  for (const [query, want] of both) {
    await expect(`the first refusal of ${query}`, `${features}?${query}`, {}, 422, want)
  }
  await expect(
    'an unknown table comes before its parameters',
    `${v0}/${ROADMAP}/Nope?pageSize=101&fields=x`,
    {},
    403,
    MODEL,
  )
  await expect(
    'but after cellFormat=string with no zone',
    `${v0}/${ROADMAP}/Nope?cellFormat=string`,
    {},
    422,
    STRING_FORMAT,
  )
  for (const [method, path] of [
    ['GET', 'meta/whoami'],
    ['GET', 'meta/bases'],
    ['GET', `meta/bases/${ROADMAP}/tables`],
    ['GET', `${ROADMAP}/${FEATURES}`],
    ['GET', `${ROADMAP}/${FEATURES}/${F(1)}`],
    ['POST', `${ROADMAP}/${FEATURES}/listRecords`],
  ] as const) {
    const [bare, slash] = [
      await http(`${v0}/${path}`, { method }),
      await http(`${v0}/${path}/`, { method }),
    ]
    eq(
      `${method} ${path}/ answers as without the slash`,
      [slash.status, slash.body],
      [200, bare.body],
    )
  }
  await expect('an unknown table name is 403', `${v0}/${ROADMAP}/Nope`, {}, 403, MODEL)
  await expect('an unknown table id is 403', `${v0}/${ROADMAP}/tblZZZZZZZZZZZZZZ`, {}, 403, MODEL)
  await expect(
    'a malformed base id is 404 before auth',
    `${v0}/appShort/Features`,
    { token: null },
    404,
    NOT_FOUND,
  )
  await expect(
    'an ungranted base is 403 for records too',
    `${v0}/${OPS}/Q3 %2F Budget`,
    { token: ROADMAP_ONLY },
    403,
    MODEL,
  )

  const done = await listAll(features, [['view', 'Done']])
  eq('a view filters and sorts (Status = Done, Priority desc, ties by order)', done.ids, [
    F(1),
    F(8),
    F(7),
    F(3),
  ])
  eq(
    'a view is reachable by id',
    (await listAll(features, [['view', 'viwFeatDone000002']])).ids,
    done.ids,
  )
  const kanban = await listAll(features, [['view', 'By owner / priority']])
  eq('a two-key view sort, empty owners first', kanban.ids, [5, 9, 1, 8, 4, 6, 2, 10, 7, 3].map(F))
  await expect('an unknown view is refused', `${features}?view=Nope`, {}, 422, noView('Nope'))
  await expect(
    'an unknown view id is refused as an id',
    `${features}?view=viwZZZZZZZZZZZZZZ`,
    {},
    422,
    VIEW_ID_MISSING,
  )
  await expect(
    "another table's view id fails the state check",
    `${features}?view=viwRelGrid0000001`,
    {},
    422,
    FOREIGN_VIEW,
  )
  const resorted = await listAll(features, [
    ['view', 'Done'],
    ['sort[0][field]', 'Name'],
  ])
  eq('sort overrides the view order but keeps its filter', resorted.ids, [F(3), F(1), F(7), F(8)])
  const priority = await listAll(features, [
    ['sort[0][field]', 'Priority'],
    ['sort[0][direction]', 'desc'],
  ])
  eq('sort desc puts empty cells last', priority.ids, [1, 8, 4, 6, 2, 7, 3, 10, 5, 9].map(F))
  const status = await listAll(features, [['sort[0][field]', 'fldFeatStatus0003']])
  eq(
    'a select sorts by option order, empty first',
    status.ids,
    [9, 4, 5, 10, 2, 6, 1, 3, 7, 8].map(F),
  )
  await expect(
    'a sort on an unknown field is refused',
    `${features}${qs([['sort[0][field]', 'Nope']])}`,
    {},
    422,
    unknownField('Nope'),
  )
  await expect(
    'a sort direction outside asc/desc is refused',
    `${features}${qs([
      ['sort[0][field]', 'Name'],
      ['sort[0][direction]', 'up'],
    ])}`,
    {},
    422,
    INVALID,
  )

  const two = obj(
    (
      await http(
        `${features}${qs([
          ['fields[]', 'Name'],
          ['fields[]', 'fldFeatPriority05'],
          ['maxRecords', '2'],
        ])}`,
      )
    ).body,
  )
  eq('fields[] by name and id', list(two.records).map(fieldsOf), [
    { Name: 'Full-text search', Priority: 5 },
    { Name: 'CSV export', Priority: 3 },
  ])
  for (const query of [
    'fields=Name&fields=Status',
    'fields=Name&fields[]=Status',
    'fields[]=Name&fields=Status',
  ]) {
    const page = obj((await http(`${features}?view=Done&maxRecords=1&${query}`)).body)
    eq(`${query} is a list`, Object.keys(fieldsOf(list(page.records)[0])).sort(), [
      'Name',
      'Status',
    ])
  }
  await expect(
    'fields= twice over with nothing in it names a field ""',
    `${features}?fields=&fields=`,
    {},
    422,
    unknownField(''),
  )
  await expect(
    'fields[] naming nothing is refused',
    `${features}${qs([['fields[]', 'Nope']])}`,
    {},
    422,
    unknownField('Nope'),
  )
  const byId = await listAll(features, [
    ['returnFieldsByFieldId', 'true'],
    ['maxRecords', '5'],
  ])
  eq('returnFieldsByFieldId keys cells by field id', Object.keys(fieldsOf(byId.records[4])), [
    'fldFeatName000001',
    'fldFeatStatus0003',
    'fldFeatPriority05',
    'fldFeatTicket0012',
    'fldFeatCreated013',
    'fldFeatNumber0014',
    'fldFeatModified16',
  ])

  const rec = (id: string): Json => all.records.find((r) => r.id === id) ?? {}
  eq('a full record, every cell type', rec(F(1)), {
    id: F(1),
    createdTime: '2026-04-01T09:00:00.000Z',
    fields: {
      Name: 'Full-text search',
      Notes: 'Index every mounted table.\nExpose it through grep.',
      Status: 'Done',
      Tags: ['backend', 'infra'],
      Priority: 5,
      Shipped: true,
      Due: '2026-06-15',
      Kickoff: '2026-05-04T09:30:00.000Z',
      Owner: { id: ADA, email: 'ada@example.com', name: 'Ada Park' },
      Release: [REL(1)],
      Mockups: [
        {
          id: 'attSearchWire0001',
          url: 'https://v5.airtableusercontent.invalid/v3/u/attSearchWire0001/search-wireframe.png',
          filename: 'search-wireframe.png',
          size: 48213,
          type: 'image/png',
          width: 1280,
          height: 800,
          thumbnails: {
            small: {
              url: 'https://v5.airtableusercontent.invalid/v3/u/attSearchWire0001/thumb-small.png',
              width: 58,
              height: 36,
            },
            large: {
              url: 'https://v5.airtableusercontent.invalid/v3/u/attSearchWire0001/thumb-large.png',
              width: 819,
              height: 512,
            },
            full: {
              url: 'https://v5.airtableusercontent.invalid/v3/u/attSearchWire0001/thumb-full.png',
              width: 1280,
              height: 800,
            },
          },
        },
      ],
      Ticket: 'FT-1',
      Created: '2026-04-01T09:00:00.000Z',
      Number: 1,
      'Release date': ['2026-06-01'],
      'Last modified': '2026-06-15T16:45:00.000Z',
    },
  })
  eq('empty cells are omitted (no Notes, Tags, Owner, Release, Release date)', rec(F(5)), {
    id: F(5),
    createdTime: '2026-04-05T09:00:00.000Z',
    fields: {
      Name: 'Offline mode',
      Status: 'Todo',
      Priority: 1,
      Ticket: 'FT-5',
      Created: '2026-04-05T09:00:00.000Z',
      Number: 5,
      'Last modified': '2026-04-05T09:00:00.000Z',
    },
  })
  eq('an unchecked checkbox is omitted, not false', fieldsOf(rec(F(8))).Shipped, undefined)
  eq('a lookup of an empty date is omitted', fieldsOf(rec(F(4)))['Release date'], undefined)
  eq('a record with no Status or Priority', Object.keys(fieldsOf(rec(F(9)))), [
    'Name',
    'Notes',
    'Tags',
    'Ticket',
    'Created',
    'Number',
    'Last modified',
  ])
  const releases = await listAll(`${v0}/${ROADMAP}/${RELEASES}`)
  eq(
    'counts derive from the link; the rollup is the fixture value',
    releases.records.map((r) => [
      fieldsOf(r).Name ?? null,
      fieldsOf(r)['Feature count'] ?? null,
      fieldsOf(r)['Total priority'] ?? null,
    ]),
    [
      ['v1.0', 3, 10],
      ['v1.1', 3, 12],
      ['v2.0', 2, 6],
    ],
  )
  eq('the inverse link side', fieldsOf(releases.records[0]).Features, [F(1), F(3), F(7)])

  const withCounts = await listAll(features, [['recordMetadata[]', 'commentCount']])
  eq(
    'commentCount is on every record asked for it, 0 included',
    withCounts.records.map((r) => r.commentCount ?? null),
    [5, 0, 2, 0, 0, 0, 0, 0, 0, 0],
  )
  eq('commentCount comes before fields', Object.keys(withCounts.records[0] ?? {}), [
    'id',
    'createdTime',
    'commentCount',
    'fields',
  ])
  await expect(
    'recordMetadata takes only commentCount',
    `${features}?recordMetadata[]=x`,
    {},
    422,
    INVALID,
  )

  const budget = await listAll(`${v0}/${OPS}/${encodeURIComponent('Q3 / Budget')}`)
  eq(
    'a slash in a table name, url-encoded',
    budget.records.map((r) => fieldsOf(r)),
    [
      { Item: 'Cloud hosting', Amount: 12500.5, Share: 0.42, Approved: true },
      { Item: 'Contractors', Amount: 8000, Share: 0.27 },
      { Item: 'Conferences', Amount: 2250.75, Share: 0.075, Approved: true },
      { Item: 'Café ☕ & snacks', Amount: 310.2, Share: 0.235 },
    ],
  )
  const archive = await listAll(`${v0}/${ARCHIVE}/Old Projects`)
  eq('the archive base reads', archive.ids, [
    'recOld00000000001',
    'recOld00000000002',
    'recOld00000000003',
  ])
}

async function formulas(origin: string): Promise<void> {
  const v0 = `${origin}/_run/formulas/v0`
  const features = `${v0}/${ROADMAP}/${FEATURES}`
  await reset(origin, 'formulas')
  const cases: Array<[string, number[]]> = [
    ['{Name} = "CSV export"', [2]],
    ["{Status} = 'Done'", [1, 3, 7, 8]],
    ["{Status} != 'Done'", [2, 4, 5, 6, 9, 10]],
    ['{Shipped}', [1, 3, 7]],
    ['NOT({Shipped})', [2, 4, 5, 6, 8, 9, 10]],
    ['{Shipped} = TRUE()', [1, 3, 7]],
    ['{Shipped} = FALSE()', [2, 4, 5, 6, 8, 9, 10]],
    ['{Priority} = 5', [1, 8]],
    ['{Priority} >= 4', [1, 4, 6, 8]],
    ['Priority = 4', [4, 6]],
    ["OR({Priority} = 5, {Status} = 'Todo')", [1, 4, 5, 8, 10]],
    ["AND(SEARCH('o', LOWER({Name})), {Priority} >= 3)", [2, 4, 6, 7]],
    ["RECORD_ID() = 'recFeat0000000004'", [4]],
    ["FIND('mode', {Name})", [3, 5]],
    ["FIND('Mode', {Name})", []],
    ["SEARCH('mode', {Name})", [3, 5]],
    ["SEARCH('MODE', {Name})", []],
    ["SEARCH('MODE', UPPER({Name}))", [3, 5]],
    ['{nAME} = "CSV export"', [2]],
    ['name = "CSV export"', [2]],
    ["LOWER({Name}) = 'csv export'", [2]],
    ["{Owner} = 'Ada Park'", [1, 4, 8]],
    ["{Tags} = 'backend, infra'", [1, 4]],
    ["{Release} = 'v1.0'", [1, 3, 7]],
    ["SEARCH('2026-06', {Release date})", []],
    ["SEARCH('2026-06', {Release date} & '')", [1, 3, 7]],
    ["{Due} = '2026-06-15T00:00:00.000Z'", [1]],
    ["{Due} = '2026-06-15'", []],
    ["FIND('T00:00:00.000Z', {Due} & '')", [1, 2, 3, 4, 7]],
    ["{Ticket} = 'FT-3'", [3]],
    ["{Status} = ''", [9]],
    ['{Notes}', [1, 2, 4, 6, 8, 9, 10]],
    ['IF({Shipped}, 1, 0)', [1, 3, 7]],
    ['IF({Priority} = 3, 1, 0)', [2, 7]],
    ['{Name} = "" & IF({Priority} = 3, {Name}, "___") & ""', [2, 7]],
    ['IF({Priority} = 3, IF({Shipped}, 0, 1), 0)', [2]],
    ['SWITCH({Priority}, 3, 1, 5, 1, 0)', [1, 2, 7, 8]],
    ['SWITCH({Priority}, 3, 1)', [2, 7]],
    ['{Priority} * 2', [1, 2, 3, 4, 5, 6, 7, 8, 10]],
    ['{Priority} * 2 = 6', [2, 7]],
    ['{Priority} + 1 = 6', [1, 8]],
    ['{Priority} - 1 = 2', [2, 7]],
    ['{Priority} / 2 = 1.5', [2, 7]],
    ['{Priority} + 2 * 3 = 9', [2, 7]],
    ['({Priority} + 2) * 3 = 15', [2, 7]],
    ['"P" & ({Priority} + 1) = "P4"', [2, 7]],
    ['1 & {Priority} + 1 = 14', [2, 7]],
    ['-{Priority} * -2 = 6', [2, 7]],
    ['MID({Name}, 1, 3) = "CSV"', [2]],
    ['LEFT({Name}, 3) = "CSV"', [2]],
    ['RIGHT({Name}, 4) = "mode"', [3, 5]],
    ['TRIM(" " & {Name} & " ") = "CSV export"', [2]],
    ['SUBSTITUTE({Name}, "export", "import") = "CSV import"', [2]],
    ['CONCATENATE(LEFT({Name}, 3), ":", {Priority}) = "CSV:3"', [2]],
    ['VALUE(RIGHT({Ticket}, 1)) = 3', [3]],
    ['{Due} & "" = "2026-07-01T00:00:00.000Z"', [2]],
    ['MONTH({Due}) = 7', [2]],
    ['YEAR({Due}) & "-" & MONTH({Due}) & "-" & DAY({Due}) = "2026-7-1"', [2]],
    ['DATETIME_FORMAT({Due}, "YYYY-MM-DD") = "2026-07-01"', [2]],
    ['IS_SAME({Due}, "2026-07-01T23:59:59Z", "day")', [2]],
    ['IS_SAME({Due}, "2026-07-25", "month")', [2]],
    ['IS_SAME({Due}, "2026-07-01")', [2]],
    ['if({fldFeatPriority05} = 3, left({Name}, 3) = "CSV", FALSE())', [2]],
    ['1 / 0', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
    ['0 / 0', []],
    ['LEN({Priority})', []],
    ['LEN({Priority} & "")', [1, 2, 3, 4, 5, 6, 7, 8, 10]],
    // An empty date is "", which comes before every date.
    ['{Due} < "2026-07-01"', [1, 3, 5, 6, 7, 8, 9, 10]],
    ['{Due} < DATETIME_PARSE("2026-07-02")', [1, 2, 3, 5, 6, 7, 8, 9, 10]],
    ['AND({Due}, {Due} < "2026-07-01")', [1, 3, 7]],
    ['IS_BEFORE({Due}, "2026-07-01")', [1, 3, 7]],
    ['{Due} = BLANK()', [5, 6, 8, 9, 10]],
    ['{Due} != BLANK()', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
    ['{Due} != ""', [1, 2, 3, 4, 7]],
    // A stored date is text to an operator, where one worked out breaks beside a
    // number or a blank.
    ['ISERROR({Due} < BLANK())', []],
    ['NOT({Due} > 5)', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
    ['ISERROR(DATEADD({Due}, 1, "day") > 5)', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
    // What a function breaks on has an order: a blank has no length, and is not
    // more than 3.
    ['NOT(LEN({Priority}) > 3)', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
    ['LEN({Priority}) < 3', []],
    // An empty select is "", which is equal to BLANK() and unequal to it.
    ['{Status} = BLANK()', [9]],
    ['{Status} != ""', [1, 2, 3, 4, 5, 6, 7, 8, 10]],
    ['{Status} != BLANK()', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]],
    ['LEN({Status}) = 0', [9]],
    ['ARRAYJOIN({Tags}, "/") = "backend, infra"', [1, 4]],
    ['={Priority} = 5', [1, 8]],
    ['IF({Due}, MONTH({Due}) = 7, FALSE())', [2]],
    ['DATESTR({Due}) = "2026-07-01"', [2]],
    ['AND(ISERROR(DATESTR("not a date")), {Priority} = 3)', [2, 7]],
    ['DATETIME_PARSE("1 juillet 2026", "D MMMM YYYY", "fr") = {Due}', [2]],
    ['AND(DATEADD({Due}, "soon", "days") = {Due}, {Priority} = 3)', [2, 7]],
    ['REGEX_MATCH({Name}, "^CSV")', [2]],
    ['REGEX_MATCH({Name}, "(?i)^csv")', [2]],
    ['AND(ISERROR(REGEX_MATCH({Name}, "[")), {Priority} = 3)', [2, 7]],
  ]
  for (const [formula, want] of cases) {
    const got = await listAll(features, [['filterByFormula', formula]])
    eq(`filterByFormula ${formula}`, got.ids, want.map(F))
  }
  const withView = await listAll(features, [
    ['view', 'Done'],
    ['filterByFormula', 'IF({Priority} * 2 = 10, TRUE(), FALSE())'],
  ])
  eq('a formula narrows a view', withView.ids, [F(1), F(8)])
  eq(
    'an empty formula filters nothing',
    (await listAll(features, [['filterByFormula', '']])).ids.length,
    10,
  )
  const refused: Array<[string, Json]> = [
    ['{Nope} = 1', formulaUnknown('nope')],
    ['AND({Nope}, {Zip Code}, {NOPE})', formulaUnknown('nope, zip code')],
    ['IF(TRUE(), 1, {Nope} + {Zip})', formulaUnknown('nope, zip')],
    ['SWITCH(1, 1, 2, {Nope})', formulaUnknown('nope')],
    ['{FLDFeatName000001}', formulaUnknown('fldfeatname000001')],
    ['SWITCH()', FORMULA_INVALID],
    ['SWITCH({Priority}, {Priority}, 1)', FORMULA_INVALID],
    ['SWITCH({Priority}, 1 + 1, 1)', FORMULA_INVALID],
    ['AND (1, 1)', FORMULA_INVALID],
    ['AND(1,, 1)', FORMULA_INVALID],
    ['==1', FORMULA_INVALID],
    [' =1', FORMULA_INVALID],
    ['1. = 1', FORMULA_INVALID],
    ['{Priority} *', FORMULA_INVALID],
    ['{Priority} ** 2', FORMULA_INVALID],
    ['Foo2(1) & iferror(1) & FOO2(1)', invalidFormula('Unknown function names: FOO2,IFERROR')],
    ['iferror(Foo2(1), {Nope})', formulaUnknown('nope')],
    ['{no\\}pe}', formulaUnknown('no}pe')],
    ['{Status} = ', FORMULA_INVALID],
    ["'unterminated", FORMULA_INVALID],
  ]
  for (const [formula, want] of refused) {
    await expect(
      `filterByFormula ${formula} is refused`,
      `${features}${qs([['filterByFormula', formula]])}`,
      {},
      422,
      want,
    )
  }

  const post = await http(`${features}/listRecords`, {
    method: 'POST',
    json: {
      view: 'Done',
      fields: ['Name'],
      filterByFormula: 'IF({Priority} + 1 = 6, TRUE(), FALSE())',
      returnFieldsByFieldId: true,
    },
  })
  eq('POST listRecords takes the parameters in the body', post.body, {
    records: [
      {
        id: F(1),
        createdTime: '2026-04-01T09:00:00.000Z',
        fields: { fldFeatName000001: 'Full-text search' },
      },
      {
        id: F(8),
        createdTime: '2026-04-08T09:00:00.000Z',
        fields: { fldFeatName000001: 'Rate limiter' },
      },
    ],
  })
  const sorted = obj(
    (
      await http(`${features}/listRecords`, {
        method: 'POST',
        json: { sort: [{ field: 'Priority', direction: 'desc' }], maxRecords: 3, fields: ['Name'] },
      })
    ).body,
  )
  eq('POST listRecords sorts and caps', ids(list(sorted.records)), [F(1), F(8), F(4)])
  const keepsView = obj(
    (await http(`${features}/listRecords`, { method: 'POST', json: { view: 'Done', sort: [] } }))
      .body,
  )
  eq('an empty sort keeps the view order', ids(list(keepsView.records)), [F(1), F(8), F(7), F(3)])
  await expect(
    'POST listRecords refuses an unknown key',
    `${features}/listRecords`,
    { method: 'POST', json: { colour: 1 } },
    422,
    INVALID,
  )
  await expect(
    'POST listRecords wants a zone and a locale for cellFormat=string',
    `${features}/listRecords`,
    { method: 'POST', json: { cellFormat: 'string' } },
    422,
    STRING_FORMAT,
  )
  await expect(
    'POST listRecords refuses a bad type',
    `${features}/listRecords`,
    { method: 'POST', json: { pageSize: '3' } },
    422,
    INVALID,
  )
  await expect(
    'malformed JSON is INVALID_REQUEST_BODY',
    `${features}/listRecords`,
    { method: 'POST', raw: '{"view": ', contentType: 'application/json' },
    422,
    BODY,
  )
  await expect(
    'a JSON body that is no object is INVALID_REQUEST_BODY',
    `${features}/listRecords`,
    { method: 'POST', raw: '"x"', contentType: 'application/json' },
    422,
    BODY,
  )
  await expect(
    'malformed JSON comes before the token and the path',
    `${v0}/appShort/Features/listRecords`,
    { method: 'POST', raw: '{', contentType: 'application/json', token: null },
    422,
    BODY,
  )
  const FORM = 'application/x-www-form-urlencoded'
  const bodies: Array<[string, Opts, number]> = [
    ['no body', {}, 4],
    ['a list', { json: [] }, 4],
    ['nulls', { json: { pageSize: null, view: null, fields: null, sort: null, offset: null } }, 4],
    ['empty text', { json: { view: '', offset: '' } }, 4],
    [
      'a body sent as text, which is not read',
      { raw: '{"pageSize":2}', contentType: 'text/plain' },
      4,
    ],
    ['a form of text parameters', { raw: 'view=Done', contentType: FORM }, 4],
    ['JSON sent as a form', { raw: '{"pageSize":2}', contentType: FORM }, -1],
    ['recordMetadata as text', { json: { recordMetadata: 'commentCount' } }, 4],
    ['maxRecords 0', { json: { maxRecords: 0 } }, 0],
    ['fields as text', { json: { fields: 'Name' } }, -1],
    ['an unknown sort key', { json: { sort: [{ field: 'Name', x: 1 }] } }, -1],
  ]
  for (const [name, opts, want] of bodies) {
    const got = await http(`${features}/listRecords`, { method: 'POST', ...opts })
    if (want === -1) eq(`POST listRecords with ${name} is refused`, got.body, INVALID)
    else eq(`POST listRecords with ${name}`, list(obj(got.body).records).length, want)
  }
  await expect(
    'POST listRecords refuses a null direction by name',
    `${features}/listRecords`,
    { method: 'POST', json: { sort: [{ field: 'Name', direction: null }] } },
    422,
    {
      error: {
        type: 'INVALID_SORT_DIRECTION',
        message: 'Sort direction null is invalid. Acceptable values are "asc" and "desc".',
      },
    },
  )
}

function liveFormulas(): void {
  const now = '2020-05-05T10:11:12.000Z'
  const env = {
    record: { id: F(1), createdTime: now, modifiedTime: '2026-12-23T00:00:00.000Z' },
    now,
    value: () => ['b', '', 'a', 'b'],
  }
  // Not asked of live Airtable: what its reference says of a list, the world's
  // clock, and what is too large to answer.
  const unasked = [
    'ARRAYJOIN(ARRAYUNIQUE({List}), "/") => b//a',
    'ARRAYJOIN(ARRAYCOMPACT({List}), "/") => b/a/b',
    'ARRAYJOIN(ARRAYSLICE({List}, 3), "/") => a/b',
    'ARRAYJOIN(ARRAYSLICE({List}, -2, -2), "/") => a',
    'LAST_MODIFIED_TIME() => 2026-12-23T00:00:00.000Z',
    'DATETIME_PARSE("10:00", "HH:mm") => 2020-05-05T10:00:00.000Z',
    'REPT("a", 1000000000) => #ERROR',
    'SUBSTITUTE(REPT("a", 100000), "a", REPT("b", 100000)) => #ERROR',
    'ENCODE_URL_COMPONENT(REPLACE("😀", 1, 1, "")) => #ERROR',
    'WORKDAY("2026-01-01", 50000000) => #ERROR',
    'WORKDAY_DIFF("-200000-01-01", "+200000-01-01") => #ERROR',
  ]
  // What live Airtable answered on 2026-12-22, a formula to a line, as the text
  // `IF(ISERROR(x), "#ERROR", x & "")` gives. Each was asked as a
  // filterByFormula, read only; a formula that names a field is not among them.
  for (const line of [...LIVE_FORMULAS.trim().split('\n'), ...unasked]) {
    const [formula = '', want] = line.split(/ => ?/)
    const asked = `IF(ISERROR(${formula}), "#ERROR", (${formula}) & "")`
    const got = toText(
      evaluate(
        compile(asked, (ref) => ref),
        env,
      ),
    )
    eq(`formula ${formula}`, got, want)
  }
}

// A base as LIVE_FIELD_FORMULAS was asked of, `formulas` its last fields.
function liveBase(formulas: Json[] = []): JsonValue {
  const id = (kind: string, n: number): string => `${kind}Live${String(n).padStart(10, '0')}`
  const release = (name: string): number => LIVE_RELEASES.findIndex((r) => r.Name === name)
  const field = (n: number, name: string, type: string, options?: Json): Json => ({
    id: id('fld', n),
    name,
    type,
    ...(options && { options }),
  })
  const choices = (...names: string[]): Json => ({
    choices: names.map((name, i) => ({ id: id('sel', i), name })),
  })
  const lookup = (n: number, name: string, target: number): Json =>
    field(n, name, 'multipleLookupValues', {
      recordLinkFieldId: id('fld', 10),
      fieldIdInLinkedTable: id('fld', target),
    })
  const items: Json[] = LIVE_ITEMS.map(({ Release, Att, ...cells }, i) => ({
    id: id('rec', i),
    createdTime: '2026-07-01T00:00:00.000Z',
    fields: {
      ...cells,
      ...(Release && { Release: Release.map((name) => id('rec', 90 + release(name))) }),
      ...(Att && { Att: [{ id: id('att', 0), url: `https://example.com/${Att}`, filename: Att }] }),
    },
  }))
  const releases: Json[] = LIVE_RELEASES.map((cells, i) => ({
    id: id('rec', 90 + i),
    createdTime: '2026-07-01T00:00:00.000Z',
    fields: {
      ...cells,
      Items: LIVE_ITEMS.flatMap((item, n) =>
        item.Release?.includes(cells.Name) ? [id('rec', n)] : [],
      ),
    },
  }))
  const tables = [
    {
      id: id('tbl', 0),
      name: 'Items',
      primaryFieldId: id('fld', 0),
      fields: [
        field(0, 'Name', 'singleLineText'),
        field(1, 'Due', 'date'),
        field(2, 'When', 'dateTime', { timeZone: 'utc' }),
        field(3, 'When NY', 'dateTime', { timeZone: 'America/New_York' }),
        field(4, 'Num', 'number'),
        field(5, 'Done', 'checkbox'),
        field(6, 'Stars', 'rating', { max: 5 }),
        field(7, 'Status', 'singleSelect', choices('Open', 'Done')),
        field(8, 'Tags', 'multipleSelects', choices('red', 'blue', 'a, b')),
        field(9, 'Att', 'multipleAttachments'),
        field(10, 'Release', 'multipleRecordLinks', {
          linkedTableId: id('tbl', 1),
          inverseLinkFieldId: id('fld', 26),
        }),
        lookup(11, 'Release name', 20),
        lookup(12, 'Release date', 21),
        lookup(13, 'Release size', 22),
        lookup(14, 'Release kind', 23),
        lookup(15, 'Release labels', 24),
        lookup(16, 'Release ok', 25),
        ...formulas.map((options, i) => field(100 + i, `X${String(i)}`, 'formula', options)),
      ],
      records: items,
    },
    {
      id: id('tbl', 1),
      name: 'Releases',
      primaryFieldId: id('fld', 20),
      fields: [
        field(20, 'Name', 'singleLineText'),
        field(21, 'Date', 'date'),
        field(22, 'Size', 'number'),
        field(23, 'Kind', 'singleSelect', choices('big')),
        field(24, 'Labels', 'multipleSelects', choices('p', 'q, r')),
        field(25, 'Ok', 'checkbox'),
        field(26, 'Items', 'multipleRecordLinks', {
          linkedTableId: id('tbl', 0),
          inverseLinkFieldId: id('fld', 10),
        }),
        field(27, 'Modified', 'lastModifiedTime'),
      ],
      records: releases,
    },
    {
      id: id('tbl', 2),
      name: 'Writes',
      primaryFieldId: id('fld', 30),
      fields: [
        field(30, 'Name', 'singleLineText'),
        field(31, 'Due', 'date', { dateFormat: { name: 'iso' } }),
        field(32, 'When', 'dateTime', { dateFormat: { name: 'iso' }, timeZone: 'utc' }),
        field(33, 'When NY', 'dateTime', {
          dateFormat: { name: 'iso' },
          timeZone: 'America/New_York',
        }),
        field(34, 'Num', 'number'),
        field(35, 'Price', 'currency'),
        field(36, 'Pct', 'percent'),
        field(37, 'Done', 'checkbox'),
        field(38, 'Stars', 'rating', { max: 5 }),
        field(39, 'Dur', 'duration', { durationFormat: 'h:mm' }),
        field(40, 'Email', 'email'),
        field(41, 'Url', 'url'),
        field(42, 'Phone', 'phoneNumber'),
        field(43, 'Long', 'multilineText'),
        field(44, 'Status', 'singleSelect', choices('Open', 'Done')),
        field(45, 'Tags', 'multipleSelects', choices('red', 'blue', 'a, b')),
        field(46, 'Who', 'singleCollaborator'),
        field(47, 'Link', 'multipleRecordLinks', { linkedTableId: id('tbl', 1) }),
        field(48, 'Euro', 'date', { dateFormat: { name: 'european' } }),
        field(49, 'US', 'dateTime', { dateFormat: { name: 'us' }, timeZone: 'utc' }),
        field(50, 'Modified', 'lastModifiedTime'),
        field(52, 'Next', 'multipleRecordLinks', {
          linkedTableId: id('tbl', 2),
          inverseLinkFieldId: id('fld', 53),
        }),
        field(53, 'Prev', 'multipleRecordLinks', {
          linkedTableId: id('tbl', 2),
          inverseLinkFieldId: id('fld', 52),
        }),
        field(54, 'Day', 'multipleRecordLinks', { linkedTableId: id('tbl', 3) }),
        field(51, 'Lap', 'duration', { durationFormat: 'h:mm:ss' }),
      ],
      // What no write may store and a world may hold.
      records: [
        {
          id: id('rec', 80),
          createdTime: '2026-07-01T00:00:00.000Z',
          fields: { Name: 'seed', Status: '', Stars: 0, Due: '2026-07-02T10:00:00.000Z' },
        },
      ],
    },
    {
      id: id('tbl', 3),
      name: 'Days',
      primaryFieldId: id('fld', 60),
      fields: [field(60, 'Day', 'date', { dateFormat: { name: 'us' } })],
      records: [],
    },
  ]
  return {
    users: [{ id: ADA, email: 'ada@example.com', name: 'Ada' }],
    tokens: [{ token: FULL, userId: ADA }],
    bases: [{ id: ROADMAP, name: 'Live', permissionLevel: 'create', tables }],
  }
}

async function liveFields(): Promise<void> {
  const asked = LIVE_FIELD_FORMULAS.trim()
    .split('\n')
    .map((line) => line.split(/ => ?/))
  const text = { type: 'singleLineText' }
  const number = { type: 'number' }
  const nan = { specialValue: 'NaN' }
  // How a formula's own field shows its value, for `full` and `empty`.
  const shows: Array<[string, Json, JsonValue | undefined, JsonValue | undefined]> = [
    ['{Num} > 1', number, 1, 0],
    ['{Done}', text, 'true', undefined],
    ['IF({Num} > 1, TRUE(), "no")', text, 'true', 'no'],
    ['YEAR({Due})', number, 2026, nan],
    [
      'DATEADD({Due}, 1, "days")',
      { type: 'date' },
      '2026-07-03T00:00:00.000Z',
      { error: '#ERROR' },
    ],
    ['LEN({Num})', number, { error: '#ERROR!' }, { error: '#ERROR!' }],
    ['{Release size}', number, [7], undefined],
    ['ARRAYCOMPACT({Release size})', text, ['7'], undefined],
    ['{Release ok}', text, ['true'], undefined],
    ['ARRAYUNIQUE({Release kind})', text, ['big'], [null]],
  ]
  const sim = await start(airtableSim, { fixtureRoot: FIXTURES })
  try {
    const items = `${sim.endpoint}/v0/${ROADMAP}/Items`
    const formulas = [
      ...asked.map(([f = '']) => ({ formula: `IF(ISERROR(${f}), "#ERROR", (${f}) & "")` })),
      ...shows.map(([formula, result]) => ({ formula, result })),
    ]
    const made = await http(`${sim.endpoint}/reset`, {
      method: 'POST',
      json: { world: { tables: liveBase(formulas) } },
      token: null,
    })
    eq(
      'the live base is served',
      [made.status, made.status === 200 ? null : made.body],
      [200, null],
    )
    const all = await listAll(items)
    const named = (rows: JsonValue[]): JsonValue[] => rows.map((r) => fieldsOf(r).Name ?? null)
    for (const [i, [formula = '', want = '']] of asked.entries()) {
      const got = all.records.map((r) => fieldsOf(r)[`X${String(i)}`] ?? '')
      eq(`live ${formula}`, got.join(' | ').trim(), want.trim())
    }
    for (const [i, [formula, , full, empty]] of shows.entries()) {
      const at = `X${String(asked.length + i)}`
      const got = [all.records[0], all.records.at(-1)].map((r) => fieldsOf(r)[at] ?? null)
      eq(`a field shows ${formula}`, got, [full ?? null, empty ?? null])
    }
    eq('an unchecked box looks up as null', fieldsOf(all.records[1])['Release ok'], [true, null])
    // A list passes a filter whatever it holds.
    const filters: Array<[string, string[]]> = [
      ['{Release ok}', ['full', 'zero', 'late', 'quoted', 'other']],
      ['{Release size}', ['full', 'zero', 'late', 'quoted']],
      ['ARRAYUNIQUE({Release size})', ['full', 'zero', 'late', 'quoted', 'other', 'empty']],
      ['{Release name} = "A"', ['full']],
      ['FIND("A", {Release name})', ['full']],
      ['AND({Due} < TODAY(), {Status} != "Done")', ['full', 'zero', 'quoted', 'other', 'empty']],
      ['{Done} = 0', ['zero', 'late', 'quoted', 'other', 'empty']],
    ]
    for (const [formula, want] of filters) {
      eq(
        `live filter ${formula}`,
        named((await listAll(items, [['filterByFormula', formula]])).records),
        want,
      )
    }
    const sorts: Array<[string, string[]]> = [
      ['Release', ['empty', 'full', 'zero', 'late', 'other', 'quoted']],
      ['Release size', ['other', 'empty', 'quoted', 'full', 'late', 'zero']],
      ['Num', ['quoted', 'empty', 'late', 'zero', 'full', 'other']],
    ]
    for (const [name, want] of sorts) {
      eq(
        `live sort ${name}`,
        named((await listAll(items, [['sort[0][field]', name]])).records),
        want,
      )
    }
  } finally {
    await sim.close()
  }
}

async function liveWrites(): Promise<void> {
  const sim = await start(airtableSim, { fixtureRoot: FIXTURES })
  const live = `${sim.endpoint}/v0/${ROADMAP}`
  const url = `${live}/Writes`
  const send = (method: string, json: JsonValue, to = url): Promise<Res> =>
    http(to, { method, json })
  const refusal = (r: Res): JsonValue => {
    const error = obj(obj(r.body).error)
    return `!${String(error.type)}: ${String(error.message)}`
  }
  const release = (n: number): string => `recLive${String(90 + n).padStart(10, '0')}`
  const named = (text: string): string =>
    text.replace(/<([AB])>/g, (_, name: string) => release(name === 'A' ? 0 : 1))
  try {
    await http(`${sim.endpoint}/reset`, {
      method: 'POST',
      json: { epoch: '2026-12-23T00:00:00.250Z', world: { tables: liveBase() } },
      token: null,
    })
    // What live Airtable said on 2026-12-23 of one cell in a create, as it was sent
    // and with typecast: the cell it stored (null for none), or "!" and the refusal.
    // <A> is the id of the release named A, <new> one the write made.
    const cells: Array<[string, string]> = LIVE_WRITES.trim()
      .split('\n')
      .map((line) => {
        const at = line.lastIndexOf(' => ')
        return [line.slice(0, at), line.slice(at + 4)]
      })
    // Live answers too, but the last, which goes by the field's own format.
    cells.push(
      ['Euro "7/2/2026"', '"2026-07-02"'],
      ['typecast Euro "2/7/2026"', '"2026-07-02"'],
      ['typecast US "7/2/2026 9:30am"', '"2026-07-02T09:30:00.000Z"'],
      ['typecast Tags "\\"a, b\\",red"', '["a, b","red"]'],
      ['typecast Lap "1:30"', '90'],
    )
    for (const [asked, want] of cells) {
      const [, cast, name = '', value = ''] = /^(typecast )?(When NY|\w+) (.*)$/.exec(asked) ?? []
      const r = await send('POST', {
        fields: { [name]: JSON.parse(named(value)) as JsonValue },
        ...(cast !== undefined && { typecast: true }),
      })
      let got = r.status === 200 ? (fieldsOf(r.body)[name] ?? null) : refusal(r)
      if (want === '["<new>"]' && Array.isArray(got)) {
        const made = await http(`${live}/Releases/${String(got[0])}`)
        const { Name, Modified } = fieldsOf(made.body)
        eq('a release a write named is made', [Name ?? null, typeof Modified], ['Nope', 'string'])
        got = ['<new>']
      }
      eq(`live write ${asked}`, got, JSON.parse(named(want)) as JsonValue)
    }

    for (const [text, want] of [
      ['-1:30', -5400],
      ['-0:30', -1800],
      ['1:30:00', 324000],
      ['0:05', 300],
    ] as const) {
      const r = await send('POST', { fields: { Dur: text }, typecast: true })
      eq(`live write typecast Dur ${text}`, fieldsOf(r.body).Dur ?? null, want)
    }
    const seeded = await http(`${url}/recLive0000000080`)
    eq('a world holds cells no write may store', fieldsOf(seeded.body), {
      Name: 'seed',
      Stars: 0,
      Due: '2026-07-02',
      Modified: '2026-07-01T00:00:00.000Z',
    })
    // Live Airtable finds no date by its name, and leaves one it cannot read empty.
    for (const Day of ['7/2/2026', '7/2/2026', '2026-07-02T00:00:00.000Z', 'x']) {
      await send('POST', { fields: { Day }, typecast: true })
    }
    const days = (await listAll(`${live}/Days`)).records.map((r) => fieldsOf(r).Day ?? null)
    eq('links by a date make their records', days.map(String).sort(), [
      '2026-07-02',
      '2026-07-02',
      '2026-07-02',
      'null',
    ])

    const rows = async (records: JsonValue[]): Promise<string[]> =>
      ids(list(obj((await send('POST', { records })).body).records))
    const [bare = ''] = await rows([{ fields: { Name: null, Done: false, Tags: [] } }])
    const plain = (await http(`${url}/${bare}`)).body
    eq('a record made with no cell was not modified', fieldsOf(plain), {})
    const [a = '', b = '', c = ''] = await rows([
      { fields: { Name: 'u1', Num: 101 } },
      { fields: { Name: 'u2', Num: 102, Due: '2030-01-01' } },
      { fields: { Name: 'u2', Tags: ['red', 'blue'], When: '2030-01-01T09:30:00.000Z' } },
    ])
    const stamped = obj((await http(`${url}/${a}`)).body)
    eq(
      'a record is stamped in whole seconds',
      [stamped.createdTime, fieldsOf(stamped).Modified].map((at) => String(at).slice(-5)),
      ['.000Z', '.000Z'],
    )
    const full = Array.from({ length: 25 }, () => ({ fields: {} }))
    eq('a create takes 25 records', (await rows(full)).length, 25)
    const over = (done: string): string =>
      `!INVALID_RECORDS: A maximum of 25 records can be ${done} per request but you have provided 26.`
    const many = [...full, { fields: {} }]
    const upsert = (fieldsToMergeOn: string[], ...records: Json[]): Json => ({
      performUpsert: { fieldsToMergeOn },
      records: records.map((fields) => ({ fields })),
    })
    const UNKNOWN = `!${INVALID.error.type}: ${INVALID.error.message}`
    const said = (body: Json): string => {
      const e = obj(body.error)
      return `!${String(e.type)}: ${String(e.message)}`
    }
    const unsupported =
      '!UNSUPPORTED_FIELD_TYPE_TO_UPSERT: The provided fields to merge on have unsupported types'
    const mergeOn = '!INVALID_FIELDS_TO_MERGE_ON_FOR_UPSERT: '
    const refused: Array<[string, string, JsonValue, string]> = [
      ['26 created', 'POST', { records: many }, over('created')],
      [
        '26 updated',
        'PATCH',
        {
          records: many.map((_, i) => ({
            id: `recMany${String(i).padStart(10, '0')}`,
            fields: {},
          })),
        },
        over('updated'),
      ],
      ['26 upserted', 'PATCH', { ...upsert(['Name']), records: many }, over('created or updated')],
      [
        'records and fields together',
        'POST',
        { records: [{ fields: {} }], fields: {} },
        '!MUTUALLY_EXCLUSIVE_PROPERTIES: The "records" and "fields" properties cannot be used at the same time.',
      ],
      ['fields that are a list', 'POST', { fields: [] }, UNKNOWN],
      ['an update of no records', 'PATCH', { records: [] }, said(NO_RECORDS)],
      ['a record with no fields', 'PATCH', { records: [{ id: a }] }, said(UPDATE_RECORDS)],
      [
        'one record twice',
        'PATCH',
        {
          records: [
            { id: a, fields: { Num: 1 } },
            { id: a, fields: { Num: 2 } },
          ],
        },
        said(TWICE),
      ],
      [
        'one new record twice',
        'PATCH',
        upsert(['Name'], { Name: 'u9' }, { Name: 'u9' }),
        said(TWICE),
      ],
      ['one match twice', 'PATCH', upsert(['Name'], { Name: 'u1' }, { Name: 'u1' }), said(TWICE)],
      ['two empty names', 'PATCH', upsert(['Name'], { Name: '' }, { Name: '' }), said(TWICE)],
      [
        'several matches',
        'PATCH',
        upsert(['Name'], { Name: 'u2' }),
        said(badCell('Cannot update more than one record for fields to merge on')),
      ],
      [
        'no value to merge on',
        'PATCH',
        upsert(['Name'], { Num: 1 }),
        said(badCell('Record must include columns to merge on')),
      ],
      [
        'no merge field',
        'PATCH',
        upsert([], { Name: 'u1' }),
        `${mergeOn}At least one field to merge on for upsert is required.`,
      ],
      [
        'four merge fields',
        'PATCH',
        upsert(['Name', 'Num', 'Email', 'Url'], { Name: 'u1' }),
        `${mergeOn}Exceeded the maximum number of fields to merge on of 3.}`,
      ],
      ['a checkbox merged on', 'PATCH', upsert(['Done'], { Done: true }), unsupported],
      ['a link merged on', 'PATCH', upsert(['Link'], { Link: [release(0)] }), unsupported],
      [
        'one merge field twice',
        'PATCH',
        upsert(['Name', 'Name'], { Name: 'u1' }),
        '!BAD_REQUEST: The provided fields to merge on must be unique',
      ],
    ]
    for (const [name, method, body, want] of refused) {
      eq(`live refuses ${name}`, refusal(await send(method, body)), want)
    }
    eq('a refused update changed nothing', fieldsOf((await http(`${url}/${a}`)).body).Num, 101)

    // Which record an upsert takes: `a`, `b`, `c` or a new one.
    const merged: Array<[string, Json, string]> = [
      ['a name', upsert(['Name'], { Name: 'u1', Stars: 1 }), a],
      ['a name in other letters', upsert(['Name'], { Name: 'U1' }), 'new'],
      ['an empty name', upsert(['Name'], { Name: '' }), 'new'],
      ['a null name', upsert(['Name'], { Name: null }), 'new'],
      ['a number', upsert(['Num'], { Num: 101 }), a],
      ['a number as text', { ...upsert(['Num'], { Num: '101' }), typecast: true }, 'new'],
      ['a date', upsert(['Due'], { Due: '2030-01-01' }), b],
      ['a date in another form', upsert(['Due'], { Due: '1/1/2030' }), 'new'],
      ['a date with a time', upsert(['When'], { When: '2030-01-01T09:30:00.000Z' }), 'new'],
      ['selects', upsert(['Tags', 'Name'], { Tags: ['red', 'blue'], Name: 'u2' }), c],
      [
        'selects in another order',
        upsert(['Tags', 'Name'], { Tags: ['blue', 'red'], Name: 'u2' }),
        'new',
      ],
    ]
    for (const [name, body, want] of merged) {
      const r = obj((await send('PATCH', body)).body)
      eq(`live upsert on ${name}`, list(r.updatedRecords)[0] ?? 'new', want)
    }

    // One request that links a record and changes it keeps the link.
    await send('PATCH', {
      records: [
        { id: a, fields: { Next: [b] } },
        { id: b, fields: { Stars: 2 } },
      ],
    })
    const one = fieldsOf((await http(`${url}/${a}`)).body).Next ?? null
    const two = fieldsOf((await http(`${url}/${b}`)).body).Prev ?? null
    eq('a link outlives the next record of its batch', [one, two], [[b], [a]])

    const [from = '', to = ''] = await rows(
      ['put 1', 'put 2'].map((Name) => ({ fields: { Name } })),
    )
    const put = await send('PUT', {
      records: [
        { id: from, fields: { Name: 'put 1', Next: [to] } },
        { id: to, fields: { Name: 'put 2' } },
      ],
    })
    eq(
      'PUT clears a link that an earlier record of its batch made',
      [
        put.status,
        ...list(obj(put.body).records).map((r) => fieldsOf(r).Next ?? fieldsOf(r).Prev ?? null),
      ],
      [200, null, null],
    )
    for (const [name, order] of [
      [
        'L1',
        [
          { Name: 'P1', Next: 'L1' },
          { Name: 'L1', Stars: 1 },
        ],
      ],
      [
        'L2',
        [
          { Name: 'L2', Stars: 1 },
          { Name: 'P2', Next: 'L2' },
        ],
      ],
    ] as Array<[string, Json[]]>) {
      const r = obj((await send('PATCH', { ...upsert(['Name'], ...order), typecast: true })).body)
      const made = await listAll(url, [['filterByFormula', `{Name} = "${name}"`]])
      eq(
        `an upsert and a link by name make a record each (${name})`,
        [list(r.createdRecords).length, made.ids.length],
        [2, 2],
      )
    }

    // A listing holds the records it opened with, less the ones deleted since.
    const [p1 = '', p2 = '', p3 = ''] = (
      await rows([1, 2, 3].map(() => ({ fields: { Name: 'page' } })))
    ).sort()
    const seen: string[][] = []
    let at: JsonValue | undefined
    for (let turn = 0; turn < 3; turn += 1) {
      const query: Array<[string, string]> = [
        ['filterByFormula', '{Name} = "page"'],
        ['pageSize', '1'],
      ]
      if (typeof at === 'string') query.push(['offset', at])
      const page = obj((await http(`${url}${qs(query)}`)).body)
      seen.push(ids(list(page.records)))
      at = page.offset
      if (turn > 0) continue
      await http(`${url}/${p2}`, { method: 'DELETE' })
      await send('PATCH', { fields: { Name: 'other' } }, `${url}/${p3}`)
      await rows([{ fields: { Name: 'page' } }])
    }
    eq(
      'a page is short of a deleted record and keeps a changed one',
      [seen, at ?? null],
      [[[p1], [], [p3]], null],
    )

    // A record's own path finds it whatever table the path names.
    const elsewhere = `${url}/${release(0)}`
    eq('GET finds a record of another table', fieldsOf((await http(elsewhere)).body).Name, 'A')
    eq(
      'PATCH writes the fields of its own table',
      fieldsOf((await send('PATCH', { fields: { Size: 8 } }, elsewhere)).body).Size,
      8,
    )
    await expect(
      'and refuses the ones of the table named',
      elsewhere,
      { method: 'PATCH', json: { fields: { Num: 1 } } },
      422,
      unknownField('Num'),
    )
    eq(
      'a comment lands on it too',
      (await send('POST', { text: 'hi' }, `${elsewhere}/comments`)).status,
      200,
    )
    await expect('DELETE takes it', elsewhere, { method: 'DELETE' }, 200, {
      id: release(0),
      deleted: true,
    })

    // What live Airtable ignores.
    eq(
      'an unknown query key on a write, and returnFieldsByFieldId there',
      fieldsOf(
        (await send('POST', { fields: { Name: 'q' } }, `${url}?nope=1&returnFieldsByFieldId=true`))
          .body,
      ).Name,
      'q',
    )
    await expect(
      'a body that is not JSON by its type is none',
      url,
      { method: 'POST', raw: '{"fields":{}}', contentType: 'text/plain' },
      422,
      NO_FIELDS,
    )
    const gone = (...of: string[]): string => `${url}${qs(of.map((id) => ['records[]', id]))}`
    await expect(
      'DELETE of one record twice',
      gone(a, a),
      { method: 'DELETE' },
      422,
      badRecords('The "records" parameter cannot contain duplicates.'),
    )
    await expect(
      'DELETE of records=',
      `${url}?records=${a}`,
      { method: 'DELETE' },
      422,
      DELETE_RECORDS,
    )
    eq(
      'DELETE of 26 records',
      refusal(await http(gone(...Array.from({ length: 26 }, () => a)), { method: 'DELETE' })),
      over('deleted'),
    )
    eq('and it is still there', (await http(`${url}/${a}`)).status, 200)
  } finally {
    await sim.close()
  }
}

async function formulaFields(): Promise<void> {
  const nan = { specialValue: 'NaN' }
  const broken = { error: '#ERROR!' }
  const cases: Array<[string, JsonValue | undefined]> = [
    ['1 + 2 * 3', 7],
    ['"a" & 1', 'a1'],
    ['1 = 1', 1],
    ['BLANK()', undefined],
    ['"" & BLANK()', undefined],
    ['DATEADD("2026-01-01", 1, "day")', '2026-01-02T00:00:00.000Z'],
    ['0 / 0', nan],
    ['-1 / 0', { specialValue: '-Infinity' }],
    ['LEN(1)', broken],
    ['ERROR()', broken],
  ]
  const world = loadFixture('airtable', 'v1', FIXTURES)
  const fields = list(world.fields)
  const own = fields.filter((f) => obj(f).tableId === FEATURES).length
  const last = fields.map((f) => obj(f).tableId).lastIndexOf(FEATURES) + 1
  const added: Json[] = [
    ...cases.map(([formula], i) => ({
      id: `fldFormula${String(i).padStart(7, '0')}`,
      name: `Formula ${String(i)}`,
      type: 'formula',
      options: { formula },
    })),
    {
      id: 'fldCalculated0001',
      name: 'Calculated',
      type: 'formula',
      options: {
        formula:
          'IF({Due}, CONCATENATE(LEFT({Name}, 3), ":", DATETIME_FORMAT({Due}, "YYYY-MM-DD"), ":", {Priority} * 2), BLANK())',
      },
    },
    {
      id: 'fldDueYear0000001',
      name: 'Due year',
      type: 'formula',
      options: { formula: 'DATETIME_FORMAT({Due}, "YYYY")' },
    },
    {
      id: 'fldDueLabel000001',
      name: 'Due label',
      type: 'formula',
      options: { formula: 'IF(ISERROR({Due year}), "no date", "due " & {Due year})' },
    },
    {
      id: 'fldReleaseSize001',
      name: 'Release size',
      type: 'multipleLookupValues',
      options: {
        recordLinkFieldId: 'fldFeatRelease010',
        fieldIdInLinkedTable: 'fldRelFeatCount04',
      },
    },
    {
      id: 'fldMockupAi000001',
      name: 'Mockup summary',
      type: 'aiText',
      options: { prompt: ['Summarize'], referencedFieldIds: ['fldFeatMockups011'] },
    },
    {
      id: 'fldNameAi00000001',
      name: 'Name summary',
      type: 'aiText',
      options: {
        prompt: ['Summarize'],
        referencedFieldIds: ['fldFeatMockups011', 'fldFeatName000001'],
      },
    },
  ]
  // The Features rows stand in the reverse of the order they were created in, and
  // the fourth was made in the second of the fifth, later by its milliseconds.
  world.records = list(world.records).map((row) => {
    const record = obj(row)
    if (record.tableId !== FEATURES) return record
    const summary = { state: 'generated', value: 'Search', isStale: false }
    const cells = { ...obj(record.fields), ...(record.id === F(1) && { 'Name summary': summary }) }
    const late = record.id === F(4) && { createdTime: '2026-04-05T09:00:00.900Z' }
    return { ...record, ...late, fields: cells, seq: 9 - Number(record.seq) }
  })
  // The Features table gains the formula fields after its own and trades its
  // views for two; every other table keeps its rows.
  world.fields = [
    ...fields.slice(0, last),
    ...added.map((field, i) => ({ tableId: FEATURES, ...field, seq: own + i })),
    ...fields.slice(last),
  ]
  world.views = [
    {
      tableId: FEATURES,
      id: 'viwFormula0000001',
      name: 'Formula view',
      type: 'grid',
      filter: 'IF(IS_SAME({Due}, "2026-07-01", "month"), {Priority} * 2 = 6, FALSE())',
      seq: 0,
    },
    {
      tableId: FEATURES,
      id: 'viwShipped0000001',
      name: 'Shipped',
      type: 'grid',
      sort: [{ field: 'Shipped', direction: 'asc' }],
      seq: 1,
    },
    ...list(world.views).filter((view) => obj(view).tableId !== FEATURES),
  ]
  const root = await mkdtemp(join(tmpdir(), 'airtable-formulas-'))
  try {
    writeFixture('airtable', 'formulas', root, world)
    const sim = await start(airtableSim, { fixture: 'formulas', fixtureRoot: root })
    try {
      const features = `${sim.endpoint}/v0/${ROADMAP}/${FEATURES}`
      const first = await http(`${features}/${F(1)}`)
      eq('computed formula fields are readable', first.status, 200)
      for (const [i, [formula, want]] of cases.entries()) {
        eq(`formula field ${formula}`, fieldsOf(first.body)[`Formula ${String(i)}`], want)
      }
      eq(
        'a view uses conditional, date and arithmetic expressions',
        (await listAll(features, [['view', 'Formula view']])).ids,
        [F(2)],
      )
      const filtered = await listAll(features, [
        ['filterByFormula', '{Calculated} = "CSV:2026-07-01:6"'],
      ])
      eq('filters read derived formula fields', filtered.ids, [F(2)])
      eq(
        'derived text and date formatting',
        fieldsOf(filtered.records[0]).Calculated,
        'CSV:2026-07-01:6',
      )
      const tied: Array<[string, string]> = [
        ['view', 'Shipped'],
        ['sort[0][field]', 'Shipped'],
      ]
      eq(
        'records a sort leaves tied come in the order they were created, not the row order',
        [
          (await listAll(features, tied)).ids,
          (await listAll(features, [...tied, ['sort[0][direction]', 'desc']])).ids,
        ],
        [[2, 4, 5, 6, 8, 9, 10, 1, 3, 7].map(F), [1, 3, 7, 2, 4, 5, 6, 8, 9, 10].map(F)],
      )
      eq(
        "records a view's own sort leaves tied keep the row order",
        (await listAll(features, [['view', 'Shipped']])).ids,
        [10, 9, 8, 6, 5, 4, 2, 7, 3, 1].map(F),
      )
      const dry = fieldsOf((await http(`${features}/${F(2)}`)).body)
      eq('an AI cell with nothing to read says so', dry['Mockup summary'], {
        state: 'error',
        errorType: 'emptyDependency',
        value: null,
        isStale: false,
      })
      eq('an AI cell with something to read is as stored', dry['Name summary'], undefined)
      await expect(
        'an AI field takes no write, and is not called computed',
        features,
        { method: 'POST', json: { fields: { 'Name summary': 'x' } } },
        422,
        fault('INVALID_VALUE_FOR_COLUMN', 'Field "Name summary" cannot accept the provided value'),
      )
      const undated = fieldsOf((await http(`${features}/${F(5)}`)).body)
      eq(
        'a lookup of one number is a number',
        (await listAll(features, [['filterByFormula', '{Release size} * 2 = 4']])).ids,
        [4, 10].map(F),
      )
      eq(
        'a formula reads the text an AI cell holds',
        (await listAll(features, [['filterByFormula', '{Name summary} = "Search"']])).ids,
        [F(1)],
      )
      eq('a formula field in error renders as one', undated['Due year'], broken)
      eq('ISERROR sees a referenced formula error', undated['Due label'], 'no date')
      eq('a referenced formula value passes through', fieldsOf(first.body)['Due label'], 'due 2026')
      eq(
        'filters see a referenced formula error',
        (await listAll(features, [['filterByFormula', 'ISERROR({Due year})']])).ids,
        [5, 6, 8, 9, 10].map(F),
      )
      eq(
        'operators carry a referenced formula error',
        (await listAll(features, [['filterByFormula', '{Due year} & "" = ""']])).ids,
        [],
      )
      const changed = await http(`${features}/${F(2)}`, {
        method: 'PATCH',
        json: { fields: { Priority: 4 } },
      })
      eq(
        'formula fields recompute on writes',
        fieldsOf(changed.body).Calculated,
        'CSV:2026-07-01:8',
      )
      eq(
        'view formulas recompute on writes',
        (await listAll(features, [['view', 'Formula view']])).ids,
        [],
      )
    } finally {
      await sim.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function single(origin: string): Promise<void> {
  const v0 = `${origin}/_run/single/v0`
  const features = `${v0}/${ROADMAP}/${FEATURES}`
  await reset(origin, 'single')
  const one = await http(`${v0}/${ROADMAP}/Features/${F(3)}`)
  eq(
    'get a record',
    [one.status, Object.keys(obj(one.body)), fieldsOf(one.body).Name ?? null],
    [200, ['id', 'createdTime', 'fields'], 'Dark mode'],
  )
  const byId = await http(`${v0}/${ROADMAP}/Features/${F(3)}?returnFieldsByFieldId=true`)
  eq('get a record keyed by field id', fieldsOf(byId.body).fldFeatName000001, 'Dark mode')
  await expect(
    'a well-formed missing record is the 403 an ungranted one gets',
    `${v0}/${ROADMAP}/Features/recZZZZZZZZZZZZZZ`,
    {},
    403,
    MODEL,
  )
  await expect(
    'a malformed record id is 404 NOT_FOUND before auth',
    `${v0}/${ROADMAP}/Features/recShort`,
    { token: null },
    404,
    NOT_FOUND,
  )
  const other = await http(`${v0}/${ROADMAP}/Features/${REL(1)}`)
  eq(
    'a record of another table is found base-wide',
    [
      other.status,
      fieldsOf(other.body).Name ?? null,
      fieldsOf(other.body)['Feature count'] ?? null,
    ],
    [200, 'v1.0', 3],
  )
  eq(
    'get record ignores an unknown parameter',
    (await http(`${features}/${F(3)}?colour=red`)).status,
    200,
  )
  await expect(
    'get record refuses an unknown cellFormat',
    `${features}/${F(3)}?cellFormat=x`,
    {},
    422,
    INVALID,
  )
  await expect(
    'but an unknown record comes first',
    `${features}/${MISSING_ID}?cellFormat=x`,
    {},
    403,
    MODEL,
  )
  await expect(
    'and after cellFormat=string with no zone',
    `${features}/${MISSING_ID}?cellFormat=string`,
    {},
    422,
    STRING_FORMAT,
  )
  await expect('unknown table beats a real record', `${v0}/${ROADMAP}/Nope/${F(3)}`, {}, 403, MODEL)
}

async function stamps(origin: string): Promise<void> {
  const features = `${origin}/_run/stamps/v0/${ROADMAP}/${FEATURES}/`
  await reset(origin, 'stamps', { epoch: '2026-09-01T00:00:00.250Z' })
  const zone = process.env.TZ
  process.env.TZ = 'America/New_York'
  try {
    const made = await http(features, {
      method: 'POST',
      json: { fields: { Name: 'Zoneless', Kickoff: '2026-05-04T09:30:00' } },
    })
    eq(
      'a create at /{table}/ is one too, stamped in whole seconds',
      obj(made.body).createdTime,
      '2026-09-01T00:00:01.000Z',
    )
    eq(
      "a time with no zone is UTC, whatever the host's zone",
      fieldsOf(made.body).Kickoff,
      '2026-05-04T09:30:00.000Z',
    )
    const zoned = await http(`${features}${NEW('rec', 1)}`, {
      method: 'PATCH',
      json: { fields: { Kickoff: 'May 4, 2026 9:30 AM EST' } },
    })
    eq(
      'and one that names a zone is read in it',
      fieldsOf(zoned.body).Kickoff,
      '2026-05-04T14:30:00.000Z',
    )
    await http(`${origin}/_run/stamps/_world/faults`, {
      method: 'POST',
      json: { plans: [{ method: 'POST', route: '/v0/:base/:table', status: 503, times: 1 }] },
    })
    const faulted = await http(features, { method: 'POST', json: { fields: { Name: 'x' } } })
    eq('a fault set on a route meets its address with a slash too', faulted.status, 503)
  } finally {
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  }
}

// Live Airtable makes the record without an attachment it has no address to load.
async function attachments(origin: string): Promise<void> {
  const features = `${origin}/_run/attachments/v0/${ROADMAP}/${FEATURES}`
  await reset(origin, 'attachments')
  const send = async (method: string, json: JsonValue, url = features): Promise<Json> => {
    const r = await http(url, { method, json })
    eq(`${method} ${JSON.stringify(json)} goes through`, r.status, 200)
    return obj(r.body)
  }
  const urls = (record: JsonValue | undefined): JsonValue =>
    list(fieldsOf(record).Mockups ?? []).map((item) => obj(item).url ?? null)
  const LOST = { message: 'partialSuccess', reasons: ['attachmentsFailedUploading'] }
  const good = 'HTTPS://example.com/a.png'
  const bad = ['x', 'ftp://x', 'https://', 'http://a b', 'www.example.com/a.png', '']
  const made = await send('POST', {
    records: [
      ...bad.map((url) => ({ fields: { Mockups: [{ url }] } })),
      { fields: { Mockups: [{ url: 'x' }, { url: good }] } },
      { fields: { Mockups: 5 } },
    ],
  })
  eq('a url that is no web address is left out', list(made.records).map(urls), [
    ...bad.map(() => []),
    [good],
    [],
  ])
  eq('and the reply says so once', made.details, LOST)
  const [id = ''] = ids(list(made.records).slice(bad.length))
  const kept = list(fieldsOf(list(made.records)[bad.length]).Mockups)
  const one = `${features}/${id}`
  const patched = await send('PATCH', { fields: { Mockups: [...kept, { url: 'x' }] } }, one)
  eq(
    'an update keeps the attachment it lists',
    [urls(patched), patched.details ?? null],
    [[good], LOST],
  )
  const cleared = await send('PATCH', { fields: { Mockups: {} } }, one)
  eq('what is no list clears the cell', [urls(cleared), cleared.details ?? null], [[], null])
  const merged = await send('PATCH', {
    performUpsert: { fieldsToMergeOn: ['Name'] },
    records: [{ fields: { Name: 'Dark mode', Mockups: [{ url: 'x' }] } }],
  })
  eq('an upsert says so too', merged.details, LOST)
}

async function writes(origin: string): Promise<void> {
  const EPOCH = '2026-09-01T00:00:00.000Z'
  const at = (n: number): string => new Date(Date.parse(EPOCH) + n * 1000).toISOString()
  const v0 = `${origin}/_run/writes/v0`
  const features = `${v0}/${ROADMAP}/${FEATURES}`
  const post = (json: JsonValue, url = features): Promise<Res> =>
    http(url, { method: 'POST', json })
  const patch = (json: JsonValue, url = features): Promise<Res> =>
    http(url, { method: 'PATCH', json })
  const put = (json: JsonValue, url = features): Promise<Res> => http(url, { method: 'PUT', json })
  const get = async (id: string, table = FEATURES): Promise<Json> =>
    fieldsOf((await http(`${v0}/${ROADMAP}/${table}/${id}`)).body)
  await reset(origin, 'writes', { epoch: EPOCH })

  const created = await post({
    fields: { Name: 'Webhooks', Status: 'Todo', Priority: 2, Tags: ['backend'] },
  })
  check(
    'a minted id reads as a seeded one, and is the same on every run',
    NEW('rec', 1) === 'recE29JRkBfrFABq8' && /^rec[A-Za-z0-9]{14}$/.test(NEW('rec', 1)),
    NEW('rec', 1),
  )
  eq('create one record: minted id, run clock, next autoNumber, derived cells', created.body, {
    id: NEW('rec', 1),
    createdTime: at(1),
    fields: {
      Name: 'Webhooks',
      Status: 'Todo',
      Tags: ['backend'],
      Priority: 2,
      Ticket: 'FT-11',
      Created: at(1),
      Number: 11,
      'Last modified': at(1),
    },
  })
  const pair = await post({
    records: [{ fields: { Name: 'Alpha' } }, { fields: { Name: 'Beta', Shipped: true } }],
  })
  eq(
    'create a batch: one timestamp, consecutive numbers',
    list(obj(pair.body).records).map((r) => [
      obj(r).id ?? null,
      obj(r).createdTime ?? null,
      fieldsOf(r).Number ?? null,
    ]),
    [
      [NEW('rec', 2), at(2), 12],
      [NEW('rec', 3), at(2), 13],
    ],
  )
  await expect(
    'an empty batch is refused',
    features,
    { method: 'POST', json: { records: [] } },
    422,
    NO_RECORDS,
  )
  await expect(
    'a body with neither records nor fields',
    features,
    { method: 'POST', json: {} },
    422,
    NO_FIELDS,
  )
  await expect(
    'a create record may carry only fields',
    features,
    { method: 'POST', json: { records: [{ id: F(1), fields: {} }] } },
    422,
    INVALID,
  )
  await expect(
    'an unknown body key is refused',
    features,
    { method: 'POST', json: { fields: {}, colour: 1 } },
    422,
    INVALID,
  )
  for (const name of ['Ticket', 'Created', 'Number', 'Release date', 'Last modified']) {
    await expect(
      `writing computed ${name} is refused`,
      features,
      { method: 'POST', json: { fields: { [name]: 'x' } } },
      422,
      computed(name),
    )
  }
  for (const [value, why] of [
    ['x', ' for field Mockups: parameters must be objects, not strings'],
    [['x'], ' object for field Mockups: "x"'],
    [[{}], ' object for field Mockups: {}'],
    [[{ filename: 'a' }], ' object for field Mockups: {\n  "filename": "a"\n}'],
    [[{ id: 'attZZZZZZZZZZZZZZ' }], ' object for field Mockups: {\n  "id": "attZZZZZZZZZZZZZZ"\n}'],
  ] satisfies Array<[JsonValue, string]>) {
    await expect(
      `the attachment ${JSON.stringify(value)} is refused`,
      features,
      { method: 'POST', json: { fields: { Mockups: value } } },
      422,
      fault('INVALID_ATTACHMENT_OBJECT', `Invalid attachment${why}`),
    )
  }
  await expect(
    'an unknown field is refused',
    features,
    { method: 'POST', json: { fields: { Nope: 1 } } },
    422,
    unknownField('Nope'),
  )
  await expect(
    'a text for a number',
    features,
    { method: 'POST', json: { fields: { Priority: 'high' } } },
    422,
    badValue('Priority'),
  )
  await expect(
    'a string for a checkbox',
    features,
    { method: 'POST', json: { fields: { Shipped: 'yes' } } },
    422,
    badValue('Shipped'),
  )
  await expect(
    'a non-date for a date',
    features,
    { method: 'POST', json: { fields: { Due: 'tomorrow' } } },
    422,
    badCell('Cannot parse date value "tomorrow" for field Due'),
  )
  await expect(
    'a link to a missing record',
    features,
    { method: 'POST', json: { fields: { Release: ['recZZZZZZZZZZZZZZ'] } } },
    422,
    fault('ROW_DOES_NOT_EXIST', 'Record ID recZZZZZZZZZZZZZZ does not exist'),
  )
  await expect(
    'an unknown collaborator',
    features,
    { method: 'POST', json: { fields: { Owner: { id: 'usrZZZZZZZZZZZZZZ' } } } },
    422,
    badCell('Cannot parse value "{"id":"usrZZZZZZZZZZZZZZ"}" for field Owner'),
  )
  await expect(
    'an unknown select option without typecast',
    features,
    { method: 'POST', json: { fields: { Status: 'Blocked' } } },
    422,
    badChoice('Blocked'),
  )
  await expect(
    'an unknown multi-select option without typecast',
    features,
    { method: 'POST', json: { fields: { Tags: ['backend', 'ops'] } } },
    422,
    badChoice('ops'),
  )
  const cast = await post({
    fields: { Name: 'Gamma', Status: 'Blocked', Priority: '3' },
    typecast: true,
  })
  eq(
    'typecast adds the option and converts the number; refusals burned no id',
    [
      obj(cast.body).id ?? null,
      fieldsOf(cast.body).Status ?? null,
      fieldsOf(cast.body).Priority ?? null,
    ],
    [NEW('rec', 4), 'Blocked', 3],
  )
  const schema = obj((await http(`${v0}/meta/bases/${ROADMAP}/tables`)).body)
  const status = obj(list(obj(list(schema.tables)[0]).fields)[2])
  eq(
    'the new option is in the schema',
    list(obj(status.options).choices).map((c) => obj(c).name ?? null),
    ['Todo', 'In progress', 'Done', 'Blocked'],
  )
  eq('with a minted id', obj(list(obj(status.options).choices)[3]).id, NEW('sel', 1))

  const patched = await patch({ records: [{ id: F(2), fields: { Priority: 1 } }] })
  eq(
    'PATCH updates what it names and moves Last modified',
    list(obj(patched.body).records)
      .map(fieldsOf)
      .map((f) => [f.Priority ?? null, f.Notes ?? null, f['Last modified'] ?? null]),
    [[1, 'Weekly export of the metrics board.', at(4)]],
  )
  await expect(
    'PATCH without an id',
    features,
    { method: 'PATCH', json: { records: [{ fields: { Priority: 1 } }] } },
    422,
    UPDATE_RECORDS,
  )
  await expect(
    'PATCH with a malformed id',
    features,
    { method: 'PATCH', json: { records: [{ id: 'bogus', fields: {} }] } },
    422,
    UPDATE_RECORDS,
  )
  await expect('PATCH with no records', features, { method: 'PATCH', json: {} }, 422, INVALID)
  await expect(
    'PATCH a missing record',
    features,
    { method: 'PATCH', json: { records: [{ id: 'recZZZZZZZZZZZZZZ', fields: {} }] } },
    422,
    ROW_MISSING,
  )
  await expect(
    'PATCH a missing record twice',
    features,
    {
      method: 'PATCH',
      json: {
        records: [
          { id: MISSING_ID, fields: {} },
          { id: MISSING_ID, fields: {} },
        ],
      },
    },
    422,
    TWICE,
  )
  await expect(
    'PATCH a missing record by its address, with no fields',
    `${features}/${MISSING_ID}`,
    { method: 'PATCH', json: {} },
    403,
    MODEL,
  )
  await expect(
    'PATCH a computed field',
    features,
    { method: 'PATCH', json: { records: [{ id: F(2), fields: { Ticket: 'x' } }] } },
    422,
    computed('Ticket'),
  )

  const replaced = await put({ records: [{ id: F(5), fields: { Name: 'Offline mode v2' } }] })
  eq(
    'PUT clears every writable field it leaves out',
    fieldsOf(list(obj(replaced.body).records)[0]),
    {
      Name: 'Offline mode v2',
      Ticket: 'FT-5',
      Created: '2026-04-05T09:00:00.000Z',
      Number: 5,
      'Last modified': at(5),
    },
  )

  await patch({ records: [{ id: F(5), fields: { Release: [REL(2)] } }] })
  eq('linking fills the lookup', (await get(F(5)))['Release date'], ['2026-07-15'])
  eq(
    'and the inverse side, and its count',
    [
      (await get(REL(2), RELEASES)).Features ?? null,
      (await get(REL(2), RELEASES))['Feature count'] ?? null,
    ],
    [[F(2), F(6), F(8), F(5)], 4],
  )
  await patch(
    { records: [{ id: REL(1), fields: { Features: [F(1), F(3)] } }] },
    `${v0}/${ROADMAP}/${RELEASES}`,
  )
  const seven = await get(F(7))
  eq(
    'unlinking from the other side clears this side and moves its Last modified',
    [seven.Release ?? null, seven['Release date'] ?? null, seven['Last modified'] ?? null],
    [null, null, at(7)],
  )

  const upsert = await patch({
    performUpsert: { fieldsToMergeOn: ['Name'] },
    records: [
      { fields: { Name: 'CSV export', Priority: 2 } },
      { fields: { Name: 'Search v2', Priority: 4 } },
      { id: F(6), fields: { Priority: 5 } },
    ],
  })
  const up = obj(upsert.body)
  eq(
    'upsert: one match updates, none creates, an id is a plain update',
    [up.updatedRecords ?? null, up.createdRecords ?? null],
    [[F(2), F(6)], [NEW('rec', 5)]],
  )
  eq(
    'upsert renders in request order',
    list(up.records).map((r) => [obj(r).id ?? null, fieldsOf(r).Priority ?? null]),
    [
      [F(2), 2],
      [NEW('rec', 5), 4],
      [F(6), 5],
    ],
  )
  await post({ records: [{ fields: { Name: 'Twin' } }, { fields: { Name: 'Twin' } }] })
  await expect(
    'upsert refuses more than one match',
    features,
    {
      method: 'PATCH',
      json: {
        performUpsert: { fieldsToMergeOn: ['Name'] },
        records: [{ fields: { Name: 'Twin' } }],
      },
    },
    422,
    badCell('Cannot update more than one record for fields to merge on'),
  )
  await expect(
    'upsert refuses a computed merge field',
    features,
    {
      method: 'PATCH',
      json: {
        performUpsert: { fieldsToMergeOn: ['Ticket'] },
        records: [{ fields: { Name: 'x' } }],
      },
    },
    422,
    fault(
      'UNSUPPORTED_FIELD_TYPE_TO_UPSERT',
      'The provided fields to merge on have unsupported types',
    ),
  )
  await expect(
    'upsert refuses an unknown merge field',
    features,
    {
      method: 'PATCH',
      json: { performUpsert: { fieldsToMergeOn: ['Nope'] }, records: [{ fields: { Name: 'x' } }] },
    },
    422,
    unknownField('Nope'),
  )
  const one = await patch({ fields: { Notes: 'Weekly and monthly.' } }, `${features}/${F(2)}`)
  eq(
    'single-record PATCH',
    [
      obj(one.body).id ?? null,
      fieldsOf(one.body).Notes ?? null,
      fieldsOf(one.body).Priority ?? null,
    ],
    [F(2), 'Weekly and monthly.', 2],
  )
  const whole = await put({ fields: { Name: 'Mobile app', Status: 'Todo' } }, `${features}/${F(9)}`)
  eq(
    'single-record PUT is destructive',
    [
      fieldsOf(whole.body).Notes ?? null,
      fieldsOf(whole.body).Tags ?? null,
      fieldsOf(whole.body).Status ?? null,
    ],
    [null, null, 'Todo'],
  )
  await expect(
    'single-record PATCH needs fields',
    `${features}/${F(2)}`,
    { method: 'PATCH', json: {} },
    422,
    NO_FIELDS,
  )
  await expect(
    'single-record PATCH of a missing record',
    `${features}/recZZZZZZZZZZZZZZ`,
    { method: 'PATCH', json: { fields: {} } },
    403,
    MODEL,
  )
  await expect('single-record DELETE', `${features}/${F(10)}`, { method: 'DELETE' }, 200, {
    id: F(10),
    deleted: true,
  })
  await expect('a deleted record is gone', `${features}/${F(10)}`, {}, 403, MODEL)
  eq('and gone from the other side of its link', (await get(REL(3), RELEASES)).Features, [F(4)])

  await expect(
    'DELETE a batch',
    `${features}${qs([
      ['records[]', NEW('rec', 2)],
      ['records[]', NEW('rec', 3)],
    ])}`,
    { method: 'DELETE' },
    200,
    {
      records: [
        { id: NEW('rec', 2), deleted: true },
        { id: NEW('rec', 3), deleted: true },
      ],
    },
  )
  await expect('DELETE with no ids', features, { method: 'DELETE' }, 422, DELETE_RECORDS)
  await expect(
    'DELETE a malformed id',
    `${features}?records[]=bogus`,
    { method: 'DELETE' },
    422,
    badRecords('"bogus" is not a valid record ID.'),
  )
  await expect(
    'DELETE a missing id',
    `${features}?records[]=recZZZZZZZZZZZZZZ`,
    { method: 'DELETE' },
    404,
    DELETE_MISSING,
  )
  await expect(
    'delete the record with comments',
    `${features}/${F(1)}`,
    { method: 'DELETE' },
    200,
    { id: F(1), deleted: true },
  )
  await expect('its comments went with it', `${features}/${F(1)}/comments`, {}, 403, MODEL)
  eq('and its link', (await get(REL(1), RELEASES)).Features, [F(3)])

  const [first = '', second = '', third = ''] = (await listAll(features)).ids
  const doomed = await http(features, { method: 'POST', json: { fields: { Name: 'zz last' } } })
  const last = String(obj(doomed.body).id)
  const walk = obj(
    (
      await http(
        `${features}${qs([
          [
            'filterByFormula',
            `OR(${[first, second, third, last].map((id) => `RECORD_ID() = '${id}'`).join(', ')})`,
          ],
          ['sort[0][field]', 'Name'],
          ['sort[0][direction]', 'desc'],
          ['pageSize', '1'],
        ])}`,
      )
    ).body,
  )
  eq('a listing opens on the record about to go', ids(list(walk.records)), [last])
  await http(`${features}/${last}`, { method: 'DELETE' })
  const onward = obj((await http(`${features}${qs([['offset', String(walk.offset)]])}`)).body)
  eq(
    'a listing goes on past a record deleted since its page',
    ids(list(onward.records)).sort(),
    [first, second, third].sort(),
  )

  const after = await listAll(features)
  const kept = [...[2, 3, 4, 5, 6, 7, 8, 9].map(F), ...[1, 4, 5, 6, 7].map((n) => NEW('rec', n))]
  eq('the table after every write, in id order', after.ids, kept.sort())
  const batch = await post({
    records: Array.from({ length: 10 }, () => ({ fields: { Name: 'Tied' } })),
  })
  eq(
    'records of one batch that a sort leaves tied come in id order',
    (
      await listAll(features, [
        ['filterByFormula', "{Name} = 'Tied'"],
        ['sort[0][field]', 'Name'],
      ])
    ).ids,
    ids(list(obj(batch.body).records)).sort(),
  )
  await expect(
    'malformed JSON on a write',
    features,
    { method: 'POST', raw: '{"fields":', contentType: 'application/json' },
    422,
    BODY,
  )
  await expect(
    'a read-only base refuses writes',
    `${v0}/${ARCHIVE}/Old Projects`,
    { method: 'POST', json: { fields: { Name: 'x' } } },
    403,
    PERMISSION,
  )
  await expect(
    'the restricted token cannot write outside its grant',
    `${v0}/${OPS}/${encodeURIComponent('Q3 / Budget')}`,
    { method: 'POST', json: { fields: { Item: 'x' } }, token: ROADMAP_ONLY },
    403,
    MODEL,
  )
  const budget = await http(`${v0}/${OPS}/${encodeURIComponent('Q3 / Budget')}`, {
    method: 'POST',
    json: { fields: { Item: 'Travel', Amount: 99.5, Share: 0.01 } },
  })
  eq('an editor base takes writes', fieldsOf(budget.body), {
    Item: 'Travel',
    Amount: 99.5,
    Share: 0.01,
  })
}

async function comments(origin: string): Promise<void> {
  const EPOCH = '2026-10-01T00:00:00.000Z'
  const at = (n: number): string => new Date(Date.parse(EPOCH) + n * 1000).toISOString()
  const v0 = `${origin}/_run/comments/v0`
  const on = (n: number): string => `${v0}/${ROADMAP}/${FEATURES}/${F(n)}/comments`
  await reset(origin, 'comments', { epoch: EPOCH })
  const page1 = obj((await http(on(1))).body)
  eq(
    'comments list newest first, one pageCap at a time',
    ids(list(page1.comments)),
    [5, 4, 3, 2].map((n) => `comFeat01Note000${String(n)}`),
  )
  check('a comment offset is handed out', typeof page1.offset === 'string')
  const page2 = obj((await http(`${on(1)}${qs([['offset', String(page1.offset)]])}`)).body)
  eq(
    'the last page says offset null',
    [ids(list(page2.comments)), 'offset' in page2 ? page2.offset : 'absent'],
    [['comFeat01Note0001'], null],
  )
  const unissued = `itr${'0'.repeat(14)}/com${'Z'.repeat(14)}`
  eq(
    'an offset never handed out has no comments',
    (await http(`${on(1)}${qs([['offset', unissued]])}`)).body,
    { comments: [], offset: null },
  )
  eq('a comment renders author, text and both times', list(page1.comments)[0], {
    id: 'comFeat01Note0005',
    author: { id: BEN, email: 'ben@example.com', name: 'Ben Ortiz' },
    text: 'Verified ✓',
    createdTime: '2026-06-14T10:00:00.000Z',
    lastUpdatedTime: '2026-06-14T11:30:00.000Z',
  })
  eq('a mention is expanded', obj(list(page1.comments)[1]).mentioned, {
    [BEN]: { type: 'user', id: BEN, displayName: 'Ben Ortiz', email: 'ben@example.com' },
  })
  const three = obj((await http(on(3))).body)
  eq(
    'one page with offset null, a threaded reply first',
    [
      ids(list(three.comments)),
      obj(list(three.comments)[0]).parentCommentId ?? null,
      'offset' in three ? three.offset : 'absent',
    ],
    [['comFeat03Note0002', 'comFeat03Note0001'], 'comFeat03Note0001', null],
  )
  eq('no comments is an empty page with offset null', (await http(on(2))).body, {
    comments: [],
    offset: null,
  })
  const small = obj((await http(`${on(1)}?pageSize=2`)).body)
  eq('pageSize applies to comments', list(small.comments).length, 2)
  await expect('comment pageSize is validated', `${on(1)}?pageSize=0`, {}, 422, PAGE_SIZE_RANGE)
  await expect('a garbage comment offset', `${on(1)}?offset=x`, {}, 200, {
    comments: [],
    offset: null,
  })
  await expect(
    'comments of a missing record',
    `${v0}/${ROADMAP}/${FEATURES}/recZZZZZZZZZZZZZZ/comments`,
    {},
    403,
    MODEL,
  )

  const made = await http(on(3), { method: 'POST', json: { text: 'Ship it' } })
  eq('create a comment', made.body, {
    id: NEW('com', 1),
    author: { id: ADA, email: 'ada@example.com', name: 'Ada Park' },
    text: 'Ship it',
    createdTime: at(1),
    lastUpdatedTime: null,
  })
  eq('it lists first', ids(list(obj((await http(on(3))).body).comments))[0], NEW('com', 1))
  await expect(
    'an empty comment is refused',
    on(3),
    { method: 'POST', json: { text: '' } },
    422,
    INVALID,
  )
  await expect(
    'an unknown comment key is refused',
    on(3),
    { method: 'POST', json: { text: 'x', colour: 1 } },
    422,
    INVALID,
  )
  await expect(
    'a reply to a missing comment',
    on(3),
    { method: 'POST', json: { text: 'x', parentCommentId: 'comZZZZZZZZZZZZZZ' } },
    422,
    BAD_PARENT,
  )
  const edited = await http(`${on(3)}/${NEW('com', 1)}`, {
    method: 'PATCH',
    json: { text: 'Shipped' },
  })
  eq(
    'edit your own comment',
    [obj(edited.body).text ?? null, obj(edited.body).lastUpdatedTime ?? null],
    ['Shipped', at(2)],
  )
  await expect(
    "editing someone else's comment is refused",
    `${on(1)}/comFeat01Note0002`,
    { method: 'PATCH', json: { text: 'x' } },
    403,
    PERMISSION,
  )
  const bens = await http(`${on(1)}/comFeat01Note0002`, {
    method: 'PATCH',
    json: { text: 'Grep push-down, please.' },
    token: ROADMAP_ONLY,
  })
  eq(
    'its author may edit it',
    [bens.status, obj(bens.body).text ?? null],
    [200, 'Grep push-down, please.'],
  )
  await expect(
    'a malformed comment id is 404 NOT_FOUND',
    `${on(1)}/comShort`,
    { method: 'PATCH', json: { text: 'x' } },
    404,
    NOT_FOUND,
  )
  await expect(
    'an edit of a missing comment names it',
    `${on(1)}/comZZZZZZZZZZZZZZ`,
    { method: 'PATCH', json: { text: 'x' } },
    422,
    {
      error: {
        type: 'ROW_COMMENT_DOES_NOT_EXIST',
        message: 'Row comment with id comZZZZZZZZZZZZZZ does not exist',
      },
    },
  )
  await expect(
    'a delete of a missing comment answers the type alone',
    `${on(1)}/comZZZZZZZZZZZZZZ`,
    { method: 'DELETE' },
    422,
    COMMENT_MISSING,
  )
  await expect('delete your own comment', `${on(3)}/${NEW('com', 1)}`, { method: 'DELETE' }, 200, {
    id: NEW('com', 1),
    deleted: true,
  })
  eq('it is gone', ids(list(obj((await http(on(3))).body).comments)), [
    'comFeat03Note0002',
    'comFeat03Note0001',
  ])
  await expect(
    'a read-only base refuses comments',
    `${v0}/${ARCHIVE}/Old Projects/recOld00000000001/comments`,
    { method: 'POST', json: { text: 'x' } },
    403,
    PERMISSION,
  )
}

// A webhook sees every record write on its base from its creation on, one
// payload per write, numbered from cursor 1; the sim never notifies.
async function webhooks(origin: string): Promise<void> {
  const EPOCH = '2026-10-01T00:00:00.000Z'
  const at = (n: number): string => new Date(Date.parse(EPOCH) + n * 1000).toISOString()
  const v0 = `${origin}/_run/webhooks/v0`
  const hooks = `${v0}/bases/${ROADMAP}/webhooks`
  const features = `${v0}/${ROADMAP}/${FEATURES}`
  const spec = { options: { filters: { dataTypes: ['tableData'] } } }
  await reset(origin, 'webhooks', { epoch: EPOCH })
  await expect('a base has no webhooks at first', hooks, {}, 200, { webhooks: [] })
  await expect(
    'a webhook needs a specification',
    hooks,
    { method: 'POST', json: { notificationUrl: 'https://example.com/ping' } },
    422,
    INVALID,
  )
  const bad: Array<[string, Json, Json]> = [
    ['an unknown key', { specification: spec, nope: 1 }, INVALID],
    [
      'an unknown data type',
      { specification: { options: { filters: { dataTypes: ['x'] } } } },
      INVALID,
    ],
    [
      'a notificationUrl that is none',
      { specification: spec, notificationUrl: 'x' },
      fault('INVALID_WEBHOOK_NOTIFICATION_URL', 'notificationUrl: invalid URL'),
    ],
  ]
  for (const [name, json, want] of bad) {
    await expect(`a webhook with ${name}`, hooks, { method: 'POST', json }, 422, want)
  }
  const hook = NEW('ach', 1)
  const expires = new Date(Date.parse(at(1)) + 7 * 24 * 3600 * 1000).toISOString()
  await expect(
    'create a webhook: minted id, seven days to live',
    hooks,
    { method: 'POST', json: { notificationUrl: 'https://example.com/ping', specification: spec } },
    200,
    { id: hook, macSecretBase64: Buffer.from(hook).toString('base64'), expirationTime: expires },
  )
  await expect('it lists with its next cursor', hooks, {}, 200, {
    webhooks: [
      {
        id: hook,
        areNotificationsEnabled: true,
        cursorForNextPayload: 1,
        lastNotificationResult: null,
        notificationUrl: 'https://example.com/ping',
        isHookEnabled: true,
        lastSuccessfulNotificationTime: null,
        expirationTime: expires,
        specification: spec,
      },
    ],
  })
  const payloads = `${hooks}/${hook}/payloads`
  await expect('no write, no payload', payloads, {}, 200, {
    payloads: [],
    cursor: 1,
    mightHaveMore: false,
    payloadFormat: 'v0',
  })
  await http(`${features}/${F(1)}`, { method: 'PATCH', json: { fields: { Priority: 5 } } })
  await expect('a write that changes nothing is no payload', payloads, {}, 200, {
    payloads: [],
    cursor: 1,
    mightHaveMore: false,
    payloadFormat: 'v0',
  })
  await http(`${features}/${F(1)}`, { method: 'PATCH', json: { fields: { Priority: 4 } } })
  const first = obj((await http(payloads)).body)
  const one = obj(list(first.payloads)[0])
  eq(
    'a write is one payload naming the records it changed',
    [
      first.cursor ?? null,
      first.mightHaveMore ?? null,
      list(first.payloads).length,
      one.timestamp ?? null,
    ],
    [2, false, 1, at(3)],
  )
  eq(
    'the payload is v0, numbered by the base, keyed by table and record',
    [
      one.payloadFormat ?? null,
      one.baseTransactionNumber ?? null,
      Object.keys(obj(obj(obj(one.changedTablesById)[FEATURES]).changedRecordsById)),
    ],
    ['v0', 1, [F(1)]],
  )
  const made = obj(
    (await http(features, { method: 'POST', json: { fields: { Name: 'Hook' } } })).body,
  )
  await http(`${features}/${String(made.id)}`, { method: 'DELETE' })
  const next = obj((await http(`${payloads}?cursor=2`)).body)
  eq(
    'a create and a delete follow from the cursor',
    [
      next.cursor ?? null,
      list(next.payloads).map((p) => Object.keys(obj(obj(obj(p).changedTablesById)[FEATURES]))),
    ],
    [4, [['createdRecordsById'], ['destroyedRecordIds']]],
  )
  const paged = obj((await http(`${payloads}?limit=1`)).body)
  eq(
    'limit pages them',
    [list(paged.payloads).length, paged.cursor ?? null, paged.mightHaveMore ?? null],
    [1, 2, true],
  )
  const end = obj((await http(`${payloads}?cursor=3&limit=1`)).body)
  eq(
    'a full page says there may be more, with none after it',
    [end.cursor ?? null, end.mightHaveMore ?? null],
    [4, true],
  )
  const whole = (await http(payloads)).body
  for (const query of ['limit=51', 'limit=0', 'cursor=0', 'cursor=x', 'since=1']) {
    eq(`payloads read ${query} as none`, (await http(`${payloads}?${query}`)).body, whole)
  }
  await expect('an unknown webhook', `${hooks}/achZZZZZZZZZZZZZZ/payloads`, {}, 403, MODEL)
  await expect(
    "a webhook is its own base's",
    `${v0}/bases/${OPS}/webhooks/${hook}/payloads`,
    {},
    403,
    MODEL,
  )
  await expect(
    'a base the token cannot see',
    `${v0}/bases/${OPS}/webhooks`,
    { token: ROADMAP_ONLY },
    403,
    MODEL,
  )
  await expect('delete a webhook', `${hooks}/${hook}`, { method: 'DELETE' }, 200, {})
  await expect(
    'and once only',
    `${hooks}/${hook}`,
    { method: 'DELETE' },
    404,
    fault('NOT_FOUND', 'Hook does not exist'),
  )
  await expect('it is gone with its payloads', hooks, {}, 200, { webhooks: [] })
  await expect('its payloads go with it', payloads, {}, 403, MODEL)
}

async function isolation(origin: string): Promise<void> {
  const features = (run: string): string => `${origin}/_run/${run}/v0/${ROADMAP}/${FEATURES}`
  await reset(origin, 'iso-a')
  await reset(origin, 'iso-b')
  const made = await http(features('iso-a'), {
    method: 'POST',
    json: { fields: { Name: 'Only in A' } },
  })
  const id = String(obj(made.body).id)
  eq('the write landed in its run', (await listAll(features('iso-a'))).ids.length, 11)
  eq('another run never sees it', (await listAll(features('iso-b'))).ids.length, 10)
  await expect('not even by id', `${features('iso-b')}/${id}`, {}, 403, MODEL)
  eq(
    'nor does the bare origin',
    (await listAll(`${origin}/v0/${ROADMAP}/${FEATURES}`)).ids.length,
    10,
  )
  await reset(origin, 'iso-a')
  eq('a reset puts the run back', (await listAll(features('iso-a'))).ids.length, 10)
  await expect(
    'a run nobody reset answers 401, even to a good token',
    `${origin}/_run/never-seeded/v0/meta/bases`,
    {},
    401,
    AUTH,
  )
  await reset(origin, 'cap1', { extras: { pageCap: 1 } })
  eq(
    'extras.pageCap overrides the fixture for one reset',
    (await listAll(features('cap1'))).sizes,
    Array.from({ length: 10 }, () => 1),
  )
  const refused = await http(`${origin}/_run/cap2/reset`, {
    method: 'POST',
    json: { extras: { colour: 1 } },
    token: null,
  })
  eq('an unknown extras key is a 400', refused.status, 400)
}

async function routes(origin: string): Promise<void> {
  const v0 = `${origin}/_run/routes/v0`
  await reset(origin, 'routes')
  const unrouted: Array<[string, string]> = [
    ['GET', `${v0}/${ROADMAP}`],
    ['GET', `${origin}/v1/meta/bases`],
    ['DELETE', `${v0}/meta/bases`],
    ['GET', `${v0}/${ROADMAP}/Features/${F(1)}/records`],
    ['POST', `${v0}/${ROADMAP}/Features/${F(1)}`],
    ['GET', `${v0}/meta/bases/${ROADMAP}`],
  ]
  for (const [method, url] of unrouted) {
    await expect(
      `${method} ${url.replace(origin, '')} is 404 NOT_FOUND`,
      url,
      { method, token: null },
      404,
      NOT_FOUND,
    )
  }
  const r = await http(`${v0}/nope`, { token: null })
  eq('a 404 is json too', r.type, 'application/json; charset=utf-8')
}

async function announce(): Promise<void> {
  const child = serving('airtable')
  const { lines } = await announced(child)
  try {
    const first = lines[0] ?? ''
    check(
      'main.ts announces AIRTABLE_URL',
      ANNOUNCE_RE.test(first) && first.startsWith('AIRTABLE_URL='),
      first,
    )
    const r = await http(`${urlIn(lines, 'AIRTABLE_URL')}/v0/meta/bases`)
    eq('the standalone sim serves the fixture at once', list(obj(r.body).bases).length, 3)
  } finally {
    child.kill('SIGTERM')
  }
}

const sim = await start(airtableSim, { fixtureRoot: FIXTURES })
try {
  await meta(sim.endpoint)
  await reads(sim.endpoint)
  await formulas(sim.endpoint)
  await single(sim.endpoint)
  await stamps(sim.endpoint)
  await attachments(sim.endpoint)
  await writes(sim.endpoint)
  await comments(sim.endpoint)
  await webhooks(sim.endpoint)
  await isolation(sim.endpoint)
  await routes(sim.endpoint)
} finally {
  await sim.close()
}
await announce()
liveFormulas()
await formulaFields()
await liveFields()
await liveWrites()
passed('airtable')
