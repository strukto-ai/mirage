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

import type { Ctx, Reply, Route } from '../../engine/index.ts'
import {
  add,
  api,
  body,
  byId,
  edit,
  fail,
  fields,
  get,
  integer,
  nextId,
  publicRow,
  rows,
  text,
  url,
} from '../rest.ts'
import type { Fields } from '../rest.ts'

type Team = { id: string; displayName: string; description: string; visibility: string }
type Channel = {
  id: string
  teamId: string
  displayName: string
  description: string
  membershipType: string
}
type Chat = { id: string; topic: string | null; chatType: string; members: string }
type Message = {
  id: string
  channelId: string | null
  teamId: string | null
  chatId: string | null
  replyToId: string | null
  fromId: string
  fromName: string
  content: string
  contentType: string
  createdDateTime: string
  lastModifiedDateTime: string
  deletedDateTime: string | null
}
const base = '/v1.0'
export function error(status: number, message: string): Reply {
  const code =
    status === 404
      ? 'NotFound'
      : status === 401
        ? 'InvalidAuthenticationToken'
        : status === 409
          ? 'Conflict'
          : 'BadRequest'
  return { status, body: { error: { code, message } } }
}
const handle = api(error)
function list(ctx: Ctx, data: Fields[], limit = 100): Reply {
  const top = integer(ctx.query.get('$top') ?? ctx.query.get('top'), limit, 1, limit)
  const skip = integer(ctx.query.get('$skiptoken'), 0)
  const query = new URLSearchParams(ctx.query)
  query.set('$skiptoken', String(skip + top))
  const next =
    skip + top < data.length
      ? { '@odata.nextLink': url(ctx, ctx.url.pathname + '?' + query.toString()) }
      : {}
  return { status: 200, body: { value: data.slice(skip, skip + top), ...next } }
}
function team(ctx: Ctx): Team {
  return get<Team>(ctx, 'TeamsTeam', ctx.params.teamId ?? '')
}
function teamView(t: Team): Fields {
  return {
    id: t.id,
    displayName: t.displayName,
    description: t.description,
    visibility: t.visibility,
    isArchived: false,
  }
}
function createTeam(ctx: Ctx): Reply {
  const data = body(ctx)
  const displayName = text(data.displayName, 'displayName')
  const id = nextId(
    ctx,
    'TeamsTeam',
    (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0'),
  )
  add(ctx, 'TeamsTeam', {
    id,
    displayName,
    description: String(data.description ?? ''),
    visibility: String(data.visibility ?? 'private'),
  })
  add(ctx, 'TeamsChannel', {
    id: nextId(ctx, 'TeamsChannel', channelId),
    teamId: id,
    displayName: 'General',
  })
  const location = url(ctx, base + `/teams/${id}`)
  return {
    status: 202,
    headers: {
      'Content-Location': location,
      Location: url(ctx, base + `/teams/${id}/operations/1`),
    },
  }
}
function channelId(n: number): string {
  return `19:channel${n}@thread.tacv2`
}
function channel(ctx: Ctx): Channel {
  const t = team(ctx)
  const ch = get<Channel>(ctx, 'TeamsChannel', ctx.params.channelId ?? '')
  return ch.teamId === t.id ? ch : fail(404, 'Channel not found in team')
}
function channelView(ch: Channel): Fields {
  return {
    id: ch.id,
    displayName: ch.displayName,
    description: ch.description,
    membershipType: ch.membershipType,
  }
}
function createChannel(ctx: Ctx): Reply {
  const t = team(ctx)
  const data = body(ctx)
  const displayName = text(data.displayName, 'displayName')
  if (
    rows<Channel>(ctx, 'TeamsChannel').some(
      (ch) => ch.teamId === t.id && ch.displayName.toLowerCase() === displayName.toLowerCase(),
    )
  )
    fail(409, 'Channel name already exists')
  const ch = add<Channel>(ctx, 'TeamsChannel', {
    id: nextId(ctx, 'TeamsChannel', channelId),
    teamId: t.id,
    displayName,
    description: String(data.description ?? ''),
    membershipType: String(data.membershipType ?? 'standard'),
  })
  return { status: 201, body: channelView(ch) }
}
function chat(ctx: Ctx): Chat {
  return get<Chat>(ctx, 'TeamsChat', ctx.params.chatId ?? '')
}
function chatView(c: Chat): Fields {
  return {
    id: c.id,
    topic: c.topic,
    chatType: c.chatType,
    members: JSON.parse(c.members) as Fields[],
  }
}
function createChat(ctx: Ctx): Reply {
  const data = body(ctx)
  const chatType = text(data.chatType, 'chatType')
  if (
    !['oneOnOne', 'group'].includes(chatType) ||
    !Array.isArray(data.members) ||
    data.members.length < 2 ||
    (chatType === 'oneOnOne' && data.members.length !== 2)
  )
    fail(400, 'Invalid chat type or members')
  const members = JSON.stringify(data.members)
  const c = add<Chat>(ctx, 'TeamsChat', {
    id: nextId(ctx, 'TeamsChat', (n) => `19:chat${n}@thread.v2`),
    topic: typeof data.topic === 'string' ? data.topic : null,
    chatType,
    members,
  })
  return { status: 201, body: chatView(c) }
}
function scope(ctx: Ctx) {
  if (ctx.params.chatId !== undefined)
    return { chatId: chat(ctx).id, teamId: null, channelId: null }
  const ch = channel(ctx)
  return { chatId: null, teamId: ch.teamId, channelId: ch.id }
}
function thread(ctx: Ctx) {
  const where = scope(ctx)
  const replyToId = ctx.params.messageId ?? null
  if (replyToId !== null) {
    const parent = get<Message>(ctx, 'TeamsMessage', replyToId)
    if (
      parent.teamId !== where.teamId ||
      parent.channelId !== where.channelId ||
      parent.replyToId ||
      parent.deletedDateTime
    )
      fail(404, 'Parent message not found')
  }
  return { ...where, replyToId }
}
function message(ctx: Ctx): Message {
  const where = thread(ctx)
  const m = get<Message>(ctx, 'TeamsMessage', ctx.params.id ?? '')
  if (
    m.channelId !== where.channelId ||
    m.teamId !== where.teamId ||
    m.chatId !== where.chatId ||
    m.replyToId !== where.replyToId
  )
    fail(404, 'Message not found')
  return m
}
function messageView(m: Message): Fields {
  return {
    id: m.id,
    replyToId: m.replyToId,
    messageType: 'message',
    createdDateTime: m.createdDateTime,
    lastModifiedDateTime: m.lastModifiedDateTime,
    deletedDateTime: m.deletedDateTime,
    from: { user: { id: m.fromId, displayName: m.fromName, userIdentityType: 'aadUser' } },
    body: { contentType: m.contentType, content: m.deletedDateTime ? '' : m.content },
    attachments: [],
    mentions: [],
    reactions: [],
    ...(m.chatId
      ? { chatId: m.chatId }
      : { channelIdentity: { teamId: m.teamId, channelId: m.channelId } }),
  }
}
function messages(ctx: Ctx): Reply {
  const where = thread(ctx)
  const all = rows<Message>(ctx, 'TeamsMessage')
  const found = all.filter(
    (m) =>
      m.teamId === where.teamId &&
      m.channelId === where.channelId &&
      m.chatId === where.chatId &&
      m.replyToId === where.replyToId,
  )
  if (!where.replyToId) found.reverse()
  const expand = ctx.query.get('$expand') === 'replies'
  return list(
    ctx,
    found.map((m) => ({
      ...messageView(m),
      ...(expand
        ? {
            replies: all
              .filter(
                (r) => r.replyToId === m.id && r.teamId === m.teamId && r.channelId === m.channelId,
              )
              .map(messageView),
          }
        : {}),
    })),
    50,
  )
}
function saveMessage(ctx: Ctx, previous?: Message): Reply {
  const where = thread(ctx)
  const data = fields(body(ctx).body)
  const content = text(data.content, 'body.content')
  const contentType = String(data.contentType ?? 'text').toLowerCase()
  if (!['text', 'html'].includes(contentType)) fail(400, 'Invalid content type')
  if (previous?.deletedDateTime) fail(404, 'Message is deleted')
  const now = ctx.clock.nowIso()
  const values = { content, contentType, lastModifiedDateTime: now }
  if (previous) {
    edit(ctx, 'TeamsMessage', previous.id, values)
    return { status: 204 }
  }
  const actor = byId<Fields>(ctx, 'TeamsUser', 'me')
  const m = add<Message>(ctx, 'TeamsMessage', {
    ...where,
    ...values,
    id: nextId(ctx, 'TeamsMessage', (n) => String(Date.parse(now) + n)),
    createdDateTime: now,
    fromName: String(actor?.displayName ?? 'Me'),
  })
  return { status: 201, body: messageView(m) }
}
function messageRoutes(path: string): Route[] {
  return [
    handle('GET', path, messages),
    handle('POST', path, (ctx) => saveMessage(ctx)),
    handle('GET', path + '/:id', (ctx) => ({ status: 200, body: messageView(message(ctx)) })),
    handle('PATCH', path + '/:id', (ctx) => saveMessage(ctx, message(ctx))),
    handle('DELETE', path + '/:id', (ctx) => {
      const m = message(ctx)
      const now = ctx.clock.nowIso()
      edit(ctx, 'TeamsMessage', m.id, {
        deletedDateTime: now,
        lastModifiedDateTime: now,
        content: '',
      })
      return { status: 204 }
    }),
  ]
}
export function routes(): Route[] {
  const teams = base + '/teams'
  const channels = teams + '/:teamId/channels'
  const posts = channels + '/:channelId/messages'
  const chats = base + '/chats'
  return [
    handle('GET', base + '/me', (ctx) => ({
      status: 200,
      body: publicRow(byId<Fields>(ctx, 'TeamsUser', 'me') ?? { id: 'me', displayName: 'Me' }),
    })),
    handle('GET', base + '/users', (ctx) =>
      list(ctx, rows<Fields>(ctx, 'TeamsUser').map(publicRow)),
    ),
    handle('GET', base + '/users/:id', (ctx) => ({
      status: 200,
      body: publicRow(get<Fields>(ctx, 'TeamsUser', ctx.params.id ?? '')),
    })),
    ...[teams, base + '/me/joinedTeams'].map((path) =>
      handle('GET', path, (ctx) => list(ctx, rows<Team>(ctx, 'TeamsTeam').map(teamView))),
    ),
    handle('POST', teams, createTeam),
    handle('GET', teams + '/:teamId', (ctx) => ({ status: 200, body: teamView(team(ctx)) })),
    handle('GET', teams + '/:teamId/operations/1', (ctx) => ({
      status: 200,
      body: {
        id: '1',
        operationType: 'createTeam',
        status: 'succeeded',
        targetResourceId: team(ctx).id,
      },
    })),
    handle('GET', channels, (ctx) => {
      const id = team(ctx).id
      return list(
        ctx,
        rows<Channel>(ctx, 'TeamsChannel')
          .filter((c) => c.teamId === id)
          .map(channelView),
      )
    }),
    handle('POST', channels, createChannel),
    handle('GET', channels + '/:channelId', (ctx) => ({
      status: 200,
      body: channelView(channel(ctx)),
    })),
    handle('PATCH', channels + '/:channelId', (ctx) => {
      const c = channel(ctx)
      const input = body(ctx)
      edit(ctx, 'TeamsChannel', c.id, {
        displayName: text(input.displayName ?? c.displayName, 'displayName'),
        description: String(input.description ?? c.description),
      })
      return { status: 204 }
    }),
    ...[chats, base + '/me/chats'].map((path) =>
      handle('GET', path, (ctx) => list(ctx, rows<Chat>(ctx, 'TeamsChat').map(chatView))),
    ),
    handle('POST', chats, createChat),
    handle('GET', chats + '/:chatId', (ctx) => ({ status: 200, body: chatView(chat(ctx)) })),
    ...messageRoutes(posts),
    ...messageRoutes(posts + '/:messageId/replies'),
    ...messageRoutes(chats + '/:chatId/messages'),
  ]
}
