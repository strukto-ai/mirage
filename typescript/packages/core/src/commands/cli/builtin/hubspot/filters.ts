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

import type { JsonObject } from '../../../../types.ts'

export const OPERATORS: Record<string, string> = {
  '@!=': 'NOT_IN',
  '@=': 'IN',
  '!=': 'NEQ',
  '>=': 'GTE',
  '<=': 'LTE',
  '=': 'EQ',
  '>': 'GT',
  '<': 'LT',
  '~': 'CONTAINS_TOKEN',
}

export const CONDITION = /^(\w+)\s*(@!=|@=|!=|>=|<=|=|>|<|~)\s*([\s\S]*)$/
export const PRESENCE = /^(!?)(\w+)(\??)$/

function condition(text: string): JsonObject {
  const compared = CONDITION.exec(text)
  if (compared !== null) {
    const [, name = '', sign = '', value = ''] = compared
    const found: JsonObject = { propertyName: name, operator: OPERATORS[sign] ?? '' }
    if (sign.startsWith('@')) found.values = value.split(',').map((part) => part.trim())
    else found.value = value
    return found
  }
  const present = PRESENCE.exec(text)
  if (present === null || (present[1] === '!' && present[3] === '?')) {
    throw new Error(`invalid filter condition: '${text}'`)
  }
  const operator = present[1] === '!' ? 'NOT_HAS_PROPERTY' : 'HAS_PROPERTY'
  return { propertyName: present[2] ?? '', operator }
}

/**
 * One `--filter` as HubSpot's search takes it.
 *
 * @param text conditions joined by `AND`, such as
 *   `dealstage=closedwon AND amount>=1000`.
 * @throws Error when a condition is neither a comparison nor a name.
 */
export function filterGroup(text: string): JsonObject {
  return {
    filters: text
      .trim()
      .split(/\s+AND\s+/)
      .map((part) => condition(part.trim())),
  }
}
