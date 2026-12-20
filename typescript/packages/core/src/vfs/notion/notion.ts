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

import type { NotionAccessor } from '../../accessor/notion.ts'
import {
  firstLines as notionFirstLines,
  readStream as notionStream,
} from '../../core/notion/fs/read.ts'
import { readdir as notionReaddir } from '../../core/notion/fs/readdir.ts'
import { stat as notionStat } from '../../core/notion/fs/stat.ts'
import { type ByteSource } from '../../io/types.ts'
import type { DirListing, FileStat, PathSpec } from '../../types.ts'
import { BaseVFS } from '../base.ts'
import type { Handed } from '../types.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  pages/                                     # the page tree
    <page-title>__<page-id>/
      page.json
      <child-page-title>__<child-id>/
        page.json
  databases/                                 # shared databases
    <database-title>__<database-id>/
      database.json
      <data-source-title>__<data-source-id>/
        data_source.json
        rows.jsonl
\`\`\`

- \`page.json\` holds the page's metadata, its body as Markdown and its raw
  blocks.
- \`database.json\` lists a database's data sources, \`data_source.json\`
  holds the property schema and \`rows.jsonl\` one row per line, with its
  \`path\` below the data source directory. Row directories are not
  listed; open one by that \`path\`.
- Titles are sanitized: \`ls\` the parent or take a row's \`path\` instead of
  building paths.`

export const NTN_VFS_MD = `- \`{cli}\` takes ids as positional operands: \`{cli} pages get <page-id>\`,
  \`{cli} datasources query <data-source-id>\`,
  \`{cli} datasources resolve <database-id>\`.`

/**
 * Notion's functions over its accessor, which the node and browser
 * packages build over their own transport.
 */
export class NotionVFS extends BaseVFS<NotionAccessor> {
  override cliMd: Readonly<Record<string, string>> = { ntn: NTN_VFS_MD }
  override readonly handed = {
    readdir: ['entry', 'parent'],
    read: ['parent'],
    firstLines: ['parent'],
    stat: ['entry', 'parent'],
  } as const

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[] | DirListing> {
    return notionReaddir(this.accessor, path, handed?.entry, handed?.parent)
  }

  // eslint-disable-next-line @typescript-eslint/require-await
  override async read(path: PathSpec, handed?: Handed): Promise<ByteSource> {
    return notionStream(this.accessor, path, handed?.parent)
  }

  override firstLines(path: PathSpec, n: number, handed?: Handed): Promise<Uint8Array | null> {
    return notionFirstLines(this.accessor, path, n, handed?.parent)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return notionStat(this.accessor, path, handed?.entry, handed?.parent)
  }
}
