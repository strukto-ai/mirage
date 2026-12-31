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

/** Lists that are each in order as one list in order; of equal items, the earlier list's goes first. */
export function merge<T>(lists: readonly (readonly T[])[], order: (a: T, b: T) => number): T[] {
  const out: T[] = []
  const at = lists.map(() => 0)
  for (;;) {
    let next: T | undefined
    let from = -1
    for (const [i, list] of lists.entries()) {
      const place = at[i] ?? 0
      if (place >= list.length) continue
      const head = list[place] as T
      if (from === -1 || order(head, next as T) < 0) {
        next = head
        from = i
      }
    }
    if (from === -1) return out
    out.push(next as T)
    at[from] = (at[from] ?? 0) + 1
  }
}
