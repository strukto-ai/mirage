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

import type { Ctx, JsonValue, Reply } from '../../engine/index.ts'
import { BOT_ID, BOT_USER_ID } from './config.ts'
import {
  addConversation,
  addScheduled,
  channelById,
  channels,
  deleteScheduled,
  scheduledIdTaken,
  scheduledIn,
  tsAt,
  tsTaken,
  userById,
} from './store.ts'
import { cursorFor, cursorStart, pageSize, personOf } from './reads.ts'
import { authed, fail, isIn, nowSeconds, peerOf, seenBy } from './wire.ts'
import type { ChannelRow } from './wire.ts'
import { obj, str } from '../../engine/index.ts'

const DAY_SECONDS = 86_400
const MAX_DAYS_AHEAD = 120
const MAX_PEOPLE = 8
// A message this close to its time can no longer be cancelled.
const SENDING_SECONDS = 60

// The writer's DM with one person, or their group DM with several, opened when
// there is none yet; null when someone named is not in the workspace.
async function conversationWith(
  ctx: Ctx,
  writer: string | undefined,
  people: string[],
): Promise<{ row: ChannelRow; held: boolean } | null> {
  for (const id of people) {
    if (writer !== undefined && id === BOT_USER_ID) continue
    if ((await userById(ctx.sql, ctx.tenant, id)) === null) return null
  }
  const others = writer === undefined ? people : [...new Set(people)].filter((id) => id !== writer)
  const members =
    writer === undefined ? people : [writer, ...others].filter((id) => id !== BOT_USER_ID)
  const withBot = writer === undefined || others.includes(BOT_USER_ID)
  const kind = others.length > 1 ? 'mpim' : 'im'
  const wanted = JSON.stringify([...members].sort())
  const held = (await channels(ctx.sql, ctx.tenant)).find(
    (row) =>
      row.kind === kind &&
      seenBy(writer, row) &&
      (kind === 'im'
        ? peerOf(writer, row) === (others[0] ?? writer)
        : row.isMember === withBot &&
          JSON.stringify((JSON.parse(row.membersJson) as string[]).sort()) === wanted),
  )
  if (held !== undefined) return { row: held, held: true }
  const n = ctx.minter.next('conversation')
  const id = `${kind === 'im' ? 'D' : 'G'}OPEN${String(n)}`
  await addConversation(ctx.sql, ctx.tenant, id, kind, members, withBot, n)
  const row = await channelById(ctx.sql, ctx.tenant, id)
  return row === null ? null : { row, held: false }
}

// What a write names as its channel: a conversation, or a person, whose DM
// opens, as chat.postMessage takes both. null for one the writer does not see.
export async function targetOf(
  ctx: Ctx,
  writer: string | undefined,
  channel: string,
): Promise<ChannelRow | null> {
  const row = await channelById(ctx.sql, ctx.tenant, channel)
  if (row !== null) return seenBy(writer, row) ? row : null
  if (!channel.startsWith('U')) return null
  return (await conversationWith(ctx, writer, [channel]))?.row ?? null
}

export async function conversationsOpen(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const people = str(obj(ctx.json()).users)
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id !== '')
  if (people.length === 0) return fail('channel_not_found')
  if (people.length > MAX_PEOPLE) return fail('too_many_users')
  const found = await conversationWith(ctx, await personOf(ctx), people)
  if (found === null) return fail('user_not_found')
  const open: Record<string, JsonValue> = found.held ? { no_op: true, already_open: true } : {}
  return { status: 200, body: { ok: true, ...open, channel: { id: found.row.id } } }
}

export async function scheduleMessage(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const payload = obj(ctx.json())
  const text = str(payload.text)
  const postAt = Number(payload.post_at)
  const now = nowSeconds(ctx)
  if (text === '') return fail('no_text')
  if (!Number.isInteger(postAt)) return fail('invalid_arguments')
  if (postAt <= now) return fail('time_in_past')
  if (postAt > now + MAX_DAYS_AHEAD * DAY_SECONDS) return fail('time_too_far')
  const writer = await personOf(ctx)
  const row = await targetOf(ctx, writer, str(payload.channel))
  if (row === null) return fail('channel_not_found')
  if (!isIn(writer, row)) return fail('not_in_channel')
  if (row.isArchived) return fail('is_archived')
  let n = ctx.minter.next('scheduled')
  while (
    tsTaken(ctx.sql, ctx.tenant, row.id, tsAt(postAt, n)) ||
    scheduledIdTaken(ctx.sql, ctx.tenant, `Q${String(n)}`)
  ) {
    n = ctx.minter.next('scheduled')
  }
  const id = `Q${String(n)}`
  const threadTs = str(payload.thread_ts) === '' ? null : str(payload.thread_ts)
  const userId = writer ?? BOT_USER_ID
  const held = { id, channelId: row.id, userId, text, postAt, created: now }
  await addScheduled(ctx.sql, ctx.tenant, held, threadTs, n)
  const message: JsonValue = {
    type: 'message',
    user: userId,
    ...(writer === undefined ? { bot_id: BOT_ID } : {}),
    text,
  }
  return {
    status: 200,
    body: { ok: true, scheduled_message_id: id, channel: row.id, post_at: postAt, message },
  }
}

// The messages the token's own user has scheduled, as on Slack.
export async function scheduledList(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const args = new URLSearchParams(
    Object.entries(obj(ctx.json())).map(([key, value]) => [key, String(value)]),
  )
  const channel = args.get('channel') ?? ''
  // One the token's user does not see is no error, and holds none of theirs.
  if (channel !== '' && (await channelById(ctx.sql, ctx.tenant, channel)) === null) {
    return fail('invalid_channel')
  }
  const writer = await personOf(ctx)
  const now = nowSeconds(ctx)
  const rows = await scheduledIn(ctx.sql, ctx.tenant, writer ?? BOT_USER_ID, channel, now)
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

export async function scheduledDelete(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const payload = obj(ctx.json())
  const id = str(payload.scheduled_message_id)
  const writer = await personOf(ctx)
  const row = await targetOf(ctx, writer, str(payload.channel))
  if (row === null) return fail('channel_not_found')
  const until = nowSeconds(ctx) + SENDING_SECONDS
  const author = writer ?? BOT_USER_ID
  const held = await scheduledIn(ctx.sql, ctx.tenant, author, row.id, until)
  if (!held.some((message) => message.id === id)) return fail('invalid_scheduled_message_id')
  await deleteScheduled(ctx.sql, ctx.tenant, author, row.id, id)
  return { status: 200, body: { ok: true } }
}
