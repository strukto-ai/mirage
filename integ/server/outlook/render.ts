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

import type { JsonValue } from '../kit/typescript/index.ts'
import { FILE_ATTACHMENT, PREVIEW_CHARS } from './config.ts'
import type { Json } from './odata.ts'
import {
  foldersUnder,
  messagesIn,
  type AttachmentRow,
  type Db,
  type FolderRow,
  type MessageRow,
} from './store.ts'

// The id Graph gives the folder above the top-level ones, the mailbox's
// "Top of Information Store", which a top-level folder names as its parent.
export const TOP_OF_STORE = 'AAMkTopOfInformationStore'

function textOf(value: JsonValue | undefined): string {
  return typeof value === 'string' ? value : ''
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

// A seeded body is plain text. Graph answers HTML unless the caller's
// `Prefer` asks for text, and its HTML for a plain-text message is a
// document around the lines.
function bodyAs(text: string, asText: boolean): Json {
  if (asText) return { contentType: 'text', content: text }
  const lines = escapeHtml(text).split('\n').join('<br>\r\n')
  return {
    contentType: 'html',
    content: `<html><head>\r\n<meta http-equiv="Content-Type" content="text/html; charset=utf-8"></head><body>${lines}</body></html>`,
  }
}

function preview(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_CHARS)
}

function inline(row: AttachmentRow): boolean {
  return row.isInline === true || row.isInline === 1
}

export function folderJson(db: Db, tenant: string, row: FolderRow): Json {
  const messages = messagesIn(db, tenant, row.id)
  const unread = messages.filter((m) => (JSON.parse(m.payload) as Json).isRead !== true).length
  return {
    id: row.id,
    displayName: row.displayName,
    parentFolderId: row.parentId === '' ? TOP_OF_STORE : row.parentId,
    childFolderCount: foldersUnder(db, tenant, row.id).length,
    unreadItemCount: unread,
    totalItemCount: messages.length,
    isHidden: false,
  }
}

// A message as Graph answers it, in Graph's property order: the seeded fields,
// and what Graph derives from them (the preview, whether it has attachments,
// the folder it is in).
export function messageJson(row: MessageRow, attachments: AttachmentRow[], asText: boolean): Json {
  const seeded = JSON.parse(row.payload) as Json
  const body = seeded.body as Json | undefined
  const text = textOf(body?.content)
  const from = seeded.from ?? null
  return {
    '@odata.etag': `W/"CQAAABYAAAA${String(row.seq)}"`,
    id: row.id,
    createdDateTime: row.receivedDateTime,
    lastModifiedDateTime: row.receivedDateTime,
    categories: seeded.categories ?? [],
    receivedDateTime: row.receivedDateTime,
    sentDateTime: seeded.sentDateTime ?? row.receivedDateTime,
    hasAttachments: attachments.some((a) => !inline(a)),
    internetMessageId: seeded.internetMessageId ?? `<${row.id}@outlook.fake>`,
    subject: seeded.subject ?? '',
    bodyPreview: preview(text),
    importance: seeded.importance ?? 'normal',
    parentFolderId: row.folderId,
    conversationId: seeded.conversationId ?? `conv-${row.id}`,
    isRead: seeded.isRead ?? false,
    isDraft: seeded.isDraft ?? false,
    body: bodyAs(text, asText),
    sender: seeded.sender ?? from,
    from,
    toRecipients: seeded.toRecipients ?? [],
    ccRecipients: seeded.ccRecipients ?? [],
    bccRecipients: seeded.bccRecipients ?? [],
    replyTo: seeded.replyTo ?? [],
    flag: seeded.flag ?? { flagStatus: 'notFlagged' },
  }
}

export function attachmentContent(row: AttachmentRow): Buffer {
  return Buffer.from(row.contentBytes, 'base64')
}

// An attachment as Graph answers it. Graph's `size` counts the attachment
// item with its properties, not its content, so it is never the content's
// byte length; the fake adds a fixed overhead so a client that took it for
// one is caught.
export function attachmentJson(row: AttachmentRow, withContent: boolean): Json {
  const content = attachmentContent(row)
  return {
    '@odata.type': FILE_ATTACHMENT,
    id: row.id,
    lastModifiedDateTime: '2026-01-01T00:00:00Z',
    name: row.name,
    contentType: row.contentType,
    size: content.length + 180,
    isInline: inline(row),
    ...(withContent ? { contentBytes: row.contentBytes } : {}),
  }
}
