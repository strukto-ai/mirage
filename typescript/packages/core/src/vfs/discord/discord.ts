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

import type { DiscordAccessor } from '../../accessor/discord.ts'
import {
  follow as discordFollow,
  batchRead as discordBatchRead,
  readRange as discordReadRange,
  readStream as discordReadStream,
} from '../../core/discord/fs/read.ts'
import { readdir as discordReaddir } from '../../core/discord/fs/readdir.ts'
import { stat as discordStat } from '../../core/discord/fs/stat.ts'
import { type ByteSource } from '../../io/types.ts'
import type { DirListing, FileStat, PathSpec } from '../../types.ts'
import { BaseVFS } from '../base.ts'
import type { Handed } from '../types.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  <guild-name>__<guild-id>/
    channels/
      <channel-name>__<channel-id>/
        <yyyy-mm-dd>/
          chat.jsonl                # messages for that date
          files/                    # attachments shared that day
            <name>__<att-id>.<ext>  # cat downloads it from Discord's CDN
    members/
      <username>__<user-id>.json    # member profile
\`\`\`

- A guild, channel, member or attachment name is \`<display-name>__<id>\`;
  only \`/\` becomes \`∕\` (U+2215). \`ls\` the parent for exact names and
  quote names with spaces.
- \`chat.jsonl\` holds one message per line (\`.content\`,
  \`.author.username\`, \`.attachments\`).
- Without \`start_time\`/\`end_time\`, a channel lists the 30 days up to its
  newest message; a date glob finds earlier days.
- \`grep -r\` on a channel reads every listed day, attachments included;
  they download from the CDN and binary ones produce noise.`

/**
 * Discord's functions over its accessor, which the node and browser
 * packages build over their own transport.
 */
export class DiscordVFS extends BaseVFS<DiscordAccessor> {
  override readonly readsRanges: boolean = true
  override readonly handed = {
    readdir: ['entry'],
    read: ['entry', 'parent'],
    follow: ['entry', 'parent'],
    batchRead: ['entry', 'parent'],
    stat: ['entry', 'parent'],
  } as const

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[] | DirListing> {
    return discordReaddir(this.accessor, path, handed?.entry, null, handed?.limit)
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    const entry = handed?.entry ?? null
    const parent = handed?.parent ?? null
    if (offset === 0 && size === null)
      return discordReadStream(this.accessor, path, handed?.entry, handed?.parent, signal)
    return discordReadRange(
      this.accessor,
      path,
      entry,
      parent,
      size === null ? { offset } : { offset, size },
    )
  }

  override batchRead(
    paths: PathSpec[],
    limit: number,
    handed?: readonly Handed[],
  ): Promise<Map<string, Uint8Array>> {
    return discordBatchRead(this.accessor, paths, limit, handed)
  }

  override follow(
    path: PathSpec,
    n: number,
    interval: number,
    handed?: Handed,
  ): Promise<AsyncIterable<Uint8Array> | null> {
    return discordFollow(this.accessor, path, n, interval, handed?.entry, handed?.parent)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return discordStat(this.accessor, path, handed?.entry, handed?.parent)
  }
}
