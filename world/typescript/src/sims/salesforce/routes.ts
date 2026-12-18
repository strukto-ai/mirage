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

import { tablesOf } from '../../engine/index.ts'
import type { Cell, Column, Ctx, JsonValue, Reply, Route } from '../../engine/index.ts'
import {
  add,
  api,
  body,
  byId,
  drop,
  edit,
  fail,
  fields,
  get,
  integer,
  nextId,
  publicRow,
  rows,
  text,
} from '../rest.ts'
import type { Fields } from '../rest.ts'
import { filterRows } from '../query.ts'

const objects = new Map([
  ['Account', '001'],
  ['Contact', '003'],
  ['Lead', '00Q'],
  ['Opportunity', '006'],
  ['Case', '500'],
  ['Task', '00T'],
])
const root = '/services/data/v:version'
function customField(name: string): boolean {
  return /^[a-zA-Z]\w*__c$/i.test(name)
}
const readOnly = new Set(['Id', 'CreatedDate', 'LastModifiedDate', 'CaseNumber'])
export function error(status: number, message: string, code?: string): Reply {
  return {
    status,
    body: [
      {
        message,
        errorCode:
          code ??
          (status === 404
            ? 'NOT_FOUND'
            : status === 401
              ? 'INVALID_SESSION_ID'
              : 'MALFORMED_QUERY'),
      },
    ],
  }
}
const handle = api(error)
function objectName(input: string): string {
  return (
    [...objects.keys()].find((k) => k.toLowerCase() === input.toLowerCase()) ??
    fail(404, 'Unknown sObject', 'INVALID_TYPE')
  )
}
function kind(ctx: Ctx): string {
  return objectName(ctx.params.type ?? '')
}
function columns(ctx: Ctx, name: string): Column[] {
  const table = tablesOf(ctx.sql).find((t) => t.name === 'Salesforce' + name)
  if (!table) fail(404, 'Unknown sObject')
  return table.columns.filter((c) => !['tenant', 'seq', 'custom'].includes(c.name))
}
function resource(ctx: Ctx, name: string): string {
  return `/services/data/v${ctx.params.version ?? '61.0'}/sobjects/${name}`
}
function describe(ctx: Ctx, name: string): Fields {
  const base = resource(ctx, name)
  return {
    name,
    label: name,
    keyPrefix: objects.get(name) ?? null,
    createable: true,
    updateable: true,
    deletable: true,
    queryable: true,
    custom: false,
    urls: { sobject: base, describe: base + '/describe', rowTemplate: base + '/{ID}' },
    fields: columns(ctx, name).map((c) => ({
      name: c.name,
      label: c.name,
      type:
        c.name === 'Id'
          ? 'id'
          : c.type === 'INTEGER'
            ? 'int'
            : c.type === 'REAL'
              ? 'double'
              : c.name.endsWith('Id')
                ? 'reference'
                : 'string',
      nillable: !c.required,
      createable: !readOnly.has(c.name),
      updateable: !readOnly.has(c.name),
    })),
  }
}
function render(ctx: Ctx, name: string, item: Fields): Fields {
  const { custom, ...data } = publicRow(item)
  const extra = fields(JSON.parse(String(custom)) as JsonValue)
  if (name === 'Contact' || name === 'Lead')
    data.Name = [data.FirstName, data.LastName].filter(Boolean).join(' ')
  return {
    ...extra,
    ...data,
    attributes: { type: name, url: resource(ctx, name) + '/' + String(data.Id) },
  }
}
function project(data: Fields, keys: string[]): Fields {
  if (keys.length === 0) return data
  const out: Fields = { attributes: data.attributes ?? null }
  for (const wanted of keys) {
    const key = Object.keys(data).find((k) => k.toLowerCase() === wanted.toLowerCase())
    if (!key && !customField(wanted)) fail(400, 'Unknown field ' + wanted, 'INVALID_FIELD')
    out[key ?? wanted] = key ? (data[key] ?? null) : null
  }
  return out
}
function one(ctx: Ctx): Reply {
  const name = kind(ctx)
  const item = get<Fields>(ctx, 'Salesforce' + name, ctx.params.id ?? '')
  return {
    status: 200,
    body: project(
      render(ctx, name, item),
      ctx.query
        .get('fields')
        ?.split(',')
        .map((f) => f.trim()) ?? [],
    ),
  }
}
function save(ctx: Ctx): Reply {
  const name = kind(ctx)
  const table = 'Salesforce' + name
  const id = ctx.params.id
  const item = id ? get<Fields>(ctx, table, id) : null
  const custom = fields(JSON.parse(String(item?.custom ?? '{}')) as JsonValue)
  const input = body(ctx)
  const values: Record<string, Cell> = {}
  const schema = columns(ctx, name)
  for (const [key, value] of Object.entries(input)) {
    const c = schema.find((c) => c.name === key)
    if (!c && customField(key)) {
      const existing = Object.keys(custom).find((k) => k.toLowerCase() === key.toLowerCase())
      custom[existing ?? key] = value
      continue
    }
    if (!c || readOnly.has(key))
      fail(400, 'Cannot write field ' + key, 'INVALID_FIELD_FOR_INSERT_UPDATE')
    if (
      value !== null &&
      (c.type === 'TEXT'
        ? typeof value !== 'string'
        : typeof value !== 'number' ||
          !Number.isFinite(value) ||
          (c.type === 'INTEGER' && !Number.isInteger(value)))
    )
      fail(400, 'Invalid value for ' + key, 'INVALID_TYPE_ON_FIELD_IN_RECORD')
    if (c.required && (value === null || value === ''))
      fail(400, 'Missing ' + key, 'REQUIRED_FIELD_MISSING')
    if (
      (key === 'AccountId' || key === 'ContactId') &&
      value &&
      !byId(ctx, 'Salesforce' + key.slice(0, -2), String(value))
    )
      fail(400, 'Invalid reference', 'INVALID_CROSS_REFERENCE_KEY')
    values[key] = value as Cell
  }
  values.custom = JSON.stringify(custom)
  if (id) {
    edit(ctx, table, id, { ...values, LastModifiedDate: ctx.clock.nowIso() })
    return { status: 204 }
  }
  for (const c of schema) {
    if (c.required && c.default === null && !readOnly.has(c.name) && !Object.hasOwn(values, c.name))
      fail(400, 'Missing ' + c.name, 'REQUIRED_FIELD_MISSING')
  }
  const prefix = objects.get(name) ?? ''
  const Id = nextId(
    ctx,
    table,
    (n) => prefix + String(n).padStart(12, '0') + (/[A-Z]/.test(prefix) ? 'EAA' : 'AAA'),
  )
  const stamp = ctx.clock.nowIso()
  if (name === 'Case') values.CaseNumber = Id.slice(7, 15)
  add(ctx, table, { ...values, Id, CreatedDate: stamp, LastModifiedDate: stamp })
  return { status: 201, body: { id: Id, success: true, errors: [] } }
}
function query(ctx: Ctx): Reply {
  const statement = text(ctx.query.get('q'), 'q').trim()
  const parsed =
    /^select\s+(.+?)\s+from\s+(\w+)(?:\s+where\s+(.+?))?(?:\s+order\s+by\s+(\w+)(?:\s+(asc|desc))?)?(?:\s+limit\s+(\d+))?(?:\s+offset\s+(\d+))?$/is.exec(
      statement,
    )
  if (!parsed) fail(400, 'Unsupported SOQL query')
  const [, selection = '', type = '', where = '', sort, dir = 'asc', limit, offset] = parsed
  const name = objectName(type)
  const count = /^count\(\)$/i.test(selection)
  const keys = selection.split(',').map((k) => k.trim())
  const known = columns(ctx, name).map((c) => c.name.toLowerCase())
  if (['Contact', 'Lead'].includes(name)) known.push('name')
  if (!count && keys.some((k) => !known.includes(k.toLowerCase()) && !customField(k)))
    fail(400, 'Unknown field', 'INVALID_FIELD')
  const data = rows<Fields>(ctx, 'Salesforce' + name).map((row) => render(ctx, name, row))
  const conditions = where + (sort ? ' ORDER BY ' + sort + ' ' + dir : '')
  const found = filterRows(
    data,
    conditions,
    (row) => row,
    ['=', '!=', 'like', 'in', '<', '>', '<=', '>='],
    customField,
  )
  const start = integer(offset, 0)
  const subset = found.slice(start, start + integer(limit, found.length))
  return {
    status: 200,
    body: {
      totalSize: subset.length,
      done: true,
      records: count ? [] : subset.map((row) => project(row, keys)),
    },
  }
}
export function routes(): Route[] {
  const s = root + '/sobjects'
  const item = s + '/:type'
  return [
    ...['/services/data', '/services/data/'].map((path) =>
      handle('GET', path, () => ({
        status: 200,
        body: [{ label: 'Summer 24', url: '/services/data/v61.0', version: '61.0' }],
      })),
    ),
    ...['', '/'].flatMap((suffix) => [
      handle('GET', root + suffix, (ctx) => ({
        status: 200,
        body: {
          sobjects: `/services/data/v${ctx.params.version}/sobjects`,
          query: `/services/data/v${ctx.params.version}/query`,
        },
      })),
      handle('GET', s + suffix, (ctx) => ({
        status: 200,
        body: { sobjects: [...objects.keys()].map((name) => describe(ctx, name)) },
      })),
      handle('GET', item + suffix, (ctx) => ({
        status: 200,
        body: { objectDescribe: describe(ctx, kind(ctx)), recentItems: [] },
      })),
      handle('POST', item + suffix, save),
      handle('GET', root + '/query' + suffix, query),
      handle('GET', root + '/queryAll' + suffix, query),
    ]),
    handle('GET', item + '/describe', (ctx) => ({ status: 200, body: describe(ctx, kind(ctx)) })),
    handle('GET', item + '/:id', one),
    handle('PATCH', item + '/:id', save),
    handle('DELETE', item + '/:id', (ctx) =>
      drop(ctx, 'Salesforce' + kind(ctx), ctx.params.id ?? ''),
    ),
  ]
}
