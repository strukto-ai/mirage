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

import { valueText } from '../render/json.ts'
import { FORM_MEDIA } from './constants.ts'
import type { JsonValue } from '../../types.ts'

/** Whether a body of this media type is sent as a form; `media` may carry parameters. */
export function isForm(media: string | null): boolean {
  return media !== null && (media.split(';')[0] ?? '').trim().toLowerCase() === FORM_MEDIA
}

/**
 * A form body's pairs, nested objects and lists in brackets (`metadata[plan]`,
 * `items[0][price]`); a null is left out.
 */
export function formPairs(
  value: Readonly<Record<string, JsonValue>>,
  prefix = '',
): [string, string][] {
  const pairs: [string, string][] = []
  for (const [name, item] of Object.entries(value)) {
    pairs.push(...entriesOf(prefix === '' ? name : `${prefix}[${name}]`, item))
  }
  return pairs
}

function entriesOf(key: string, value: JsonValue): [string, string][] {
  if (value === null) return []
  if (Array.isArray(value))
    return value.flatMap((item, index) => entriesOf(`${key}[${String(index)}]`, item))
  if (typeof value === 'object') return formPairs(value, key)
  return [[key, valueText(value)]]
}
