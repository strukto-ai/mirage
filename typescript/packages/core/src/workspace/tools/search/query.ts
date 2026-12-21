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

import { shellJoin } from '../../../shell/join.ts'
import type { Candidate, Operation } from './types.ts'
import { rankMatches } from './bm25.ts'

/** Prefer exact interface names, then CLI spellings and native MCP names. */
export function select<T>(candidates: readonly Candidate<T>[], query: string, limit: number): T[] {
  const exact: T[] = []
  const fallback: T[] = []
  const native: T[] = []
  for (const item of candidates) {
    const fn = item.operation
    if (item.names.includes(query)) {
      exact.push(item.value)
      if (exact.length === limit) return exact
    } else if (
      fn.shellEnabled &&
      (query.startsWith("'") || query.startsWith(fn.words[0] ?? '')) &&
      shellJoin(fn.words) === query
    ) {
      fallback.push(item.value)
    } else if (fn.mcpTool?.name === query) {
      native.push(item.value)
    }
  }
  if (exact.length) return exact
  if (fallback.length) return fallback.slice(0, limit)
  if (native.length) return native.slice(0, limit)
  return rankMatches(candidates, query, limit)
}

export function rank(
  functions: ReadonlyMap<string, Operation>,
  query: string,
  limit = functions.size,
): Operation[] {
  const exact = functions.get(query)
  if (exact) return [exact]
  return select(
    Array.from(functions.values(), (fn) => ({ value: fn, operation: fn, names: [] })),
    query,
    limit,
  )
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
