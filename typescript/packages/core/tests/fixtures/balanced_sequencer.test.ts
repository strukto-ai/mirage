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

import { describe, expect, it } from 'vitest'

import { partitionFiles } from './balanced_sequencer.ts'

const files = [
  { path: 'delta.test.ts', weight: 7 },
  { path: 'alpha.test.ts', weight: 7 },
  { path: 'echo.test.ts', weight: 3 },
  { path: 'beta.test.ts', weight: 15 },
  { path: 'charlie.test.ts', weight: 10 },
] as const

function shards(items: readonly (typeof files)[number][], count: number) {
  return Array.from({ length: count }, (_, i) =>
    partitionFiles(
      items,
      count,
      i + 1,
      (file) => file.weight,
      (file) => file.path,
    ),
  )
}

describe('partitionFiles', () => {
  it.each([1, 2, 4, 5])('assigns each file to exactly one of %i shards', (count) => {
    expect(
      shards(files, count)
        .flat()
        .sort((a, b) => a.path.localeCompare(b.path)),
    ).toEqual([...files].sort((a, b) => a.path.localeCompare(b.path)))
  })

  it('gives the same ordered shards when the input order changes', () => {
    expect(shards([...files].reverse(), 4)).toEqual(shards(files, 4))
  })

  it('spreads the heaviest files across shards and breaks ties by path and shard index', () => {
    expect(shards(files, 4).map((shard) => shard.map((file) => file.path))).toEqual([
      ['beta.test.ts'],
      ['charlie.test.ts'],
      ['alpha.test.ts', 'echo.test.ts'],
      ['delta.test.ts'],
    ])
  })
})
