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

import { mimeTypeFor } from '../../../../../utils/filetype.ts'
import { rstripSlash } from '../../../../../utils/slash.ts'
import type { Attachment, Extras } from '../../../../../core/gmail/send.ts'
import type { Context } from '../../../../config.ts'
import type { FlagView } from '../../../../spec/flag_view.ts'
import { readOperand } from '../../../operand.ts'

/**
 * Read the recipients and files every sending verb shares; `to` holds more To
 * recipients, for a verb that sets its own.
 */
export async function extrasOf(fl: FlagView, ctx: Context, to = ''): Promise<Extras> {
  const attachments: Attachment[] = []
  for (const source of fl.asPaths('attach')) {
    const trimmed = rstripSlash(source.virtual)
    const filename = trimmed.slice(trimmed.lastIndexOf('/') + 1)
    const data = await readOperand(ctx.vfs, source, '--attach')
    attachments.push({ filename, mimeType: mimeTypeFor(filename), data })
  }
  return { to, cc: fl.asStr('cc', ''), bcc: fl.asStr('bcc', ''), attachments }
}
