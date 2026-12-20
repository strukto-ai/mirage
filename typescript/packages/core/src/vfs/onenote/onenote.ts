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

import { OneNoteAccessor, OneNoteConfig } from '../../accessor/onenote.ts'
import { read as onenoteRead } from '../../core/onenote/fs/read.ts'
import { readdir as onenoteReaddir } from '../../core/onenote/fs/readdir.ts'
import { stat as onenoteStat } from '../../core/onenote/fs/stat.ts'
import type { DirListing, FileStat, PathSpec } from '../../types.ts'
import { VFSName } from '../../types.ts'
import { BaseVFS } from '../base.ts'
import type { RedactedSchema } from '../secrets.ts'
import type { ConfigState, Handed } from '../types.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  <notebook>/                    # a notebook, by its name
    <section>/
      <title>__<page-id>.html    # a page, as OneNote renders it
    <section group>/             # nested to any depth
      <section>/
        <title>__<page-id>.html
\`\`\`

- \`<notebook>\`, \`<section group>\` and \`<section>\` are display names.
  When two siblings share a name, the later one carries \`__<id>\`, as
  does a name shaped like a page file (\`<title>__<page-id>.html\`).
- A page file is the HTML OneNote answers for the page: its \`<title>\`,
  its creation time in \`<meta name="created">\`, then its paragraphs,
  headings, lists, tables and links. A to-do item carries
  \`data-tag="to-do"\`, and \`data-tag="to-do:completed"\` once ticked.
- A section lists its pages flat, subpages beside their parent.
- \`ls\` a section for the names rather than building \`<title>\`; \`grep -r\`
  reads every page below a directory.
- The mount is read-only.`

export class OneNoteVFS extends BaseVFS {
  override readonly name: string = VFSName.ONENOTE
  override readonly cachesReads: boolean = true
  // An API-backed tree that changes rarely; a day-long index spares the
  // provider a full re-walk every 10 minutes. Mirrors the Python VFS.
  override readonly indexTtl: number = 86_400
  override vfsMd: string = VFS_MD
  override readonly handed = {
    readdir: ['entry'],
    read: ['entry'],
    stat: ['entry', 'parent'],
  } as const
  readonly config: OneNoteConfig
  override readonly accessor: OneNoteAccessor

  constructor(config: OneNoteConfig) {
    super()
    this.config = config
    this.accessor = new OneNoteAccessor(config)
  }

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[] | DirListing> {
    return onenoteReaddir(this.accessor, path, handed?.entry)
  }

  override async read(path: PathSpec, handed?: Handed): Promise<Uint8Array> {
    return onenoteRead(this.accessor, path, handed?.entry)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return onenoteStat(this.accessor, path, handed?.entry, handed?.parent)
  }

  override getState(): Promise<ConfigState<RedactedSchema<typeof OneNoteConfig>>> {
    return Promise.resolve(this.configState(OneNoteConfig, this.config))
  }
}
