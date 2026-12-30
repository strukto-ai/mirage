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

import { hasBearer, isObject, route, transaction } from '../../engine/index.ts'
import type { Ctx, Route } from '../../engine/index.ts'
import { stamp } from './books.ts'
import type { Fields } from './books.ts'
import { Fault, badProperty, business, denied, notFound, unsupported } from './faults.ts'
import { kindNamed } from './kinds.ts'
import { companyOf } from './ledger.ts'
import { queryResponse } from './query.ts'
import { reportNamed } from './reports.ts'
import { Desk, add, change, removed, voided } from './writes.ts'

const BASE = '/v3/company/:realm'
const VOIDABLE = ['Invoice', 'Payment', 'BillPayment']
const REMOVABLE = ['Invoice', 'Bill', 'Payment', 'BillPayment']

type Answer = (desk: Desk) => Fields

// One endpoint: the token and the company first, then `answer`, whose refusal
// is a Fault body. A write that is refused leaves nothing behind.
function endpoint(method: string, path: string, answer: Answer, write = false): Route {
  return route(
    method,
    `${BASE}${path}`,
    (ctx) => {
      const ms = ctx.clock.nowMs()
      if (!hasBearer(ctx.headers)) return denied(401, ms)
      const company = companyOf(ctx.sql, ctx.tenant)
      if (company === null || company.realmId !== ctx.params.realm) return denied(403, ms)
      try {
        const run = (): Fields => answer(new Desk(ctx, company, ms))
        return { status: 200, body: write ? transaction(ctx.sql, run) : run() }
      } catch (err: unknown) {
        if (!(err instanceof Fault)) throw err
        const status = err.system ? 200 : 400
        return { status, body: { ...err.body(), time: stamp(ms, company.timeZone, true) } }
      }
    },
    { write },
  )
}

function timed(desk: Desk, body: Fields): Fields {
  return { ...body, time: stamp(desk.ms, desk.company.timeZone, true) }
}

function kindOf(desk: Desk): string {
  const kind = kindNamed(desk.ctx.params.kind ?? '')
  if (kind === undefined) throw notAPath(desk.ctx)
  return kind
}

function notAPath(ctx: Ctx): Fault {
  const path = ctx.url.pathname
  return unsupported(
    `Could not find resource for relative : ${path} of full path: ${ctx.url.origin}${path}`,
  )
}

// An id nothing has, which each group of kinds refuses in its own words.
function nothingAt(kind: string, id: string): Fault {
  const named = kind === 'Customer' || kind === 'Vendor'
  if (named && /^\w+$/.test(id)) return badProperty()
  if (named || kind === 'Account' || kind === 'Term') {
    if (!/^\d+$/.test(id))
      return unsupported(`operation could not find resource for entity ${kind.toLowerCase()}`)
    return kind === 'Account'
      ? new Fault('610', 'Object Not Found', 'Object Not Found : {0}')
      : notFound()
  }
  if (/^-?\d+$/.test(id)) return notFound()
  return new Fault('2030', 'Invalid ID', `Id should be a valid number. Supplied value:${id}`, 'Id')
}

function read(desk: Desk): Fields {
  const { kind: said = '', id = '' } = desk.ctx.params
  if (said !== said.toLowerCase()) throw notAPath(desk.ctx)
  const kind = kindNamed(said)
  if (kind === undefined) throw unsupported(said)
  const { books } = desk
  const row =
    kind === 'CompanyInfo' && id === desk.company.realmId
      ? (books.all(kind)[0] ?? null)
      : books.find(kind, id)
  if (row === null) throw nothingAt(kind, id)
  return timed(desk, { [kind]: books.entity(row) })
}

function sent(ctx: Ctx): Fields {
  let body
  try {
    body = ctx.json()
  } catch (err: unknown) {
    if (!(err instanceof SyntaxError)) throw err
  }
  if (isObject(body)) return body
  throw badProperty(
    'Property Name:the body is not a JSON object specified is unsupported or invalid',
  )
}

// Create, update, delete and void are one address, told apart by the
// operation asked for and by whether the body names an Id.
function write(desk: Desk): Fields {
  const { ctx } = desk
  const kind = kindOf(desk)
  const body = sent(ctx)
  const asked = ctx.query.get('operation') ?? ''
  const operation = asked.toLowerCase()
  const voiding = ctx.query.getAll('include').some((one) => one.toLowerCase() === 'void')
  if (operation === 'delete' && REMOVABLE.includes(kind)) {
    const { id } = removed(desk, kind, body)
    return timed(desk, { [kind]: { domain: 'QBO', status: 'Deleted', Id: id } })
  }
  const voids = (operation === 'void' && kind === 'Invoice') || (voiding && VOIDABLE.includes(kind))
  if (voiding && !voids) throw unsupported(`a void of a ${kind}`)
  if (operation === 'void' && kind === 'Payment')
    throw business(
      "You can't void this credit card amount because this transaction doesn't have an outstanding credit card amount.",
    )
  if (operation === 'void' && kind === 'Bill')
    throw new Fault(
      '10000',
      'An application error has occurred while processing your request',
      'System Failure Error: java.lang.UnsupportedOperationException',
      'SystemFailureError',
      true,
    )
  if (operation !== '' && operation !== 'update' && !voids) throw unsupported(asked, 'Operation')
  const act = voids ? voided : body.Id === undefined ? add : change
  const row = act(desk, kind, body)
  return timed(desk, { [kind]: desk.books.entity(row) })
}

function query(desk: Desk, sql: string): Fields {
  return timed(desk, { QueryResponse: queryResponse(desk.books, sql, desk.today) })
}

export function quickbooksRoutes(): Route[] {
  return [
    endpoint('GET', '/query', (desk) => query(desk, desk.ctx.query.get('query') ?? '')),
    endpoint('POST', '/query', (desk) => query(desk, desk.ctx.body.toString('utf8'))),
    endpoint('GET', '/reports/:name', (desk) => reportNamed(desk, desk.ctx.params.name ?? '')),
    endpoint('GET', '/preferences', (desk) => {
      const row = desk.books.all('Preferences')[0]
      if (row === undefined) throw notFound()
      return timed(desk, { Preferences: desk.books.entity(row) })
    }),
    endpoint('GET', '/:kind/:id', read),
    endpoint('POST', '/:kind', write, true),
    ...['GET', 'POST'].map((method) =>
      endpoint(method, '/*rest', (desk) => {
        throw notAPath(desk.ctx)
      }),
    ),
  ]
}
