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

import { GSheetsAccessor } from '../../accessor/gsheets.ts'
import { MIME } from '../../core/gsheets/constants.ts'
import { read } from '../../core/gsheets/fs/read.ts'
import { readdir } from '../../core/gsheets/fs/readdir.ts'
import { rename } from '../../core/gsheets/fs/rename.ts'
import { stat } from '../../core/gsheets/fs/stat.ts'
import { unlink } from '../../core/gsheets/fs/unlink.ts'
import type { PathSpec } from '../../types.ts'
import { VFSName } from '../../types.ts'
import { SHEETS_WORDS } from '../../utils/generated/google_vocabulary.ts'
import { sliceWindow } from '../../utils/ranges.ts'
import { type GoogleApp, GoogleAppVFS } from '../google_app.ts'
import type { Handed } from '../types.ts'
import type { GSheetsConfig } from './config.ts'
import { makeFilename } from './sheet_entry.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  owned/     # sheets you created
    <YYYY-MM-DD>_<title>__<spreadsheet-id>.gsheet.json
  shared/    # sheets others shared with you
    <YYYY-MM-DD>_<title>__<spreadsheet-id>.gsheet.json
\`\`\`

- \`<YYYY-MM-DD>\` is the file's \`modifiedTime\`, so a date glob such as
  \`2026-05-*\` narrows the query; \`<title>\` turns spaces and characters
  outside \`[A-Za-z0-9_.-]\` into \`_\`, at most 100 characters.
- \`shared/\` holds sheets others shared; sheets owned and shared out stay
  in \`owned/\`.
- A file is the Sheets API \`spreadsheets.get\` response with cell data.
  Tab names: \`.sheets[].properties.title\`; first tab's cells:
  \`.sheets[0].data[0].rowData[]?.values[]?.formattedValue\`.
- On a \`write\` path, \`rm\` a file to delete it from Drive, or \`mv\` it to a
  new \`<title>\` with the same folder, date and id to rename it.`

const APP: GoogleApp<GSheetsAccessor> = {
  mime: MIME,
  vocabulary: SHEETS_WORDS,
  makeFilename,
  readdir,
  stat,
  unlink,
  rename,
}

export class GSheetsVFS extends GoogleAppVFS<GSheetsAccessor> {
  override readonly name: string = VFSName.GSHEETS
  override vfsMd: string = VFS_MD
  override readonly renderers: Readonly<Record<string, string>> = { '.gsheet.json': 'readSheet' }

  constructor(config: GSheetsConfig) {
    super(config, GSheetsAccessor, APP)
  }

  /** Render the file as the JSON its `.gsheet.json` name holds. */
  async readSheet(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    const data = await read(this.accessor, path)
    return offset === 0 && size === null ? data : sliceWindow(data, offset, size)
  }
}
