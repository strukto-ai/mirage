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

import type { Ctx, Headers, JsonValue } from '../../engine/index.ts'
import { BOT_USER_ID } from './config.ts'
import { hasBearer, headerOf, obj } from '../../engine/index.ts'

export interface Reaction {
  name: string
  users: string[]
  count: number
}

export interface UserRow {
  id: string
  name: string
  realName: string
  email: string
  isBot: boolean
  deleted: boolean
  displayName: string | null
  tz: string | null
  isAdmin: boolean
}

export interface ChannelRow {
  id: string
  name: string
  kind: string
  created: number
  isArchived: boolean
  isPrivate: boolean
  dmUserId: string | null
  topic: string
  purpose: string
  membersJson: string
  isMember: boolean
}

export interface FileRow {
  id: string
  channelId: string
  messageTs: string
  name: string
  title: string
  mimetype: string
  filetype: string
  size: number
  timestamp: number
  content: string
  contentPath: string | null
  blob: Uint8Array | null
}

// Keep JSON types for writes and expose the scalar fields of a read as
// strings, whether the caller used the query, a form or a JSON body.
export function argsOf(ctx: Ctx): URLSearchParams {
  const args = formFields(ctx)
  if (isJson(ctx)) {
    for (const [key, value] of Object.entries(obj(ctx.json()))) {
      args.set(key, typeof value === 'string' ? value : JSON.stringify(value))
    }
  }
  return args
}

function isJson(ctx: Ctx): boolean {
  return (
    ctx.body.length > 0 &&
    headerOf(ctx.headers, 'content-type')?.startsWith('application/json') === true
  )
}

// A read's arguments on a method that takes no JSON body, which Slack ignores there.
export function formFields(ctx: Ctx): URLSearchParams {
  const out = new URLSearchParams(ctx.query)
  if (isFormUrlEncoded(ctx.headers)) {
    for (const [key, value] of new URLSearchParams(ctx.body.toString('utf8'))) {
      out.append(key, value)
    }
  }
  return out
}

// A write's arguments, which Slack also takes as a JSON body.
export function fieldsOf(ctx: Ctx): Record<string, JsonValue> {
  const out: Record<string, JsonValue> = Object.fromEntries(formFields(ctx))
  return isJson(ctx) ? { ...out, ...obj(ctx.json()) } : out
}

function isFormUrlEncoded(headers: Headers): boolean {
  const type = headerOf(headers, 'content-type')
  return type?.startsWith('application/x-www-form-urlencoded') ?? false
}

export function requestTokenReadsBody(headers: Headers, url: URL): boolean {
  if (headerOf(headers, 'authorization')?.startsWith('Bearer ')) return false
  if (url.searchParams.get('token') !== null) return false
  return isFormUrlEncoded(headers)
}

export function requestToken(headers: Headers, url: URL, body: Buffer): string | undefined {
  const auth = headerOf(headers, 'authorization')
  if (auth?.startsWith('Bearer ')) return auth.slice(7)
  return (
    url.searchParams.get('token') ??
    (isFormUrlEncoded(headers)
      ? new URLSearchParams(body.toString('utf8')).get('token')
      : undefined) ??
    undefined
  )
}

// The user a user token names (`xoxp-<id>.<user>`), undefined when it names no
// one or the bot. Who a call acts as is personOf's to say.
export function holderOf(ctx: Ctx): string | undefined {
  const token = requestToken(ctx.headers, ctx.url, ctx.body) ?? ''
  const user = /^xox[pc]-[^.]+\.([A-Z0-9_]+)$/.exec(token)?.[1]
  return user === BOT_USER_ID ? undefined : user
}

// Whether `holder` is in the conversation, the bot when undefined.
export function isIn(holder: string | undefined, c: ChannelRow): boolean {
  if (holder === undefined) return c.isMember
  return c.dmUserId === holder || (JSON.parse(c.membersJson) as string[]).includes(holder)
}

// Whether `holder`, the bot when undefined, sees the conversation: a public
// channel, or one they are in.
export function seenBy(holder: string | undefined, c: ChannelRow): boolean {
  return (c.kind === 'channel' && !c.isPrivate) || isIn(holder, c)
}

// The other side of a DM `holder` is in: `dmUserId` as the bot sees it, and as
// that person does, the other member, the bot, or themself in their own DM.
export function peerOf(holder: string | undefined, c: ChannelRow): string | null {
  if (c.dmUserId === null || c.dmUserId !== holder) return c.dmUserId
  const other = (JSON.parse(c.membersJson) as string[]).find((id) => id !== holder)
  return other ?? (c.isMember ? BOT_USER_ID : holder)
}

// Whether the world says when now is: its clock runs, or an epoch started it.
export function hasClock(ctx: Ctx): boolean {
  return ctx.clock.running || ctx.clock.pinned
}

// Now in seconds: the world's, which reading it does not move on, or real time
// when it sets no clock.
export function nowSeconds(ctx: Ctx): number {
  return Math.floor((hasClock(ctx) ? Date.parse(ctx.clock.lastIso()) : Date.now()) / 1000)
}

// Slack answers 200 for a refused call and puts the failure in the body, so
// `ok: false` is a normal reply here and never an HTTP error.
export function fail(error: string): { status: number; body: JsonValue } {
  return { status: 200, body: { ok: false, error } }
}

// A message's reactions. A world's row may leave out how many reacted, which is
// then the users it lists.
export function reactionsOf(json: string | null): Reaction[] {
  if (json === null || json === '') return []
  return (JSON.parse(json) as (Partial<Reaction> & { name: string })[]).map((r) => {
    const users = r.users ?? []
    return { name: r.name, users, count: r.count ?? users.length }
  })
}

function zoneName(tz: string, now: number, timeZoneName: 'long' | 'longOffset'): string {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName })
  const named = parts.formatToParts(now * 1000).find((part) => part.type === 'timeZoneName')
  return named?.value ?? ''
}

// Whether `tz` names a time zone, which Intl throws for when it does not.
export function isZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

// How many seconds ahead of UTC a zone's clocks are at a moment, which moves with
// daylight saving.
export function zoneOffset(tz: string, at: number): number {
  const [, sign, hours, minutes] = /([+-])(\d\d):(\d\d)/.exec(zoneName(tz, at, 'longOffset')) ?? []
  const ahead = Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60
  return sign === '-' ? -ahead : ahead
}

// A user's zone as Slack spells it; nothing for a user whose row states none.
function zoneJson(tz: string | null, now: number): Record<string, JsonValue> {
  if (tz === null) return {}
  return { tz, tz_label: zoneName(tz, now, 'long'), tz_offset: zoneOffset(tz, now) }
}

export function userJson(u: UserRow, now: number): JsonValue {
  return {
    id: u.id,
    name: u.name,
    real_name: u.realName,
    ...zoneJson(u.tz, now),
    is_bot: u.isBot,
    deleted: u.deleted,
    profile: { real_name: u.realName, display_name: u.displayName ?? '', email: u.email },
    is_admin: u.isAdmin,
  }
}

export function channelJson(c: ChannelRow, holder: string | undefined): JsonValue {
  if (c.kind === 'im' || c.kind === 'mpim') {
    return { id: c.id, created: c.created, is_im: c.kind === 'im', user: peerOf(holder, c) }
  }
  return {
    id: c.id,
    name: c.name,
    created: c.created,
    is_channel: true,
    is_private: c.isPrivate,
    is_archived: c.isArchived,
    name_normalized: c.name,
    topic: textField(c.topic),
    purpose: textField(c.purpose),
    num_members: (JSON.parse(c.membersJson) as string[]).length,
  }
}

// A channel's topic and purpose, as Slack nests them. Who set one and when is
// not modelled, and Slack answers an unset one with the same empty creator and
// zero time.
function textField(value: string): JsonValue {
  return { value, creator: '', last_set: 0 }
}

// `base` is the sim's origin under the request's run, where the download
// is served.
export function fileMeta(f: FileRow, base: string): JsonValue {
  return {
    id: f.id,
    name: f.name,
    title: f.title,
    mimetype: f.mimetype,
    filetype: f.filetype,
    size: f.size,
    timestamp: f.timestamp,
    url_private_download: `${base}/files/download/${f.id}`,
  }
}

// Fixed key order (type, user, text, ts, thread_ts, reactions, files) so the
// rendered chat.jsonl line is byte-identical on both hosts, which dump the
// parsed message verbatim.
export function messageJson(
  m: {
    type: string
    subtype?: string | null
    userId: string
    text: string
    ts: string
    threadTs: string | null
    reactionsJson: string | null
  },
  files: FileRow[],
  base: string,
): JsonValue {
  const out: Record<string, JsonValue> = { type: m.type, user: m.userId, text: m.text, ts: m.ts }
  if (m.subtype) out.subtype = m.subtype
  if (m.threadTs !== null && m.threadTs !== '') out.thread_ts = m.threadTs
  const rs = reactionsOf(m.reactionsJson)
  if (rs.length > 0) {
    out.reactions = rs.map((r) => ({ name: r.name, users: r.users, count: r.count }))
  }
  if (files.length > 0) out.files = files.map((f) => fileMeta(f, base))
  return out
}

export const CUSTOM_EMOJI: Record<string, JsonValue> = {
  shipit: 'https://emoji.example/shipit.png',
  partyparrot: 'alias:parrot',
}

// Every write refuses an anonymous caller, which is what the vendor does and
// what makes the mount's token configuration load-bearing.
export function authed(ctx: Ctx): boolean {
  return hasBearer(ctx.headers)
}

// As `authed`, for a write that also takes its arguments as a form, whose token
// may be one of them.
export function formAuthed(ctx: Ctx): boolean {
  return (requestToken(ctx.headers, ctx.url, ctx.body) ?? '') !== ''
}
