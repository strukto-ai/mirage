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
import { authenticate, baseFor, requireIds } from './access.ts'
import { WEBHOOK, hooksOf } from './payloads.ts'
import { changeOne } from './store.ts'
import {
  apiError,
  bodyOf,
  guard,
  invalidRequest,
  isObject,
  modelNotFound,
  ok,
  onlyKeys,
  refuse,
} from './wire.ts'
import { mintId } from './writes.ts'
import type { AirtableWebhook } from './rows.ts'

// A webhook lives seven days from its creation unless refreshed, and a payloads
// read answers at most fifty.
const LIFETIME_MS = 7 * 24 * 60 * 60 * 1000
const PAYLOADS_PAGE = 50

async function hookFor(ctx: Ctx, baseId: string, missing: () => Reply) {
  const hook = one<AirtableWebhook>(
    ctx.sql,
    `${WEBHOOK} WHERE tenant = ? AND id = ?`,
    ctx.tenant,
    ctx.params.hook ?? '',
  )
  return hook !== null && hook.baseId === baseId ? hook : refuse(missing())
}

const DATA_TYPES: JsonValue[] = ['tableData', 'tableFields', 'tableMetadata']

export const createWebhook = guard(async (ctx: Ctx): Promise<Reply> => {
  requireIds(ctx, [['base', 'app']])
  const who = await authenticate(ctx)
  const body = bodyOf(ctx)
  onlyKeys(body, ['specification', 'notificationUrl'], invalidRequest)
  if (!isObject(body.specification)) return refuse(invalidRequest())
  const { options } = body.specification
  const filters = isObject(options) && isObject(options.filters) ? options.filters : {}
  const types = Array.isArray(filters.dataTypes) ? filters.dataTypes : []
  if (!types.every((type) => DATA_TYPES.includes(type))) return refuse(invalidRequest())
  const url = body.notificationUrl
  if (typeof url === 'string' && !URL.canParse(url)) {
    return refuse(apiError(422, 'INVALID_WEBHOOK_NOTIFICATION_URL', 'notificationUrl: invalid URL'))
  }
  const world = await baseFor(ctx, who, ctx.params.base ?? '')
  const id = mintId(ctx, 'ach')
  const expirationTime = new Date(Date.parse(ctx.clock.nowIso()) + LIFETIME_MS).toISOString()
  const seq = (await hooksOf(ctx.sql, ctx.tenant, world.base.id)).length
  exec(
    ctx.sql,
    'INSERT INTO AirtableWebhook (tenant, id, baseId, spec, url, expirationTime, seq) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?)',
    ctx.tenant,
    id,
    world.base.id,
    JSON.stringify(body.specification),
    typeof url === 'string' ? url : null,
    expirationTime,
    seq,
  )
  return ok({ id, macSecretBase64: Buffer.from(id).toString('base64'), expirationTime })
})

export const listWebhooks = guard(async (ctx: Ctx): Promise<Reply> => {
  requireIds(ctx, [['base', 'app']])
  const who = await authenticate(ctx)
  const world = await baseFor(ctx, who, ctx.params.base ?? '')
  const webhooks: JsonValue[] = []
  for (const hook of await hooksOf(ctx.sql, ctx.tenant, world.base.id)) {
    webhooks.push({
      id: hook.id,
      areNotificationsEnabled: true,
      cursorForNextPayload: hook.lastCursor + 1,
      lastNotificationResult: null,
      notificationUrl: hook.url,
      isHookEnabled: true,
      lastSuccessfulNotificationTime: null,
      expirationTime: hook.expirationTime,
      specification: JSON.parse(hook.spec) as JsonValue,
    })
  }
  return ok({ webhooks })
})

export const deleteWebhook = guard(async (ctx: Ctx): Promise<Reply> => {
  requireIds(ctx, [
    ['base', 'app'],
    ['hook', 'ach'],
  ])
  const who = await authenticate(ctx)
  const world = await baseFor(ctx, who, ctx.params.base ?? '')
  const hook = await hookFor(ctx, world.base.id, () =>
    apiError(404, 'NOT_FOUND', 'Hook does not exist'),
  )
  exec(
    ctx.sql,
    'DELETE FROM AirtableWebhookPayload WHERE tenant = ? AND webhookId = ?',
    ctx.tenant,
    hook.id,
  )
  changeOne(ctx.sql, 'DELETE FROM AirtableWebhook WHERE tenant = ? AND id = ?', ctx.tenant, hook.id)
  return ok({})
})

// Live Airtable reads a cursor or a limit it cannot use as none at all.
function positive(raw: string | null, fallback: number): number {
  return raw !== null && /^[1-9]\d*$/.test(raw) ? Number(raw) : fallback
}

export const listPayloads = guard(async (ctx: Ctx): Promise<Reply> => {
  requireIds(ctx, [
    ['base', 'app'],
    ['hook', 'ach'],
  ])
  const who = await authenticate(ctx)
  const cursor = positive(ctx.query.get('cursor'), 1)
  const limit = Math.min(positive(ctx.query.get('limit'), PAYLOADS_PAGE), PAYLOADS_PAGE)
  const world = await baseFor(ctx, who, ctx.params.base ?? '')
  const hook = await hookFor(ctx, world.base.id, modelNotFound)
  // A page holds min(limit, the fixture's pageCap) payloads, as a records or
  // comments page does, so a battery can page through a few.
  const size = Math.min(limit, world.pageCap)
  const rows = all<{ cursor: number; body: string }>(
    ctx.sql,
    'SELECT cursor, body FROM AirtableWebhookPayload WHERE tenant = ? AND webhookId = ? AND ' +
      'cursor >= ? ORDER BY cursor LIMIT ?',
    ctx.tenant,
    hook.id,
    cursor,
    size,
  )
  const last = rows.at(-1)
  // A page that found nothing from `cursor` on still ends past every payload
  // the webhook has had: when the ones from `cursor` expired, the reader is
  // moved past them rather than told nothing happened.
  return ok({
    payloads: rows.map((row) => JSON.parse(row.body) as JsonValue),
    cursor: last === undefined ? Math.max(cursor, hook.lastCursor + 1) : last.cursor + 1,
    // Live Airtable says so of a full page, with nothing after it too.
    mightHaveMore: rows.length === size,
    payloadFormat: 'v0',
  })
})
