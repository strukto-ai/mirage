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

import { DEFAULT_TENANT, rangeReply } from '../../engine/index.ts'
import type { Ctx, JsonValue, Reply } from '../../engine/index.ts'
import { BOT_ID, BOT_USER_ID, BOT_USER_NAME, TEAM_ID, TEAM_NAME } from './config.ts'
import {
  channelById,
  channels,
  channelsMatching,
  fileById,
  filesIn,
  filesSharedIn,
  historyOf,
  messageAt,
  repliesIn,
  pinsIn,
  sharesOf,
  threadOf,
  userById,
  users,
} from './store.ts'
import type { ChannelFilter, MessageRow, TsBounds } from './store.ts'
import {
  CUSTOM_EMOJI,
  argsOf,
  channelJson,
  fail,
  fieldsOf,
  fileMeta,
  formFields,
  holderOf,
  messageJson,
  nowSeconds,
  peerOf,
  reactionsOf,
  seenBy,
  userJson,
} from './wire.ts'
import type { UserRow } from './wire.ts'

export function apiTest(ctx: Ctx): Reply {
  const args = fieldsOf(ctx)
  delete args.token
  return { status: 200, body: { ok: true, args } }
}

// The user the token names, null when it names no one.
export async function holderRow(ctx: Ctx): Promise<UserRow | null> {
  const holder = holderOf(ctx)
  return holder === undefined ? null : await userById(ctx.sql, ctx.tenant, holder)
}

// The person a call acts as, undefined for the bot, which a token naming no one
// acts as.
export async function personOf(ctx: Ctx): Promise<string | undefined> {
  return (await holderRow(ctx))?.id
}

// Why Slack refuses the token on every method, null when it does not: a token
// is some user's, and stops working when that user is deactivated.
export async function tokenError(ctx: Ctx): Promise<string | null> {
  if (holderOf(ctx) === undefined) return null
  const row = await holderRow(ctx)
  if (row === null) return 'invalid_auth'
  return row.deleted ? 'token_revoked' : null
}

// Whether `holder` finds no conversation `channel`: there is none, or they do
// not see it. Slack answers both alike.
export async function hiddenFrom(
  ctx: Ctx,
  holder: string | undefined,
  channel: string,
): Promise<boolean> {
  const row = await channelById(ctx.sql, ctx.tenant, channel)
  return row === null || !seenBy(holder, row)
}

// A file's bytes: its stored blob, which holds the file of the world its row
// names once the world has loaded, or its inline text.
export function fileBytes(f: { content: string; blob: Uint8Array | null }): Buffer {
  return f.blob !== null ? Buffer.from(f.blob) : Buffer.from(f.content, 'utf8')
}

// A page size as Slack reads one: unset or not a positive number means the
// method's default, which no ceiling cuts, and an asked size past the
// ceiling is the ceiling.
export function pageSize(args: URLSearchParams, fallback: number, ceiling: number): number {
  const raw = args.get('limit')
  const asked = raw === null ? Number.NaN : Number.parseInt(raw, 10)
  return Number.isNaN(asked) || asked <= 0 ? fallback : Math.min(asked, ceiling)
}

// Slack's cursors are opaque base64 of what the next page starts at; these are
// the two spellings its own documentation shows, `team:<channel id>` for a
// conversation list and `next_ts:<ts without its dot>` for a thread.
export function cursorFor(prefix: string, key: string): string {
  return Buffer.from(`${prefix}:${key}`, 'utf8').toString('base64')
}

export function cursorStart(args: URLSearchParams, prefix: string, keys: string[]): number | null {
  const raw = args.get('cursor') ?? ''
  if (raw === '') return 0
  const decoded = Buffer.from(raw, 'base64').toString('utf8')
  if (!decoded.startsWith(`${prefix}:`)) return null
  const at = keys.indexOf(decoded.slice(prefix.length + 1))
  return at === -1 ? null : at
}

// Pages by `limit` (default 100, at most 1000) and a cursor naming the next
// conversation, the way Slack does; it used to answer every conversation at
// once with an empty cursor whatever `limit` said.
export async function conversationsList(ctx: Ctx): Promise<Reply> {
  const args = argsOf(ctx)
  const types = (args.get('types') ?? '').split(',').filter((t) => t !== '')
  const requested = types.length > 0 ? types : ['public_channel', 'private_channel']
  const filters: ChannelFilter[] = []
  if (requested.includes('public_channel')) filters.push({ kind: 'channel', isPrivate: false })
  if (requested.includes('private_channel')) filters.push({ kind: 'channel', isPrivate: true })
  if (requested.includes('im')) filters.push({ kind: 'im' })
  if (requested.includes('mpim')) filters.push({ kind: 'mpim' })
  const person = await personOf(ctx)
  const rows = (
    await channelsMatching(ctx.sql, ctx.tenant, filters, args.get('exclude_archived') === 'true')
  ).filter((row) => seenBy(person, row))
  const start = cursorStart(
    args,
    'team',
    rows.map((row) => row.id),
  )
  if (start === null) return fail('invalid_cursor')
  const size = pageSize(args, 100, 1000)
  const next = rows[start + size]
  return {
    status: 200,
    body: {
      ok: true,
      channels: rows.slice(start, start + size).map((row) => channelJson(row, person)),
      response_metadata: { next_cursor: next === undefined ? '' : cursorFor('team', next.id) },
    },
  }
}

// The one conversation `channel` names, as conversations.list renders it. One
// the token's holder does not see is not found, as on Slack.
export async function conversationsInfo(ctx: Ctx): Promise<Reply> {
  const row = await channelById(ctx.sql, ctx.tenant, argsOf(ctx).get('channel') ?? '')
  const person = await personOf(ctx)
  if (row === null || !seenBy(person, row)) return fail('channel_not_found')
  return { status: 200, body: { ok: true, channel: channelJson(row, person) } }
}

// The people in a conversation, by id.
export async function conversationsMembers(ctx: Ctx): Promise<Reply> {
  const args = argsOf(ctx)
  const row = await channelById(ctx.sql, ctx.tenant, args.get('channel') ?? '')
  if (row === null || !seenBy(await personOf(ctx), row)) return fail('channel_not_found')
  const members = JSON.parse(row.membersJson) as string[]
  const start = cursorStart(args, 'user', members)
  if (start === null) return fail('invalid_cursor')
  const size = pageSize(args, 100, 1000)
  const next = members[start + size]
  return {
    status: 200,
    body: {
      ok: true,
      members: members.slice(start, start + size),
      response_metadata: { next_cursor: next === undefined ? '' : cursorFor('user', next) },
    },
  }
}

// The files shared in the workspace or in one channel, newest first: those the
// token's holder sees a share of, in the channels they see it in.
export async function filesList(ctx: Ctx): Promise<Reply> {
  const args = argsOf(ctx)
  const channel = args.get('channel') ?? undefined
  const user = args.get('user')
  const known = user === null || user === BOT_USER_ID
  if (!known && (await userById(ctx.sql, ctx.tenant, user)) === null) {
    return fail('user_not_found')
  }
  const person = await personOf(ctx)
  const seen = new Set(
    (await channels(ctx.sql, ctx.tenant)).filter((row) => seenBy(person, row)).map((row) => row.id),
  )
  if (channel !== undefined) {
    const row = await channelById(ctx.sql, ctx.tenant, channel)
    if (row === null || !seenBy(person, row)) return fail('channel_not_found')
    if (person === undefined && !row.isMember) return fail('not_in_channel')
  }
  const rows = await filesSharedIn(ctx.sql, ctx.tenant, channel)
  const later = await sharesOf(ctx.sql, ctx.tenant)
  const kept: JsonValue[] = []
  for (const file of rows.sort((a, b) => b.timestamp - a.timestamp)) {
    const author = (
      await messageAt(ctx.sql, nowSeconds(ctx), ctx.tenant, file.channelId, file.messageTs)
    )?.userId
    if (user !== null && author !== user) continue
    const shared = later.filter((share) => share.fileId === file.id).map((s) => s.channelId)
    const where = [...new Set([file.channelId, ...shared])].filter((id) => seen.has(id))
    if (where.length === 0) continue
    const meta = fileMeta(file, `${ctx.url.origin}${ctx.runPrefix}`) as Record<string, JsonValue>
    kept.push({ ...meta, user: author ?? '', channels: where })
  }
  const count = Number(args.get('count') ?? '100')
  const page = Number(args.get('page') ?? '1')
  return {
    status: 200,
    body: {
      ok: true,
      files: kept.slice((page - 1) * count, page * count),
      paging: { count, total: kept.length, page, pages: Math.ceil(kept.length / count) },
    },
  }
}

// What a parent says of its thread, in a thread and in a channel's history.
function threadSummary(root: string, replies: MessageRow[]): Record<string, JsonValue> {
  const last = replies.at(-1)
  if (last === undefined) return {}
  const people = [...new Set(replies.map((r) => r.userId))]
  return {
    thread_ts: root,
    reply_count: replies.length,
    reply_users_count: people.length,
    latest_reply: last.ts,
    reply_users: people,
    is_locked: false,
    subscribed: false,
  }
}

// How a channel's messages read, in its history and in a thread: a parent says
// what its thread holds, a reply names its parent's author, and one also sent
// to the channel holds the parent itself.
async function renderer(ctx: Ctx, channel: string): Promise<(m: MessageRow) => Promise<JsonValue>> {
  const files = await filesIn(ctx.sql, ctx.tenant, channel)
  const replies = await repliesIn(ctx.sql, nowSeconds(ctx), ctx.tenant, channel)
  const plain = (m: MessageRow): Record<string, JsonValue> => ({
    ...(messageJson(
      m,
      files.filter((f) => f.messageTs === m.ts),
      `${ctx.url.origin}${ctx.runPrefix}`,
    ) as Record<string, JsonValue>),
    ...threadSummary(
      m.ts,
      replies.filter((r) => r.threadTs === m.ts),
    ),
  })
  return async (m) => {
    if (!isReply(m)) return plain(m)
    const parent = await messageAt(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, m.threadTs ?? '')
    if (parent === null) return plain(m)
    return m.subtype === 'thread_broadcast'
      ? { ...plain(m), root: plain(parent) }
      : { ...plain(m), parent_user_id: parent.userId }
  }
}

export function isReply(m: MessageRow): boolean {
  return m.threadTs !== null && m.threadTs !== '' && m.threadTs !== m.ts
}

// Whether a read starts at its oldest message: with `oldest` alone, as on Slack.
function readsForward(args: URLSearchParams): boolean {
  return args.get('latest') === null && Number(args.get('oldest') ?? 0) > 0
}

// A thread's parent, then a page of its replies, oldest first; a reply's own
// `ts` answers that reply alone. The bounds, exclusive unless `inclusive` is
// set, and `limit` read the replies, newest page first, and never the parent.
// Reading forward, the reply a cursor names is in neither page. Each rule is
// what Slack answers.
export async function conversationsReplies(ctx: Ctx): Promise<Reply> {
  const args = argsOf(ctx)
  const channel = args.get('channel') ?? ''
  const row = await channelById(ctx.sql, ctx.tenant, channel)
  const person = await personOf(ctx)
  if (row === null || !seenBy(person, row)) return fail('channel_not_found')
  if (person === undefined && !row.isMember) return fail('not_in_channel')
  const asked = await messageAt(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, args.get('ts') ?? '')
  if (asked === null) return fail('thread_not_found')
  const inclusive = ['true', '1'].includes(args.get('inclusive') ?? '')
  const oldest = Number(args.get('oldest') ?? 0)
  const latest = Number(args.get('latest') ?? Infinity)
  const replies = (
    isReply(asked) ? [] : await threadOf(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, asked.ts)
  ).filter((m) => {
    const ts = Number(m.ts)
    return (
      m.ts !== asked.ts && (inclusive ? ts >= oldest && ts <= latest : ts > oldest && ts < latest)
    )
  })
  const forward = readsForward(args)
  if (!forward) replies.reverse()
  const named = cursorStart(
    args,
    'next_ts',
    replies.map((m) => m.ts.replace('.', '')),
  )
  if (named === null) return fail('invalid_cursor')
  const start = forward && (args.get('cursor') ?? '') !== '' ? named + 1 : named
  const size = pageSize(args, 1000, 1000)
  const page = replies.slice(start, start + size)
  if (!forward) page.reverse()
  const next = replies[start + size]
  const render = await renderer(ctx, channel)
  return {
    status: 200,
    body: {
      ok: true,
      messages: await Promise.all([asked, ...page].map(render)),
      has_more: next !== undefined,
      response_metadata: {
        next_cursor: next === undefined ? '' : cursorFor('next_ts', next.ts.replace('.', '')),
      },
    },
  }
}

function workspace(ctx: Ctx): { id: string; name: string } {
  return ctx.tenant === DEFAULT_TENANT
    ? { id: TEAM_ID, name: TEAM_NAME }
    : { id: ctx.tenant, name: ctx.tenant }
}

// The workspace's own address, which a message's permalink is under. A name is
// written as a host's label is, `Acme_Corp` as `acme-corp`.
function workspaceUrl(ctx: Ctx): string {
  const label = workspace(ctx)
    .name.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-$/, '')
  return `https://${label}.slack.com`
}

// The link to a message, which names the thread it is in.
export function permalinkOf(ctx: Ctx, channel: string, ts: string, thread: string | null): string {
  const link = `${workspaceUrl(ctx)}/archives/${channel}/p${ts.replace('.', '')}`
  return thread ? `${link}?thread_ts=${thread}` : link
}

// The refusal of a call that lacks an argument, null when it has them all. Live
// Slack answered this on 2026-12-31, not the `missing_argument` its docs name.
function lacking(args: URLSearchParams, names: string[]): Reply | null {
  const messages = names
    .filter((name) => !args.has(name))
    .map((name) => `[ERROR] missing required field: ${name}`)
  if (messages.length === 0) return null
  const body = { ok: false, error: 'invalid_arguments', response_metadata: { messages } }
  return { status: 200, body }
}

// The link to one message. Into a thread it also names the channel, which a
// search's link does not.
export async function chatGetPermalink(ctx: Ctx): Promise<Reply> {
  const args = formFields(ctx)
  const refusal = lacking(args, ['channel', 'message_ts'])
  if (refusal !== null) return refusal
  const channel = args.get('channel') ?? ''
  const ts = args.get('message_ts') ?? ''
  if (await hiddenFrom(ctx, await personOf(ctx), channel)) return fail('channel_not_found')
  const m = await messageAt(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, ts)
  if (m === null) return fail('message_not_found')
  const said = await threadOf(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, ts)
  const thread = said.some((other) => other.ts !== ts) ? ts : m.threadTs
  const link = permalinkOf(ctx, channel, ts, thread)
  return {
    status: 200,
    body: { ok: true, channel, permalink: thread ? `${link}&cid=${channel}` : link },
  }
}

// Who holds the token, and the workspace URL every later call is made under.
// slack-mcp-server calls this first and sends everything after it to
// `<url>api/`, so the URL is the sim's own, with the run it was reached under.
export async function authTest(ctx: Ctx): Promise<Reply> {
  const team = workspace(ctx)
  const row = await holderRow(ctx)
  return {
    status: 200,
    body: {
      ok: true,
      url: `${ctx.url.origin}${ctx.runPrefix}/`,
      team: team.name,
      user: row?.name ?? BOT_USER_NAME,
      team_id: team.id,
      user_id: row?.id ?? BOT_USER_ID,
      ...(row === null ? { bot_id: BOT_ID } : {}),
      is_enterprise_install: false,
    },
  }
}

// client.userBoot is Slack's own web client bootstrap, undocumented, and
// slack-mcp-server refuses to start without it: it reads `ims` to find DMs
// shared from another workspace. The sim answers who is signed in and its
// DMs, none of them shared, and nothing else the real reply carries.
export async function clientUserBoot(ctx: Ctx): Promise<Reply> {
  const self = await holderRow(ctx)
  const dms = (await channels(ctx.sql, ctx.tenant)).filter(
    (row) => row.kind === 'im' && seenBy(self?.id, row),
  )
  return {
    status: 200,
    body: {
      ok: true,
      self: { id: self?.id ?? BOT_USER_ID, name: self?.name ?? BOT_USER_NAME },
      team: workspace(ctx),
      ims: dms.map((dm) => ({
        id: dm.id,
        created: dm.created,
        is_im: true,
        user: peerOf(self?.id, dm),
        is_shared: false,
        is_ext_shared: false,
        is_open: true,
      })),
    },
  }
}

/** Slack's suffix is a microsecond counter: .116 means .000116, not .116000. */
function historyTimestamp(value: string): string {
  const [seconds, micros = '0'] = value.split('.')
  return `${seconds}.${micros.padStart(6, '0')}`
}

/** The ts a `next_ts:<ts without its dot>` cursor names, or null for any other cursor. */
function cursorTs(cursor: string): string | null {
  const key = /^next_ts:(\d{7,})$/.exec(Buffer.from(cursor, 'base64').toString('utf8'))?.[1]
  return key === undefined ? null : `${key.slice(0, -6)}.${key.slice(-6)}`
}

// A channel the bot is not in answers `not_in_channel`, and one that does not
// exist `channel_not_found`, as Slack does; the sim used to answer both with an
// empty history. A person reads any public channel, joined or not.
export async function conversationsHistory(ctx: Ctx): Promise<Reply> {
  const args = argsOf(ctx)
  const channel = args.get('channel') ?? ''
  const row = await channelById(ctx.sql, ctx.tenant, channel)
  const person = await personOf(ctx)
  // A private conversation is not found by someone outside it, as on Slack.
  if (row === null || !seenBy(person, row)) return fail('channel_not_found')
  if (person === undefined && !row.isMember) return fail('not_in_channel')
  const oldest = args.get('oldest')
  const latest = args.get('latest')
  const cursor = args.get('cursor') ?? ''
  const inclusive = ['true', '1'].includes(args.get('inclusive') ?? '')
  const ts: TsBounds = {}
  if (oldest !== null) ts[inclusive ? 'gte' : 'gt'] = historyTimestamp(oldest)
  if (latest !== null) ts[inclusive ? 'lte' : 'lt'] = historyTimestamp(latest)
  const from = cursor === '' ? '' : cursorTs(cursor)
  if (from === null) return fail('invalid_cursor')
  const size = pageSize(args, 100, 1000)
  const forward = readsForward(args)
  const rows = await historyOf(
    ctx.sql,
    nowSeconds(ctx),
    ctx.tenant,
    channel,
    ts,
    from,
    size + 1,
    forward,
  )
  if (from !== '' && rows[0]?.ts !== from) return fail('invalid_cursor')
  const next = rows[size]
  const page = rows.slice(0, size)
  if (forward) page.reverse()
  const render = await renderer(ctx, channel)
  return {
    status: 200,
    body: {
      ok: true,
      messages: await Promise.all(page.map(render)),
      has_more: next !== undefined,
      response_metadata: {
        next_cursor: next === undefined ? '' : cursorFor('next_ts', next.ts.replace('.', '')),
      },
    },
  }
}

// Pages by `limit` (at most 1000) and a cursor naming the next user, as
// conversations.list does; without a limit Slack answers every user at once.
export async function usersList(ctx: Ctx): Promise<Reply> {
  const args = argsOf(ctx)
  const rows = await users(ctx.sql, ctx.tenant)
  const start = cursorStart(
    args,
    'user',
    rows.map((row) => row.id),
  )
  if (start === null) return fail('invalid_cursor')
  const size = pageSize(args, rows.length, 1000)
  const next = rows[start + size]
  return {
    status: 200,
    body: {
      ok: true,
      members: rows.slice(start, start + size).map((row) => userJson(row, nowSeconds(ctx))),
      response_metadata: { next_cursor: next === undefined ? '' : cursorFor('user', next.id) },
    },
  }
}

export async function usersInfo(ctx: Ctx): Promise<Reply> {
  const id = argsOf(ctx).get('user') ?? ''
  if (id === BOT_USER_ID) {
    const profile = { real_name: BOT_USER_NAME, display_name: '' }
    const names = { id, name: BOT_USER_NAME, real_name: BOT_USER_NAME, profile }
    const user = { ...names, is_bot: true, deleted: false, is_admin: false }
    return { status: 200, body: { ok: true, user } }
  }
  const row = await userById(ctx.sql, ctx.tenant, id)
  if (row === null) return fail('user_not_found')
  return { status: 200, body: { ok: true, user: userJson(row, nowSeconds(ctx)) } }
}

// The active user an email names, in any letter case, as live Slack finds one. A
// deactivated one is not found, as its docs say. Many a row has an empty email,
// which names no one.
export async function usersLookupByEmail(ctx: Ctx): Promise<Reply> {
  const args = formFields(ctx)
  const refusal = lacking(args, ['email'])
  if (refusal !== null) return refusal
  const email = (args.get('email') ?? '').toLowerCase()
  const row = (await users(ctx.sql, ctx.tenant)).find(
    (user) => !user.deleted && user.email !== '' && user.email.toLowerCase() === email,
  )
  if (row === undefined) return fail('users_not_found')
  return { status: 200, body: { ok: true, user: userJson(row, nowSeconds(ctx)) } }
}

export async function pinsList(ctx: Ctx): Promise<Reply> {
  const channel = argsOf(ctx).get('channel') ?? ''
  if (await hiddenFrom(ctx, await personOf(ctx), channel)) return fail('channel_not_found')
  const pinned = await pinsIn(ctx.sql, ctx.tenant, channel)
  const items: JsonValue[] = []
  for (const pin of pinned) {
    const m = await messageAt(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, pin.ts)
    if (m === null) continue
    items.push({
      type: 'message',
      channel,
      message: { type: m.type, user: m.userId, text: m.text, ts: m.ts },
    })
  }
  return { status: 200, body: { ok: true, items } }
}

export async function reactionsGet(ctx: Ctx): Promise<Reply> {
  const args = argsOf(ctx)
  const channel = args.get('channel') ?? ''
  const timestamp = args.get('timestamp') ?? ''
  if (await hiddenFrom(ctx, await personOf(ctx), channel)) return fail('channel_not_found')
  const m = await messageAt(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, timestamp)
  if (m === null) return fail('message_not_found')
  const message: Record<string, JsonValue> = {
    type: m.type,
    user: m.userId,
    text: m.text,
    ts: m.ts,
  }
  const rs = reactionsOf(m.reactionsJson)
  if (rs.length > 0) {
    message.reactions = rs.map((r) => ({ name: r.name, users: r.users, count: r.count }))
  }
  return { status: 200, body: { ok: true, message, type: 'message', channel } }
}

export function emojiList(): Reply {
  return { status: 200, body: { ok: true, emoji: CUSTOM_EMOJI } }
}

// Slack serves files from a CDN that honours Range.
// A file shared only in conversations the caller does not see is not found. One
// whose conversations are all gone has none to hide it.
export async function download(ctx: Ctx): Promise<Reply> {
  const file = await fileById(ctx.sql, ctx.tenant, ctx.params.id ?? '')
  if (file === null || (await tokenError(ctx)) !== null) {
    return { status: 404, body: { error: 'not_found' } }
  }
  const person = await personOf(ctx)
  const shares = (await sharesOf(ctx.sql, ctx.tenant)).filter((share) => share.fileId === file.id)
  const rows = await Promise.all(
    [file, ...shares].map((share) => channelById(ctx.sql, ctx.tenant, share.channelId)),
  )
  const posted = rows.filter((row) => row !== null)
  if (posted.length > 0 && !posted.some((row) => seenBy(person, row))) {
    return { status: 404, body: { error: 'not_found' } }
  }
  return rangeReply(ctx.headers, fileBytes(file), file.mimetype)
}
