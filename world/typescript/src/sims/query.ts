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

import type { JsonValue } from '../engine/index.ts'
import { fail } from './rest.ts'
import type { Fields } from './rest.ts'

function literal(raw: string): string {
  const m = /^(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|([-\w.@:]+|currentUser\(\)))$/i.exec(
    raw.trim(),
  )
  if (!m) fail(400, 'Unsupported query value')
  const value = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1')
  return /^currentUser\(\)$/i.test(value) ? 'me' : value.toLowerCase()
}

function parts(source: string, separator: 'and' | ','): string[] {
  const result: string[] = []
  let start = 0
  let quote = ''
  for (let i = 0; i < source.length; i++) {
    const ch = source.charAt(i)
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    const split =
      separator === ',' ? ch === ',' : /\s/.test(ch) && /^and\s/i.test(source.slice(i + 1, i + 5))
    if (split) {
      result.push(source.slice(start, i).trim())
      if (separator === 'and') i += 3
      start = i + 1
    }
  }
  if (quote) fail(400, 'Unclosed query string')
  result.push(source.slice(start).trim())
  return result
}

function testValue(op: string, raw: string): (value: JsonValue) => boolean {
  if (op === 'in' || op === '=' || op === '!=') {
    if (op === 'in' && (!raw.startsWith('(') || !raw.endsWith(')')))
      fail(400, 'Expected values in parentheses')
    const values = op === 'in' ? parts(raw.slice(1, -1), ',') : [raw]
    const hasNull = values.some((v) => /^null$/i.test(v))
    const options = new Set(values.filter((v) => !/^null$/i.test(v)).map(literal))
    const numbers = new Set([...options].filter((v) => v.trim() !== '').map(Number))
    return (value) => {
      if (value === null) return hasNull
      if (typeof value === 'number') return numbers.has(value)
      return options.has(String(value).toLowerCase())
    }
  }
  const expected = literal(raw)
  if (op === '~') return (value) => String(value).toLowerCase().includes(expected)
  if (op === 'like') {
    const pattern = expected.replace(/^%|%$/g, '')
    if (pattern.includes('%') || pattern.includes('_')) fail(400, 'Unsupported LIKE pattern')
    const start = expected.startsWith('%'),
      end = expected.endsWith('%')
    return (value) => {
      if (value === null) return false
      const v = String(value).toLowerCase()
      if (start && end) return v.includes(pattern)
      if (start) return v.endsWith(pattern)
      return end ? v.startsWith(pattern) : v === pattern
    }
  }
  return (value) => {
    if (value === null) return false
    const comparison =
      typeof value === 'number'
        ? value - Number(expected)
        : String(value).toLowerCase().localeCompare(expected)
    if (op === '>') return comparison > 0
    if (op === '<') return comparison < 0
    if (op === '>=') return comparison >= 0
    if (op === '<=') return comparison <= 0
    fail(400, 'Unsupported query operator')
  }
}

function field(row: Fields, name: string, optional?: (name: string) => boolean): JsonValue {
  const key = Object.keys(row).find((k) => k.toLowerCase() === name)
  if (!key && optional?.(name)) return null
  if (!key) fail(400, 'Unsupported query field ' + name)
  return row[key] ?? null
}

export function filterRows<T>(
  data: T[],
  query: string,
  toFields: (row: T) => Fields,
  operators: string[],
  optional?: (name: string) => boolean,
): T[] {
  if (!query.trim()) return data
  const order = /\border\s+by\s+(\w+)(?:\s+(desc|asc))?\s*$/i.exec(query)
  const where = (order ? query.slice(0, order.index) : query).trim()
  const conditions = where
    ? parts(where, 'and').map((term) => {
        const clause = /^(\w+)\s*(>=|<=|!=|=|~|<|>|\bin\b|\blike\b)\s*(.+)$/i.exec(term)
        const op = clause?.[2]?.toLowerCase() ?? ''
        if (!clause || !operators.includes(op)) fail(400, 'Unsupported query condition')
        const name = clause[1]?.toLowerCase() ?? ''
        const test = testValue(op, clause[3]?.trim() ?? '')
        return (row: Fields) => {
          const value = field(row, name, optional)
          const matched = Array.isArray(value) ? value.some(test) : test(value)
          return op === '!=' ? !matched : matched
        }
      })
    : []
  const sort = order?.[1]?.toLowerCase()
  const results = data
    .map((item) => {
      const values = toFields(item)
      return { item, values, sort: sort ? field(values, sort, optional) : null }
    })
    .filter((entry) => conditions.every((condition) => condition(entry.values)))
  if (sort) {
    const direction = order?.[2]?.toLowerCase() === 'desc' ? -1 : 1
    const compare = new Intl.Collator('en', { numeric: true })
    results.sort((a, b) => {
      if (a.sort === b.sort) return 0
      if (a.sort === null) return -1
      if (b.sort === null) return 1
      const order =
        typeof a.sort === 'number' && typeof b.sort === 'number'
          ? a.sort - b.sort
          : compare.compare(String(a.sort), String(b.sort))
      return direction * order
    })
  }
  return results.map((r) => r.item)
}
