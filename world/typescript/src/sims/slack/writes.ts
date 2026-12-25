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
  DEFAULT_RUN,
  DEFAULT_TENANT,
  obj,
  RUN_QUERY,
  str,
  TENANT_QUERY,
} from '../../engine/index.ts'
import type { Ctx, JsonValue, Reply } from '../../engine/index.ts'
import { BOT_USER_ID, POST_TS_BASE } from './config.ts'
import {
  addFile,
  addMessage,
  addPin,
  addUpload,
  channelById,
  channels,
  createChannel,
  deleteMessage,
  deletePin,
  deleteUpload,
  fillUpload,
  joinChannel,
  messageAt,
  pinAt,
  setMessageText,
  setReactions,
  tsAt,
  tsTaken,
  uploadById,
} from './store.ts'
import type { NewMessage } from './store.ts'
import { targetOf } from './conversations.ts'
import { hiddenFrom, holderRow, personOf } from './reads.ts'
import {
  argsOf,
  authed,
  channelJson,
  fail,
  fieldsOf,
  formAuthed,
  hasClock,
  isIn,
  nowSeconds,
  reactionsOf,
  seenBy,
} from './wire.ts'
import type { ChannelRow, Reaction } from './wire.ts'

const MAX_NAME = 80

export async function postMessage(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const payload = fieldsOf(ctx)
  const channel = str(payload.channel)
  const text = str(payload.text)
  if (channel === '') return fail('invalid_arguments')
  // The row has to land somewhere real, so an unknown channel is rejected
  // rather than left as an orphan message no listing can reach.
  const writer = await personOf(ctx)
  const row = await targetOf(ctx, writer, channel)
  if (row === null) return fail('channel_not_found')
  if (!isIn(writer, row)) return fail('not_in_channel')
  if (row.isArchived) return fail('is_archived')
  if (text === '') return fail('no_text')
  const threadTs = str(payload.thread_ts) === '' ? null : str(payload.thread_ts)
  const shown =
    threadTs !== null && (payload.reply_broadcast === true || payload.reply_broadcast === 'true')
  const user = writer ?? BOT_USER_ID
  const ts = await post(ctx, user, row.id, text, threadTs, shown ? 'thread_broadcast' : null)
  const message: Record<string, JsonValue> = { type: 'message', user, text, ts }
  if (threadTs !== null) message.thread_ts = threadTs
  return { status: 200, body: { ok: true, channel: row.id, ts, message } }
}

// A token may only change what its own user posted: the bot, or the person it
// names.
export async function chatUpdate(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const payload = fieldsOf(ctx)
  const channel = str(payload.channel)
  const ts = str(payload.ts)
  const text = str(payload.text)
  const writer = await personOf(ctx)
  if (await hiddenFrom(ctx, writer, channel)) return fail('channel_not_found')
  const msg = await messageAt(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, ts)
  if (msg === null) return fail('message_not_found')
  if (msg.userId !== (writer ?? BOT_USER_ID)) return fail('cant_update_message')
  await setMessageText(ctx.sql, ctx.tenant, channel, ts, text)
  return {
    status: 200,
    body: { ok: true, channel, ts, text, message: { text, user: msg.userId } },
  }
}

// An admin also deletes others' messages in a channel or group DM they are in.
export async function chatDelete(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const payload = fieldsOf(ctx)
  const channel = str(payload.channel)
  const ts = str(payload.ts)
  const writer = await holderRow(ctx)
  const row = await channelById(ctx.sql, ctx.tenant, channel)
  if (row === null || !seenBy(writer?.id, row)) return fail('channel_not_found')
  const msg = await messageAt(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, ts)
  if (msg === null) return fail('message_not_found')
  const moderates = writer?.isAdmin === true && row.kind !== 'im' && isIn(writer.id, row)
  if (msg.userId !== (writer?.id ?? BOT_USER_ID) && !moderates) return fail('cant_delete_message')
  await deleteMessage(ctx.sql, ctx.tenant, channel, ts)
  return { status: 200, body: { ok: true, channel, ts } }
}

// A message from `user`, at the next synthetic ts. A world that sets a clock
// gives the second, where the channel may already hold a message at that ts.
function messageFrom(
  ctx: Ctx,
  user: string,
  channel: string,
  text: string,
  threadTs: string | null,
  subtype: string | null,
): NewMessage {
  const clocked = hasClock(ctx)
  const second = clocked ? Math.floor(ctx.clock.nowMs() / 1000) : POST_TS_BASE
  let seq = ctx.minter.next('post')
  while (clocked && tsTaken(ctx.sql, ctx.tenant, channel, tsAt(second, seq))) {
    seq = ctx.minter.next('post')
  }
  const ts = tsAt(second, seq)
  return { channelId: channel, ts, userId: user, text, threadTs, subtype, seq }
}

async function post(
  ctx: Ctx,
  user: string,
  channel: string,
  text: string,
  threadTs: string | null,
  subtype: string | null = null,
): Promise<string> {
  const message = messageFrom(ctx, user, channel, text, threadTs, subtype)
  await addMessage(ctx.sql, ctx.tenant, message)
  return message.ts
}

function joinMessage(ctx: Ctx, user: string, channel: string): NewMessage {
  return messageFrom(ctx, user, channel, `<@${user}> has joined the channel`, null, 'channel_join')
}

// conversations.join: the token's user joins a public channel, whose history
// then says so. Joining one they are in changes nothing and answers a warning.
export async function conversationsJoin(ctx: Ctx): Promise<Reply> {
  if (!authed(ctx)) return fail('not_authed')
  const channel = str(fieldsOf(ctx).channel)
  if (channel === '') return fail('invalid_arguments')
  const person = await personOf(ctx)
  const row = await channelById(ctx.sql, ctx.tenant, channel)
  if (row === null || !seenBy(person, row)) return fail('channel_not_found')
  if (row.kind !== 'channel') return fail('method_not_supported_for_channel_type')
  if (row.isArchived) return fail('is_archived')
  if (isIn(person, row)) {
    const warning = 'already_in_channel'
    const again = { warning, response_metadata: { warnings: [warning] } }
    return { status: 200, body: { ok: true, channel: channelJson(row, person), ...again } }
  }
  const user = person ?? BOT_USER_ID
  const message = joinMessage(ctx, user, channel)
  await joinChannel(ctx.sql, ctx.tenant, row, person, message)
  const joined = (await channelById(ctx.sql, ctx.tenant, channel)) ?? row
  return { status: 200, body: { ok: true, channel: channelJson(joined, person) } }
}

// Why Slack refuses a new channel's name, null when it does not.
function nameError(name: string): string | null {
  if (name === '') return 'invalid_name_required'
  if ([...name].length > MAX_NAME) return 'invalid_name_maxlength'
  if (/[^\p{Ll}\p{Lm}\p{Lo}\p{M}\p{N}_-]/u.test(name)) return 'invalid_name_specials'
  return /^[_-]+$/.test(name) ? 'invalid_name_punctuation' : null
}

// conversations.create: a channel whose creator is in it, as the first message
// of its history says.
export async function conversationsCreate(ctx: Ctx): Promise<Reply> {
  if (!formAuthed(ctx)) return fail('not_authed')
  const payload = fieldsOf(ctx)
  if (payload.name === undefined) return fail('invalid_arguments')
  const name = str(payload.name)
  const refused = nameError(name)
  if (refused !== null) return fail(refused)
  const rows = await channels(ctx.sql, ctx.tenant)
  if (rows.some((row) => row.kind === 'channel' && row.name === name)) return fail('name_taken')
  const person = await personOf(ctx)
  const creator = person ?? BOT_USER_ID
  let seq = ctx.minter.next('conversation')
  while (rows.some((row) => row.id === `CNEW${String(seq)}`)) seq = ctx.minter.next('conversation')
  const id = `CNEW${String(seq)}`
  const message = joinMessage(ctx, creator, id)
  const isPrivate = ['true', '1'].includes(String(payload.is_private))
  const made = { id, name, isPrivate, created: Math.floor(Number(message.ts)), seq }
  await createChannel(ctx.sql, ctx.tenant, made, person, message)
  const row = await channelById(ctx.sql, ctx.tenant, id)
  if (row === null) throw new Error(`slack sim: ${id} was not created`)
  const channel = { ...obj(channelJson(row, person)), creator, is_member: true }
  return { status: 200, body: { ok: true, channel } }
}

interface Reacting {
  row: ChannelRow
  timestamp: string
  name: string
  user: string
  reactions: Reaction[]
}

// What a reaction call names: the message, its reactions and who is asking, or
// why Slack refuses it, checked in the order live Slack did on 2026-12-22. An
// argument left out is told from a blank one.
async function reactingTo(ctx: Ctx, required: string[]): Promise<Reacting | string> {
  if (!formAuthed(ctx)) return 'not_authed'
  const payload = fieldsOf(ctx)
  if (required.some((key) => payload[key] === undefined)) return 'invalid_arguments'
  if (payload.channel === undefined) return 'no_item_specified'
  const channel = str(payload.channel)
  const timestamp = str(payload.timestamp)
  const name = str(payload.name)
  const writer = await personOf(ctx)
  const row = await channelById(ctx.sql, ctx.tenant, channel)
  if (row === null || !seenBy(writer, row)) return 'channel_not_found'
  if (writer === undefined && !row.isMember) return 'not_in_channel'
  if (Number(timestamp) === 0) return 'bad_timestamp'
  const msg = await messageAt(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, timestamp)
  if (msg === null) return 'message_not_found'
  if (name === '') return 'invalid_name'
  const reactions = reactionsOf(msg.reactionsJson)
  return { row, timestamp, name, user: writer ?? BOT_USER_ID, reactions }
}

async function keepReactions(ctx: Ctx, to: Reacting, reactions: Reaction[]): Promise<Reply> {
  await setReactions(ctx.sql, ctx.tenant, to.row.id, to.timestamp, JSON.stringify(reactions))
  return { status: 200, body: { ok: true } }
}

// The caller's own reaction: a world may list one emoji twice.
function madeBy(to: Reacting): Reaction | undefined {
  return to.reactions.find((r) => r.name === to.name && r.users.includes(to.user))
}

// reactions.add: refuses `:eyes:`, whose name is `eyes`. An archived channel
// takes a reaction, as live Slack does though its reference lists is_archived.
export async function reactionsAdd(ctx: Ctx): Promise<Reply> {
  const to = await reactingTo(ctx, ['name', 'timestamp', 'channel'])
  if (typeof to === 'string') return fail(to)
  const { name, user, reactions } = to
  if (name.startsWith(':')) return fail('invalid_name')
  if (madeBy(to) !== undefined) return fail('already_reacted')
  const existing = reactions.find((r) => r.name === name)
  if (existing === undefined) reactions.push({ name, users: [user], count: 1 })
  else {
    existing.users.push(user)
    existing.count += 1
  }
  return await keepReactions(ctx, to, reactions)
}

// reactions.remove: takes back the caller's own reaction, and the emoji with it
// when no one else used it.
export async function reactionsRemove(ctx: Ctx): Promise<Reply> {
  const to = await reactingTo(ctx, ['name'])
  if (typeof to === 'string') return fail(to)
  const held = madeBy(to)
  if (held === undefined) return fail('no_reaction')
  held.users = held.users.filter((id) => id !== to.user)
  held.count -= 1
  return await keepReactions(
    ctx,
    to,
    to.reactions.filter((r) => r !== held || r.count > 0),
  )
}

export function pins(add: boolean) {
  return async (ctx: Ctx): Promise<Reply> => {
    if (!authed(ctx)) return fail('not_authed')
    const payload = fieldsOf(ctx)
    const channel = str(payload.channel)
    const timestamp = str(payload.timestamp)
    const writer = await personOf(ctx)
    if (await hiddenFrom(ctx, writer, channel)) return fail('channel_not_found')
    if ((await messageAt(ctx.sql, nowSeconds(ctx), ctx.tenant, channel, timestamp)) === null) {
      return fail('message_not_found')
    }
    const pinned = await pinAt(ctx.sql, ctx.tenant, channel, timestamp)
    if (add) {
      if (pinned !== null) return fail('already_pinned')
      await addPin(
        ctx.sql,
        ctx.tenant,
        channel,
        timestamp,
        writer ?? BOT_USER_ID,
        Math.floor(Number(timestamp)),
        ctx.minter.next('pin'),
      )
      return { status: 200, body: { ok: true } }
    }
    if (pinned === null) return fail('no_pin')
    await deletePin(ctx.sql, ctx.tenant, channel, timestamp)
    return { status: 200, body: { ok: true } }
  }
}

// The file types an upload is given by its name; anything else is binary, as
// Slack calls a type it does not recognise.
const UPLOAD_TYPES: Record<string, string> = {
  txt: 'text/plain',
  json: 'application/json',
  wav: 'audio/wav',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  png: 'image/png',
}

// The upload URL is presigned: the client sends the bytes to it with no token,
// so the run and the tenant ride in the url, as the discord sim's CDN does.
function uploadUrl(ctx: Ctx, id: string): string {
  const parts: string[] = []
  if (ctx.runPrefix === '' && ctx.run !== DEFAULT_RUN) {
    parts.push(`${RUN_QUERY}=${encodeURIComponent(ctx.run)}`)
  }
  if (ctx.tenant !== DEFAULT_TENANT) {
    parts.push(`${TENANT_QUERY}=${encodeURIComponent(ctx.tenant)}`)
  }
  const query = parts.length === 0 ? '' : `?${parts.join('&')}`
  return `${ctx.url.origin}${ctx.runPrefix}/upload/${id}${query}`
}

// files.getUploadURLExternal: reserve a file id for `filename` of `length`
// bytes and hand back where to send them.
export async function getUploadUrl(ctx: Ctx): Promise<Reply> {
  if (!formAuthed(ctx)) return fail('not_authed')
  const args = argsOf(ctx)
  const name = args.get('filename') ?? ''
  const length = Number.parseInt(args.get('length') ?? '', 10)
  if (name === '' || Number.isNaN(length) || length < 0) return fail('invalid_arguments')
  const n = ctx.minter.next('file')
  const id = `FU${String(n).padStart(6, '0')}`
  await addUpload(ctx.sql, ctx.tenant, id, name, length, n)
  return { status: 200, body: { ok: true, upload_url: uploadUrl(ctx, id), file_id: id } }
}

// The upload URL itself: the raw bytes, answered the way Slack answers them.
export async function receiveUpload(ctx: Ctx): Promise<Reply> {
  const id = ctx.params.id ?? ''
  if ((await uploadById(ctx.sql, ctx.tenant, id)) === null) return { status: 404 }
  await fillUpload(ctx.sql, ctx.tenant, id, ctx.body)
  return { status: 200, body: Buffer.from(`OK - ${String(ctx.body.length)}`) }
}

// Slack reads files.completeUploadExternal's arguments from the query
// string, form fields or a JSON body; `files` is a JSON string in the first
// two and an array in the last. null when that string does not parse.
function completeArgs(ctx: Ctx): Record<string, JsonValue> | null {
  const args = fieldsOf(ctx)
  if (typeof args.files !== 'string') return args
  try {
    args.files = JSON.parse(args.files) as JsonValue
  } catch {
    return null
  }
  return args
}

// files.completeUploadExternal: share the uploaded files in `channel_id`, as
// one message of the sender's carrying `initial_comment`, in `thread_ts` when given.
// Without a channel the files complete unshared, so nothing lists them.
export async function completeUpload(ctx: Ctx): Promise<Reply> {
  if (!formAuthed(ctx)) return fail('not_authed')
  const args = completeArgs(ctx)
  if (args === null) return fail('invalid_arguments')
  const asked = args.files
  if (!Array.isArray(asked) || asked.length === 0) return fail('invalid_arguments')
  const entries = asked.map(obj)
  const uploads = []
  for (const entry of entries) {
    const row = await uploadById(ctx.sql, ctx.tenant, str(entry.id))
    if (row === null || row.body === null) return fail('file_not_found')
    uploads.push({ row, title: str(entry.title) === '' ? row.name : str(entry.title) })
  }
  const channel = str(args.channel_id)
  let ts: string | null = null
  if (channel !== '') {
    const target = await channelById(ctx.sql, ctx.tenant, channel)
    const writer = await personOf(ctx)
    if (target === null || !seenBy(writer, target)) return fail('channel_not_found')
    if (!isIn(writer, target)) return fail('not_in_channel')
    const threadTs = str(args.thread_ts)
    const comment = str(args.initial_comment)
    ts = await post(ctx, writer ?? BOT_USER_ID, channel, comment, threadTs === '' ? null : threadTs)
  }
  for (const { row, title } of uploads) {
    await deleteUpload(ctx.sql, ctx.tenant, row.id)
    if (ts === null) continue
    const ext = row.name.includes('.') ? row.name.slice(row.name.lastIndexOf('.') + 1) : ''
    await addFile(ctx.sql, ctx.tenant, {
      id: row.id,
      channelId: channel,
      messageTs: ts,
      name: row.name,
      title,
      mimetype: UPLOAD_TYPES[ext.toLowerCase()] ?? 'application/octet-stream',
      filetype: ext === '' ? 'binary' : ext.toLowerCase(),
      size: row.body?.length ?? 0,
      timestamp: Math.floor(Number(ts)),
      blob: row.body,
      seq: row.seq,
    })
  }
  return {
    status: 200,
    body: { ok: true, files: uploads.map(({ row, title }) => ({ id: row.id, title })) },
  }
}
