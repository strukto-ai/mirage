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

import { arr, obj } from '../../engine/json.ts'
import type { JsonValue } from '../../engine/types.ts'

// What a list filter finds, by the rules live Linear showed on 2026-12-28:
// everything a filter states must hold, one that states nothing, or null for a
// field, holds for every row, and an `eq` of null or an empty `in` finds nothing. The schema refuses a field it
// does not name, and a field no subject holds throws, so no filter goes unread.

type Held = string | number | boolean | null

/** The fields of a row a filter may ask about; a list holds the rows of a collection. */
export interface Subject {
  readonly [field: string]: Held | Subject | readonly Subject[]
}

function compares(how: string, asked: JsonValue, held: Held): boolean {
  if (held === null || asked === null) return false
  switch (how) {
    case 'eq':
      return held === asked
    case 'in':
      return arr(asked).some((one) => one === held)
    case 'eqIgnoreCase':
      return String(held).toLowerCase() === String(asked).toLowerCase()
    case 'gte':
      return Date.parse(String(held)) >= Date.parse(String(asked))
    default:
      throw new Error(`linear sim: no filter compares by ${how}`)
  }
}

/** Whether a row, or a collection by any of its rows, is one a filter finds. */
export function matches(
  filter: JsonValue | undefined,
  subject: Subject | readonly Subject[],
): boolean {
  if (Array.isArray(subject)) {
    const rows = subject as readonly Subject[]
    const { and = null, some = null, ...one } = obj(filter)
    return (
      arr(and).every((part) => matches(part, rows)) &&
      [some, one].every((asked) => rows.some((row) => matches(asked, row)))
    )
  }
  return Object.entries(obj(filter)).every(([field, asked]) => {
    if (asked === null) return true
    if (field === 'or') {
      const parts = arr(asked)
      return parts.length === 0 || parts.some((part) => matches(part, subject))
    }
    const held = (subject as Subject)[field]
    if (held === undefined) throw new Error(`linear sim: no row holds the filter field ${field}`)
    if (held !== null && typeof held === 'object') return matches(asked, held)
    if (typeof asked === 'boolean') return held === asked
    return Object.entries(obj(asked)).every(([how, value]) => compares(how, value, held))
  })
}
