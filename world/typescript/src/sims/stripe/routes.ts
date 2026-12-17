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

import { createHash } from 'node:crypto'
import type { Ctx, JsonValue, Reply, Route } from '../../engine/index.ts'
import {
  add,
  api,
  body,
  byId,
  drop,
  edit,
  fail,
  fields,
  integer,
  nextId,
  publicRow,
  rows,
  text,
} from '../rest.ts'
import type { Fields } from '../rest.ts'

type RecordRow = Fields & { id: string; metadata: string; created: number }
type Intent = RecordRow & {
  amount: number
  currency: string
  status: string
  customer: string | null
  description: string | null
  payment_method: string | null
  latest_charge: string | null
}
type Charge = RecordRow & {
  amount: number
  currency: string
  customer: string | null
  payment_intent: string | null
  amount_refunded: number
  status: string
}
type Resource = 'customers' | 'payment_intents' | 'charges' | 'refunds'
const tables = {
  customers: 'StripeCustomer',
  payment_intents: 'StripePaymentIntent',
  charges: 'StripeCharge',
  refunds: 'StripeRefund',
}
const objects = {
  customers: 'customer',
  payment_intents: 'payment_intent',
  charges: 'charge',
  refunds: 'refund',
}
const prefixes = { customers: 'cus', payment_intents: 'pi', charges: 'ch', refunds: 're' }
export function error(status: number, message: string, code?: string): Reply {
  const type =
    status === 401
      ? 'authentication_error'
      : status === 402
        ? 'card_error'
        : status === 409
          ? 'idempotency_error'
          : 'invalid_request_error'
  return { status, body: { error: { type, message, ...(code ? { code } : {}) } } }
}
const handle = api(error)
function input(ctx: Ctx): Fields {
  if (
    String(ctx.headers['content-type']).includes('application/json') ||
    ctx.body.toString('utf8', 0, 1) === '{'
  )
    return body(ctx)
  const data: Fields = {}
  const metadata: Fields = {}
  for (const [key, value] of new URLSearchParams(ctx.body.toString('utf8'))) {
    const label = /^metadata\[([^\]]+)\]$/.exec(key)?.[1]
    if (label) metadata[label] = value
    else if (key !== '__proto__') data[key] = value
  }
  if (Object.keys(metadata).length) data.metadata = metadata
  return data
}
function metadata(value: JsonValue | undefined, previous = '{}'): string {
  if (value === '') return '{}'
  const output = fields(JSON.parse(previous) as JsonValue)
  for (const [key, v] of Object.entries(fields(value ?? {}))) {
    if (v === '') delete output[key]
    else if (typeof v === 'string' || typeof v === 'number') output[key] = String(v)
    else fail(400, 'Invalid metadata')
  }
  return JSON.stringify(output)
}
function canonical(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonical)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonical(value[key] ?? null)]),
  )
}
function post(path: string, apply: (ctx: Ctx, data: Fields) => Fields): Route {
  return handle('POST', path, (ctx) => {
    const data = input(ctx)
    const key = ctx.headers['idempotency-key']
    if (typeof key !== 'string' || !key) return { status: 200, body: apply(ctx, data) }
    const fingerprint = createHash('sha256')
      .update(ctx.url.pathname)
      .update('\0')
      .update(JSON.stringify(canonical(data)))
      .digest('hex')
    const old = byId<{ fingerprint: string; response: string }>(ctx, 'StripeIdempotencyKey', key)
    if (old) {
      if (old.fingerprint !== fingerprint)
        fail(
          409,
          'Idempotency key already used with different parameters',
          'idempotency_key_in_use',
        )
      return {
        status: 200,
        body: JSON.parse(old.response) as JsonValue,
        headers: { 'Idempotent-Replayed': 'true' },
      }
    }
    const response = apply(ctx, data)
    add(ctx, 'StripeIdempotencyKey', { id: key, fingerprint, response: JSON.stringify(response) })
    return { status: 200, body: response }
  })
}
function id(ctx: Ctx, kind: Resource): string {
  return nextId(ctx, tables[kind], (n) => prefixes[kind] + '_sim' + String(n).padStart(14, '0'))
}
function lookup<T extends RecordRow = RecordRow>(
  ctx: Ctx,
  kind: Resource,
  key = ctx.params.id ?? '',
): T {
  return (
    byId<T>(ctx, tables[kind], key) ?? fail(404, 'No such ' + objects[kind], 'resource_missing')
  )
}
function view(kind: Resource, row: RecordRow): Fields {
  const result: Fields = {
    ...publicRow(row),
    object: objects[kind],
    livemode: false,
    metadata: JSON.parse(row.metadata) as JsonValue,
  }
  if (kind === 'customers') return { ...result, balance: 0, delinquent: false }
  if (kind === 'payment_intents')
    return {
      ...result,
      amount_received: row.status === 'succeeded' ? (row.amount ?? 0) : 0,
      amount_capturable: 0,
      confirmation_method: 'automatic',
      capture_method: 'automatic',
      payment_method_types: ['card'],
      client_secret: row.id + '_secret_simulated',
    }
  if (kind === 'charges')
    return {
      ...result,
      paid: row.status === 'succeeded',
      captured: row.status === 'succeeded',
      refunded: row.amount_refunded === row.amount,
    }
  return { ...result, status: 'succeeded' }
}
function list(ctx: Ctx, kind: Resource): Reply {
  const limit = integer(ctx.query.get('limit'), 10, 1, 100)
  let entries = rows<RecordRow>(ctx, tables[kind]).reverse()
  for (const key of ['email', 'customer', 'payment_intent', 'charge']) {
    const value = ctx.query.get(key)
    if (value !== null) entries = entries.filter((row) => row[key] === value)
  }
  const after = ctx.query.get('starting_after'),
    before = ctx.query.get('ending_before')
  if (after && before) fail(400, 'Use only one cursor')
  if (after || before) {
    const at = entries.findIndex((row) => row.id === (after ?? before))
    if (at < 0) fail(400, 'Invalid cursor', 'resource_missing')
    entries = after ? entries.slice(at + 1) : entries.slice(0, at)
  }
  const page = before ? entries.slice(-limit) : entries.slice(0, limit)
  return {
    status: 200,
    body: {
      object: 'list',
      url: '/v1/' + kind,
      has_more: entries.length > limit,
      data: page.map((r) => view(kind, r)),
    },
  }
}
function now(ctx: Ctx): number {
  return Math.floor(ctx.clock.nowMs() / 1000)
}
function saveCustomer(ctx: Ctx, data: Fields): Fields {
  const old = ctx.params.id ? lookup(ctx, 'customers') : null
  const changes: Record<string, string | null> = {
    metadata: metadata(data.metadata, old?.metadata),
  }
  for (const key of ['name', 'email', 'phone', 'description']) {
    if (data[key] !== undefined) changes[key] = data[key] === '' ? null : text(data[key], key)
  }
  const customer = old
    ? edit<RecordRow>(ctx, tables.customers, old.id, changes)
    : add<RecordRow>(ctx, tables.customers, {
        ...changes,
        id: id(ctx, 'customers'),
        created: now(ctx),
      })
  return view('customers', customer)
}
function customer(ctx: Ctx, value: JsonValue | undefined): string | null {
  return value == null ? null : lookup(ctx, 'customers', text(value, 'customer')).id
}
function amount(value: JsonValue | undefined): number {
  if (value == null) fail(400, 'Missing amount', 'parameter_missing')
  return integer(value, 0, 1, 99999999)
}
function currency(value: JsonValue | undefined): string {
  const code = text(value, 'currency').toLowerCase()
  if (!/^[a-z]{3}$/.test(code)) fail(400, 'Invalid currency')
  return code
}
function method(value: JsonValue | undefined): string {
  const token = text(value, 'payment_method')
  if (!/^(pm|tok|card)_[a-zA-Z0-9_]+$/.test(token)) fail(400, 'Use a test payment method token')
  if (/declin|chargeDeclined|insufficientFunds/i.test(token))
    fail(402, 'Your card was declined', 'card_declined')
  return token
}
function charge(ctx: Ctx, data: Fields, intent?: Intent): Charge {
  if (!intent) method(data.source)
  const values = {
    amount: amount(data.amount),
    currency: currency(data.currency),
    customer: customer(ctx, data.customer),
    payment_intent: intent?.id ?? null,
    description: typeof data.description === 'string' ? data.description : null,
    metadata: intent?.metadata ?? metadata(data.metadata),
  }
  return add<Charge>(ctx, tables.charges, { ...values, id: id(ctx, 'charges'), created: now(ctx) })
}
function confirm(ctx: Ctx, intent: Intent, data: Fields): Fields {
  if (!['requires_payment_method', 'requires_confirmation'].includes(intent.status))
    fail(400, 'PaymentIntent cannot be confirmed', 'payment_intent_unexpected_state')
  const payment_method = method(data.payment_method ?? intent.payment_method)
  const paid = charge(ctx, intent, intent)
  return view(
    'payment_intents',
    edit<Intent>(ctx, tables.payment_intents, intent.id, {
      payment_method,
      status: 'succeeded',
      latest_charge: paid.id,
    }),
  )
}
function createIntent(ctx: Ctx, data: Fields): Fields {
  if (data.capture_method !== undefined && data.capture_method !== 'automatic')
    fail(400, 'Only automatic capture is supported')
  const payment_method =
    data.payment_method == null ? null : text(data.payment_method, 'payment_method')
  if (payment_method && !/^pm_[a-zA-Z0-9_]+$/.test(payment_method))
    fail(400, 'Use a test payment method token')
  const values = {
    amount: amount(data.amount),
    currency: currency(data.currency),
    customer: customer(ctx, data.customer),
    description: typeof data.description === 'string' ? data.description : null,
    payment_method,
    metadata: metadata(data.metadata),
    status: payment_method ? 'requires_confirmation' : 'requires_payment_method',
  }
  const intent = add<Intent>(ctx, tables.payment_intents, {
    ...values,
    id: id(ctx, 'payment_intents'),
    created: now(ctx),
  })
  return data.confirm === true || data.confirm === 'true'
    ? confirm(ctx, intent, data)
    : view('payment_intents', intent)
}
function cancel(ctx: Ctx): Fields {
  const intent = lookup<Intent>(ctx, 'payment_intents')
  if (!['requires_payment_method', 'requires_confirmation'].includes(intent.status))
    fail(400, 'PaymentIntent cannot be canceled', 'payment_intent_unexpected_state')
  return view(
    'payment_intents',
    edit<Intent>(ctx, tables.payment_intents, intent.id, { status: 'canceled' }),
  )
}
function refund(ctx: Ctx, data: Fields): Fields {
  if (data.charge && data.payment_intent) fail(400, 'Specify charge or payment_intent')
  const key = data.payment_intent
    ? lookup<Intent>(ctx, 'payment_intents', text(data.payment_intent, 'payment_intent'))
        .latest_charge
    : data.charge
  const original = lookup<Charge>(ctx, 'charges', text(key, 'charge'))
  if (original.status !== 'succeeded') fail(400, 'Charge has not succeeded')
  const remaining = original.amount - original.amount_refunded
  if (remaining <= 0) fail(400, 'Charge already refunded', 'charge_already_refunded')
  const requested = data.amount === undefined ? remaining : amount(data.amount)
  if (requested > remaining) fail(400, 'Refund exceeds remaining charge', 'amount_too_large')
  const reason = data.reason == null ? null : text(data.reason, 'reason')
  if (reason && !['duplicate', 'fraudulent', 'requested_by_customer'].includes(reason))
    fail(400, 'Invalid refund reason')
  const made = add<RecordRow>(ctx, tables.refunds, {
    metadata: metadata(data.metadata),
    id: id(ctx, 'refunds'),
    charge: original.id,
    payment_intent: original.payment_intent,
    amount: requested,
    currency: original.currency,
    reason,
    created: now(ctx),
  })
  edit(ctx, tables.charges, original.id, { amount_refunded: original.amount_refunded + requested })
  return view('refunds', made)
}
export function routes(): Route[] {
  return [
    ...(Object.keys(tables) as Resource[]).flatMap((kind) => [
      handle('GET', '/v1/' + kind, (ctx) => list(ctx, kind)),
      handle('GET', '/v1/' + kind + '/:id', (ctx) => ({
        status: 200,
        body: view(kind, lookup(ctx, kind)),
      })),
    ]),
    post('/v1/customers', saveCustomer),
    post('/v1/customers/:id', saveCustomer),
    handle('DELETE', '/v1/customers/:id', (ctx) => {
      const row = lookup(ctx, 'customers')
      drop(ctx, tables.customers, row.id)
      return { status: 200, body: { object: 'customer', id: row.id, deleted: true } }
    }),
    post('/v1/payment_intents', createIntent),
    post('/v1/payment_intents/:id/confirm', (ctx, data) =>
      confirm(ctx, lookup<Intent>(ctx, 'payment_intents'), data),
    ),
    post('/v1/payment_intents/:id/cancel', cancel),
    post('/v1/charges', (ctx, data) => view('charges', charge(ctx, data))),
    post('/v1/refunds', refund),
  ]
}
