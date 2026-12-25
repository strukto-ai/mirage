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

import { docsBase } from '../../../../../core/google/client.ts'
import { fillPath, preview } from '../api.ts'
import { FlagView } from '../../../../spec/flag_view.ts'
import { appendText } from '../../../../../core/gdocs/write.ts'
import type { GoogleApiAccessor } from '../../../../../accessor/google_api.ts'
import { IOResult } from '../../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../../config.ts'
import type { PathSpec } from '../../../../../types.ts'
import { compactJsonBytes } from '../../../../../core/render/json.ts'

export async function write(
  accessor: GoogleApiAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  if (fl.asBool('dry_run')) {
    const [path] = fillPath(
      '/documents/{document}:batchUpdate',
      { document: fl.asStr('document', '') },
      true,
    )
    return preview('POST', docsBase(accessor.tokenManager) + path, {
      requests: [
        { insertText: { endOfSegmentLocation: { segmentId: '' }, text: fl.asStr('text', '') } },
      ],
    })
  }
  const result = await appendText(
    accessor.tokenManager,
    fl.asStr('document', ''),
    fl.asStr('text', ''),
  )
  return [compactJsonBytes(result), new IOResult()]
}
