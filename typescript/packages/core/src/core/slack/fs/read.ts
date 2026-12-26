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

import type { SlackMessage } from '../types.ts'
import { chunks } from '../../../io/cooperative.ts'
import type { Handed } from '../../../vfs/types.ts'
import { dayChannelId, followedDay, guardDay, readDays } from '../../time_range.ts'
import type { SlackClient } from '../client.ts'
import type { FileStat, PathSpec } from '../../../types.ts'
import { enoent } from '../../../errors/fs.ts'
import { makeRead, makeReadRange, perKind } from '../../hierarchy/fs/read.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import {
  fetchMessagesForDay,
  getHistoryJsonl,
  getThreadJsonl,
  streamMessagesForDay,
} from '../history.ts'
import { downloadFile, refusalsDenied } from '../transport.ts'
import { getUserProfile, userJsonBytes } from '../users.ts'
import { detectScope } from '../scope.ts'

async function readChat(
  client: SlackClient,
  match: ScopeMatch,
  path: PathSpec,
  entry: FileStat | null,
  parent: FileStat | null,
): Promise<Uint8Array> {
  await guardDay(client, match, path.virtual)
  const channelId = dayChannelId(path, entry, parent)
  const day = match.slots.day ?? ''
  const body = client.bodies.find(`${channelId}/${day}`, path)
  if (body !== undefined) return body
  return refusalsDenied(path, () => getHistoryJsonl(client, channelId, day))
}

async function readThread(
  client: SlackClient,
  match: ScopeMatch,
  path: PathSpec,
  entry: FileStat | null,
): Promise<Uint8Array> {
  await guardDay(client, match, path.virtual)
  if (entry === null) throw enoent(path)
  const { channel_id: channelId, thread_ts: threadTs } = entry.extra
  return refusalsDenied(path, () => getThreadJsonl(client, String(channelId), String(threadTs)))
}

async function readUser(
  client: SlackClient,
  _match: ScopeMatch,
  path: PathSpec,
  entry: FileStat | null,
): Promise<Uint8Array> {
  if (entry === null) throw enoent(path)
  const user = await getUserProfile(client, String(entry.extra.user_id))
  return userJsonBytes(user)
}

async function blobUrl(
  client: SlackClient,
  path: PathSpec,
  entry: FileStat | null,
): Promise<string> {
  await guardDay(client, detectScope(path), path.virtual)
  if (entry === null) throw enoent(path)
  const url =
    typeof entry.extra.url_private_download === 'string' ? entry.extra.url_private_download : ''
  if (url === '') throw enoent(path)
  return url
}

async function readBlob(
  client: SlackClient,
  _match: ScopeMatch,
  path: PathSpec,
  entry: FileStat | null,
): Promise<Uint8Array> {
  return downloadFile(client.transport, await blobUrl(client, path, entry))
}

async function readBlobRange(
  client: SlackClient,
  _match: ScopeMatch,
  path: PathSpec,
  entry: FileStat | null,
  _parent: FileStat | null,
  offset: number,
  size: number | null,
): Promise<Uint8Array> {
  return downloadFile(client.transport, await blobUrl(client, path, entry), offset, size)
}

export const read = makeRead<SlackClient>(detectScope, {
  messages: readChat,
  thread: readThread,
  user: readUser,
  file_blob: readBlob,
})

// Only an uploaded file has a remote range to ask for. A channel's history
// and a user profile are rendered here into JSON, so their bytes do not
// exist until we make them and the window can only be taken afterwards.
export const readRange = makeReadRange<SlackClient>(detectScope, read, {
  file_blob: readBlobRange,
})

/** Stream attachments; preserve the rendered order of JSON records. */
export async function* readStream(
  client: SlackClient,
  path: PathSpec,
  entry: FileStat | null = null,
  parent: FileStat | null = null,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array, void> {
  if (detectScope(path).kind === 'file_blob') {
    const url = await blobUrl(client, path, entry)
    const source =
      client.transport.downloadFileStream === undefined
        ? await downloadFile(client.transport, url)
        : client.transport.downloadFileStream(url, signal)
    yield* chunks(source, signal)
  } else {
    yield* chunks(await read(client, path, entry, parent), signal)
  }
}

/**
 * A channel or DM day's last `n` messages, then each one posted to it, asked for every
 * `interval` seconds while the day lasts (`followedDay`). Mirrors Python's
 * `_follow_chat`.
 */
async function followChat(
  client: SlackClient,
  match: ScopeMatch,
  path: PathSpec,
  n: number,
  interval: number,
  entry: FileStat | null = null,
  parent: FileStat | null = null,
): Promise<AsyncIterable<Uint8Array>> {
  await guardDay(client, match, path.virtual)
  const channelId = dayChannelId(path, entry, parent)
  const day = match.slots.day ?? ''
  const [, end] = client.timeRange.dayBounds(day)
  return followedDay<SlackMessage>(
    await refusalsDenied(path, () => fetchMessagesForDay(client, channelId, day)),
    n,
    end,
    interval,
    (last) =>
      refusalsDenied(path, () =>
        fetchMessagesForDay(client, channelId, day, last === null ? undefined : last.ts),
      ),
  )
}

export const follow = perKind(detectScope, { messages: followChat })

/** A run of a channel's days, fetched as one. Mirrors Python's `_run_pages`. */
function runPages(
  client: SlackClient,
  channelId: string,
  first: string,
  last: string,
): AsyncIterable<SlackMessage[]> {
  return streamMessagesForDay(client, channelId, first, { lastDay: last })
}

/** A message's place among its day's lines. Mirrors Python's `_sort_key`. */
function sortKey(message: SlackMessage): number {
  return Number.parseFloat(message.ts)
}

/** Whether a message was posted in a day's bounds. Mirrors Python's `_posted_within`. */
function postedWithin(message: SlackMessage, start: number, end: number): boolean {
  return Number(message.ts) >= start && Number(message.ts) < end
}

/**
 * Several chat.jsonl files, one history walk per run of a channel's
 * consecutive days (`readDays`). Mirrors Python's `batch_read`.
 */
export function batchRead(
  client: SlackClient,
  paths: readonly PathSpec[],
  limit: number,
  handed: readonly Handed[] = [],
): Promise<Map<string, Uint8Array>> {
  return readDays(
    client.timeRange,
    paths,
    handed,
    detectScope,
    (channelId, first, last) => runPages(client, channelId, first, last),
    sortKey,
    postedWithin,
    limit,
  )
}
