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
import type { GwsState } from '../store/state.ts'
import type { GmailMessage } from '../store/types.ts'
import type { JsonObj } from '../wire/json.ts'
import { asObj, asStr, asStrArr } from '../wire/json.ts'
import { googleError, isReply, noContent, ok } from '../wire/reply.ts'
import { route } from '../wire/route.ts'
import { historyId, relabel } from './history.ts'
import { listPage, messagesFor, newestFirst } from './list.ts'
import { fmtGmailMessage, gmailSnippet, messageRef } from './message.ts'
import type { GwsCtx } from '../wire/route.ts'

const MAX_BATCH = 1000

interface LabelEdit {
  add: string[]
  remove: string[]
}

function notFound(): Reply {
  return googleError(404, 'Requested entity was not found.', 'NOT_FOUND')
}

/** The refusal of a mail put in a thread the mailbox does not hold, or null. */
export function refuseThread(st: GwsState, threadId: string | undefined): Reply | null {
  if (threadId === undefined || threadId === '') return null
  return [...st.messages.values()].some((msg) => msg.threadId === threadId) ? null : notFound()
}

// The labels a modify call adds and removes, each one a label the mailbox has.
export function labelEdit(st: GwsState, body: JsonObj): LabelEdit | Reply {
  const add = asStrArr(body.addLabelIds) ?? []
  const remove = asStrArr(body.removeLabelIds) ?? []
  const unknown = [...add, ...remove].find((id) => !st.labels.has(id))
  if (unknown !== undefined)
    return googleError(400, `Invalid label: ${unknown}`, 'INVALID_ARGUMENT')
  return { add, remove }
}

export function editLabels(st: GwsState, msg: GmailMessage, edit: LabelEdit): void {
  relabel(st, msg, [
    ...msg.labelIds.filter((id) => !edit.remove.includes(id)),
    ...edit.add.filter((id) => !msg.labelIds.includes(id) && !edit.remove.includes(id)),
  ])
}

export function trash(st: GwsState, msg: GmailMessage): void {
  relabel(st, msg, [...msg.labelIds.filter((id) => id !== 'INBOX'), 'TRASH'])
}

export function untrash(st: GwsState, msg: GmailMessage): void {
  relabel(
    st,
    msg,
    msg.labelIds.filter((id) => id !== 'TRASH'),
  )
}

// A thread's messages, oldest first, as threads.get lists them.
function threadMessages(st: GwsState, id: string): GmailMessage[] {
  return [...st.messages.values()]
    .filter((msg) => msg.threadId === id)
    .sort((a, b) => newestFirst(b, a))
}

function threadIds(id: string, messages: GmailMessage[]): JsonObj {
  return {
    id,
    messages: messages.map(messageRef),
  }
}

// threads.list: the threads holding a message `q` and `labelIds` match, the
// one with the newest message first, paged on an offset token.
function listThreads(ctx: GwsCtx): Reply {
  const st = ctx.db
  const ids = [...new Set(messagesFor(st, ctx.query).map((msg) => msg.threadId))]
  return listPage(ctx.query, 'threads', ids, (id) => ({
    id,
    snippet: gmailSnippet(threadMessages(st, id).at(-1)?.bodyText ?? ''),
    historyId: historyId(st),
  }))
}

function getThread(ctx: GwsCtx): Reply {
  const id = ctx.params.id ?? ''
  const messages = threadMessages(ctx.db, id)
  if (messages.length === 0) return notFound()
  const format = ctx.query.get('format')
  return ok({
    id,
    historyId: historyId(ctx.db),
    messages: messages.map((msg): JsonValue => fmtGmailMessage(msg, format)),
  })
}

function onThread(edit: (st: GwsState, msg: GmailMessage) => void): (ctx: GwsCtx) => Reply {
  return (ctx) => {
    const id = ctx.params.id ?? ''
    const messages = threadMessages(ctx.db, id)
    if (messages.length === 0) return notFound()
    for (const msg of messages) edit(ctx.db, msg)
    return ok(threadIds(id, messages))
  }
}

function modifyThread(ctx: GwsCtx): Reply {
  const edit = labelEdit(ctx.db, asObj(ctx.json()))
  if (isReply(edit)) return edit
  return onThread((st, msg) => {
    editLabels(st, msg, edit)
  })(ctx)
}

// messages.batchModify: every message named, with no word on a missing one.
function batchModify(ctx: GwsCtx): Reply {
  const body = asObj(ctx.json())
  const ids = asStrArr(body.ids) ?? []
  if (ids.length === 0) return googleError(400, 'No message ids specified', 'INVALID_ARGUMENT')
  if (ids.length > MAX_BATCH)
    return googleError(400, 'Too many message ids specified', 'INVALID_ARGUMENT')
  const edit = labelEdit(ctx.db, body)
  if (isReply(edit)) return edit
  for (const id of ids) {
    const msg = ctx.db.messages.get(asStr(id) ?? '')
    if (msg !== undefined) editLabels(ctx.db, msg, edit)
  }
  return noContent()
}

export function threadRoutes(base: string): Route[] {
  return [
    route('POST', `${base}/messages/batchModify`, batchModify, { write: true }),
    route('GET', `${base}/threads`, listThreads),
    route('GET', `${base}/threads/:id`, getThread),
    route('POST', `${base}/threads/:id/modify`, modifyThread, { write: true }),
    route('POST', `${base}/threads/:id/trash`, onThread(trash), { write: true }),
    route('POST', `${base}/threads/:id/untrash`, onThread(untrash), { write: true }),
  ]
}
