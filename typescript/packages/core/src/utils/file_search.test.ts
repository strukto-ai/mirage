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
import type { Leaf } from '../types.ts'
import { fileSearchQuery, type SubstringFilter } from './file_search.ts'

function query(prefilter: SubstringFilter | null) {
  return fileSearchQuery({
    prefilter,
    patterns: null,
    syntax: null,
    modes: null,
    shouldSearchFile: () => true,
    shouldEnterDirectory: () => true,
  })
}
function substring(text: string): Leaf {
  return { kind: 'substring', text }
}

it('preserves alternatives and comparisons', () => {
  const a = substring('needle')
  const b = { kind: 'folded-substring', text: 'filler' } as const
  const c = substring('zzz')
  expect(query(null).literalGroups()).toBeNull()
  expect(query(a).literalGroups()).toEqual([[a]])
  expect(
    query({ kind: 'any-of', parts: [a, { kind: 'all-of', parts: [b, c] }] }).literalGroups(),
  ).toEqual([[a], [b, c]])
})

it('drops factors before expanding large products', () => {
  const factors = ['a', 'b', 'c', 'd'].map((letter) => ({
    kind: 'any-of' as const,
    parts: [0, 1, 2].map((i) => substring(letter + String(i))),
  }))
  const other = substring('another')
  const groups = query({
    kind: 'any-of',
    parts: [{ kind: 'all-of', parts: factors }, other],
  }).literalGroups()
  expect(groups).toEqual([
    ...[0, 1, 2].flatMap((i) =>
      [0, 1, 2].map((j) => [substring('a' + String(i)), substring('b' + String(j))]),
    ),
    [other],
  ])
  expect(factors).toHaveLength(4)
})

it('keeps the last alternative at the limit', () => {
  const parts = Array.from({ length: 64 }, (_, i) => substring(String(i)))
  expect(query({ kind: 'any-of', parts }).literalGroups()).toEqual(parts.map((leaf) => [leaf]))
  expect(query({ kind: 'any-of', parts: [...parts, substring('last')] }).literalGroups()).toBeNull()
})
