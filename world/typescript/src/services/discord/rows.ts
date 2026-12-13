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

// A row of each table, as the engine's `select` reads it (schema.sql).

export interface DiscordGuild {
  tenant: string
  id: string
  seq: number
  idNum: bigint
  name: string
  members: string | null
  messages: string | null
}

export interface DiscordChannel {
  tenant: string
  id: string
  guildId: string
  seq: number
  name: string
  type: number
  topic: string | null
  position: number
  lastMessageId: string | null
  parentId: string | null
  botHidden: boolean
}

export interface DiscordMember {
  pk: number
  tenant: string
  guildId: string
  seq: number
  userId: string
  userIdNum: bigint
  username: string
  nick: string | null
  payloadJson: string
}

export interface DiscordMessage {
  tenant: string
  id: string
  seq: number
  idNum: bigint
  channelId: string
  guildId: string
  content: string
  timestamp: string
  editedTimestamp: string | null
  authorJson: string
  attachmentsJson: string
  pollJson: string | null
  pinnedAt: string | null
}
