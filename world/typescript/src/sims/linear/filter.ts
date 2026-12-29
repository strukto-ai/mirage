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

import moment from 'moment'
import { arr, obj } from '../../engine/json.ts'
import type { JsonValue } from '../../engine/types.ts'

type Held = string | number | boolean | null

/** The fields of a row a filter may ask about; a list holds the rows of a collection. */
export interface Subject {
  readonly [field: string]: Held | Subject | readonly Subject[]
}

export function isUuid(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
}

// DateTimeOrDuration accepts absolute dates and intervals relative to the
// simulated clock. Resolve the interval once per query, before scanning rows.
const DURATION =
  /^-?P(?=\d|T\d)(?:\d+Y)?(?:\d+M)?(?:\d+W)?(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+(?:\.\d+)?S)?)?$/

export function dateBound(value: string, now: string): string | null {
  const date = DURATION.test(value)
    ? moment.utc(now).add(moment.duration(value))
    : moment.utc(value, moment.ISO_8601, true)
  return date.isValid() ? date.toISOString() : null
}

function compares(field: string, how: string, asked: JsonValue, held: Held): boolean {
  if (held === null) return false
  const equal = (one: JsonValue): boolean =>
    one === held ||
    (field === 'id' &&
      typeof held === 'string' &&
      typeof one === 'string' &&
      isUuid(held) &&
      held.toLowerCase() === one.toLowerCase())
  switch (how) {
    case 'eq':
      return equal(asked)
    case 'in':
      return asked === null || arr(asked).some(equal)
    case 'eqIgnoreCase':
      return asked === null || String(held).toLowerCase() === String(asked).toLowerCase()
    case 'gte':
      return asked !== null && Date.parse(String(held)) >= Date.parse(String(asked))
    default:
      throw new Error(`linear sim: no filter compares by ${how}`)
  }
}

// Linear drops empty alternatives before combining the remaining terms.
function hasTerms(filter: JsonValue): boolean {
  return Object.entries(obj(filter)).some(
    ([key, value]) => value !== null && (key !== 'or' || arr(value).length > 0),
  )
}

/** Whether a row, or a collection by any of its rows, is one a filter finds. */
export function matches(
  filter: JsonValue | undefined,
  subject: Subject | readonly Subject[],
): boolean {
  const fields = obj(filter)
  if (Array.isArray(subject)) {
    const rows = subject as readonly Subject[]
    const { and, some } = fields
    // Direct fields are shorthand for some only when neither operator is supplied.
    if (and != null || some != null) {
      return (
        arr(and).every((part) => matches(part, rows)) &&
        (some == null || rows.some((row) => matches(some, row)))
      )
    }
    return rows.some((row) => matches(fields, row))
  }
  const row = subject as Subject
  if (fields.null === true) return row.null === true
  return Object.entries(fields).every(([field, asked]) => {
    if (asked === null) return true
    if (field === 'or') {
      const parts = arr(asked).filter(hasTerms)
      return parts.length === 0 || parts.some((part) => matches(part, row))
    }
    const held = row[field]
    if (held === undefined) throw new Error(`linear sim: no row holds the filter field ${field}`)
    if (held !== null && typeof held === 'object') return matches(asked, held)
    if (typeof asked === 'boolean') return held === asked
    return Object.entries(obj(asked)).every(([how, value]) => compares(field, how, value, held))
  })
}
