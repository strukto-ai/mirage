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

import type { FlagView } from '../../../../spec/flag_view.ts'
import type { IOResult } from '../../../../../io/types.ts'
import type { JsonValue } from '../../../../../types.ts'
import { jsonFlagError } from '../api.ts'

// Read the 2D values payload: --json-values wins over --values.
export function valuesFromFlags(fl: FlagView, io: IOResult): JsonValue {
  const jsonValues = fl.asStr('json_values')
  if (jsonValues === undefined) {
    const csv = fl.asStr('values')
    return csv === undefined ? [] : [csv.split(',')]
  }
  if (!jsonFlagError(jsonValues)) {
    const rows = JSON.parse(jsonValues) as JsonValue
    if (Array.isArray(rows)) {
      if (rows.every((row) => Array.isArray(row) && row.every((cell) => typeof cell === 'string')))
        return rows
      if (rows.every((cell) => typeof cell === 'string')) return [rows]
    }
  }
  io.addStderr(
    new TextEncoder().encode(
      'Warning: --json-values is not valid JSON; expected an array or array-of-arrays\n',
    ),
  )
  return []
}
