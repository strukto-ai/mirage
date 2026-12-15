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

import { FunctionError } from '../../runtime/errors.ts'
import type { JsonValue } from '../../types.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { declaration, type Operation } from './declarations.ts'

export const SEARCH_DESCRIPTION = [
  'Use `await tools.tool_search({query: "..."})` to rank tools.',
  'Inspect the TypeScript declaration before calling `tools[match.name](args)`.',
  '',
  'exec tool declaration:',
  '```ts',
  'declare const tools: { tool_search(args: {',
  '  // Maximum number of tools to return. Defaults to 8.',
  '  limit?: number;',
  '  // Search query for deferred tools.',
  '  query: string;',
  '}): Promise<{ tools: Array<{ description: string; name: string; }>; }>; };',
  '```',
].join('\n')

function entry(fn: Operation): { name: string; description: string } {
  return { name: fn.name, description: declaration(fn) }
}

/** All session-visible declarations for a Codex JavaScript program. */
export function catalog(functions: ReadonlyMap<string, Operation>): JsonValue[] {
  const entries = [...functions.values()]
    .sort((a, b) => compareCodePoints(a.name, b.name))
    .map(entry)
  entries.push({ name: 'tool_search', description: SEARCH_DESCRIPTION })
  return entries
}

function terms(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []
}

function schemaTerms(schema: Readonly<Record<string, JsonValue>>, depth = 0): string[] {
  if (depth > 16) return []
  const words = typeof schema.description === 'string' ? terms(schema.description) : []
  const props = schema.properties
  if (props && typeof props === 'object' && !Array.isArray(props)) {
    for (const [key, value] of Object.entries(props)) {
      words.push(...terms(key))
      if (value && typeof value === 'object' && !Array.isArray(value))
        words.push(...schemaTerms(value, depth + 1))
    }
  }
  const items = schema.items
  if (items && typeof items === 'object' && !Array.isArray(items))
    words.push(...schemaTerms(items, depth + 1))
  return words
}

function documentTerms(fn: Operation): Map<string, number> {
  const name = fn.name.replace(/^mcp__/, '')
  const words = [
    ...terms(name.replaceAll('__', ' ') + ' ' + name.replaceAll('_', ' ')),
    ...terms(fn.description),
    ...schemaTerms(fn.inputSchema),
  ]
  const counts = new Map<string, number>()
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1)
  return counts
}

/** BM25 over the visible catalog, resolving exact names first. */
export function rank(functions: ReadonlyMap<string, Operation>, query: string): Operation[] {
  const exact = functions.get(query)
  if (exact) return [exact]
  const words = new Set(terms(query))
  if (!words.size || !functions.size) return []
  const docs = [...functions.values()].map((fn) => {
    const counts = documentTerms(fn)
    return { fn, counts, size: [...counts.values()].reduce((a, b) => a + b, 0) }
  })
  const average = docs.reduce((n, doc) => n + doc.size, 0) / docs.length || 1
  const weights = new Map<string, number>()
  for (const word of words) {
    const count = docs.filter((doc) => doc.counts.has(word)).length
    weights.set(word, Math.log((docs.length + 1) / (count + 0.5)))
  }
  return docs
    .map(({ fn, counts, size }) => {
      const length = 1.2 * (0.25 + (0.75 * size) / average)
      let score = 0
      for (const [word, weight] of weights) {
        const count = counts.get(word) ?? 0
        score += (weight * count) / (count + length)
      }
      return { fn, score }
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || compareCodePoints(a.fn.name, b.fn.name))
    .map((hit) => hit.fn)
}

/** Search deferred tools using the same declarations as ALL_TOOLS. */
export function search(
  functions: ReadonlyMap<string, Operation>,
  args: Readonly<Record<string, JsonValue>>,
): JsonValue {
  const { query, limit = 8 } = args
  if (Object.keys(args).some((key) => key !== 'query' && key !== 'limit'))
    throw new FunctionError('tool_search', 'unexpected argument')
  if (typeof query !== 'string' || !query.trim())
    throw new FunctionError('tool_search', 'query must not be empty')
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0)
    throw new FunctionError('tool_search', 'limit must be greater than zero')
  return { tools: rank(functions, query.trim()).slice(0, limit).map(entry) }
}
