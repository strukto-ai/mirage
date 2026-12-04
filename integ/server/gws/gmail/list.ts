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

import type { JsonValue, Reply } from '../../kit/typescript/index.ts'
import type { GwsState } from '../store/state.ts'
import type { GmailMessage } from '../store/types.ts'
import type { JsonObj } from '../wire/json.ts'
import { googleError, ok } from '../wire/reply.ts'
import { asksForTrash, gmailQuery } from './query.ts'

const DEFAULT_MAX_RESULTS = 100
const MAX_RESULTS = 500

export function newestFirst(a: GmailMessage, b: GmailMessage): number {
  return a.internalDate === b.internalDate
    ? b.id.localeCompare(a.id)
    : b.internalDate - a.internalDate
}

// The messages a list names, newest first. Trash and spam are left out unless
// the query or a label asks for them.
export function messagesFor(st: GwsState, query: URLSearchParams): GmailMessage[] {
  const q = query.get('q') ?? ''
  const labels = query.getAll('labelIds')
  const matches = gmailQuery(st, q)
  const hidden =
    query.get('includeSpamTrash') === 'true' || asksForTrash(q)
      ? []
      : ['TRASH', 'SPAM'].filter((id) => !labels.includes(id))
  return [...st.messages.values()]
    .filter((msg) => labels.every((id) => msg.labelIds.includes(id)))
    .filter((msg) => !hidden.some((id) => msg.labelIds.includes(id)))
    .filter(matches)
    .sort(newestFirst)
}

// One page of a list under `name`, on an offset token: a page size below 1 is
// the default one, and an empty page has no list.
export function listPage<T>(
  query: URLSearchParams,
  name: string,
  items: T[],
  render: (item: T) => JsonValue,
): Reply {
  const parsedMax = parseInt(query.get('maxResults') ?? '', 10)
  const maxResults =
    Number.isNaN(parsedMax) || parsedMax < 1
      ? DEFAULT_MAX_RESULTS
      : Math.min(parsedMax, MAX_RESULTS)
  const rawToken = query.get('pageToken')
  const start = rawToken === null ? 0 : parseInt(rawToken, 10)
  if (Number.isNaN(start) || start < 0) {
    return googleError(400, `Invalid page token: ${rawToken ?? ''}`, 'INVALID_ARGUMENT')
  }
  const page = items.slice(start, start + maxResults)
  const out: JsonObj = { resultSizeEstimate: items.length }
  if (page.length > 0) out[name] = page.map(render)
  if (start + maxResults < items.length) out.nextPageToken = String(start + maxResults)
  return ok(out)
}

export function listGmailMessages(st: GwsState, query: URLSearchParams): Reply {
  return listPage(query, 'messages', messagesFor(st, query), (msg) => ({
    id: msg.id,
    threadId: msg.threadId,
  }))
}

// drafts.list: each draft with its message's ids, newest message first, `q`
// matched against the message as messages.list matches it.
export function listGmailDrafts(st: GwsState, query: URLSearchParams): Reply {
  const held = new Map<string, string>()
  for (const draft of st.drafts.values()) held.set(draft.messageId, draft.id)
  const items = messagesFor(st, query).filter((msg) => held.has(msg.id))
  return listPage(query, 'drafts', items, (msg) => ({
    id: held.get(msg.id) ?? '',
    message: { id: msg.id, threadId: msg.threadId },
  }))
}
