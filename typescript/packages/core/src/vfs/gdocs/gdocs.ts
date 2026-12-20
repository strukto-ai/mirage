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

import { GDocsAccessor } from '../../accessor/gdocs.ts'
import { MIME } from '../../core/gdocs/constants.ts'
import { read } from '../../core/gdocs/fs/read.ts'
import { readdir } from '../../core/gdocs/fs/readdir.ts'
import { rename } from '../../core/gdocs/fs/rename.ts'
import { stat } from '../../core/gdocs/fs/stat.ts'
import { unlink } from '../../core/gdocs/fs/unlink.ts'
import type { PathSpec } from '../../types.ts'
import { VFSName } from '../../types.ts'
import { DOCS_WORDS } from '../../utils/generated/google_vocabulary.ts'
import { sliceWindow } from '../../utils/ranges.ts'
import { type GoogleApp, GoogleAppVFS } from '../google_app.ts'
import type { Handed } from '../types.ts'
import type { GDocsConfig } from './config.ts'
import { makeFilename } from './doc_entry.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  owned/     # docs you created
    <YYYY-MM-DD>_<title>__<doc-id>.gdoc.json
  shared/    # docs others shared with you
    <YYYY-MM-DD>_<title>__<doc-id>.gdoc.json
\`\`\`

- \`<YYYY-MM-DD>\` is the file's \`modifiedTime\`, so a date glob such as
  \`2026-05-*\` narrows the query; \`<title>\` turns spaces and characters
  outside \`[A-Za-z0-9_.-]\` into \`_\`, at most 100 characters.
- \`shared/\` holds docs others shared; docs owned and shared out stay
  in \`owned/\`.
- A file is the Docs API \`documents.get\` response with every tab under
  \`.tabs[].documentTab\`, nested through \`.childTabs\`; there is no
  top-level \`.body\`. All text: \`[.. | .textRun? // empty | .content] | add\`.
- On a \`write\` path, \`rm\` a file to delete it from Drive, or \`mv\` it to a
  new \`<title>\` with the same folder, date and id to rename it.`

const APP: GoogleApp<GDocsAccessor> = {
  mime: MIME,
  vocabulary: DOCS_WORDS,
  makeFilename,
  readdir,
  stat,
  unlink,
  rename,
}

export class GDocsVFS extends GoogleAppVFS<GDocsAccessor> {
  override readonly name: string = VFSName.GDOCS
  override vfsMd: string = VFS_MD
  override readonly renderers: Readonly<Record<string, string>> = { '.gdoc.json': 'readDoc' }

  constructor(config: GDocsConfig) {
    super(config, GDocsAccessor, APP)
  }

  /** Render the file as the JSON its `.gdoc.json` name holds. */
  async readDoc(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    const data = await read(this.accessor, path)
    return offset === 0 && size === null ? data : sliceWindow(data, offset, size)
  }
}
