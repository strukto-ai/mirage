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

import type { Activity } from '../../../utils/activity.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import { documentTerms, terms } from './metadata.ts'
import type { Candidate, Operation } from './types.ts'

interface Document {
  name: string
  key: string
  size: number
  counts: ReadonlyMap<string, number>
  identifiers: ReadonlySet<string>
}

const INDEXES = new WeakMap<Activity, Map<string, Document>>()

/** Cache term frequencies per operation so queries never scan hidden tools. */
function documentOf(fn: Operation): Document {
  const native = fn.mcpTool
  const name = native?.name ?? fn.name
  const path = JSON.stringify(fn.words)
  let index: Map<string, Document> | undefined
  if (fn.owner) {
    index = INDEXES.get(fn.owner)
    if (!index) {
      index = new Map()
      INDEXES.set(fn.owner, index)
    }
    const cached = index.get(path)
    if (cached?.name === name) return cached
  }
  const label = native ? name : name.replace(/^mcp__/, '')
  const [words, identifiers] = documentTerms(fn, label)
  const key = [fn.sourceName, ...fn.words, label].join('\n')
  const counts = new Map<string, number>()
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1)
  const doc = { name, key, size: words.length, counts, identifiers }
  index?.set(path, doc)
  return doc
}

/** Compute frequencies and scores from visible documents only. */
export function rankMatches<T>(
  candidates: readonly Candidate<T>[],
  query: string,
  limit: number,
): T[] {
  const words = [...new Set(terms(query))]
  if (!words.length || !candidates.length) return []
  const visible = new Map<Document, Candidate<T>>()
  let size = 0
  for (const candidate of candidates) {
    const doc = documentOf(candidate.operation)
    if (!visible.has(doc)) size += doc.size
    visible.set(doc, candidate)
  }
  const average = size / visible.size || 1
  const scores = new Map<Document, number>()
  for (const word of words) {
    const matches: [Document, number][] = []
    for (const doc of visible.keys()) {
      const count = doc.counts.get(word)
      if (count !== undefined) matches.push([doc, count])
    }
    const weight = Math.log((visible.size + 1) / (matches.length + 0.5))
    for (const [doc, count] of matches) {
      const length = 1.2 * (0.25 + (0.75 * doc.size) / average)
      scores.set(doc, (scores.get(doc) ?? 0) + (weight * count) / (count + length))
    }
  }
  // A long parameter schema must not bury a full name or command match.
  return [...scores]
    .map(([doc, score]) => ({
      doc,
      score,
      named: Number(words.every((word) => doc.identifiers.has(word))),
    }))
    .sort(
      (a, b) => b.named - a.named || b.score - a.score || compareCodePoints(a.doc.key, b.doc.key),
    )
    .slice(0, limit)
    .flatMap(({ doc }) => {
      const candidate = visible.get(doc)
      return candidate ? [candidate.value] : []
    })
}
