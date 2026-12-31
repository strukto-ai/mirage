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

import { compareCodePoints } from './str.ts'

/**
 * JSON with each object's keys in code-point order, the key order of
 * Python's `json.dumps(value, sort_keys=True)`, so an encoded checkpoint does
 * not depend on the order its maps were filled in.
 */
export function sortedJson(value: unknown, indent?: number): string {
  const ordered = new WeakMap<object, object>()
  return JSON.stringify(
    value,
    (_key, item: unknown) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return item
      const cached = ordered.get(item)
      if (cached !== undefined) return cached
      // JSON.stringify visits proxy keys in the supplied order, including integer-like keys.
      const view = new Proxy(item, {
        ownKeys: (target) => [
          ...Object.getOwnPropertyNames(target).sort(compareCodePoints),
          ...Object.getOwnPropertySymbols(target),
        ],
      })
      ordered.set(item, view)
      return view
    },
    indent,
  )
}

/**
 * `value` as JSON whose every character past ASCII is a `\uXXXX` escape, what
 * `json.dumps` writes unless told otherwise.
 */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
  )
}
