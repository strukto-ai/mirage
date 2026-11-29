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

import { route } from '../kit/typescript/index.ts'
import type { Ctx, KitHandler, KitRoute, Reply } from '../kit/typescript/index.ts'
import type { C } from './config.ts'
import {
  QueryError,
  badRequest,
  expandedAttachments,
  newestFirst,
  notFound,
  pageSize,
  pick,
  prefersText,
  receivedBounds,
  selected,
  skipped,
  within,
  type Json,
} from './odata.ts'
import { attachmentContent, attachmentJson, folderJson, messageJson } from './render.ts'
import {
  attachmentById,
  attachmentsOf,
  folderById,
  foldersUnder,
  messageById,
  messagesIn,
} from './store.ts'

// A mailbox is addressed as the signed-in user's (`/me`) or by user id or UPN
// (`/users/{id}`, app-only auth). The fake keeps one mailbox per bearer token,
// so both spellings reach the token's own.
const MAILBOXES = ['/me', '/users/:user']

function asText(ctx: Ctx<C>): boolean {
  return prefersText(ctx.headers.prefer)
}

function applied(ctx: Ctx<C>): Record<string, string> {
  return asText(ctx) ? { 'Preference-Applied': 'outlook.body-content-type="text"' } : {}
}

// One page of a collection: `$skip` and `$top` cut it, and a page that leaves
// items behind links the next one, under the run's path so a client that
// follows it stays in the run.
function page(ctx: Ctx<C>, items: Json[]): Reply {
  const top = pageSize(ctx.query.get('$top'))
  const skip = skipped(ctx.query.get('$skip'))
  const body: Json = { value: items.slice(skip, skip + top) }
  if (skip + top < items.length) {
    const next = new URL(ctx.url.href)
    next.pathname = `${ctx.runPrefix}${ctx.url.pathname}`
    next.searchParams.set('$skip', String(skip + top))
    body['@odata.nextLink'] = next.toString()
  }
  return { status: 200, body, headers: applied(ctx) }
}

function guarded(handler: KitHandler<C>): KitHandler<C> {
  return async (ctx) => {
    try {
      return await handler(ctx)
    } catch (err: unknown) {
      if (err instanceof QueryError) return badRequest(err)
      throw err
    }
  }
}

function folderList(ctx: Ctx<C>, parentId: string): Reply {
  const fields = selected(ctx.query.get('$select'))
  const rows = foldersUnder(ctx.sql, ctx.tenant, parentId)
  return page(
    ctx,
    rows.map((row) => pick(folderJson(ctx.sql, ctx.tenant, row), fields)),
  )
}

function listTop(ctx: Ctx<C>): Reply {
  return folderList(ctx, '')
}

function getFolder(ctx: Ctx<C>): Reply {
  const row = folderById(ctx.sql, ctx.tenant, ctx.params.folder ?? '')
  if (row === null) return notFound()
  const fields = selected(ctx.query.get('$select'))
  return { status: 200, body: pick(folderJson(ctx.sql, ctx.tenant, row), fields) }
}

function listChildren(ctx: Ctx<C>): Reply {
  const id = ctx.params.folder ?? ''
  if (folderById(ctx.sql, ctx.tenant, id) === null) return notFound()
  return folderList(ctx, id)
}

function messageFields(ctx: Ctx<C>, expanded: boolean): string[] | null {
  const fields = selected(ctx.query.get('$select'))
  return fields === null || !expanded ? fields : [...fields, 'attachments']
}

function listMessages(ctx: Ctx<C>): Reply {
  const folderId = ctx.params.folder ?? ''
  if (folderById(ctx.sql, ctx.tenant, folderId) === null) return notFound()
  const bounds = receivedBounds(ctx.query.get('$filter'))
  const newest = newestFirst(ctx.query.get('$orderby'))
  const expand = expandedAttachments(ctx.query.get('$expand'))
  const fields = messageFields(ctx, expand !== null)
  let rows = messagesIn(ctx.sql, ctx.tenant, folderId).filter((m) =>
    within(m.receivedDateTime, bounds),
  )
  if (!newest) rows = [...rows].reverse()
  const items = rows.map((row) => {
    const attachments = attachmentsOf(ctx.sql, ctx.tenant, row.id)
    const message = messageJson(row, attachments, asText(ctx))
    if (expand !== null) {
      const withContent = expand.fields === null || expand.fields.includes('contentBytes')
      message.attachments = attachments.map((a) =>
        pick(attachmentJson(a, withContent), expand.fields),
      )
    }
    return pick(message, fields)
  })
  return page(ctx, items)
}

function getMessage(ctx: Ctx<C>): Reply {
  const row = messageById(ctx.sql, ctx.tenant, ctx.params.message ?? '')
  if (row === null) return notFound()
  const attachments = attachmentsOf(ctx.sql, ctx.tenant, row.id)
  const fields = selected(ctx.query.get('$select'))
  return {
    status: 200,
    body: pick(messageJson(row, attachments, asText(ctx)), fields),
    headers: applied(ctx),
  }
}

function listAttachments(ctx: Ctx<C>): Reply {
  const messageId = ctx.params.message ?? ''
  if (messageById(ctx.sql, ctx.tenant, messageId) === null) return notFound()
  const fields = selected(ctx.query.get('$select'))
  const withContent = fields === null || fields.includes('contentBytes')
  return page(
    ctx,
    attachmentsOf(ctx.sql, ctx.tenant, messageId).map((a) =>
      pick(attachmentJson(a, withContent), fields),
    ),
  )
}

function getAttachment(ctx: Ctx<C>): Reply {
  const row = attachmentById(
    ctx.sql,
    ctx.tenant,
    ctx.params.message ?? '',
    ctx.params.attachment ?? '',
  )
  if (row === null) return notFound()
  const fields = selected(ctx.query.get('$select'))
  const withContent = fields === null || fields.includes('contentBytes')
  return { status: 200, body: pick(attachmentJson(row, withContent), fields) }
}

function attachmentValue(ctx: Ctx<C>): Reply {
  const row = attachmentById(
    ctx.sql,
    ctx.tenant,
    ctx.params.message ?? '',
    ctx.params.attachment ?? '',
  )
  if (row === null) return notFound()
  return {
    status: 200,
    body: attachmentContent(row),
    headers: { 'Content-Type': row.contentType },
  }
}

export function outlookRoutes(): KitRoute<C>[] {
  const shapes: [string, KitHandler<C>][] = [
    ['/mailFolders', listTop],
    ['/mailFolders/:folder', getFolder],
    ['/mailFolders/:folder/childFolders', listChildren],
    ['/mailFolders/:folder/messages', listMessages],
    ['/messages/:message', getMessage],
    ['/messages/:message/attachments', listAttachments],
    ['/messages/:message/attachments/:attachment', getAttachment],
    ['/messages/:message/attachments/:attachment/$value', attachmentValue],
  ]
  return MAILBOXES.flatMap((mailbox) =>
    shapes.map(([path, handler]) => route<C>('GET', `${mailbox}${path}`, guarded(handler))),
  )
}
