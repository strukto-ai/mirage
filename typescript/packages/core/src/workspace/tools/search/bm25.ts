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
}

/** One registration's inverted index. No operations, schemas or permissions are retained. */
class Index {
  readonly documents = new Map<string, Document>()
  readonly postings = new Map<string, [Document, number][]>()

  document(fn: Operation): Document {
    const native = fn.mcpTool
    const name = native?.name ?? fn.name
    const path = JSON.stringify(fn.words)
    const cached = this.documents.get(path)
    if (cached) {
      if (cached.name === name) return cached
      // A generated name changed after a collision with another install.
      for (const [word, posting] of this.postings) {
        const position = posting.findIndex(([doc]) => doc === cached)
        if (position >= 0) posting.splice(position, 1)
        if (!posting.length) this.postings.delete(word)
      }
    }
    const label = native ? name : name.replace(/^mcp__/, '')
    const words = documentTerms(fn, label)
    const key = [fn.sourceName, ...fn.words, label].join('\n')
    const doc = { name, key, size: words.length }
    const counts = new Map<string, number>()
    for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1)
    // Terms with the same frequency share a single posting for this document.
    const hits = new Map<number, [Document, number]>()
    for (const [word, count] of counts) {
      let hit = hits.get(count)
      if (!hit) {
        hit = [doc, count]
        hits.set(count, hit)
      }
      const posting = this.postings.get(word)
      if (posting) posting.push(hit)
      else this.postings.set(word, [hit])
    }
    if (fn.owner) this.documents.set(path, doc)
    return doc
  }
}

const INDEXES = new WeakMap<Activity, Index>()

/** Score only the visible intersection of each posting with this call. */
export function rankMatches<T>(
  candidates: readonly Candidate<T>[],
  query: string,
  limit: number,
): T[] {
  const words = new Set(terms(query))
  if (!words.size || !candidates.length) return []
  const indexes = new Set<Index>()
  const visible = new Map<Document, Candidate<T>>()
  const unbound = new Index()
  let size = 0
  for (const candidate of candidates) {
    const fn = candidate.operation
    const owner = fn.owner
    let index = owner ? INDEXES.get(owner) : unbound
    if (!index) {
      index = new Index()
      if (owner) INDEXES.set(owner, index)
    }
    indexes.add(index)
    const doc = index.document(fn)
    visible.set(doc, candidate)
    size += doc.size
  }
  const average = size / visible.size || 1
  const scores = new Map<Document, number>()
  for (const word of words) {
    const matches: [Document, number][] = []
    for (const index of indexes) {
      const posting = index.postings.get(word)
      if (posting) {
        for (const pair of posting) if (visible.has(pair[0])) matches.push(pair)
      }
    }
    const weight = Math.log((visible.size + 1) / (matches.length + 0.5))
    for (const [doc, count] of matches) {
      const length = 1.2 * (0.25 + (0.75 * doc.size) / average)
      scores.set(doc, (scores.get(doc) ?? 0) + (weight * count) / (count + length))
    }
  }
  return [...scores]
    .sort(([a, left], [b, right]) => right - left || compareCodePoints(a.key, b.key))
    .slice(0, limit)
    .flatMap(([doc]) => {
      const candidate = visible.get(doc)
      return candidate ? [candidate.value] : []
    })
}
