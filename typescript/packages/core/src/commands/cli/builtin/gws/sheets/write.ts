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

import { FlagView } from '../../../../spec/flag_view.ts'
import type { GoogleApiAccessor } from '../../../../../accessor/google_api.ts'
import { updateValues } from '../../../../../core/gsheets/write.ts'
import { IOResult } from '../../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../../config.ts'
import type { JsonValue, PathSpec } from '../../../../../types.ts'
import { compactJsonBytes } from '../../../../../core/render/json.ts'

// Read the 2D values payload: --json-values wins over --values.
export function valuesFromFlags(fl: FlagView): JsonValue {
  const jsonValues = fl.asStr('json_values')
  if (jsonValues !== undefined && jsonValues !== '') {
    try {
      return JSON.parse(jsonValues) as JsonValue
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new Error(`Invalid JSON: ${msg}`)
    }
  }
  const valuesCsv = fl.asStr('values')
  if (valuesCsv !== undefined && valuesCsv !== '') {
    return [valuesCsv.split(',')]
  }
  throw new Error('--values or --json-values is required')
}

export async function write(
  accessor: GoogleApiAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const result = await updateValues(
    accessor.tokenManager,
    fl.asStr('spreadsheet', ''),
    fl.asStr('range', ''),
    valuesFromFlags(fl),
  )
  return [compactJsonBytes(result), new IOResult()]
}
