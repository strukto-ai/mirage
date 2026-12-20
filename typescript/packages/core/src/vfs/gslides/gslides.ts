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

import { GSlidesAccessor } from '../../accessor/gslides.ts'
import { MIME } from '../../core/gslides/constants.ts'
import { read } from '../../core/gslides/fs/read.ts'
import { readdir } from '../../core/gslides/fs/readdir.ts'
import { rename } from '../../core/gslides/fs/rename.ts'
import { stat } from '../../core/gslides/fs/stat.ts'
import { unlink } from '../../core/gslides/fs/unlink.ts'
import type { PathSpec } from '../../types.ts'
import { VFSName } from '../../types.ts'
import { SLIDES_WORDS } from '../../utils/generated/google_vocabulary.ts'
import { sliceWindow } from '../../utils/ranges.ts'
import { type GoogleApp, GoogleAppVFS } from '../google_app.ts'
import type { Handed } from '../types.ts'
import type { GSlidesConfig } from './config.ts'
import { makeFilename } from './slide_entry.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  owned/     # presentations you created
    <YYYY-MM-DD>_<title>__<presentation-id>.gslide.json
  shared/    # presentations others shared with you
    <YYYY-MM-DD>_<title>__<presentation-id>.gslide.json
\`\`\`

- \`<YYYY-MM-DD>\` is the file's \`modifiedTime\`, so a date glob such as
  \`2026-05-*\` narrows the query; \`<title>\` turns spaces and characters
  outside \`[A-Za-z0-9_.-]\` into \`_\`, at most 100 characters.
- \`shared/\` holds presentations others shared; presentations owned and
  shared out stay in \`owned/\`.
- A file is the Slides API \`presentations.get\` response, one \`.slides[]\`
  entry per slide. All text:
  \`[.. | .textRun? // empty | .content] | add\`.
- On a \`write\` path, \`rm\` a file to delete it from Drive, or \`mv\` it to a
  new \`<title>\` with the same folder, date and id to rename it.`

const APP: GoogleApp<GSlidesAccessor> = {
  mime: MIME,
  vocabulary: SLIDES_WORDS,
  makeFilename,
  readdir,
  stat,
  unlink,
  rename,
}

export class GSlidesVFS extends GoogleAppVFS<GSlidesAccessor> {
  override readonly name: string = VFSName.GSLIDES
  override vfsMd: string = VFS_MD
  override readonly renderers: Readonly<Record<string, string>> = { '.gslide.json': 'readDeck' }

  constructor(config: GSlidesConfig) {
    super(config, GSlidesAccessor, APP)
  }

  /** Render the file as the JSON its `.gslide.json` name holds. */
  async readDeck(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    const data = await read(this.accessor, path)
    return offset === 0 && size === null ? data : sliceWindow(data, offset, size)
  }
}
