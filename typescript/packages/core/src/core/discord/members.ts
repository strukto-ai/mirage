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

import type { DiscordClient } from './client.ts'
import { heldPages } from '../hierarchy/fs/readdir.ts'
import { afterIdPages } from './paginate.ts'

export interface DiscordMember {
  user?: { id: string; username?: string }
  [key: string]: unknown
}

function listMembersStream(
  client: DiscordClient,
  guildId: string,
  pageSize = 1000,
): AsyncIterableIterator<DiscordMember[]> {
  return afterIdPages<DiscordMember & Record<string, unknown>>(client, {
    endpoint: `/guilds/${guildId}/members`,
    lastIdFn: (m) => {
      const member = m as DiscordMember
      return member.user?.id ?? ''
    },
    pageSize,
  })
}

export async function listMembers(
  client: DiscordClient,
  guildId: string,
  pageSize = 1000,
  stopAt?: number,
): Promise<DiscordMember[]> {
  return heldPages(listMembersStream(client, guildId, pageSize), stopAt)
}

export async function searchMembers(
  client: DiscordClient,
  guildId: string,
  query: string,
  limit = 100,
): Promise<DiscordMember[]> {
  const out = await client.transport.call('GET', `/guilds/${guildId}/members/search`, {
    query,
    limit,
  })
  return Array.isArray(out) ? (out as DiscordMember[]) : []
}
