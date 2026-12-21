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

import type { SQLInputValue } from 'node:sqlite'
import { parseConfig } from '../../engine/config.ts'
import { schemaBeside } from '../../engine/fixture.ts'
import { rangeReply } from '../../engine/index.ts'
import { route } from '../../engine/route.ts'
import type { Ctx, Route } from '../../engine/route.ts'
import { BYTES, all, bytes, exec, one, transaction } from '../../engine/sql.ts'
import type { Sim } from '../../engine/base.ts'
import type { JsonValue, Reply } from '../../engine/types.ts'
import { readMultipart } from '../box/multipart.ts'
import { materialize } from './seed.ts'
import { pyField } from './pyvalue.ts'
import { renderChannel, renderGuild, renderMember, renderMessage, renderThread } from './render.ts'
import {
  BASE_TOKEN,
  EDIT_TIMESTAMP,
  MEMBERS_MAX_LIMIT,
  MESSAGES_MAX_LIMIT,
  SEARCH_PAGE_LIMIT,
  POST_TIMESTAMP,
  baseOf,
  bodyObject,
  cdnQuery,
  clamp,
  pyInt,
  cursor,
  invalidFormBody,
  isObject,
  missingAccess,
  postSnowflake,
  requireBody,
  resolveMessageAttachments,
  unauthorized,
  unknownChannel,
  unknownMessage,
} from './wire.ts'
import type { DiscordChannel, DiscordGuild, DiscordMember, DiscordMessage } from './rows.ts'

const config = parseConfig({
  service: 'discord',
  schema: schemaBeside(import.meta.url),
  tenantKind: 'pk-column',
  mintSharing: 'global',
})

function authed(ctx: Ctx): boolean {
  const raw = ctx.headers.authorization
  const one = Array.isArray(raw) ? raw[0] : raw
  return typeof one === 'string' && one.startsWith('Bot ')
}

// The run's file over node:sqlite (engine sql.ts), on the tables schema.sql
// declares. A BIGINT column holds a snowflake past 2^53, which node:sqlite will not read
// as a number, so it is read as text and parsed.
const GUILD =
  'SELECT tenant, id, seq, CAST(idNum AS TEXT) AS idNum, name, members, messages FROM DiscordGuild'
const CHANNEL =
  'SELECT tenant, id, guildId, seq, name, type, topic, position, lastMessageId, parentId, ' +
  'botHidden ' +
  'FROM DiscordChannel'
const MEMBER =
  'SELECT pk, tenant, guildId, seq, userId, CAST(userIdNum AS TEXT) AS userIdNum, username, ' +
  'nick, payloadJson FROM DiscordMember'
const MESSAGE =
  'SELECT tenant, id, seq, CAST(idNum AS TEXT) AS idNum, channelId, guildId, content, ' +
  'timestamp, editedTimestamp, authorJson, attachmentsJson, pollJson, pinnedAt FROM DiscordMessage'

type Text<T, K extends keyof T> = Omit<T, K> & Record<K, string>

function toGuild(row: Text<DiscordGuild, 'idNum'>): DiscordGuild {
  return { ...row, idNum: BigInt(row.idNum) }
}

function toChannel(row: Omit<DiscordChannel, 'botHidden'> & { botHidden: number }): DiscordChannel {
  return { ...row, botHidden: row.botHidden === 1 }
}

function toMember(row: Text<DiscordMember, 'userIdNum'>): DiscordMember {
  return { ...row, userIdNum: BigInt(row.userIdNum) }
}

function toMessage(row: Text<DiscordMessage, 'idNum'>): DiscordMessage {
  return { ...row, idNum: BigInt(row.idNum) }
}

function messages(ctx: Ctx, where: string, ...params: SQLInputValue[]): DiscordMessage[] {
  return all<Text<DiscordMessage, 'idNum'>>(
    ctx.sql,
    `${MESSAGE} WHERE tenant = ? AND ${where}`,
    ctx.tenant,
    ...params,
  ).map(toMessage)
}

function messageById(ctx: Ctx, messageId: string): DiscordMessage {
  const row = one<Text<DiscordMessage, 'idNum'>>(
    ctx.sql,
    `${MESSAGE} WHERE tenant = ? AND id = ?`,
    ctx.tenant,
    messageId,
  )
  if (row === null) throw new Error(`discord sim: message ${messageId} vanished`)
  return toMessage(row)
}

// Throws when nothing matched; every route looks the message up first.
function changeOne(ctx: Ctx, sql: string, ...params: SQLInputValue[]): void {
  if (exec(ctx.sql, sql, ...params) === 0) throw new Error('discord sim: no row matched')
}

async function botPayload(ctx: Ctx): Promise<{ [key: string]: JsonValue }> {
  const row = one<{ id: string; username: string }>(
    ctx.sql,
    'SELECT id, username FROM DiscordBot WHERE tenant = ? ORDER BY seq LIMIT 1',
    ctx.tenant,
  )
  return row === null ? {} : { id: row.id, username: row.username }
}

async function guildExists(ctx: Ctx, guildId: string): Promise<boolean> {
  const row = one<{ id: string }>(
    ctx.sql,
    'SELECT id FROM DiscordGuild WHERE tenant = ? AND id = ?',
    ctx.tenant,
    guildId,
  )
  return row !== null
}

async function channelRow(ctx: Ctx, channelId: string): Promise<DiscordChannel | null> {
  const row = one<Omit<DiscordChannel, 'botHidden'> & { botHidden: number }>(
    ctx.sql,
    `${CHANNEL} WHERE tenant = ? AND id = ?`,
    ctx.tenant,
    channelId,
  )
  return row === null ? null : toChannel(row)
}

function channelsOf(ctx: Ctx, guildId: string): DiscordChannel[] {
  return all<Omit<DiscordChannel, 'botHidden'> & { botHidden: number }>(
    ctx.sql,
    `${CHANNEL} WHERE tenant = ? AND guildId = ? ORDER BY seq`,
    ctx.tenant,
    guildId,
  ).map(toChannel)
}

async function messageIn(
  ctx: Ctx,
  channelId: string,
  messageId: string,
): Promise<DiscordMessage | null> {
  const rows = messages(ctx, 'channelId = ? AND id = ? LIMIT 1', channelId, messageId)
  return rows[0] ?? null
}

const UNSIGNED_SNOWFLAKE_RE = /^\d+$/
const UINT64_MAX = 18446744073709551615n

function shouldAdvanceLastMessageId(current: string | null, nextId: string): boolean {
  if (current === null || !UNSIGNED_SNOWFLAKE_RE.test(current)) return true
  const currentNum = BigInt(current)
  if (currentNum > UINT64_MAX) return true
  return BigInt(nextId) > currentNum
}

function resolveMessage(ctx: Ctx, body: { [key: string]: JsonValue }): JsonValue {
  return resolveMessageAttachments(body, baseOf(ctx.url), cdnQuery(ctx.run, ctx.tenant))
}

async function requireVisibleChannel(ctx: Ctx, channelId: string): Promise<DiscordChannel | Reply> {
  const channel = await channelRow(ctx, channelId)
  if (channel === null) return unknownChannel()
  if (channel.botHidden) return missingAccess()
  return channel
}

function isReply(value: DiscordChannel | Reply): value is Reply {
  return 'status' in value
}

// Newest first, whichever cursor selected the window. The selection reads
// `seq` (insertion order) and the answer sorts on `idNum` (the snowflake), and
// those can differ whenever a fixture seeds a snowflake newer than
// POST_SNOWFLAKE_BASE.
function newestFirst(rows: DiscordMessage[]): DiscordMessage[] {
  return [...rows].sort((a, b) => (a.idNum < b.idNum ? 1 : a.idNum > b.idNum ? -1 : 0))
}

async function currentUserGuilds(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const after = cursor(ctx.query.get('after') ?? '0')
  const limit = clamp(ctx.query.get('limit'), 200, 200)
  const rows = all<Text<DiscordGuild, 'idNum'>>(
    ctx.sql,
    `${GUILD} WHERE tenant = ? AND idNum > ? ORDER BY DiscordGuild.idNum LIMIT ?`,
    ctx.tenant,
    after,
    limit,
  ).map(toGuild)
  return { status: 200, body: rows.map(renderGuild) }
}

async function guildChannels(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const guildId = ctx.params.guild_id ?? ''
  if (!(await guildExists(ctx, guildId))) return unknownChannel()
  // Documented as not paginated: the whole channel list comes back.
  const rows = channelsOf(ctx, guildId)
  return { status: 200, body: rows.map(renderChannel) }
}

async function guildMembers(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const guildId = ctx.params.guild_id ?? ''
  if (!(await guildExists(ctx, guildId))) return unknownChannel()
  const after = cursor(ctx.query.get('after') ?? '0')
  const limit = clamp(ctx.query.get('limit'), 1, MEMBERS_MAX_LIMIT)
  // Documented as ordered by user id, ascending.
  const rows = all<Text<DiscordMember, 'userIdNum'>>(
    ctx.sql,
    `${MEMBER} WHERE tenant = ? AND guildId = ? AND userIdNum > ? ` +
      'ORDER BY DiscordMember.userIdNum LIMIT ?',
    ctx.tenant,
    guildId,
    after,
    limit,
  ).map(toMember)
  return { status: 200, body: rows.map(renderMember) }
}

async function searchMembers(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const guildId = ctx.params.guild_id ?? ''
  if (!(await guildExists(ctx, guildId))) return unknownChannel()
  const needle = (ctx.query.get('query') ?? '').toLowerCase()
  const limit = clamp(ctx.query.get('limit'), 1, MEMBERS_MAX_LIMIT)
  const rows = all<Text<DiscordMember, 'userIdNum'>>(
    ctx.sql,
    `${MEMBER} WHERE tenant = ? AND guildId = ? ORDER BY DiscordMember.userIdNum`,
    ctx.tenant,
    guildId,
  ).map(toMember)
  // Documented as a prefix match on username or nickname.
  const hits = rows.filter(
    (m) =>
      m.username.toLowerCase().startsWith(needle) ||
      (m.nick ?? '').toLowerCase().startsWith(needle),
  )
  return { status: 200, body: hits.slice(0, limit).map(renderMember) }
}

async function channelMessages(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const channelId = ctx.params.channel_id ?? ''
  const channel = await requireVisibleChannel(ctx, channelId)
  if (isReply(channel)) return channel
  const limit = clamp(ctx.query.get('limit'), 50, MESSAGES_MAX_LIMIT)
  const after = ctx.query.get('after')
  const before = ctx.query.get('before')
  let rows: DiscordMessage[]
  if (after !== null) {
    // `after` walks forward: the window is the oldest ids above the cursor, so
    // the caller advances with the newest id it received.
    rows = messages(
      ctx,
      'channelId = ? AND idNum > ? ORDER BY seq LIMIT ?',
      channelId,
      cursor(after),
      limit,
    )
  } else if (before !== null) {
    rows = messages(
      ctx,
      'channelId = ? AND idNum < ? ORDER BY seq DESC LIMIT ?',
      channelId,
      cursor(before),
      limit,
    )
  } else {
    rows = messages(ctx, 'channelId = ? ORDER BY seq DESC LIMIT ?', channelId, limit)
  }
  return {
    status: 200,
    body: newestFirst(rows).map((m) =>
      resolveMessage(ctx, renderMessage(m) as { [key: string]: JsonValue }),
    ),
  }
}

interface PreparedAttachment {
  id: string
  seq: number
  body: Uint8Array
}

// A message with attachments arrives as multipart: the JSON body in its
// `payload_json` part and each file in a `files[n]` part, named by the
// `attachments` entry whose id is n. Prepare wire entries and blobs up front
// so the blob inserts, message insert, and channel pointer update all commit
// atomically in one transaction.
function prepareAttachments(
  ctx: Ctx,
  payload: { [key: string]: JsonValue },
  parts: Awaited<ReturnType<typeof readMultipart>>,
): { wire: JsonValue[]; blobs: PreparedAttachment[] } {
  const declared = Array.isArray(payload.attachments) ? payload.attachments : []
  const wire: JsonValue[] = []
  const blobs: PreparedAttachment[] = []
  for (const entry of declared) {
    if (!isObject(entry)) continue
    const part = parts[`files[${String(entry.id)}]`]
    if (part === undefined) continue
    const seq = ctx.minter.next('attachment')
    const id = postSnowflake(seq)
    const filename = typeof entry.filename === 'string' ? entry.filename : 'file'
    const url = `${BASE_TOKEN}/attachments/${id}/${encodeURIComponent(filename)}`
    blobs.push({ id, seq, body: part.bytes })
    wire.push({
      id,
      filename,
      size: part.bytes.length,
      url,
      proxy_url: url,
      content_type: 'application/octet-stream',
    })
  }
  return { wire, blobs }
}

async function createMessage(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const channelId = ctx.params.channel_id ?? ''
  const channel = await requireVisibleChannel(ctx, channelId)
  if (isReply(channel)) return channel
  const type = ctx.headers['content-type']
  const multipart = (Array.isArray(type) ? type[0] : type)?.startsWith('multipart/form-data')
  let raw = ctx.body
  let body: { [key: string]: JsonValue }
  let attachments: JsonValue[] = []
  let blobs: PreparedAttachment[] = []
  if (multipart === true) {
    const parts = await readMultipart(ctx)
    const payload = parts.payload_json
    if (payload === undefined) return invalidFormBody()
    raw = Buffer.from(payload.bytes)
    try {
      body = bodyObject(JSON.parse(payload.text) as JsonValue)
    } catch {
      return invalidFormBody()
    }
    const prepared = prepareAttachments(ctx, body, parts)
    attachments = prepared.wire
    blobs = prepared.blobs
  } else {
    requireBody(raw)
    body = bodyObject(ctx.json())
  }
  const content = pyField(raw, 'content')
  const bot = await botPayload(ctx)
  const poll = body.poll
  const pollJson = poll !== undefined && isObject(poll) ? JSON.stringify(poll) : null
  const id = postSnowflake(ctx.minter.next('post'))
  const idNum = BigInt(id)
  const row = transaction(ctx.sql, () => {
    for (const blob of blobs) {
      exec(
        ctx.sql,
        `INSERT INTO DiscordBlob (tenant, id, seq, body) VALUES (?, ?, ?, ${BYTES})`,
        ctx.tenant,
        blob.id,
        blob.seq,
        ...bytes(blob.body),
      )
    }
    const tail = one<{ seq: number | null }>(
      ctx.sql,
      'SELECT MAX(seq) AS seq FROM DiscordMessage WHERE tenant = ? AND channelId = ?',
      ctx.tenant,
      channelId,
    )
    exec(
      ctx.sql,
      'INSERT INTO DiscordMessage (tenant, id, seq, idNum, channelId, guildId, content, ' +
        'timestamp, editedTimestamp, authorJson, attachmentsJson, pollJson) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)',
      ctx.tenant,
      id,
      (tail?.seq ?? -1) + 1,
      idNum,
      channelId,
      channel.guildId,
      content,
      POST_TIMESTAMP,
      JSON.stringify({ ...bot, bot: true }),
      JSON.stringify(attachments),
      // Discord echoes the poll object (with defaults resolved) on the created
      // message; the sim echoes it verbatim.
      pollJson,
    )
    const current = one<{ lastMessageId: string | null }>(
      ctx.sql,
      'SELECT lastMessageId FROM DiscordChannel WHERE tenant = ? AND id = ?',
      ctx.tenant,
      channelId,
    )
    if (shouldAdvanceLastMessageId(current?.lastMessageId ?? null, id)) {
      changeOne(
        ctx,
        'UPDATE DiscordChannel SET lastMessageId = ? WHERE tenant = ? AND id = ?',
        id,
        ctx.tenant,
        channelId,
      )
    }
    return messageById(ctx, id)
  })
  return {
    status: 200,
    body: resolveMessage(ctx, renderMessage(row) as { [key: string]: JsonValue }),
  }
}

async function editMessage(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const channelId = ctx.params.channel_id ?? ''
  const channel = await requireVisibleChannel(ctx, channelId)
  if (isReply(channel)) return channel
  const messageId = ctx.params.message_id ?? ''
  const found = await messageIn(ctx, channelId, messageId)
  if (found === null) return unknownMessage()
  requireBody(ctx.body)
  bodyObject(ctx.json())
  changeOne(
    ctx,
    'UPDATE DiscordMessage SET content = ?, editedTimestamp = ? WHERE tenant = ? AND id = ?',
    pyField(ctx.body, 'content'),
    EDIT_TIMESTAMP,
    ctx.tenant,
    messageId,
  )
  const row = messageById(ctx, messageId)
  return {
    status: 200,
    body: resolveMessage(ctx, renderMessage(row) as { [key: string]: JsonValue }),
  }
}

// Deleting a message intentionally leaves DiscordChannel.lastMessageId
// unchanged, matching Discord's documented behavior.
async function deleteMessage(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const channelId = ctx.params.channel_id ?? ''
  const channel = await requireVisibleChannel(ctx, channelId)
  if (isReply(channel)) return channel
  const messageId = ctx.params.message_id ?? ''
  const found = await messageIn(ctx, channelId, messageId)
  if (found === null) return unknownMessage()
  changeOne(ctx, 'DELETE FROM DiscordMessage WHERE tenant = ? AND id = ?', ctx.tenant, messageId)
  return { status: 204 }
}

async function createThread(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const channelId = ctx.params.channel_id ?? ''
  const channel = await requireVisibleChannel(ctx, channelId)
  if (isReply(channel)) return channel
  const messageId = ctx.params.message_id
  if (messageId !== undefined && (await messageIn(ctx, channelId, messageId)) === null) {
    return unknownMessage()
  }
  requireBody(ctx.body)
  const body = bodyObject(ctx.json())
  if (messageId === undefined && body.type !== 11 && body.type !== 12) return invalidFormBody()
  const bot = await botPayload(ctx)
  const owner = typeof bot.id === 'string' ? bot.id : ''
  const id = postSnowflake(ctx.minter.next('thread'))
  return {
    status: 200,
    body: renderThread(id, channel.guildId, channelId, owner, pyField(ctx.body, 'name'), messageId),
  }
}

async function guildInfo(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const row = one<Text<DiscordGuild, 'idNum'>>(
    ctx.sql,
    `${GUILD} WHERE tenant = ? AND id = ?`,
    ctx.tenant,
    ctx.params.guild_id ?? '',
  )
  if (row === null) return unknownChannel()
  return { status: 200, body: renderGuild(toGuild(row)) }
}

// One channel by id, a thread naming its parent. One the bot cannot see is
// Missing Access, as reading it is.
async function channelInfo(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const row = await requireVisibleChannel(ctx, ctx.params.channel_id ?? '')
  if (isReply(row)) return row
  return { status: 200, body: renderChannel(row) }
}

async function searchMessages(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const guildId = ctx.params.guild_id ?? ''
  const needle = ctx.query.get('content') ?? ''
  const channelFilter = ctx.query.get('channel_id')
  const channels = channelsOf(ctx, guildId)
  const contexts: JsonValue[] = []
  for (const channel of channels) {
    if (channel.botHidden) continue
    if (channelFilter !== null && channel.id !== channelFilter) continue
    const rows = messages(ctx, 'channelId = ? ORDER BY seq', channel.id)
    for (const row of rows) {
      if (needle !== '' && !row.content.includes(needle)) continue
      contexts.push([resolveMessage(ctx, renderMessage(row) as { [key: string]: JsonValue })])
    }
  }
  // A page of at most 25 hits from `offset`, as Discord answers one, and the
  // count of every hit, so a client knows how far to page.
  const offset = Math.max(0, pyInt(ctx.query.get('offset') ?? '0') ?? 0)
  const limit = clamp(ctx.query.get('limit'), SEARCH_PAGE_LIMIT, SEARCH_PAGE_LIMIT)
  return {
    status: 200,
    body: { total_results: contexts.length, messages: contexts.slice(offset, offset + limit) },
  }
}

async function addReaction(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const channelId = ctx.params.channel_id ?? ''
  const channel = await requireVisibleChannel(ctx, channelId)
  if (isReply(channel)) return channel
  const messageId = ctx.params.message_id ?? ''
  if ((await messageIn(ctx, channelId, messageId)) === null) return unknownMessage()
  exec(
    ctx.sql,
    'INSERT INTO DiscordReaction (tenant, seq, channelId, messageId, emoji) ' +
      'VALUES (?, (SELECT COUNT(*) FROM DiscordReaction WHERE tenant = ?), ?, ?, ?)',
    ctx.tenant,
    ctx.tenant,
    channelId,
    messageId,
    ctx.params.emoji ?? '',
  )
  return { status: 204 }
}

// One message, with the reactions the bare listing leaves out. Discord omits
// the field entirely on a message nobody reacted to.
async function getMessage(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const channelId = ctx.params.channel_id ?? ''
  const channel = await requireVisibleChannel(ctx, channelId)
  if (isReply(channel)) return channel
  const messageId = ctx.params.message_id ?? ''
  const row = await messageIn(ctx, channelId, messageId)
  if (row === null) return unknownMessage()
  const added = all<{ emoji: string }>(
    ctx.sql,
    'SELECT emoji FROM DiscordReaction WHERE tenant = ? AND messageId = ? ORDER BY seq',
    ctx.tenant,
    messageId,
  )
  const body = renderMessage(row) as { [key: string]: JsonValue }
  const emojis = [...new Set(added.map((one) => one.emoji))]
  if (emojis.length > 0) {
    body.reactions = emojis.map((name) => {
      const count = added.filter((one) => one.emoji === name).length
      return {
        count,
        count_details: { burst: 0, normal: count },
        me: true,
        me_burst: false,
        emoji: { id: null, name },
        burst_colors: [],
      }
    })
  }
  return { status: 200, body: resolveMessage(ctx, body) }
}

async function setPin(ctx: Ctx, pinnedAt: string | null): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const channelId = ctx.params.channel_id ?? ''
  const channel = await requireVisibleChannel(ctx, channelId)
  if (isReply(channel)) return channel
  const messageId = ctx.params.message_id ?? ''
  if ((await messageIn(ctx, channelId, messageId)) === null) return unknownMessage()
  changeOne(
    ctx,
    'UPDATE DiscordMessage SET pinnedAt = ? WHERE tenant = ? AND id = ?',
    pinnedAt,
    ctx.tenant,
    messageId,
  )
  return { status: 204 }
}

function addPin(ctx: Ctx): Promise<Reply> {
  return setPin(ctx, new Date(ctx.clock.nowMs()).toISOString())
}

function removePin(ctx: Ctx): Promise<Reply> {
  return setPin(ctx, null)
}

// Most recent pin first, a page at a time, `before` a pin's own timestamp.
async function channelPins(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return unauthorized()
  const channelId = ctx.params.channel_id ?? ''
  const channel = await requireVisibleChannel(ctx, channelId)
  if (isReply(channel)) return channel
  const limit = Number(ctx.url.searchParams.get('limit') ?? '50')
  const before = ctx.url.searchParams.get('before')
  const rows =
    before === null
      ? messages(
          ctx,
          'channelId = ? AND pinnedAt IS NOT NULL ORDER BY pinnedAt DESC, seq DESC',
          channelId,
        )
      : messages(
          ctx,
          'channelId = ? AND pinnedAt IS NOT NULL AND pinnedAt < ? ' +
            'ORDER BY pinnedAt DESC, seq DESC',
          channelId,
          before,
        )
  const items = rows.slice(0, limit).map((row) => ({
    pinned_at: row.pinnedAt ?? '',
    message: resolveMessage(ctx, renderMessage(row) as { [key: string]: JsonValue }),
  }))
  return { status: 200, body: { items, has_more: rows.length > limit } }
}

// The CDN serves attachments without the Authorization header, and it honors
// Range: a sim that answered 200 with the whole body would let a client that
// never applies the window pass anyway.
async function attachment(ctx: Ctx): Promise<Reply> {
  const row = one<{ body: Uint8Array }>(
    ctx.sql,
    'SELECT body FROM DiscordBlob WHERE tenant = ? AND id = ?',
    ctx.tenant,
    ctx.params.attachment_id ?? '',
  )
  // An empty Buffer would set Content-Type: application/octet-stream, and
  // aiohttp's bare `web.Response(status=404)` sends no Content-Type at all.
  if (row === null) return { status: 404 }
  const reply = rangeReply(ctx.headers, row.body)
  // Guard against engine/range.ts returning 206 bytes 0--1/0 for suffix
  // ranges on empty blobs until engine/range.ts handles size === 0 itself.
  if (row.body.length === 0 && reply.status === 206) {
    return {
      status: 416,
      body: Buffer.alloc(0),
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': 'bytes */0',
      },
    }
  }
  return reply
}

export const discordSim: Sim = {
  config,
  defaultTenants: ['default'],
  // `bot_user` and `guilds` are named, not derived: neither de-pluralization
  // reaches a model whose name is prefixed with the service.
  seedRoots: { bot_user: 'DiscordBot', guilds: 'DiscordGuild', channels: 'DiscordChannel' },
  afterRows: materialize,
  routes: (): Route[] => [
    route('GET', '/api/v10/users/@me/guilds', currentUserGuilds),
    route('GET', '/api/v10/guilds/:guild_id/channels', guildChannels),
    route('GET', '/api/v10/guilds/:guild_id/members/search', searchMembers),
    route('GET', '/api/v10/guilds/:guild_id/members', guildMembers),
    route('GET', '/api/v10/guilds/:guild_id/messages/search', searchMessages),
    route('GET', '/api/v10/guilds/:guild_id', guildInfo),
    route('GET', '/api/v10/channels/:channel_id', channelInfo),
    route('GET', '/api/v10/channels/:channel_id/messages/pins', channelPins),
    route('PUT', '/api/v10/channels/:channel_id/messages/pins/:message_id', addPin, {
      write: true,
    }),
    route('DELETE', '/api/v10/channels/:channel_id/messages/pins/:message_id', removePin, {
      write: true,
    }),
    route('GET', '/api/v10/channels/:channel_id/messages/:message_id', getMessage),
    route('GET', '/api/v10/channels/:channel_id/messages', channelMessages),
    route('POST', '/api/v10/channels/:channel_id/messages', createMessage, { write: true }),
    route('PATCH', '/api/v10/channels/:channel_id/messages/:message_id', editMessage, {
      write: true,
    }),
    route('DELETE', '/api/v10/channels/:channel_id/messages/:message_id', deleteMessage, {
      write: true,
    }),
    route(
      'PUT',
      '/api/v10/channels/:channel_id/messages/:message_id/reactions/:emoji/@me',
      addReaction,
      { write: true },
    ),
    route('POST', '/api/v10/channels/:channel_id/messages/:message_id/threads', createThread, {
      write: true,
    }),
    route('POST', '/api/v10/channels/:channel_id/threads', createThread, { write: true }),
    route('GET', '/attachments/:attachment_id/:filename', attachment),
  ],
}
