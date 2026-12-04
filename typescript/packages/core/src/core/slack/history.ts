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

import type { SlackAccessor } from '../../accessor/slack.ts'
import { soleCommandStarted } from '../../cache/index/scope.ts'
import { jsonlBytes } from '../render/json.ts'
import { cursorPages } from './paginate.ts'
import type { SlackMessage } from './types.ts'

export type { SlackMessage } from './types.ts'

// The most replies asked for at once, and a ts after every message.
const MAX_REPLIES = 200
const END_OF_TIME = '9999999999'

export async function* streamMessagesForDay(
  accessor: SlackAccessor,
  channelId: string,
  dateStr: string,
  options: { limit?: number; after?: string; lastDay?: string } = {},
): AsyncIterableIterator<SlackMessage[]> {
  const limit = options.limit ?? 200
  const after = options.after
  const [oldest] = accessor.timeRange.dayBounds(dateStr)
  const [, latest] = accessor.timeRange.dayBounds(options.lastDay ?? dateStr)
  if (oldest >= latest) return
  for await (const page of cursorPages<SlackMessage>(
    accessor.transport,
    'conversations.history',
    {
      channel: channelId,
      oldest: after ?? oldest.toFixed(6),
      latest: latest.toFixed(6),
      limit: String(limit),
      inclusive: 'true',
    },
    'messages',
  )) {
    yield page.filter(
      (message) =>
        Number(message.ts) >= oldest &&
        Number(message.ts) < latest &&
        (after === undefined || Number(message.ts) > Number(after)),
    )
  }
}

/** Every message of a channel-day, or only those after `after`, oldest first. */
export async function fetchMessagesForDay(
  accessor: SlackAccessor,
  channelId: string,
  dateStr: string,
  after?: string,
): Promise<SlackMessage[]> {
  const messages: SlackMessage[] = []
  for await (const page of streamMessagesForDay(
    accessor,
    channelId,
    dateStr,
    after === undefined ? {} : { after },
  )) {
    for (const item of page) messages.push(item)
  }
  messages.sort((a, b) => Number.parseFloat(a.ts) - Number.parseFloat(b.ts))
  return messages
}

export async function getHistoryJsonl(
  accessor: SlackAccessor,
  channelId: string,
  dateStr: string,
): Promise<Uint8Array> {
  const messages = await fetchMessagesForDay(accessor, channelId, dateStr)
  return jsonlBytes(messages)
}

/**
 * The bounds of a read that starts from its newest message. With `oldest`
 * alone Slack starts from the oldest instead, and a thread then loses a reply
 * at each page's end, so `latest` always goes with it.
 */
function bounds(after: string | undefined, before: string | undefined): Record<string, string> {
  const out: Record<string, string> = before ? { latest: before } : {}
  return after ? { latest: END_OF_TIME, ...out, oldest: after } : out
}

/**
 * The most recent messages of a thread, its parent among them. Slack opens
 * every page with the parent, whatever the bounds.
 */
export async function fetchThreadMessages(
  accessor: SlackAccessor,
  channelId: string,
  threadTs: string,
  limit = 20,
  after?: string,
  before?: string,
): Promise<SlackMessage[]> {
  const within = bounds(after, before)
  const found = new Map<string, SlackMessage>()
  for await (const page of cursorPages<SlackMessage>(
    accessor.transport,
    'conversations.replies',
    {
      channel: channelId,
      ts: threadTs,
      limit: String(Math.min(Math.max(limit, 1), MAX_REPLIES)),
      ...within,
    },
    'messages',
  )) {
    for (const message of page) found.set(message.ts, message)
    if (found.size > limit) break
  }
  const first = parseFloat(within.oldest ?? '0')
  const last = parseFloat(within.latest ?? END_OF_TIME)
  const messages = [...found.values()].filter(
    (m) => first < parseFloat(m.ts) && parseFloat(m.ts) < last,
  )
  messages.sort((a, b) => parseFloat(a.ts) - parseFloat(b.ts))
  return messages.slice(Math.max(messages.length - limit, 0))
}

/** A whole thread as JSONL, its parent first, clipped to the mount's time scope. */
export async function getThreadJsonl(
  accessor: SlackAccessor,
  channelId: string,
  threadTs: string,
): Promise<Uint8Array> {
  const all = Number.MAX_SAFE_INTEGER
  const [start, end] = accessor.timeRange.clip(0, Number(END_OF_TIME))
  const before = end < Number(END_OF_TIME) ? end.toFixed(6) : undefined
  const messages = await fetchThreadMessages(accessor, channelId, threadTs, all, undefined, before)
  return jsonlBytes(messages.filter((m) => start <= Number(m.ts) && Number(m.ts) < end))
}

/**
 * A thread as JSONL: the one the running command already read, else read now
 * and kept for that command. Outside any command nothing is kept, since no
 * command bounds how long the thread would be served. Mirrors Python's
 * `_kept_thread`.
 */
async function keptThread(
  accessor: SlackAccessor,
  channelId: string,
  threadTs: string,
): Promise<Uint8Array> {
  const fetch = (): Promise<Uint8Array> => getThreadJsonl(accessor, channelId, threadTs)
  const started = soleCommandStarted()
  if (started === null) return fetch()
  const key = `${String(started)}/${channelId}/${threadTs}`
  if (accessor.sizedThreadKey !== key) {
    accessor.sizedThread.clear()
    accessor.sizedThreadKey = key
  }
  return accessor.sizedThread.get(key, fetch)
}

/**
 * A thread as JSONL for the size its stat reports, kept for the read of it
 * that follows in the same command. A command stats a file, often more than
 * once, and then reads it, so only the last thread sized is kept, only for the
 * command that sized it, and for at most `LISTING_TRUST_WINDOW` seconds (none
 * under `fresh`). That command's later stats and its read take it instead of
 * reading the thread again. Mirrors Python's `sized_thread_jsonl`.
 */
export function sizedThreadJsonl(
  accessor: SlackAccessor,
  channelId: string,
  threadTs: string,
): Promise<Uint8Array> {
  return keptThread(accessor, channelId, threadTs)
}

/**
 * A thread as JSONL for its read: the one the running command's stat just
 * read (`sizedThreadJsonl`), else read now. Either way the thread is no
 * longer kept. Mirrors Python's `read_thread_jsonl`.
 */
export async function readThreadJsonl(
  accessor: SlackAccessor,
  channelId: string,
  threadTs: string,
): Promise<Uint8Array> {
  const body = await keptThread(accessor, channelId, threadTs)
  accessor.sizedThread.clear()
  return body
}

export async function fetchRecentMessages(
  accessor: SlackAccessor,
  channelId: string,
  limit = 20,
  after?: string,
  before?: string,
): Promise<Record<string, unknown>[]> {
  const data = await accessor.transport.call('conversations.history', {
    channel: channelId,
    limit: String(limit),
    ...bounds(after, before),
  })
  const messages = Array.isArray(data.messages) ? (data.messages as Record<string, unknown>[]) : []
  messages.sort(
    (a, b) =>
      parseFloat(typeof a.ts === 'string' ? a.ts : '0') -
      parseFloat(typeof b.ts === 'string' ? b.ts : '0'),
  )
  return messages
}
