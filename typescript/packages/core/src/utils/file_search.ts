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

import type { Leaf, Requirement } from '../types.ts'

const MAX_LEAVES = 64

/** Count groups and leaf occurrences before expanding products. */
function size(node: Requirement): [number, number] {
  if ('text' in node) return [1, 1]
  let groups = node.kind === 'all-of' ? 1 : 0
  let leaves = 0
  for (const part of node.parts) {
    const [n, count] = size(part)
    if (node.kind === 'all-of') {
      leaves = leaves * n + groups * count
      groups *= n
    } else {
      groups += n
      leaves += count
    }
    if (leaves > MAX_LEAVES) break
  }
  return [groups, leaves]
}

/** Drop the last factor of the first conjunction. Keep every alternative. */
function weaken(node: Requirement): Requirement {
  if (node.kind === 'all-of') {
    const parts = node.parts.slice(0, -1)
    return parts.length === 1 && parts[0] !== undefined ? parts[0] : { kind: 'all-of', parts }
  }
  if (node.kind === 'any-of') {
    for (const [i, part] of node.parts.entries()) {
      const weaker = weaken(part)
      if (weaker !== part) {
        const parts = node.parts.slice()
        parts[i] = weaker
        return { kind: 'any-of', parts }
      }
    }
  }
  return node
}

function groups(node: Requirement): Leaf[][] {
  if (node.kind === 'any-of') return node.parts.flatMap(groups)
  if (node.kind === 'all-of') {
    let result: Leaf[][] = [[]]
    for (const part of node.parts) {
      const choices = groups(part)
      result = result.flatMap((prefix) => choices.map((choice) => [...prefix, ...choice]))
    }
    return result
  }
  return [[node]]
}

/**
 * Keep a file if it contains every leaf in at least one group.
 * Null permits every file. Large products may omit factors to keep
 * the result within 64 leaf occurrences.
 */
export function literalGroups(requires: Requirement | null): readonly (readonly Leaf[])[] | null {
  if (requires == null) return null
  let node = requires
  while (size(node)[1] > MAX_LEAVES) {
    const weaker = weaken(node)
    if (weaker === node) return null
    node = weaker
  }
  return groups(node)
}
