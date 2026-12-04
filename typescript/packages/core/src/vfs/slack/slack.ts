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
import {
  follow as slackFollow,
  batchRead as slackBatchRead,
  readRange as slackReadRange,
  readStream as slackReadStream,
} from '../../core/slack/read.ts'
import { readdir as slackReaddir } from '../../core/slack/readdir.ts'
import { filesContaining as slackFilesContaining } from '../../core/slack/search.ts'
import { stat as slackStat } from '../../core/slack/stat.ts'
import { type ByteSource } from '../../io/types.ts'
import type { DirListing, FileStat, PathSpec } from '../../types.ts'
import { BaseVFS } from '../base.ts'
import type { Handed } from '../types.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  channels/
    <channel-name>__<channel-id>/
      <yyyy-mm-dd>/
        chat.jsonl              # messages for that date
        files/                  # attachments shared that day
          <name>__<F-id>.<ext>  # cat downloads the bytes
        threads/                # only on a day with threads
          <ts>.jsonl            # one thread, parent first
  dms/
    <user-name>__<dm-id>/
      <yyyy-mm-dd>/
        chat.jsonl
        files/
          <name>__<F-id>.<ext>
  users/
    <username>__<user-id>.json  # user profile
\`\`\`

- A channel, DM or user name is \`<display-name>__<id>\`; only \`/\` becomes
  \`∕\` (U+2215). \`ls\` the parent for exact names and quote names with
  spaces.
- \`chat.jsonl\` holds one message per line (\`.text\`, \`.user\`, \`.ts\`,
  \`.files\`). \`.user\` is a user id (\`U…\`); match it against
  \`users/<username>__<user-id>.json\`.
- \`chat.jsonl\` holds a thread's reply only if it was also sent to the
  channel; a message with \`.reply_count\` has its thread in
  \`threads/<ts>.jsonl\`, under the parent's day. A time range keeps the
  threads whose parent it holds.
- Without \`start_time\`/\`end_time\`, a channel lists the 90 days up to its
  newest message; a date glob finds earlier days.
- Unless \`walk_limit\` is -1, \`grep -rw\` and \`rg -w\` read only the days
  and threads Slack search names; \`files/\` is always read.`

/**
 * Slack's functions over its accessor, which the node and browser
 * packages build over their own transport.
 */
export class SlackVFS extends BaseVFS<SlackAccessor> {
  override readonly readsRanges: boolean = true
  override readonly wholeWordSearch: boolean = true
  override readonly searchNeedsWalkLimit: boolean = true
  override readonly handed = {
    readdir: ['entry'],
    read: ['entry', 'parent'],
    follow: ['entry', 'parent'],
    batchRead: ['entry', 'parent'],
    stat: ['entry', 'parent'],
  } as const
  // Slack search names channel and DM days; users and file blobs are read as
  // usual.
  override readonly searchable: readonly string[] = [
    'channels/*/*/chat.jsonl',
    'channels/*/*/threads/*.jsonl',
    'dms/*/*/chat.jsonl',
    'dms/*/*/threads/*.jsonl',
  ]

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[] | DirListing> {
    return slackReaddir(this.accessor, path, handed?.entry, null, handed?.limit)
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
      return slackReadStream(this.accessor, path, handed?.entry, handed?.parent, signal)
    return slackReadRange(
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
    return slackBatchRead(this.accessor, paths, limit, handed)
  }

  override follow(
    path: PathSpec,
    n: number,
    interval: number,
    handed?: Handed,
  ): Promise<AsyncIterable<Uint8Array> | null> {
    return slackFollow(this.accessor, path, n, interval, handed?.entry, handed?.parent)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return slackStat(this.accessor, path, handed?.entry, handed?.parent)
  }

  override filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[] | null> {
    if (
      !opts.wholeWord ||
      this.walkLimit < 0 ||
      !(this.accessor.transport.searchAvailable?.() ?? true)
    )
      return Promise.resolve(null)
    return slackFilesContaining(this.accessor, text, [path])
  }
}
