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

import { sheetsBase } from '../../../../../core/google/client.ts'
import { fillPath, preview } from '../api.ts'
import { FlagView } from '../../../../spec/flag_view.ts'
import type { GoogleApiClient } from '../../../../../core/google/api_client.ts'
import { outputFormat, render } from '../format.ts'
import type { CommandFnResult, Context } from '../../../../config.ts'
import type { PathSpec } from '../../../../../types.ts'

export async function read(
  client: GoogleApiClient,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const [, io] = outputFormat(fl.asStr('format', 'json'))
  if (fl.asBool('dry_run')) {
    const [path] = fillPath(
      '/spreadsheets/{spreadsheet}/values/{range}',
      { spreadsheet: fl.asStr('spreadsheet', ''), range: fl.asStr('range', '') },
      true,
    )
    const [data] = preview('GET', sheetsBase(client.tokenManager) + path)
    return [data, io]
  }
  const result = await client.sheets.readValues(fl.asStr('spreadsheet', ''), fl.asStr('range', ''))
  return [render(JSON.parse(new TextDecoder().decode(result))), io]
}
