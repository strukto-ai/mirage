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

import { OutlookAccessor, OutlookConfig } from '../../accessor/outlook.ts'
import { read as outlookRead } from '../../core/outlook/fs/read.ts'
import { readdir as outlookReaddir } from '../../core/outlook/fs/readdir.ts'
import { SEARCHABLE } from '../../core/outlook/scope.ts'
import { filesContaining as outlookFilesContaining } from '../../core/outlook/search.ts'
import { stat as outlookStat } from '../../core/outlook/fs/stat.ts'
import type { DirListing, FileStat, PathSpec } from '../../types.ts'
import { VFSName } from '../../types.ts'
import { BaseVFS } from '../base.ts'
import type { RedactedSchema } from '../secrets.ts'
import type { ConfigState, Handed } from '../types.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  <folder>/                                  # Inbox, Sent Items, ...
    <child folder>/                          # nested to any depth
    <yyyy-mm-dd>/
      <subject>__<message-id>.outlook.json   # the email, body included
      <subject>__<message-id>/               # its attachments, if any
        <attachment-name>
\`\`\`

- \`<folder>\` is an Outlook mail folder by its display name; a child
  folder sits inside its parent beside the day directories, and one
  named like a date carries \`__<folder-id>\`.
- \`<yyyy-mm-dd>\` is the UTC day the message was received. A folder
  lists its most recent messages; listing a day, or globbing one such
  as \`2026-03-*\`, queries only those days.
- \`ls\` a day directory for the names rather than building \`<subject>\`.
- A \`.outlook.json\` is Microsoft Graph's own message JSON: \`.subject\`,
  \`.from.emailAddress\`, \`.toRecipients[]\`, \`.ccRecipients[]\`,
  \`.receivedDateTime\`, \`.body.content\` (plain text), \`.hasAttachments\`,
  \`.conversationId\`. Read state, flags and categories are not in it.
- The sibling directory holds attachments only (\`cat\` one for its bytes)
  and is absent when there are none.
- The mount is read-only.`

export class OutlookVFS extends BaseVFS {
  override readonly name: string = VFSName.OUTLOOK
  override readonly cachesReads: boolean = true
  // An API-backed tree that changes rarely; a day-long index spares the
  // provider a full re-walk every 10 minutes. Mirrors the Python VFS.
  override readonly indexTtl: number = 86_400
  override vfsMd: string = VFS_MD
  override readonly searchNeedsWalkLimit: boolean = true
  // The listing keeps each message's text; an attachment is read as usual.
  override readonly searchable: readonly string[] = SEARCHABLE
  override readonly handed = {
    readdir: ['entry'],
    read: ['entry'],
    stat: ['entry', 'parent'],
  } as const
  readonly config: OutlookConfig
  override readonly accessor: OutlookAccessor

  constructor(config: OutlookConfig) {
    super()
    this.config = config
    this.accessor = new OutlookAccessor(config, () => this.walkLimit >= 0)
  }

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[] | DirListing> {
    return outlookReaddir(this.accessor, path, handed?.entry)
  }

  override async read(path: PathSpec, handed?: Handed): Promise<Uint8Array> {
    return outlookRead(this.accessor, path, handed?.entry)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return outlookStat(this.accessor, path, handed?.entry, handed?.parent)
  }

  override filesContaining(
    path: PathSpec,
    text: string,
    _opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[] | null> {
    if (this.walkLimit < 0) return Promise.resolve(null)
    return outlookFilesContaining(this.accessor, text, [path])
  }

  override getState(): Promise<ConfigState<RedactedSchema<typeof OutlookConfig>>> {
    return Promise.resolve(this.configState(OutlookConfig, this.config))
  }
}
