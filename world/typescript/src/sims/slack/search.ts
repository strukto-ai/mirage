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
import { matchesWords, parseQuery, withinDates } from './query.ts'
import type { ParsedQuery } from './query.ts'
import { personOf } from './reads.ts'
import { channels, filesSharedIn, messagesBy, sharesOf, users } from './store.ts'
import type { MessageRow } from './store.ts'
import type { ChannelRow, FileRow, UserRow } from './wire.ts'
import { argsOf, fail, peerOf, reactionsOf, requestToken, seenBy } from './wire.ts'

interface Scope {
  parsed: ParsedQuery
  channelId?: string
  fromUserId?: string
  fromMissing: boolean
  channelMissing: boolean
  count: number
  display: (id: string) => string
  isPrivate: (id: string) => boolean
  // Whether the query leaves the conversation out, with `-in:`.
  leftOut: (id: string) => boolean
  // Whether the token's holder sees the conversation, so search may name it.
  seen: (id: string) => boolean
  userName: Map<string, string>
  realName: Map<string, string>
}

function userToken(ctx: Ctx): boolean {
  return /^xox[pc]-/.test(requestToken(ctx.headers, ctx.url, ctx.body) ?? '')
}

function searchPage(ctx: Ctx, matches: JsonValue[], count: number): JsonValue {
  const page = Math.max(1, Number.parseInt(argsOf(ctx).get('page') ?? '1', 10) || 1)
  const total = matches.length
  const pages = Math.ceil(total / count)
  const start = (page - 1) * count
  return {
    total,
    pagination: {
      total_count: total,
      page,
      page_count: pages,
      per_page: count,
      first: total ? start + 1 : 0,
      last: Math.min(start + count, total),
    },
    paging: { count, total, page, pages },
    matches: matches.slice(start, start + count),
  }
}

async function scopeOf(ctx: Ctx): Promise<Scope> {
  const parsed = parseQuery(argsOf(ctx).get('query') ?? '')
  const person = await personOf(ctx)
  const chans: ChannelRow[] = await channels(ctx.sql, ctx.tenant)
  const people: UserRow[] = await users(ctx.sql, ctx.tenant)
  const userName = new Map(people.map((u) => [u.id, u.name]))
  const byId = new Map(chans.map((c) => [c.id, c]))
  // The name of a DM's other side, null for any other conversation.
  const peerName = (ch: ChannelRow): string | null => {
    const peer = peerOf(person, ch)
    return peer === null ? null : (userName.get(peer) ?? peer)
  }
  const display = (id: string): string => {
    const ch = byId.get(id)
    if (ch === undefined) return ''
    return ch.name !== '' ? ch.name : (peerName(ch) ?? ch.id)
  }
  // Whether `who` is the id or the name of a DM's other side.
  const isWith = (ch: ChannelRow | undefined, who: string): boolean =>
    ch !== undefined && (peerOf(person, ch) === who || peerName(ch) === who)
  let channelId: string | undefined
  if (parsed.channelId !== undefined) {
    channelId = byId.get(parsed.channelId)?.id
  } else if (parsed.channelName !== undefined) {
    channelId = chans.find((c) => c.name === parsed.channelName)?.id
  } else if (parsed.dmName !== undefined) {
    const who = parsed.dmName
    channelId = chans.find((c) => seenBy(person, c) && isWith(c, who))?.id
  }
  let fromUserId: string | undefined
  let fromMissing = false
  if (parsed.fromName !== undefined || parsed.fromId !== undefined) {
    const from = people.find((u) =>
      parsed.fromId !== undefined
        ? u.id === parsed.fromId
        : u.name === parsed.fromName || u.id === parsed.fromName,
    )
    if (from !== undefined) fromUserId = from.id
    else fromMissing = true
  }
  const raw = argsOf(ctx).get('count')
  const out: Scope = {
    parsed,
    fromMissing,
    channelMissing:
      [parsed.channelId, parsed.channelName, parsed.dmName].some((asked) => asked !== undefined) &&
      channelId === undefined,
    count: Math.min(100, Math.max(1, Number.parseInt(raw ?? '20', 10) || 20)),
    display,
    isPrivate: (id) => {
      const ch = byId.get(id)
      return ch === undefined || ch.isPrivate || ch.kind !== 'channel'
    },
    leftOut: (id) =>
      parsed.notInId.includes(id) ||
      parsed.notIn.some((name) => name === display(id) || isWith(byId.get(id), name)),
    seen: (id) => {
      const ch = byId.get(id)
      return ch !== undefined && seenBy(person, ch)
    },
    userName,
    realName: new Map(people.map((u) => [u.id, u.realName || u.name])),
  }
  if (channelId !== undefined) out.channelId = channelId
  if (fromUserId !== undefined) out.fromUserId = fromUserId
  return out
}

// Search renders emphasis and named mentions; history keeps the stored mrkdwn.
// Pinned by MCP-Atlas's live search/history recordings (#1218).
function searchText(text: string, names: Map<string, string>): string {
  return text
    .replace(/(^|[\s(])_([^_\n]+)_(?=$|[\s.,!?;:)])/g, '$1$2')
    .replace(/<@([A-Z0-9_]+)>/g, (mention: string, id: string) => {
      const name = names.get(id)
      return name === undefined ? mention : `<@${id}|${name}>`
    })
}

export async function searchMessages(ctx: Ctx): Promise<Reply> {
  if (!userToken(ctx)) return fail('not_allowed_token_type')
  const way = argsOf(ctx).get('sort_dir') ?? 'desc'
  if (way !== 'asc' && way !== 'desc') return fail('invalid_arguments')
  const s = await scopeOf(ctx)
  const rows: MessageRow[] =
    s.fromMissing || s.channelMissing
      ? []
      : await messagesBy(ctx.sql, ctx.tenant, s.channelId, s.fromUserId)
  const matches = rows
    .filter(
      (m) =>
        s.seen(m.channelId) &&
        matchesWords([m.text], s.parsed) &&
        !s.parsed.notFrom.some((who) => who === m.userId || who === s.userName.get(m.userId)) &&
        !s.leftOut(m.channelId) &&
        m.text !== '' &&
        m.subtype !== 'channel_join' &&
        m.subtype !== 'channel_leave' &&
        (s.parsed.reaction === undefined ||
          reactionsOf(m.reactionsJson).some((r) => r.name === s.parsed.reaction)) &&
        withinDates(Number(m.ts), s.parsed),
    )
    // Newest first, whichever `sort` is asked for, unless `sort_dir` turns it.
    .sort((a, b) => (Number(a.ts) - Number(b.ts)) * (way === 'asc' ? 1 : -1))
    .map((m) => ({
      type: 'message',
      ...(m.subtype ? { subtype: m.subtype } : {}),
      permalink:
        `${ctx.url.origin}/archives/${m.channelId}/p${m.ts.replace('.', '')}` +
        (m.threadTs ? `?thread_ts=${m.threadTs}` : ''),
      user: m.userId,
      username: s.userName.get(m.userId) ?? m.userId,
      ts: m.ts,
      text: searchText(m.text, s.realName),
      channel: { id: m.channelId, name: s.display(m.channelId) },
    }))
  return {
    status: 200,
    body: {
      ok: true,
      query: argsOf(ctx).get('query') ?? '',
      messages: searchPage(ctx, matches, s.count),
    },
  }
}

export async function searchFiles(ctx: Ctx): Promise<Reply> {
  if (!userToken(ctx)) return fail('not_allowed_token_type')
  const s = await scopeOf(ctx)
  // search.files has no author or reaction field in this model, so a from:
  // or has:: query can never match a file; return an empty set rather than
  // silently ignoring it.
  const rows: FileRow[] =
    s.channelMissing ||
    s.parsed.fromName !== undefined ||
    s.parsed.fromId !== undefined ||
    s.parsed.reaction !== undefined
      ? []
      : await filesSharedIn(ctx.sql, ctx.tenant, s.channelId)
  const later = await sharesOf(ctx.sql, ctx.tenant)
  const matches: JsonValue[] = []
  for (const f of rows.filter(
    (row) =>
      withinDates(row.timestamp, s.parsed) &&
      matchesWords([row.name, row.title, row.content], s.parsed),
  )) {
    // Every message that shares the file and the holder sees: its upload,
    // then each later share, grouped by channel under public or private.
    const posts = [
      { channelId: f.channelId, ts: f.messageTs },
      ...later
        .filter((x) => x.fileId === f.id)
        .map((x) => ({ channelId: x.channelId, ts: x.messageTs })),
    ].filter((post) => s.seen(post.channelId))
    // A scoped search finds the file only through a post the holder sees in
    // that channel, never through its posts elsewhere.
    if (
      !posts.some(
        ({ channelId }) =>
          (s.channelId === undefined || channelId === s.channelId) && !s.leftOut(channelId),
      )
    ) {
      continue
    }
    const shares: Record<string, Record<string, JsonValue[]>> = {}
    for (const post of posts) {
      const kind = s.isPrivate(post.channelId) ? 'private' : 'public'
      const byChannel = (shares[kind] ??= {})
      ;(byChannel[post.channelId] ??= []).push({
        ts: post.ts,
        channel_name: s.display(post.channelId),
      })
    }
    matches.push({
      id: f.id,
      name: f.name,
      title: f.title,
      mimetype: f.mimetype,
      filetype: f.filetype,
      size: f.size,
      timestamp: f.timestamp,
      channels: [...new Set(posts.map((post) => post.channelId))],
      shares,
    })
  }
  return {
    status: 200,
    body: {
      ok: true,
      query: argsOf(ctx).get('query') ?? '',
      files: searchPage(ctx, matches, s.count),
    },
  }
}

export async function searchAll(ctx: Ctx): Promise<Reply> {
  if (!userToken(ctx)) return fail('not_allowed_token_type')
  const messages = await searchMessages(ctx)
  if ((messages.body as Record<string, JsonValue>).ok === false) return messages
  const files = await searchFiles(ctx)
  return {
    status: 200,
    body: {
      ...(messages.body as Record<string, JsonValue>),
      ...(files.body as Record<string, JsonValue>),
    },
  }
}
