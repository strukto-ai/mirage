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

import type { Ctx, JsonValue, Reply } from '../kit/typescript/index.ts'
import { BOT_ID, BOT_USER_ID } from './config.ts'
import type { C } from './config.ts'
import {
  addConversation,
  addScheduled,
  channelById,
  channels,
  deleteScheduled,
  directMessages,
  scheduledIn,
  userById,
} from './store.ts'
import { cursorFor, cursorStart, pageSize } from './reads.ts'
import { authed, fail, obj, str } from './wire.ts'
import type { ChannelRow } from './wire.ts'

const DAY_SECONDS = 86_400
const MAX_DAYS_AHEAD = 120
const MAX_PEOPLE = 8
// A message this close to its time can no longer be cancelled.
const SENDING_SECONDS = 60

// The DM with one person, or the group DM with several, opened when there is
// none yet; null when someone named is not in the workspace.
async function conversationWith(
  ctx: Ctx<C>,
  people: string[],
): Promise<{ row: ChannelRow; held: boolean } | null> {
  for (const id of people) {
    if ((await userById(ctx.sql, ctx.tenant, id)) === null) return null
  }
  const wanted = JSON.stringify([...people].sort())
  const held =
    people.length === 1
      ? (await directMessages(ctx.sql, ctx.tenant)).find((row) => row.dmUserId === people[0])
      : (await channels(ctx.sql, ctx.tenant)).find(
          (row) =>
            row.kind === 'mpim' &&
            JSON.stringify((JSON.parse(row.membersJson) as string[]).sort()) === wanted,
        )
  if (held !== undefined) return { row: held, held: true }
  const n = ctx.minter.next('conversation')
  const id = `${people.length === 1 ? 'D' : 'G'}OPEN${String(n)}`
  const kind = people.length === 1 ? 'im' : 'mpim'
  await addConversation(ctx.sql, ctx.tenant, id, kind, people, n)
  const row = await channelById(ctx.sql, ctx.tenant, id)
  return row === null ? null : { row, held: false }
}

// What a write names as its channel: a conversation, or a person, whose DM
// opens, as chat.postMessage takes both.
export async function targetOf(ctx: Ctx<C>, channel: string): Promise<ChannelRow | null> {
  const row = await channelById(ctx.sql, ctx.tenant, channel)
  if (row !== null || !channel.startsWith('U')) return row
  return (await conversationWith(ctx, [channel]))?.row ?? null
}

export async function conversationsOpen(ctx: Ctx<C>): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const people = str(obj(ctx.json()).users)
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '')
  if (people.length === 0) return fail('channel_not_found')
  if (people.length > MAX_PEOPLE) return fail('too_many_users')
  const found = await conversationWith(ctx, people)
  if (found === null) return fail('user_not_found')
  const open: Record<string, JsonValue> = found.held ? { no_op: true, already_open: true } : {}
  return { status: 200, body: { ok: true, ...open, channel: { id: found.row.id } } }
}

export async function scheduleMessage(ctx: Ctx<C>): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const payload = obj(ctx.json())
  const text = str(payload.text)
  const postAt = Number(payload.post_at)
  const now = Math.floor(Date.now() / 1000)
  if (text === '') return fail('no_text')
  if (!Number.isInteger(postAt)) return fail('invalid_arguments')
  if (postAt <= now) return fail('time_in_past')
  if (postAt > now + MAX_DAYS_AHEAD * DAY_SECONDS) return fail('time_too_far')
  const row = await targetOf(ctx, str(payload.channel))
  if (row === null) return fail('channel_not_found')
  if (!row.isMember) return fail('not_in_channel')
  if (row.isArchived) return fail('is_archived')
  const n = ctx.minter.next('scheduled')
  const id = `Q${String(n)}`
  const threadTs = str(payload.thread_ts) === '' ? null : str(payload.thread_ts)
  const held = { id, channelId: row.id, text, postAt, created: now }
  await addScheduled(ctx.sql, ctx.tenant, held, threadTs, n)
  const message: JsonValue = { type: 'message', user: BOT_USER_ID, bot_id: BOT_ID, text }
  return {
    status: 200,
    body: { ok: true, scheduled_message_id: id, channel: row.id, post_at: postAt, message },
  }
}

export async function scheduledList(ctx: Ctx<C>): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const args = new URLSearchParams(
    Object.entries(obj(ctx.json())).map(([key, value]) => [key, String(value)]),
  )
  const channel = args.get('channel') ?? ''
  if (channel !== '' && (await channelById(ctx.sql, ctx.tenant, channel)) === null) {
    return fail('invalid_channel')
  }
  const rows = await scheduledIn(ctx.sql, ctx.tenant, channel, Math.floor(Date.now() / 1000))
  const start = cursorStart(
    args,
    'delayed_message_id',
    rows.map((row) => row.id),
  )
  if (start === null) return fail('invalid_cursor')
  const size = pageSize(args, 100, 1000)
  const next = rows[start + size]
  return {
    status: 200,
    body: {
      ok: true,
      scheduled_messages: rows.slice(start, start + size).map((row) => ({
        id: row.id,
        channel_id: row.channelId,
        post_at: row.postAt,
        date_created: row.created,
        text: row.text,
      })),
      response_metadata: {
        next_cursor: next === undefined ? '' : cursorFor('delayed_message_id', next.id),
      },
    },
  }
}

export async function scheduledDelete(ctx: Ctx<C>): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const payload = obj(ctx.json())
  const id = str(payload.scheduled_message_id)
  const row = await targetOf(ctx, str(payload.channel))
  if (row === null) return fail('channel_not_found')
  const until = Math.floor(Date.now() / 1000) + SENDING_SECONDS
  const held = await scheduledIn(ctx.sql, ctx.tenant, row.id, until)
  if (!held.some((message) => message.id === id)) return fail('invalid_scheduled_message_id')
  await deleteScheduled(ctx.sql, ctx.tenant, id)
  return { status: 200, body: { ok: true } }
}
