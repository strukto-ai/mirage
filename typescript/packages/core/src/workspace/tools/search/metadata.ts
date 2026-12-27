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

import type { JsonObject } from '../../../types.ts'
import { isRecord } from '../../../utils/records.ts'
import { localTarget } from '../declarations.ts'
import type { Operation } from './types.ts'

const TITLE_LIMIT = 80

function title(value: unknown): string {
  if (typeof value !== 'string') return ''
  const text =
    Array.from(value.slice(0, 4 * TITLE_LIMIT))
      .slice(0, 2 * TITLE_LIMIT)
      .join('')
      .split(/[\r\n]/, 1)[0]
      ?.trim() ?? ''
  if (text.includes('://')) return ''
  const points = Array.from(text)
  return points.length > TITLE_LIMIT ? points.slice(0, TITLE_LIMIT - 1).join('') + '…' : text
}

/** Use the same public source title in search and in the prompt. */
export function sourceTitle(fn: Operation): string {
  const text = title(fn.sourceDescription)
  return text && text !== fn.sourceName ? text : fn.kind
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
export function terms(text: string, found: string[] = []): string[] {
  for (const word of text.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    const parts = word
      .replace(/(?<=[a-z0-9])(?=[A-Z])/g, ' ')
      .replace(/(?<=[A-Z])(?=[A-Z][a-z]{2})/g, ' ')
      .toLowerCase()
      .split(' ')
    found.push(stem(word.toLowerCase()))
    if (parts.length > 1) for (const part of parts) found.push(stem(part))
  }
  return found
}

function schemaTerms(root: JsonObject, words: string[]): void {
  // Breadth first so shared schemas use the shortest path to the depth cap.
  const pending: [JsonObject, number][] = []
  const seen = new Set<JsonObject>()
  function enqueue(schema: JsonObject, depth: number): void {
    if (depth <= 16 && !seen.has(schema)) {
      seen.add(schema)
      pending.push([schema, depth])
    }
  }
  enqueue(root, 0)
  for (const [schema, depth] of pending) {
    if (typeof schema.description === 'string') terms(schema.description, words)
    if (isRecord(schema.properties)) {
      for (const [key, value] of Object.entries(schema.properties)) {
        terms(key, words)
        if (key.includes('_')) terms(key.replaceAll('_', ' '), words)
        if (isRecord(value)) enqueue(value, depth + 1)
      }
    }
    if (isRecord(schema.items)) enqueue(schema.items, depth + 1)
    for (const branches of [schema.anyOf, schema.oneOf, schema.allOf]) {
      if (Array.isArray(branches)) {
        for (const branch of branches) if (isRecord(branch)) enqueue(branch, depth + 1)
      }
    }
    const target = localTarget(root, schema.$ref)
    if (isRecord(target)) enqueue(target, depth + 1)
  }
}

/** Index public MCP metadata and command spellings without copying a schema. */
export function documentTerms(fn: Operation, name: string): [string[], ReadonlySet<string>] {
  const words = terms(name.replaceAll('__', ' ') + ' ' + name.replaceAll('_', ' '))
  for (const word of [fn.sourceName, ...fn.words]) {
    const parts = terms(word)
    if (!parts.every((part) => words.includes(part))) for (const part of parts) words.push(part)
  }
  const identifiers = new Set(words)
  if (fn.sourceName) {
    for (const word of terms(sourceTitle(fn))) if (!words.includes(word)) words.push(word)
  }
  const native = fn.mcpTool
  if (native) terms(title(native.definition?.title) || title(native.annotations.title), words)
  terms(fn.description, words)
  schemaTerms(fn.inputSchema, words)
  return [words, identifiers]
}
