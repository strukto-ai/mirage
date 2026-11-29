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

import type { OutlookAccessor } from '../../accessor/outlook.ts'
import { graphGet, graphGetBytes, graphList } from '../msgraph/client.ts'
import { graphApi } from '../msgraph/config.ts'
import { compactJsonBytes } from '../render/json.ts'

export type OutlookMessage = Record<string, unknown>

// The message fields a file holds, in the order it renders them: what a
// message says once it is delivered. Its read state, flag and categories
// change afterwards, so a listing's kept text could not answer a search over
// them, and they are left out.
export const FIELDS = [
  'id',
  'subject',
  'from',
  'toRecipients',
  'ccRecipients',
  'bccRecipients',
  'replyTo',
  'receivedDateTime',
  'sentDateTime',
  'importance',
  'isDraft',
  'hasAttachments',
  'conversationId',
  'internetMessageId',
  'bodyPreview',
  'body',
] as const
export const SELECT = FIELDS.join(',')
export const ATTACHMENT_FIELDS = 'id,name,contentType,size,isInline'
export const FILE_ATTACHMENT = '#microsoft.graph.fileAttachment'

// An id that stays the message's when it moves folders, so its file name
// does, and the body as plain text, which is what grep and an agent read.
export const HEADERS: Readonly<Record<string, string>> = {
  Prefer: 'IdType="ImmutableId", outlook.body-content-type="text"',
}

export const EPOCH_DAY = '1970-01-01'

/** The most items Graph answers in one page of a message collection. */
export const MAX_PAGE = 1000

/** The Graph URL of the mailbox the mount reads. */
export function mailbox(accessor: OutlookAccessor): string {
  const root = graphApi(accessor.config)
  const user = accessor.config.userId
  return user !== null ? `${root}/users/${encodeURIComponent(user)}` : `${root}/me`
}

/**
 * A message as its .outlook.json bytes: Graph's own fields, in `FIELDS`
 * order, so a listing and a read render alike.
 */
export function render(message: OutlookMessage): Uint8Array {
  const shown: Record<string, unknown> = {}
  for (const key of FIELDS) if (key in message) shown[key] = message[key]
  return compactJsonBytes(shown)
}

/** When a message was received, as Graph stamps it, null for a message with no stamp. */
export function receivedAt(message: OutlookMessage): string | null {
  const received = message.receivedDateTime
  return typeof received === 'string' ? received : null
}

/** The UTC day a message was received, `yyyy-mm-dd`. */
export function receivedDay(message: OutlookMessage): string {
  const received = message.receivedDateTime
  return typeof received === 'string' ? received.slice(0, 10) : EPOCH_DAY
}

/**
 * A `$filter` for the messages received in a half-open range of UTC days,
 * `start` inclusive and `end` exclusive.
 */
export function spanFilter(start: string, end: string): string {
  return `receivedDateTime ge ${start}T00:00:00Z` + ` and receivedDateTime lt ${end}T00:00:00Z`
}

/**
 * A folder's most recent messages, at most `limit`, each with its
 * attachments' names; within `span` when one is given.
 */
export async function listMessages(
  accessor: OutlookAccessor,
  folderId: string,
  limit: number,
  span: readonly [string, string] | null = null,
): Promise<OutlookMessage[]> {
  const params: Record<string, string | number> = {
    $select: SELECT,
    $expand: `attachments($select=${ATTACHMENT_FIELDS})`,
    $orderby: 'receivedDateTime desc',
    $top: Math.min(limit, MAX_PAGE),
  }
  if (span !== null) params.$filter = spanFilter(span[0], span[1])
  const url = `${mailbox(accessor)}/mailFolders/${encodeURIComponent(folderId)}/messages`
  const found = await graphList(accessor.config, url, params, limit, { ...HEADERS })
  return found.slice(0, limit)
}

/** One message, its fields as a listing selects them. */
export async function getMessage(
  accessor: OutlookAccessor,
  messageId: string,
): Promise<OutlookMessage> {
  const url = `${mailbox(accessor)}/messages/${encodeURIComponent(messageId)}`
  return graphGet(accessor.config, url, { $select: SELECT }, { ...HEADERS })
}

/** A message's attachments, names and ids only. */
export async function listAttachments(
  accessor: OutlookAccessor,
  messageId: string,
): Promise<Record<string, unknown>[]> {
  const url = `${mailbox(accessor)}/messages/${encodeURIComponent(messageId)}/attachments`
  return graphList(accessor.config, url, { $select: ATTACHMENT_FIELDS }, undefined, {
    ...HEADERS,
  })
}

/** An attachment's content. */
export async function attachmentBytes(
  accessor: OutlookAccessor,
  messageId: string,
  attachmentId: string,
): Promise<Uint8Array> {
  const url =
    `${mailbox(accessor)}/messages/${encodeURIComponent(messageId)}` +
    `/attachments/${encodeURIComponent(attachmentId)}/$value`
  return graphGetBytes(accessor.config, url, undefined, true, { ...HEADERS })
}
