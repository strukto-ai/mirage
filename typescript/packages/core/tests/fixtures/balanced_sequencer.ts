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

import { statSync } from 'node:fs'

import { BaseSequencer, type TestSpecification } from 'vitest/node'

export function partitionFiles<T>(
  items: readonly T[],
  count: number,
  index: number,
  weightOf: (item: T) => number,
  keyOf: (item: T) => string,
): T[] {
  const buckets = Array.from({ length: count }, () => ({ items: [] as T[], totalWeight: 0 }))
  const requestedBucket = buckets[index - 1]
  if (!requestedBucket) return []

  const ordered = items
    .map((item) => ({ item, weight: weightOf(item), key: keyOf(item) }))
    .sort((a, b) => b.weight - a.weight || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))

  for (const { item, weight } of ordered) {
    const lightest = buckets.reduce((best, bucket) =>
      bucket.totalWeight < best.totalWeight ? bucket : best,
    )
    lightest.items.push(item)
    lightest.totalWeight += weight
  }
  return requestedBucket.items
}

function filePath(file: TestSpecification): string {
  return file.moduleId.replaceAll('\\', '/')
}

function fileWeight(file: TestSpecification): number {
  const path = filePath(file)
  const size = statSync(file.moduleId, { throwIfNoEntry: false })?.size ?? 0
  return /\/pyodide\/|\/python\.test\.ts$|\/pyodide_[^/]+\.test\.ts$/.test(path)
    ? size * 10 + 25_000
    : size + 2_000
}

export class BalancedSequencer extends BaseSequencer {
  // eslint-disable-next-line @typescript-eslint/require-await -- Match Vitest's async hook while computing weights synchronously.
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const shard = this.ctx.config.shard
    if (!shard) return files
    return partitionFiles(files, shard.count, shard.index, fileWeight, filePath)
  }
}
