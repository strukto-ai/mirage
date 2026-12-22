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

import type { JsonValue, Route, Reply } from '../../../engine/index.ts'
import { route } from '../wire/route.ts'
import { SYSTEM_LABELS } from '../store/constants.ts'
import type { GwsState } from '../store/state.ts'
import type { GmailDraft, GmailLabel, GmailMessage } from '../store/types.ts'
import { asObj, asStr, asStrArr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { googleError, isReply, noContent, ok } from '../wire/reply.ts'
import { listGmailDrafts, listGmailMessages } from './list.ts'
import { namesAsker, sendMail, stampHeaders } from './deliver.ts'
import { fmtLabel, listHistory, profile, relabel } from './history.ts'
import {
  ensureLabel,
  fmtGmailMessage,
  gmailHeader,
  insertGmailMessage,
  labelByName,
  messageRef,
} from './message.ts'
import { b64url, b64urlDecode, parseRfc822 } from './mime.ts'
import { editLabels, labelEdit, refuseThread, threadRoutes, trash, untrash } from './threads.ts'
import type { GwsCtx } from '../wire/route.ts'

const MISSING_RAW = "'raw' RFC822 payload is required."
const NO_ENTITY = 'Requested entity was not found.'

function notFound(): Reply {
  return googleError(404, NO_ENTITY, 'NOT_FOUND')
}

function insert(ctx: GwsCtx): Reply {
  const body = asObj(ctx.json())
  const raw = asStr(body.raw)
  if (raw === undefined) return googleError(400, MISSING_RAW, 'INVALID_ARGUMENT')
  const threadId = asStr(body.threadId)
  const refused = refuseThread(ctx.db, threadId)
  if (refused !== null) return refused
  const msg = insertGmailMessage(
    ctx.db,
    b64urlDecode(raw),
    asStrArr(body.labelIds) ?? [],
    threadId,
    ctx.query.get('internalDateSource') === 'dateHeader',
  )
  if (ctx.db.viewer !== undefined && namesAsker(ctx.db, msg)) {
    msg.labelIds = [...new Set([...msg.labelIds, ensureLabel(ctx.db, 'SENT').id])]
  }
  return sentReply(msg)
}

// A mail sent with a key naming no person gets the world's address if it has no From.
function fromOwner(st: GwsState, msg: GmailMessage): void {
  if (gmailHeader(msg, 'From') === '') {
    msg.headers.unshift({ name: 'From', value: st.account().emailAddress })
  }
}

function sentReply(msg: GmailMessage | Reply): Reply {
  if (isReply(msg)) return msg
  return ok(messageRef(msg))
}

function send(ctx: GwsCtx): Reply {
  const body = asObj(ctx.json())
  const raw = asStr(body.raw)
  if (raw === undefined) return googleError(400, MISSING_RAW, 'INVALID_ARGUMENT')
  const threadId = asStr(body.threadId)
  if (ctx.db.viewer !== undefined) {
    return sentReply(sendMail(ctx.db, parseRfc822(b64urlDecode(raw)), threadId))
  }
  const refused = refuseThread(ctx.db, threadId)
  if (refused !== null) return refused
  const msg = insertGmailMessage(ctx.db, b64urlDecode(raw), ['SENT'], threadId, false)
  fromOwner(ctx.db, msg)
  return sentReply(msg)
}

// A draft as drafts.get gives it, its message in `format`, or with ids only
// when the format is undefined, as create and update answer.
function fmtDraft(draft: GmailDraft, msg: GmailMessage, format?: string | null): JsonObj {
  return {
    id: draft.id,
    message: format === undefined ? messageRef(msg) : fmtGmailMessage(msg, format),
  }
}

function draftOf(st: GwsState, id: string): { draft: GmailDraft; msg: GmailMessage } | null {
  const draft = st.drafts.get(id)
  const msg = draft === undefined ? undefined : st.messages.get(draft.messageId)
  return draft === undefined || msg === undefined ? null : { draft, msg }
}

// The DRAFT-labelled message a draft body's `message.raw` makes.
function draftMessage(st: GwsState, body: JsonObj): GmailMessage | Reply {
  const message = asObj(body.message)
  const raw = asStr(message.raw)
  if (raw === undefined) return googleError(400, MISSING_RAW, 'INVALID_ARGUMENT')
  const threadId = asStr(message.threadId)
  const refused = refuseThread(st, threadId)
  if (refused !== null) return refused
  const msg = insertGmailMessage(st, b64urlDecode(raw), ['DRAFT'], threadId, false)
  if (st.viewer !== undefined) stampHeaders(st, msg)
  return msg
}

// drafts.update, and drafts.send given a message: the draft takes a new
// message, under a new id, and the one it held is gone.
function replaceDraft(st: GwsState, draft: GmailDraft, body: JsonObj): GmailMessage | Reply {
  const msg = draftMessage(st, body)
  if (isReply(msg)) return msg
  const old = st.messages.get(draft.messageId)
  st.messages.delete(draft.messageId)
  if (old !== undefined) st.noteGmail('messagesDeleted', old)
  draft.messageId = msg.id
  return msg
}

function createDraft(ctx: GwsCtx): Reply {
  const msg = draftMessage(ctx.db, asObj(ctx.json()))
  if (isReply(msg)) return msg
  const draft: GmailDraft = { id: ctx.db.nextId('draft'), messageId: msg.id }
  ctx.db.drafts.set(draft.id, draft)
  return ok(fmtDraft(draft, msg))
}

function updateDraft(ctx: GwsCtx): Reply {
  const found = draftOf(ctx.db, ctx.params.id ?? '')
  if (found === null) return notFound()
  const msg = replaceDraft(ctx.db, found.draft, asObj(ctx.json()))
  return isReply(msg) ? msg : ok(fmtDraft(found.draft, msg))
}

function dropDraft(st: GwsState, draft: GmailDraft, msg: GmailMessage): void {
  st.messages.delete(msg.id)
  st.noteGmail('messagesDeleted', msg)
  st.drafts.delete(draft.id)
}

function deleteDraft(ctx: GwsCtx): Reply {
  const found = draftOf(ctx.db, ctx.params.id ?? '')
  if (found === null) return notFound()
  dropDraft(ctx.db, found.draft, found.msg)
  return noContent()
}

// A person's draft goes out as a new message, in the draft's thread.
function sendOwnDraft(
  st: GwsState,
  { draft, msg }: { draft: GmailDraft; msg: GmailMessage },
  message: JsonObj | undefined,
): Reply {
  const raw = asStr(message?.raw)
  if (message !== undefined && raw === undefined) {
    return googleError(400, MISSING_RAW, 'INVALID_ARGUMENT')
  }
  const mail = raw === undefined ? msg : parseRfc822(b64urlDecode(raw))
  const sent = sendMail(st, mail, message === undefined ? msg.threadId : asStr(message.threadId))
  if (!isReply(sent)) dropDraft(st, draft, msg)
  return sentReply(sent)
}

// The draft's message, or the body's in its place, is sent and the draft is gone.
function sendDraft(ctx: GwsCtx): Reply {
  const body = asObj(ctx.json())
  const found = draftOf(ctx.db, asStr(body.id) ?? '')
  if (found === null) return notFound()
  if (ctx.db.viewer !== undefined) {
    return sendOwnDraft(ctx.db, found, body.message === undefined ? undefined : asObj(body.message))
  }
  let msg = found.msg
  if (body.message !== undefined) {
    const replaced = replaceDraft(ctx.db, found.draft, body)
    if (isReply(replaced)) return replaced
    msg = replaced
  }
  fromOwner(ctx.db, msg)
  const draftLabel = ensureLabel(ctx.db, 'DRAFT').id
  relabel(ctx.db, msg, [
    ...msg.labelIds.filter((id) => id !== draftLabel),
    ensureLabel(ctx.db, 'SENT').id,
  ])
  msg.internalDate = ctx.db.nowMs()
  ctx.db.drafts.delete(found.draft.id)
  return sentReply(msg)
}

const NAME_TAKEN = 'Label name exists or conflicts'

function labelOr404(ctx: GwsCtx): GmailLabel | Reply {
  return ctx.db.labels.get(ctx.params.id ?? '') ?? notFound()
}

// labels.create: a user label, its name unique against every label's in any
// case, as Gmail checks it.
function createLabel(ctx: GwsCtx): Reply {
  const name = asStr(asObj(ctx.json()).name) ?? ''
  if (name.trim() === '') return googleError(400, 'Invalid label name', 'INVALID_ARGUMENT')
  if (labelByName(ctx.db, name) !== undefined) {
    return googleError(409, NAME_TAKEN, 'ALREADY_EXISTS')
  }
  const label: GmailLabel = { id: ctx.db.nextId('label'), name, type: 'user' }
  ctx.db.labels.set(label.id, label)
  return ok(fmtLabel(label))
}

// labels.patch and labels.update: a user label renamed; a system label's name
// is Gmail's own.
function renameLabel(ctx: GwsCtx): Reply {
  const label = labelOr404(ctx)
  if (isReply(label)) return label
  if (SYSTEM_LABELS.includes(label.id)) {
    return googleError(400, 'Invalid update request', 'INVALID_ARGUMENT')
  }
  const name = asStr(asObj(ctx.json()).name)
  if (name !== undefined) {
    const taken = labelByName(ctx.db, name)
    if (taken !== undefined && taken.id !== label.id) {
      return googleError(409, NAME_TAKEN, 'ALREADY_EXISTS')
    }
    label.name = name
  }
  return ok(fmtLabel(label))
}

// labels.delete: the label goes from every message that holds it.
function deleteLabel(ctx: GwsCtx): Reply {
  const label = labelOr404(ctx)
  if (isReply(label)) return label
  if (SYSTEM_LABELS.includes(label.id)) {
    return googleError(400, 'Invalid delete request', 'INVALID_ARGUMENT')
  }
  for (const msg of ctx.db.messages.values()) {
    msg.labelIds = msg.labelIds.filter((id) => id !== label.id)
  }
  ctx.db.labels.delete(label.id)
  return noContent()
}

// messages.modify: labels named by id, each one a label the mailbox has.
function modifyMessage(ctx: GwsCtx): Reply {
  const msg = ctx.db.messages.get(ctx.params.id ?? '')
  if (msg === undefined) return notFound()
  const edit = labelEdit(ctx.db, asObj(ctx.json()))
  if (isReply(edit)) return edit
  editLabels(ctx.db, msg, edit)
  return ok(messageRef(msg))
}

function onMessage(edit: (st: GwsState, msg: GmailMessage) => void): (ctx: GwsCtx) => Reply {
  return (ctx) => {
    const msg = ctx.db.messages.get(ctx.params.id ?? '')
    if (msg === undefined) return notFound()
    edit(ctx.db, msg)
    return ok(messageRef(msg))
  }
}

// messages.delete: gone for good, its drafts with it.
function deleteMessage(ctx: GwsCtx): Reply {
  const msg = ctx.db.messages.get(ctx.params.id ?? '')
  if (msg === undefined) return notFound()
  ctx.db.messages.delete(msg.id)
  for (const draft of [...ctx.db.drafts.values()]) {
    if (draft.messageId === msg.id) ctx.db.drafts.delete(draft.id)
  }
  ctx.db.noteGmail('messagesDeleted', msg)
  return noContent()
}

function userRoutes(base: string): Route[] {
  return [
    ...threadRoutes(base),
    route('GET', `${base}/labels`, (ctx) =>
      ok({
        labels: [...ctx.db.labels.values()].map((label): JsonValue => ({
          id: label.id,
          name: label.name,
          type: label.type,
        })),
      }),
    ),
    route('POST', `${base}/labels`, createLabel, { write: true }),
    route('GET', `${base}/labels/:id`, (ctx) => {
      const label = labelOr404(ctx)
      return isReply(label) ? label : ok(fmtLabel(label))
    }),
    route('PATCH', `${base}/labels/:id`, renameLabel, { write: true }),
    route('PUT', `${base}/labels/:id`, renameLabel, { write: true }),
    route('DELETE', `${base}/labels/:id`, deleteLabel, { write: true }),
    route('GET', `${base}/profile`, (ctx) => profile(ctx.db)),
    route('GET', `${base}/history`, (ctx) => listHistory(ctx.db, ctx.query)),
    route('GET', `${base}/drafts`, (ctx) => listGmailDrafts(ctx.db, ctx.query)),
    route('POST', `${base}/drafts`, createDraft, { write: true }),
    route('POST', `${base}/drafts/send`, sendDraft, { write: true }),
    route('GET', `${base}/drafts/:id`, (ctx) => {
      const found = draftOf(ctx.db, ctx.params.id ?? '')
      if (found === null) return notFound()
      return ok(fmtDraft(found.draft, found.msg, ctx.query.get('format')))
    }),
    route('PUT', `${base}/drafts/:id`, updateDraft, { write: true }),
    route('DELETE', `${base}/drafts/:id`, deleteDraft, { write: true }),
    route('GET', `${base}/messages`, (ctx) => listGmailMessages(ctx.db, ctx.query)),
    route('POST', `${base}/messages`, insert, { write: true }),
    route('POST', `${base}/messages/send`, send, { write: true }),
    route('POST', `${base}/messages/:id/trash`, onMessage(trash), { write: true }),
    route('POST', `${base}/messages/:id/untrash`, onMessage(untrash), { write: true }),
    route('POST', `${base}/messages/:id/modify`, modifyMessage, { write: true }),
    route('DELETE', `${base}/messages/:id`, deleteMessage, { write: true }),
    route('GET', `${base}/messages/:id/attachments/:attachmentId`, (ctx) => {
      const msg = ctx.db.messages.get(ctx.params.id ?? '')
      const att = msg?.attachments.find((a) => a.attachmentId === ctx.params.attachmentId)
      if (msg === undefined || att === undefined) return notFound()
      return ok({ size: att.data.length, data: b64url(att.data) })
    }),
    route('GET', `${base}/messages/:id`, (ctx) => {
      const msg = ctx.db.messages.get(ctx.params.id ?? '')
      if (msg === undefined) return notFound()
      return ok(fmtGmailMessage(msg, ctx.query.get('format')))
    }),
  ]
}

// `me` has routes of its own, since a fault plan names a route as declared.
export function gmailRoutes(): Route[] {
  return ['me', ':userId'].flatMap((user) => userRoutes(`/gmail/v1/users/${user}`))
}
