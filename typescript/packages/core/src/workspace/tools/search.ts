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
import { shellJoin } from '../../shell/join.ts'
import type { JsonValue } from '../../types.ts'
import type { Activity } from '../../utils/activity.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { SEARCH_LIMIT } from './constants.ts'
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

/**
 * A word's plural folded to its singular, by Harman's S-stemmer, so a search
 * for `item` finds `list_items`: `ies` to `y`, `es` to `e` and a final `s`
 * dropped, each where its rule allows.
 */
function stem(word: string): string {
  if (Array.from(word).length <= 3) return word
  if (word.endsWith('ies') && !word.endsWith('eies') && !word.endsWith('aies'))
    return word.slice(0, -3) + 'y'
  if (word.endsWith('es') && !['aes', 'ees', 'oes'].some((end) => word.endsWith(end)))
    return word.slice(0, -1)
  if (word.endsWith('s') && !word.endsWith('us') && !word.endsWith('ss')) return word.slice(0, -1)
  return word
}

/**
 * Each word of `text`, lower-cased and stemmed, and after a word that camelCase
 * or an acronym joins, its parts, split as a command name splits them:
 * `listObservations` reads `listobservations list observations`, and `OAuth`
 * still matches `oauth`.
 */
function terms(text: string): string[] {
  const found: string[] = []
  for (const word of text.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    const parts = word
      .replace(/(?<=[a-z0-9])(?=[A-Z])/g, ' ')
      .replace(/(?<=[A-Z])(?=[A-Z][a-z]{2})/g, ' ')
      .toLowerCase()
      .split(' ')
    found.push(stem(word.toLowerCase()))
    if (parts.length > 1) found.push(...parts.map(stem))
  }
  return found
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
  const branches = schema.anyOf
  if (Array.isArray(branches)) {
    for (const branch of branches) {
      if (branch && typeof branch === 'object' && !Array.isArray(branch))
        words.push(...schemaTerms(branch, depth + 1))
    }
  }
  return words
}

// An installed operation has one search document across all interfaces.
// Runtime aliases, profile decisions, queries and scores stay out of the cache.
const DOCUMENTS = new WeakMap<
  Activity,
  Map<string, { key: string; counts: Map<string, number>; size: number }>
>()

function document(fn: Operation) {
  const name = fn.mcpTool?.name ?? fn.name.replace(/^mcp__/, '')
  const source = fn.sourceName ?? ''
  const key = [source, ...fn.words, name].join('\n')
  const path = JSON.stringify(fn.words)
  let documents = fn.owner && DOCUMENTS.get(fn.owner)
  if (fn.owner && !documents) {
    documents = new Map()
    DOCUMENTS.set(fn.owner, documents)
  }
  const cached = documents?.get(path)
  if (cached?.key === key) return cached
  const words = terms(name.replaceAll('__', ' ') + ' ' + name.replaceAll('_', ' '))
  for (const word of [source, ...fn.words]) {
    const parts = terms(word)
    if (!parts.every((part) => words.includes(part))) words.push(...parts)
  }
  words.push(...terms(fn.description), ...schemaTerms(fn.inputSchema))
  const counts = new Map<string, number>()
  for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1)
  const doc = { key, counts, size: words.length }
  documents?.set(path, doc)
  return doc
}

/** Rank session-visible tools by BM25, breaking ties by source and path. */
export function rankKeys<K>(functions: ReadonlyMap<K, Operation>, query: string): K[] {
  const native: K[] = []
  for (const [key, fn] of functions) {
    if (fn.mcpTool?.name === query) native.push(key)
  }
  if (native.length) return native
  const words = new Set(terms(query))
  if (!words.size || !functions.size) return []
  const docs = [...functions].map(([id, fn]) => ({ id, ...document(fn) }))
  const average = docs.reduce((n, doc) => n + doc.size, 0) / docs.length || 1
  const weights = new Map<string, number>()
  for (const word of words) {
    const count = docs.filter((doc) => doc.counts.has(word)).length
    weights.set(word, Math.log((docs.length + 1) / (count + 0.5)))
  }
  return docs
    .map(({ id, key, counts, size }) => {
      const length = 1.2 * (0.25 + (0.75 * size) / average)
      let score = 0
      for (const [word, weight] of weights) {
        const count = counts.get(word) ?? 0
        score += (weight * count) / (count + length)
      }
      return { id, key, score }
    })
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || compareCodePoints(a.key, b.key))
    .map((hit) => hit.id)
}

export function rank(functions: ReadonlyMap<string, Operation>, query: string): Operation[] {
  const exact = functions.get(query)
  if (exact) return [exact]
  for (const fn of functions.values()) {
    if (
      fn.shellEnabled &&
      (query.startsWith("'") || query.startsWith(fn.words[0] ?? '')) &&
      shellJoin(fn.words) === query
    )
      return [fn]
  }
  return rankKeys(functions, query).flatMap((key) => functions.get(key) ?? [])
}

/**
 * The query, trimmed, and the limit every tool search takes: a query of 1 to
 * 256 characters and a whole limit from 1 to 100. Throws an Error naming the
 * one out of its range.
 */
export function checked(query: unknown, limit: unknown): [string, number] {
  if (typeof query !== 'string' || !query.trim() || Array.from(query).length > 256)
    throw new Error('query must contain 1 to 256 characters')
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100)
    throw new Error('limit must be an integer from 1 to 100')
  return [query.trim(), limit]
}

function ranked(
  functions: ReadonlyMap<string, Operation>,
  args: Readonly<Record<string, JsonValue>>,
): Operation[] {
  if (Object.keys(args).some((key) => key !== 'query' && key !== 'limit'))
    throw new FunctionError('tool_search', 'tool_search: unexpected argument')
  let query: string
  let limit: number
  try {
    ;[query, limit] = checked(args.query, args.limit === undefined ? SEARCH_LIMIT : args.limit)
  } catch (error) {
    throw new FunctionError('tool_search', `tool_search: ${(error as Error).message}`)
  }
  return rank(functions, query).slice(0, limit)
}

/** Find tools for a Codex JavaScript program, each answered as the declaration ALL_TOOLS gives it. */
export function search(
  functions: ReadonlyMap<string, Operation>,
  args: Readonly<Record<string, JsonValue>>,
): JsonValue {
  return { tools: ranked(functions, args).map(entry) }
}

function definition(fn: Operation): JsonValue {
  const original = fn.definition
  if (original === undefined) {
    return {
      name: fn.name,
      description: fn.description,
      inputSchema: structuredClone(fn.inputSchema),
    }
  }
  return { ...structuredClone(original), description: original.description ?? fn.description }
}

/** Find tools for a program, each answered as its MCP definition. */
export function definitions(
  functions: ReadonlyMap<string, Operation>,
  args: Readonly<Record<string, JsonValue>>,
): JsonValue {
  return { tools: ranked(functions, args).map(definition) }
}

/**
 * Every tool a Codex Python program can call, each as the MCP definition its
 * `tool_search` hit gives, for `ALL_TOOLS`.
 */
export function listing(functions: ReadonlyMap<string, Operation>): JsonValue[] {
  return [...functions.values()].sort((a, b) => compareCodePoints(a.name, b.name)).map(definition)
}
