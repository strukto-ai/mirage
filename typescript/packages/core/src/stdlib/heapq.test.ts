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

import { expect, it } from 'vitest'
import { merge } from './heapq.ts'

it('merges lists that are each in order, an earlier list first among equals', () => {
  const lists = [
    [
      { at: 9, of: 'a' },
      { at: 4, of: 'a' },
    ],
    [],
    [
      { at: 9, of: 'b' },
      { at: 5, of: 'b' },
      { at: 1, of: 'b' },
    ],
  ]
  const merged = merge(lists, (a, b) => b.at - a.at)
  expect(merged.map((one) => `${one.of}${String(one.at)}`)).toEqual(['a9', 'b9', 'b5', 'a4', 'b1'])
})
