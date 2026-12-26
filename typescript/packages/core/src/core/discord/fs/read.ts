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

import type { DiscordMessage } from '../types.ts'
import { chunks } from '../../../io/cooperative.ts'
import type { Handed } from '../../../vfs/types.ts'
import { dayChannelId, followedDay, guardDay, readDays } from '../../time_range.ts'
import type { DiscordClient } from '../client.ts'
import type { FileStat, PathSpec } from '../../../types.ts'
import { enoent } from '../../../errors/fs.ts'
import { makeRead, makeReadRange, perKind } from '../../hierarchy/fs/read.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import { refusalsDenied } from '../transport.ts'
import { downloadFile, downloadFileStream } from '../files.ts'
import {
  listMessagesForDay,
  getHistoryJsonl,
  snowflakeAt,
  streamMessagesForDay,
} from '../history.ts'
import { listMembers } from '../members.ts'
import { compactJsonBytes } from '../../render/json.ts'
import { detectScope } from '../scope.ts'

async function readChat(
  client: DiscordClient,
  match: ScopeMatch,
  path: PathSpec,
  entry: FileStat | null,
  parent: FileStat | null,
): Promise<Uint8Array> {
  await guardDay(client, match, path.virtual)
  const channelId = dayChannelId(path, entry, parent)
  return refusalsDenied(path, () => getHistoryJsonl(client, channelId, match.slots.day ?? ''))
}

async function readMember(
  client: DiscordClient,
  match: ScopeMatch,
  path: PathSpec,
  entry: FileStat | null,
): Promise<Uint8Array> {
  if (entry === null) throw enoent(path)
  const members = await listMembers(client, match.slots.guild_id ?? '')
  for (const m of members) {
    if (m.user?.id === entry.extra.user_id) return compactJsonBytes(m)
  }
  throw enoent(path)
}

async function blobUrl(
  client: DiscordClient,
  path: PathSpec,
  entry: FileStat | null,
): Promise<string> {
  await guardDay(client, detectScope(path), path.virtual)
  if (entry === null) throw enoent(path)
  const extra = entry.extra
  const direct = typeof extra.url === 'string' ? extra.url : ''
  const proxy = typeof extra.proxy_url === 'string' ? extra.proxy_url : ''
  const url = direct !== '' ? direct : proxy
  if (url === '') throw enoent(path)
  return url
}

async function readBlob(
  client: DiscordClient,
  _match: ScopeMatch,
  path: PathSpec,
  entry: FileStat | null,
): Promise<Uint8Array> {
  return downloadFile(await blobUrl(client, path, entry), 0, null, client.timeout)
}

async function readBlobRange(
  client: DiscordClient,
  _match: ScopeMatch,
  path: PathSpec,
  entry: FileStat | null,
  parent: FileStat | null,
  offset: number,
  size: number | null,
): Promise<Uint8Array> {
  return downloadFile(await blobUrl(client, path, entry), offset, size, client.timeout)
}

export const read = makeRead<DiscordClient>(detectScope, {
  messages: readChat,
  member: readMember,
  file_blob: readBlob,
})

// Only an attachment has a remote range to ask for. A channel's history and
// a member profile are rendered here into JSON, so their bytes do not exist
// until we make them and the window can only be taken afterwards.
export const readRange = makeReadRange<DiscordClient>(detectScope, read, {
  file_blob: readBlobRange,
})

/** Stream attachments; preserve the rendered order of JSON records. */
export async function* readStream(
  client: DiscordClient,
  path: PathSpec,
  entry: FileStat | null = null,
  parent: FileStat | null = null,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array, void> {
  if (detectScope(path).kind === 'file_blob') {
    const url = await blobUrl(client, path, entry)
    yield* downloadFileStream(url, signal, client.timeout)
  } else {
    yield* chunks(await read(client, path, entry, parent), signal)
  }
}

/**
 * A channel day's last `n` messages, then each one posted to it, asked for every
 * `interval` seconds while the day lasts (`followedDay`). Mirrors Python's
 * `_follow_chat`.
 */
async function followChat(
  client: DiscordClient,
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
  return followedDay<DiscordMessage>(
    await refusalsDenied(path, () => listMessagesForDay(client, channelId, day)),
    n,
    end,
    interval,
    (last) =>
      refusalsDenied(path, () =>
        listMessagesForDay(client, channelId, day, 100, last === null ? undefined : last.id),
      ),
  )
}

export const follow = perKind(detectScope, { messages: followChat })

/** A run of a channel's days, fetched as one. Mirrors Python's `_run_pages`. */
function runPages(
  client: DiscordClient,
  channelId: string,
  first: string,
  last: string,
): AsyncIterable<DiscordMessage[]> {
  return streamMessagesForDay(client, channelId, first, 100, undefined, last)
}

/** A message's place among its day's lines. Mirrors Python's `_sort_key`. */
function sortKey(message: DiscordMessage): bigint {
  return BigInt(message.id)
}

/** Whether a message was posted in a day's bounds. Mirrors Python's `_posted_within`. */
function postedWithin(message: DiscordMessage, start: number, end: number): boolean {
  return BigInt(message.id) >= snowflakeAt(start) && BigInt(message.id) < snowflakeAt(end)
}

/**
 * Several chat.jsonl files, one history walk per run of a channel's
 * consecutive days (`readDays`). Mirrors Python's `batch_read`.
 */
export function batchRead(
  client: DiscordClient,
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
