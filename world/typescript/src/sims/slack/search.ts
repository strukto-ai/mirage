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
import type { ParsedQuery, Place } from './query.ts'
import { isReply, personOf, workspaceUrl } from './reads.ts'
import { channels, filesSharedIn, messagesOf, sharesOf, users } from './store.ts'
import type { MessageRow } from './store.ts'
import type { ChannelRow, FileRow, UserRow } from './wire.ts'
import { argsOf, fail, nowSeconds, peerOf, reactionsOf, requestToken, seenBy } from './wire.ts'

const MAX_COUNT = 100
const MAX_PAGE = 100

interface Page {
  count: number
  page: number
  warnings: string[]
}

interface Scope {
  parsed: ParsedQuery
  fromUserId?: string
  fromMissing: boolean
  display: (id: string) => string
  isPrivate: (id: string) => boolean
  // Whether the query looks in the conversation, by its `in:` and `-in:`.
  within: (id: string) => boolean
  // Whether the token's holder sees the conversation, so search may name it.
  seen: (id: string) => boolean
  userName: Map<string, string>
  realName: Map<string, string>
}

function userToken(ctx: Ctx): boolean {
  return /^xox[pc]-/.test(requestToken(ctx.headers, ctx.url, ctx.body) ?? '')
}

// The page a search asks for, null for a `count` or `page` that is no whole number.
// One past its limit falls back to the default, with a warning, as live Slack did
// on 2026-12-22.
function pageOf(args: URLSearchParams): Page | null {
  const given = [args.get('count') ?? '20', args.get('page') ?? '1']
  if (!given.every((value) => /^-?\d+$/.test(value))) return null
  const [count, page] = given.map(Number) as [number, number]
  return {
    count: count > MAX_COUNT ? 20 : count < 0 ? 1 : count,
    page: page > MAX_PAGE ? 1 : Math.max(1, page),
    warnings: [
      ...(count > MAX_COUNT ? ['max_count_limit'] : []),
      ...(page > MAX_PAGE ? ['max_page_limit'] : []),
    ],
  }
}

// The page a search asks for, or why Slack refuses it.
function askedOf(ctx: Ctx): Page | string {
  if (!userToken(ctx)) return 'not_allowed_token_type'
  const args = argsOf(ctx)
  const query = args.get('query')
  const page = pageOf(args)
  const ways = ['', 'asc', 'desc']
  if (query === null || page === null || !ways.includes(args.get('sort_dir') ?? '')) {
    return 'invalid_arguments'
  }
  return query.trim() === '' ? 'no_query' : page
}

function searchPage(asked: Page, matches: JsonValue[]): JsonValue {
  const { count, page } = asked
  const total = matches.length
  const pages = count === 0 ? 0 : Math.ceil(total / count)
  const warnings = [...asked.warnings, ...(pages > 0 && page > pages ? ['max_total_pages'] : [])]
  const warned = warnings.length === 0 ? {} : { warnings }
  const start = (page - 1) * count
  const shown = matches.slice(start, start + count)
  return {
    total,
    pagination: {
      total_count: total,
      page,
      page_count: pages,
      per_page: count,
      first: start + 1,
      last: start + shown.length,
      ...warned,
    },
    paging: { count, total, page, pages, ...warned },
    matches: shown,
  }
}

async function scopeOf(ctx: Ctx): Promise<Scope> {
  const person = await personOf(ctx)
  const chans: ChannelRow[] = await channels(ctx.sql, ctx.tenant)
  const people: UserRow[] = await users(ctx.sql, ctx.tenant)
  const zone = people.find((u) => u.id === person)?.tz ?? null
  const now = new Date(nowSeconds(ctx) * 1000)
  const parsed = parseQuery(argsOf(ctx).get('query') ?? '', now, zone)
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
  const isAt = (id: string, { by, name }: Place): boolean => {
    if (by === 'id') return id === name
    const ch = byId.get(id)
    if (ch === undefined || name === '') return false
    const isPerson = peerOf(person, ch) === name || peerName(ch) === name
    return (by !== 'person' && ch.name === name) || (by !== 'channel' && isPerson)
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
  const out: Scope = {
    parsed,
    fromMissing,
    display,
    isPrivate: (id) => {
      const ch = byId.get(id)
      return ch === undefined || ch.isPrivate || ch.kind !== 'channel'
    },
    within: (id) =>
      (parsed.in.length === 0 || parsed.in.some((place) => isAt(id, place))) &&
      !parsed.notIn.some((place) => isAt(id, place)),
    seen: (id) => {
      const ch = byId.get(id)
      return ch !== undefined && seenBy(person, ch)
    },
    userName,
    realName: new Map(people.map((u) => [u.id, u.realName || u.name])),
  }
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
  const asked = askedOf(ctx)
  if (typeof asked === 'string') return fail(asked)
  const s = await scopeOf(ctx)
  const way = argsOf(ctx).get('sort_dir') === 'asc' ? 1 : -1
  const rows: MessageRow[] = s.fromMissing
    ? []
    : await messagesOf(ctx.sql, nowSeconds(ctx), ctx.tenant)
  const threads = new Set(rows.filter(isReply).map((m) => `${m.channelId}/${m.threadTs ?? ''}`))
  // Once it has a reply, a message is in the thread it starts.
  const threadOf = (m: MessageRow): string | null =>
    threads.has(`${m.channelId}/${m.ts}`) ? m.ts : m.threadTs
  const matches = rows
    .filter(
      (m) =>
        (s.fromUserId === undefined || m.userId === s.fromUserId) &&
        s.seen(m.channelId) &&
        matchesWords([m.text], s.parsed) &&
        !s.parsed.notFrom.some((who) => who === m.userId || who === s.userName.get(m.userId)) &&
        s.within(m.channelId) &&
        m.text !== '' &&
        m.subtype !== 'channel_join' &&
        m.subtype !== 'channel_leave' &&
        (s.parsed.reaction === undefined ||
          reactionsOf(m.reactionsJson).some((r) => r.name === s.parsed.reaction)) &&
        withinDates(Number(m.ts), s.parsed),
    )
    // Newest first, whichever `sort` is asked for, unless `sort_dir` turns it.
    .sort((a, b) => (Number(a.ts) - Number(b.ts)) * way)
    .map((m) => ({
      type: 'message',
      ...(m.subtype ? { subtype: m.subtype } : {}),
      permalink:
        `${workspaceUrl(ctx)}/archives/${m.channelId}/p${m.ts.replace('.', '')}` +
        (threadOf(m) ? `?thread_ts=${threadOf(m) ?? ''}` : ''),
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
      messages: searchPage(asked, matches),
    },
  }
}

export async function searchFiles(ctx: Ctx): Promise<Reply> {
  const asked = askedOf(ctx)
  if (typeof asked === 'string') return fail(asked)
  const s = await scopeOf(ctx)
  // search.files has no author or reaction field in this model, so a from:
  // or has:: query can never match a file; return an empty set rather than
  // silently ignoring it.
  const rows: FileRow[] =
    s.parsed.fromName !== undefined ||
    s.parsed.fromId !== undefined ||
    s.parsed.reaction !== undefined
      ? []
      : await filesSharedIn(ctx.sql, ctx.tenant, undefined)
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
    if (!posts.some((post) => s.within(post.channelId))) continue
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
      files: searchPage(asked, matches),
    },
  }
}

export async function searchAll(ctx: Ctx): Promise<Reply> {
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
