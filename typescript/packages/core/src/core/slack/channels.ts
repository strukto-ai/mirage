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
import { heldPages } from '../hierarchy/fs/readdir.ts'
import type { SlackResponse } from './client.ts'
import { cursorPages } from './paginate.ts'
import type { SlackChannel } from './types.ts'

export type { SlackChannel } from './types.ts'

export interface ListChannelsOptions {
  types?: string
  limit?: number
  stopAt?: number | undefined
}

function channelBaseParams(types: string, limit: number): Record<string, string> {
  return { types, limit: String(limit), exclude_archived: 'true' }
}

export function listChannelsStream(
  accessor: SlackAccessor,
  options: ListChannelsOptions = {},
): AsyncIterableIterator<SlackChannel[]> {
  const types = options.types ?? 'public_channel,private_channel'
  const limit = options.limit ?? 200
  return cursorPages<SlackChannel>(
    accessor.transport,
    'conversations.list',
    channelBaseParams(types, limit),
    'channels',
  )
}

export async function listChannels(
  accessor: SlackAccessor,
  options: ListChannelsOptions = {},
): Promise<SlackChannel[]> {
  return heldPages(listChannelsStream(accessor, options), options.stopAt)
}

export function listDms(
  accessor: SlackAccessor,
  options: { limit?: number } = {},
): Promise<SlackChannel[]> {
  return listChannels(accessor, { types: 'im,mpim', limit: options.limit ?? 200 })
}

/**
 * The conversation a read names: a channel or DM by its own id, or a person by
 * theirs, whose DM is looked up.
 */
export async function conversationId(accessor: SlackAccessor, target: string): Promise<string> {
  if (!target.startsWith('U') && !target.startsWith('W')) return target
  for await (const page of listChannelsStream(accessor, { types: 'im', limit: 1000 })) {
    const dm = page.find((channel) => channel.user === target)
    if (dm !== undefined) return dm.id
  }
  throw new Error(`no direct message with ${target}`)
}

/** Open a DM, or a group DM, with the people named, comma-separated. */
export function openConversation(accessor: SlackAccessor, users: string): Promise<SlackResponse> {
  return accessor.transport.call('conversations.open', undefined, { users })
}
