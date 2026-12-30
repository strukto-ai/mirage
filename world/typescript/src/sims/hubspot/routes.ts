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

import {
  all,
  exec,
  idBytes,
  insert,
  isObject,
  one,
  route,
  transaction,
} from '../../engine/index.ts'
import type { Ctx, JsonValue, Handler, Route, Reply } from '../../engine/index.ts'
import { ACCOUNT, TOKEN } from './config.ts'
import {
  createdName,
  isRecord,
  kindOf,
  KINDS,
  LINK_TYPES,
  modifiedName,
  PRIMARY,
  urlOf,
} from './kinds.ts'
import type { Account, LinkType } from './kinds.ts'
import {
  BOTH,
  compare,
  elementsOf,
  found,
  groupsOf,
  limitsBroken,
  LINKED,
  listOf,
  readSearch,
  readsLinks,
  readsValues,
  textOf,
  Unread,
  WHOLE,
  wholeOf,
} from './search.ts'
import { keptValues, lifecycleOf, plainEmail, refusalOf, sharedEmail } from './values.ts'
import type { Pipeline, Property, Refusal, Rules, Values } from './values.ts'

interface Stored {
  id: string
  properties: string
  createdAt: string
  updatedAt: string
}

interface Input {
  id?: string
  // The ID as it was sent, zeros and all.
  sentId?: string
  properties?: Record<string, string>
  objectWriteTraceId?: string
}

type Fields = Record<string, JsonValue>

// A type and no interface, so that it is a JsonValue.
type Fault = { message: string; context?: Fields }

const MAX_LIST = 100
const MAX_SEARCH = 200
const MAX_QUERY = 200
// How far into its results one search may read.
const MAX_FOUND = 10000
const MAX_LINKS = 500
const OWNERS = 100
const MAX_OWNERS = 500
const MAX_BATCH = 100
const PIPELINE_KINDS = ['tickets', 'deals', 'contacts', 'companies', 'tasks']
// What HubSpot fills in on a new record.
const DEFAULTS: Record<string, Record<string, string>> = {
  contacts: { lifecyclestage: 'lead' },
  companies: { lifecyclestage: 'lead' },
  tasks: { hs_task_status: 'NOT_STARTED', hs_task_type: 'TODO', hs_task_priority: 'NONE' },
}
// What HubSpot answers of a changed record whatever was sent.
const ANSWERED: Record<string, string[]> = {
  contacts: ['closedate', 'hs_pipeline', 'lifecyclestage'],
  companies: ['closedate', 'domain', 'hs_pipeline', 'lifecyclestage'],
  deals: ['amount', 'closedate', 'dealstage', 'pipeline'],
  tickets: ['closed_date', 'hs_pipeline', 'hs_pipeline_stage', 'hs_ticket_id'],
  tasks: ['hs_pipeline', 'hs_pipeline_stage'],
}
// What it answers together once one of them is sent.
const TOGETHER: Record<string, string[][]> = {
  contacts: [['firstname', 'lastname', 'email']],
  companies: [['name', 'domain']],
  line_items: [['price', 'quantity', 'amount']],
  tasks: [
    ['hs_task_status', 'hs_timestamp'],
    ['hs_task_status', 'hs_task_type'],
  ],
}
// When HubSpot says a record was made whose own time of creation is emptied.
const EPOCH = '1970-01-01T00:00:00Z'
const JSON_TYPE = /^application\/json\s*(;|$)/i
// What a request without a body may say its type is.
const ANY_TYPE = ['', '*/*']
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

// One fault is the refusal itself, in its own category; several are listed under one.
function faulted(faults: Fault[], category = 'VALIDATION_ERROR'): Reply | null {
  const [first, ...others] = faults
  if (first === undefined) return null
  if (others.length > 0) return invalid('Error validating request.', { errors: faults })
  const { message, ...more } = first
  return refused(400, message, { ...more, category })
}

const unknownType = (kind: string): Reply =>
  refused(400, `Unable to infer object type from: ${kind}`)

function guarded(handler: Handler): Handler {
  return (ctx) => {
    const sent = String(ctx.headers['content-type'] ?? '')
    if (!JSON_TYPE.test(sent) && (ctx.body.length > 0 || !ANY_TYPE.includes(sent)))
      return { status: 415 }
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
    const params = { ...ctx.params }
    for (const end of ['kind', 'to']) {
      const named = params[end]
      if (named === undefined) continue
      const kind = kindOf(named)
      if (kind === undefined) return unknownType(named)
      params[end] = kind
    }
    return handler({ ...ctx, params })
  })
}

// A handler of a JSON object, which refuses a body HubSpot cannot read.
function posted(handler: Handler): Handler {
  return typed(async (ctx) => {
    if (ctx.body.length === 0)
      return invalid('Invalid JSON input: a request body was expected, but none found')
    let sent: JsonValue
    try {
      sent = ctx.json()
    } catch {
      return refused(400, 'Invalid input JSON: Unexpected character')
    }
    if (sent === null)
      return refused(400, 'validation error', { errors: ['The request body may not be null'] })
    if (!isObject(sent)) return invalid('Invalid input JSON: Cannot deserialize the body')
    try {
      return await handler(ctx)
    } catch (error) {
      if (!(error instanceof Unread)) throw error
      return refused(400, error.message, error.more)
    }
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

// The account as its settings row states it, over HubSpot's example.
function accountOf(ctx: Ctx): Account & Fields {
  return { ...ACCOUNT, ...settings<Fields>(ctx, 'account')[0] }
}

function rulesOf(ctx: Ctx, kind: string): Rules {
  const properties = settings<Property>(ctx, `properties/${kind}`)
  return {
    kind,
    properties: new Map(properties.map((property) => [property.name, property])),
    pipelines: settings<Pipeline>(ctx, `pipelines/${kind}`),
    owners: new Set(settings<{ id: string }>(ctx, 'owners').map((owner) => String(owner.id))),
    account: accountOf(ctx),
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
    plainId(id),
  )
}

// A world may state a number or a flag where HubSpot keeps its text.
function propertiesOf(row: Stored): Values {
  const values = Object.entries(JSON.parse(row.properties) as Fields)
  return Object.fromEntries(
    values.map(([name, v]) => [
      name,
      typeof v === 'number' || typeof v === 'boolean' ? String(v) : (v as string | null),
    ]),
  )
}

function valuesOf(kind: string, row: Stored): Values {
  const values = propertiesOf(row)
  return {
    ...values,
    [createdName(kind)]: values.createdate === '' ? '' : row.createdAt,
    [modifiedName(kind)]: row.updatedAt,
    hs_object_id: row.id,
    ...(kind === 'tickets' ? { hs_ticket_id: row.id } : {}),
  }
}

// A property the type does not have is left out; one without a value is null.
function shown({ kind, properties, account }: Rules, row: Stored, asked: string[]): Fields {
  const values = valuesOf(kind, row)
  const named = asked.map((name) => name.trim().toLowerCase())
  const wanted = named.length > 0 ? named : (KINDS[kind]?.shown ?? [])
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
    url: urlOf(kind, id, account),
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

// The page after this one, as the cursor that opens it and its whole address.
function nextPage(ctx: Ctx, after: string): Fields {
  const query = new URLSearchParams(ctx.query)
  query.set('after', after)
  return { after, link: `https://api.hubapi.com${ctx.url.pathname}?${query.toString()}` }
}

const TOO_MANY = invalid(
  `The maximum number of inputs supported in a batch is ${MAX_BATCH}. ` +
    'Please reduce the number of items and try again',
)
const NO_LIMIT = refused(400, 'Unable to parse value for query parameter: limit')

// Whether a cursor is a whole number of 64 bits.
const isCursor = (token: string): boolean =>
  WHOLE.test(token) && BigInt.asIntN(64, BigInt(token)) === BigInt(token)

// An ID as it is kept: HubSpot reads one that opens with zeros as the number it is.
const plainId = (id: string): string => (/^\d+$/.test(id) ? id.replace(/^0+(?=\d)/, '') : id)

const byId = (a: Stored, b: Stored): number => Number(a.id) - Number(b.id)

function list(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  const named = ctx.query
    .getAll('associations')
    .flatMap((names) => names.replace(/,+$/, '').split(','))
  if (named.includes('')) return refused(400, 'Given empty object or event type id')
  const wrong = named.find((name) => kindOf(name) === undefined)
  if (wrong !== undefined) return unknownType(wrong)
  const linkedKinds = named.flatMap((name) => kindOf(name) ?? [])
  const limit = wholeOf(ctx.query.get('limit') || '10')
  if (Number.isNaN(limit)) return NO_LIMIT
  const token = ctx.query.get('after') ?? '0'
  const after = Number(token)
  const faults: Fault[] = []
  const context = { limit: [String(limit)] }
  if (limit < 1) faults.push({ message: 'Limit must be greater than or equal to 1.', context })
  if (limit > MAX_LIST)
    faults.push({ message: 'You can only request at most 100 objects in one request.', context })
  if (!isCursor(token))
    faults.push({
      message: 'Invalid paging token provided.',
      context: { after: [`Optional[${token}]`] },
    })
  const bad = faulted(faults)
  if (bad !== null) return bad
  // Nothing is ever archived here, and HubSpot lists nothing from below 0.
  const none = after < 0 || archivedOnly(ctx)
  // By ID, since `after` is one past the last ID shown.
  const left = (none ? [] : rows(ctx, kind)).filter((row) => Number(row.id) >= after).sort(byId)
  // An empty `properties` asks for no property, where none at all asks for the defaults.
  const asked = ctx.query.getAll('properties').flatMap((names) => names.split(','))
  const page = left.slice(0, limit)
  const rules = rulesOf(ctx, kind)
  const results = page.map((row) => ({
    ...shown(rules, row, asked),
    ...associations(ctx, kind, row.id, linkedKinds),
  }))
  const last = page.at(-1)
  if (last === undefined || left.length <= limit) return paged(results)
  return paged(results, nextPage(ctx, String(Number(last.id) + 1)))
}

// The type a filter's `associations.contact` names, by the name HubSpot's messages
// use: neither `contacts` nor `0-1` works here.
function linkedKind(name: string): string | undefined {
  const type = name.slice(LINKED.length).toUpperCase()
  return Object.keys(KINDS).find((kind) => KINDS[kind]?.legacy === type)
}

// The IDs a record is linked to, under the name each filter gives them.
function linksOf(
  ctx: Ctx,
  kind: string,
  id: string,
  links: Map<string, string | undefined>,
): Values {
  return Object.fromEntries(
    [...links].map(([name, to = '']) => [name, linkedIds(ctx, kind, id, to).join(' ')]),
  )
}

function search(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  const asked = readSearch(ctx.json() as Fields)
  const { limit, after: start } = asked
  const faults: Fault[] = []
  if (limit < 0 || limit > MAX_SEARCH)
    faults.push({
      message: `limit must be in range [0..${MAX_SEARCH}] (actual value: ${limit})`,
      context: { limit: [String(limit)] },
    })
  const far = start > MAX_FOUND
  if (far)
    faults.push({
      message:
        `This endpoint is limited to ${MAX_FOUND} total results for any given query. ` +
        'Try adding filters or updating your query to return fewer results.',
      context: { after: [String(start)] },
    })
  const broken = limitsBroken(asked)
  faults.push(...broken.map((message) => ({ message })))
  const bad = faulted(faults, far || broken.includes(BOTH) ? 'API_LIMIT' : undefined)
  if (bad !== null) return bad
  const rules = rulesOf(ctx, kind)
  const filters = groupsOf(asked).flat()
  const linkFilters = filters.filter((filter) => filter.propertyName.startsWith(LINKED))
  const links = new Map(
    linkFilters.map(({ propertyName }) => [propertyName, linkedKind(propertyName)]),
  )
  const unread = filters.some((filter) => {
    if (links.has(filter.propertyName))
      return links.get(filter.propertyName) === undefined || !readsLinks(filter)
    const property = rules.properties.get(filter.propertyName)
    return property === undefined || !readsValues(filter, property.type)
  })
  if (unread || asked.query.length > MAX_QUERY || start < 0 || start + limit > MAX_FOUND)
    return refused(400, 'There was a problem with the request.')
  const { searched = [], phones = [] } = KINDS[kind] ?? {}
  const hits = rows(ctx, kind).filter((row) =>
    found(
      { ...valuesOf(kind, row), ...linksOf(ctx, kind, row.id, links) },
      asked,
      searched,
      phones,
      rules.properties,
    ),
  )
  // Unsorted, HubSpot answers the oldest first; with a sort, records it does not
  // tell apart come by ID, whichever way it runs.
  const [sort] = asked.sorts
  const way = sort?.direction === 'DESCENDING' ? -1 : 1
  const name = sort?.propertyName ?? createdName(kind)
  const keys = new Map(hits.map((row) => [row, valuesOf(kind, row)[name] ?? '']))
  // A number is kept as it was written, `1E3` too, and sorts by what it is.
  const size = (row: Stored): number => {
    const n = Number(keys.get(row) || -Infinity)
    return Number.isNaN(n) ? Infinity : n
  }
  const order =
    rules.properties.get(name)?.type === 'number'
      ? (a: Stored, b: Stored): number => size(a) - size(b)
      : (a: Stored, b: Stored): number => compare(keys.get(a) ?? '', keys.get(b) ?? '')
  hits.sort((a, b) => way * order(a, b) || (sort === undefined ? 0 : byId(a, b)))
  const end = start + limit
  const page = hits.slice(start, end).map((row) => shown(rules, row, asked.properties))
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

const NAMED = (name: string): boolean => name === name.toLowerCase() && name.length <= 100

// A property's value as text; HubSpot names the kind of a list or an object.
function valueText(value: JsonValue): string {
  if (typeof value !== 'object' || value === null) return textOf(value)
  const kind = Array.isArray(value) ? 'Array' : 'Object'
  const token = `JsonToken.START_${kind.toUpperCase()}`
  throw new Unread(`Cannot deserialize value of type  from ${kind} value (token \`${token}\`)`)
}

// The records a write sends, their IDs and values as text and no value that is
// null; or null, where one of them is.
function inputsOf(ctx: Ctx): Input[] | null {
  const inputs = listOf(ctx.json() as Fields, 'inputs')
  if (inputs.includes(null)) return null
  return inputs.map((sent) => {
    if (!isObject(sent)) throw new Unread('Cannot deserialize an input')
    const { id = null, objectWriteTraceId: trace = null } = sent
    const properties = sent.properties ?? {}
    if (!isObject(properties)) throw new Unread('Cannot deserialize an input')
    const values = Object.entries(properties).map(([name, v]) => [name.trim(), v] as const)
    const wrong = values.map(([name]) => name).filter((name) => !NAMED(name))
    if (wrong.length > 0)
      throw new Unread(
        'Names for properties should be lowercase and have less than 100 characters. ' +
          `Invalid names: [${wrong.join(', ')}]`,
      )
    return {
      ...(id === null ? {} : { id: plainId(textOf(id)), sentId: textOf(id) }),
      properties: Object.fromEntries(
        values.flatMap(([name, v]) => (v === null ? [] : [[name, valueText(v)]])),
      ),
      ...(trace === null ? {} : { objectWriteTraceId: textOf(trace) }),
    }
  })
}

// How a batch read finds a record: by its ID, or by a property whose value no
// other record has. An email is one in any case of letters.
function reader(
  ctx: Ctx,
  { kind, properties }: Rules,
  name: string,
): (id: string) => Stored | null {
  if (name === 'hs_object_id') return (id) => stored(ctx, kind, id)
  const email = kind === 'contacts' && name === 'email'
  if (!email && properties.get(name)?.hasUniqueValue !== true) return () => null
  const plain = (value: string): string => (email ? plainEmail(value) : value)
  const held = new Map(rows(ctx, kind).map((row) => [plain(valuesOf(kind, row)[name] ?? ''), row]))
  return (id) => (id === '' ? null : (held.get(plain(id)) ?? null))
}

const NO_ID = 'Some required fields were not set: [id]'

// The ID an input of a batch read asks for, which may stand alone as text.
function readId(input: JsonValue): string | null {
  if (input === null || typeof input === 'string') return input
  if (!isObject(input)) throw new Unread('Cannot deserialize an input')
  if (input.id == null) throw new Unread(NO_ID)
  return textOf(input.id)
}

function batchRead(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  const body = ctx.json() as Fields
  const sent = listOf(body, 'inputs').map(readId)
  const properties = elementsOf(body, 'properties').map(textOf)
  if (!sent.every((id) => id !== null)) return refused(400, 'Input IDs must be non-null.')
  const idProperty = textOf(body.idProperty ?? 'hs_object_id')
  const ids = new Set(idProperty === 'hs_object_id' ? sent.map(plainId) : sent)
  if (ids.size > MAX_BATCH) return TOO_MANY
  const inputs: Input[] = [...ids].map((id) => ({ id }))
  const rules = rulesOf(ctx, kind)
  const read = reader(ctx, rules, idProperty)
  const hits = inputs.map((input) => read(input.id ?? ''))
  // One email in two cases is one record, and the other spelling finds none.
  const held = hits.map((row, i) => (hits.indexOf(row) === i ? row : null))
  return batch(
    ctx,
    200,
    held.flatMap((row) => (row === null ? [] : [shown(rules, row, properties)])),
    absent(
      kind,
      inputs.filter((_, i) => held[i] === null),
    ),
  )
}

// A record as the write of it answers, no value left unset: all of it when it is
// new, and else what is among the names answered.
function written(rules: Rules, row: Stored, input: Input, answered?: string[]): JsonValue {
  const names = Object.entries(valuesOf(rules.kind, row))
    .filter(([name, value]) => value !== null && (answered?.includes(name) ?? true))
    .map(([name]) => name)
  const trace = input.objectWriteTraceId
  return {
    ...shown(rules, row, names),
    ...(trace === undefined ? {} : { objectWriteTraceId: trace }),
  }
}

const FAILURE = refused(500, 'internal error')
// A new contact with the email of another.
const CLASH: Refusal = { category: 'CONFLICT', message: 'Contact already exists' }

const emailOf = ({ properties = {} }: Input): string => plainEmail(properties.email ?? '')

// The email a contact would share with another of its batch, and how many would.
function shared(kind: string, inputs: Input[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const email of kind === 'contacts' ? inputs.map(emailOf) : [])
    if (email !== '') counts.set(email, (counts.get(email) ?? 0) + 1)
  return new Map([...counts].filter(([, count]) => count > 1))
}

function emailOwners(ctx: Ctx, kind: string): Map<string, string> {
  const owners = new Map<string, string>()
  for (const row of kind === 'contacts' ? rows(ctx, kind) : []) {
    const email = plainEmail(propertiesOf(row).email ?? '')
    if (email !== '' && !owners.has(email)) owners.set(email, row.id)
  }
  return owners
}

// Records that carry trace ids are refused one by one; without them, one bad
// record refuses the batch.
const traced = (inputs: Input[]): boolean =>
  inputs.every((input) => input.objectWriteTraceId !== undefined)

// What a batch says of the records it refused, those refused together as one.
const failures = (bad: (Refusal | null)[], inputs: Input[]): JsonValue[] =>
  [...new Set(bad)].flatMap((refusal) =>
    refusal === null
      ? []
      : [
          failed(
            refusal,
            inputs.filter((_, i) => bad[i] === refusal),
          ),
        ],
  )

function whole({ category, message, errors }: Refusal): Reply {
  return refused(category === 'CONFLICT' ? 409 : 400, message, {
    ...(errors === undefined ? {} : { errors }),
    category,
  })
}

// The ID of the nth record a run creates: 11 or 12 digits with no count to see,
// as `513881705057` in HubSpot's docs, and the same on either host.
function mintedId(n: number): string {
  return String(10 ** 10 + (idBytes('record', n).readUIntBE(0, 6) % (99 * 10 ** 10)))
}

function batchCreate(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  const inputs = inputsOf(ctx)
  if (inputs === null) return FAILURE
  if (inputs.length > MAX_BATCH) return TOO_MANY
  const rules = rulesOf(ctx, kind)
  const twins = shared(kind, inputs)
  const owners = emailOwners(ctx, kind)
  const bad = inputs.map((input) => {
    const refusal = refusalOf([input.properties ?? {}], rules)
    if (refusal !== null) return refusal
    const owner = owners.get(emailOf(input))
    if (owner === undefined) return twins.has(emailOf(input)) ? CLASH : null
    return { ...CLASH, message: `${CLASH.message}. Existing ID: ${owner}` }
  })
  const first = bad.find((refusal) => refusal !== null)
  if (first && !traced(inputs)) return whole(first)
  const errors = failures(bad, inputs)
  const results = transaction(ctx.sql, () =>
    inputs
      .filter((_, i) => bad[i] === null)
      .map((input) => {
        const at = ctx.clock.nowIso()
        const n = ctx.minter.next('record')
        const given = keptValues(input.properties ?? {}, rules, at)
        const time = isRecord(kind) ? {} : { hs_timestamp: at }
        const properties = JSON.stringify({ ...DEFAULTS[kind], ...time, ...given })
        const createdAt = given.createdate ?? at
        const row = { id: mintedId(n), properties, createdAt, updatedAt: at }
        insert(ctx.sql, 'HubSpotRecord', { tenant: ctx.tenant, kind, ...row, seq: 900000 + n })
        return written(rules, row, input)
      }),
  )
  // HubSpot does not answer new records in the order they were sent.
  return batch(ctx, 201, results.reverse(), errors)
}

function takenEmail(rules: Rules, input: Input, owner: string): Refusal {
  const message =
    `Cannot set PropertyValueCoordinates{portalId=${rules.account.portalId}, ` +
    'objectTypeId=ObjectTypeId{legacyObjectType=CONTACT}, propertyName=email, ' +
    `value=${emailOf(input)}} on ${input.id ?? ''}. ${owner} already has that value.`
  return { category: 'VALIDATION_ERROR', message }
}

// The first change of a contact batch HubSpot cannot make: it reads the values of
// all its records before it looks at any email.
function contactsRefusal(ctx: Ctx, rules: Rules, inputs: Input[]): Refusal | null {
  const bad = refusalOf(
    inputs.map((input) => input.properties ?? {}),
    rules,
    inputs[0]?.id ?? '',
  )
  if (bad !== null) return bad
  const [twin] = shared(rules.kind, inputs)
  if (twin !== undefined) return sharedEmail(...twin, rules)
  const owners = emailOwners(ctx, rules.kind)
  for (const input of inputs) {
    const owner = owners.get(emailOf(input))
    if (owner !== undefined && owner !== input.id) return takenEmail(rules, input, owner)
  }
  return null
}

function batchUpdate(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  const sent = inputsOf(ctx)
  if (sent === null) return FAILURE
  if (sent.some((input) => input.id === undefined)) throw new Unread(NO_ID)
  if (sent.length > MAX_BATCH) return TOO_MANY
  const ids = sent.map((input) => input.sentId ?? '')
  const twice = ids.filter((id, i) => ids.indexOf(id) !== i)
  if (twice.length > 0) {
    return invalid(
      `Duplicate IDs found in batch input: [${twice.join(', ')}]. IDs must be unique`,
      { context: { ids: twice } },
    )
  }
  // One ID written in two ways is one record, and only the first change is made.
  const first = (input: Input): boolean => sent.find((other) => other.id === input.id) === input
  const repeats = sent
    .filter((input) => !first(input))
    .map((input) =>
      failed(
        {
          category: 'VALIDATION_ERROR',
          message:
            `Multiple updates in this batch target the same object (${input.id ?? ''}). ` +
            'Only the first update for an object is applied.',
        },
        [input],
        { ids: [input.sentId ?? ''] },
      ),
    )
  const found = sent
    .filter(first)
    .map((input) => ({ input, held: stored(ctx, kind, input.id ?? '') }))
  const missing = found.flatMap(({ input, held }) => (held === null ? [input] : []))
  const live = found.flatMap(({ input, held }) => (held === null ? [] : [{ input, held }]))
  const inputs = live.map(({ input }) => input)
  const rules = rulesOf(ctx, kind)
  // A contact update is refused as a whole even when traced.
  const refusal = kind === 'contacts' ? contactsRefusal(ctx, rules, inputs) : null
  const bad = inputs.map((input) =>
    kind === 'contacts' ? refusal : refusalOf([input.properties ?? {}], rules, input.id),
  )
  const why = bad.find((one) => one !== null)
  if (why && (kind === 'contacts' || !traced(sent))) return whole(why)
  const named = inputs.flatMap((input, i) =>
    bad[i] === null ? Object.keys(input.properties ?? {}) : [],
  )
  const groups = TOGETHER[kind] ?? []
  const answered = [
    // No name at all would ask for what a read shows.
    'hs_object_id',
    ...named,
    ...(ANSWERED[kind] ?? []),
    ...groups.filter((group) => group.some((name) => named.includes(name))).flat(),
  ]
  const results = transaction(ctx.sql, () =>
    live
      .filter((_, i) => bad[i] === null)
      .map(({ input, held }) => {
        const at = ctx.clock.nowIso()
        const before = propertiesOf(held)
        const given = keptValues(input.properties ?? {}, rules, at, before)
        const row = {
          ...held,
          properties: JSON.stringify({ ...before, ...given }),
          createdAt: given.createdate === undefined ? held.createdAt : given.createdate || EPOCH,
          updatedAt: at,
        }
        exec(
          ctx.sql,
          'UPDATE HubSpotRecord SET properties = ?, createdAt = ?, updatedAt = ? ' +
            'WHERE tenant = ? AND kind = ? AND id = ?',
          row.properties,
          row.createdAt,
          row.updatedAt,
          ctx.tenant,
          kind,
          row.id,
        )
        return written(rules, row, input, answered)
      }),
  )
  return batch(ctx, 200, results, [...repeats, ...failures(bad, inputs), ...absent(kind, missing)])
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

const noObject = (id: string, why: string): Reply =>
  refused(404, `Object not found. ${why}`, { context: { id: [id] }, category: 'OBJECT_NOT_FOUND' })

function linked(ctx: Ctx): Reply {
  const { kind = '', to = '' } = ctx.params
  const limit = wholeOf(ctx.query.get('limit') || String(MAX_LINKS))
  if (Number.isNaN(limit)) return NO_LIMIT
  if (limit < 0 || limit > MAX_LINKS)
    return refused(400, `Limit must be between 0 and ${MAX_LINKS}.`, {
      context: { limit: [String(limit)] },
      category: 'API_LIMIT',
    })
  const { id = '' } = ctx.params
  if (id.startsWith('+') || !isCursor(id)) return noObject(id, ' objectId are usually numeric.')
  if (Number(id) <= 0) return noObject(id, 'objectId is usually positive.')
  const token = ctx.query.get('after') ?? '0'
  if (!isCursor(token))
    return invalid(`Given invalid after value ${token}`, {
      context: { after: [`Optional[${token}]`] },
    })
  // A page opens after the last ID of the one before.
  const left = linkedIds(ctx, kind, plainId(id), to)
    .filter((toId) => Number(toId) > Number(token))
    .sort((a, b) => Number(a) - Number(b))
  const ids = left.slice(0, limit)
  const page = ids.map((toId) => ({
    toObjectId: Number(toId),
    associationTypes: linkTypes(ctx, kind, plainId(id), to, toId).map((type) => ({
      category: 'HUBSPOT_DEFINED',
      ...type,
      fromObjectTypeId: null,
      toObjectTypeId: null,
    })),
  }))
  return paged(page, ids.length < left.length ? nextPage(ctx, ids.at(-1) ?? token) : null)
}

// A record's links as a list of its type shows them, each under a name of its own:
// the primary ones, then every one by its ID.
function associations(ctx: Ctx, kind: string, id: string, kinds: string[]): Fields {
  const word = (of: string): string => KINDS[of]?.legacy.toLowerCase() ?? ''
  const held = kinds.flatMap((to) => {
    const links = linkedIds(ctx, kind, id, to)
      .sort((a, b) => Number(a) - Number(b))
      .flatMap((toId) =>
        linkTypes(ctx, kind, id, to, toId).map(({ label }) => ({
          id: toId,
          plain: label === null,
        })),
      )
      .sort((a, b) => Number(a.plain) - Number(b.plain))
    const labeled = links.some(({ plain }) => !plain)
    const results = links.map(({ id: toId, plain }) => ({
      id: toId,
      type: `${word(kind)}_to_${word(to)}${labeled && plain ? '_unlabeled' : ''}`,
    }))
    return results.length === 0 ? [] : [[to, { results }] as const]
  })
  return held.length === 0 ? {} : { associations: Object.fromEntries(held) }
}

function link(ctx: Ctx): Reply {
  const { kind = '', to = '' } = ctx.params
  const [id = '', toId = ''] = [ctx.params.id, ctx.params.toId].map((sent = '') => plainId(sent))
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
  if (kind === to && id === toId)
    return invalid('One or more associations are invalid', {
      context: {
        OBJECT_ASSOCIATED_TO_ITSELF: [`Object ${id} cannot be associated to itself (${id})`],
        toObjectId: [id],
        fromObjectId: [id],
      },
    })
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
    dataSensitivity: 'non_sensitive',
    ...property,
  }
}

// Whether only what is archived is asked for: nothing is, but an owner may be.
const archivedOnly = (ctx: Ctx): boolean => ctx.query.get('archived')?.toLowerCase() === 'true'

function properties(ctx: Ctx): Reply {
  const kind = ctx.params.kind ?? ''
  return paged(
    archivedOnly(ctx) ? [] : settings<Property>(ctx, `properties/${kind}`).map(described),
  )
}

function property(ctx: Ctx): Reply {
  const { kind = '', id = '' } = ctx.params
  const held = rulesOf(ctx, kind).properties.get(id.toLowerCase())
  if (held !== undefined && !archivedOnly(ctx)) return { status: 200, body: described(held) }
  return refused(404, `No property named '${id}' exists.`, {
    context: { name: [id] },
    category: 'OBJECT_NOT_FOUND',
    subCategory: 'Properties.PROPERTY_NOT_FOUND',
  })
}

function pipelines(answer: (held: Pipeline[], ctx: Ctx) => Reply): Handler {
  return typed((ctx) => {
    const kind = ctx.params.kind ?? ''
    if (PIPELINE_KINDS.includes(kind)) {
      const rules = rulesOf(ctx, kind)
      return answer([...rules.pipelines, ...lifecycleOf(rules)], ctx)
    }
    return invalid(
      'Invalid object type. The supported pipeline object types are tickets and deals.',
      {
        context: { 'object type': [`ObjectTypeId{legacyObjectType=${KINDS[kind]?.legacy ?? ''}}`] },
      },
    )
  })
}

const pipelineOf = (held: Pipeline[], ctx: Ctx): Pipeline | undefined =>
  held.find((row) => row.id.toLowerCase() === ctx.params.id?.toLowerCase())

interface Owner {
  id: string
  email?: string
  archived?: boolean
}

function owners(ctx: Ctx): Reply {
  const limit = wholeOf(ctx.query.get('limit') || String(OWNERS))
  if (Number.isNaN(limit)) return NO_LIMIT
  const context = { limit: [String(limit)] }
  if (limit < 1) return invalid('Limit must be positive.', { context })
  if (limit > MAX_OWNERS) return invalid(`Maximum limit is ${MAX_OWNERS}`, { context })
  const token = ctx.query.get('after') ?? '0'
  if (!isCursor(token))
    return invalid('Invalid paging token provided.', { context: { after: [`Optional[${token}]`] } })
  const after = Number(token)
  const email = ctx.query.get('email')?.toLowerCase() ?? ''
  const left = settings<Owner & Fields>(ctx, 'owners')
    .map((owner) => ({ ...owner, id: String(owner.id) }))
    .filter(
      (owner) =>
        (owner.archived ?? false) === archivedOnly(ctx) &&
        (email === '' || owner.email?.toLowerCase() === email) &&
        Number(owner.id) >= after,
    )
    .sort((a, b) => Number(a.id) - Number(b.id))
  const next = left[limit]
  return paged(left.slice(0, limit), next ? { after: next.id } : null)
}

export function hubspotRoutes(): Route[] {
  const objects = '/crm/v3/objects/:kind'
  const links = '/crm/v4/objects/:kind/:id/associations'
  const write = { write: true }
  return [
    route(
      'GET',
      '/account-info/v3/details',
      guarded((ctx) => ({ status: 200, body: accountOf(ctx) })),
    ),
    route('GET', objects, typed(list)),
    route('POST', `${objects}/search`, posted(search)),
    route('POST', `${objects}/batch/read`, posted(batchRead)),
    route('POST', `${objects}/batch/create`, posted(batchCreate), write),
    route('POST', `${objects}/batch/update`, posted(batchUpdate), write),
    route('GET', `${links}/:to`, typed(linked)),
    route('PUT', `${links}/default/:to/:toId`, typed(link), write),
    route('GET', '/crm/v3/owners', guarded(owners)),
    route('GET', '/crm/v3/properties/:kind', typed(properties)),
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
