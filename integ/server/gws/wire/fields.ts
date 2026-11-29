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

import type { JsonValue } from '../../kit/typescript/index.ts'
import type { JsonObj } from './json.ts'

// A `fields` selection, Google's partial response: each field kept, with the
// selection inside it, or null for the whole value. `*` keeps every field.
export type Selection = Map<string, Selection | null>

// What a field may hold, for checking a selection: a nested schema, null for
// a value with nothing selectable inside (a scalar, or a map Google keeps
// closed), or `keys` for a map whose keys the caller names, any of which a
// selection may reach.
export interface Schema {
  readonly [field: string]: Schema | null | 'keys'
}

// A field the resource does not have, which Google refuses by name.
export class FieldsError extends Error {
  constructor(readonly field: string) {
    super(`Invalid field selection ${field}`)
  }
}

function merge(into: Selection, key: string, sub: Selection | null): void {
  if (!into.has(key)) {
    into.set(key, sub)
    return
  }
  const held = into.get(key)
  if (held === null || held === undefined || sub === null) {
    into.set(key, null)
    return
  }
  for (const [k, v] of sub) merge(held, k, v)
}

/**
 * Parses a `fields` value: comma-separated items, each a field path
 * (`capabilities/canEdit`) with an optional parenthesised selection inside its
 * last field (`files(id,name)`). Spaces around items are ignored, as Google
 * ignores them; an empty value selects nothing.
 */
export function parseFields(raw: string): Selection {
  let at = 0
  const skip = (): void => {
    while (at < raw.length && raw[at] === ' ') at += 1
  }
  const name = (): string => {
    const start = at
    while (at < raw.length && /[A-Za-z0-9_*@.$-]/.test(raw[at] ?? '')) at += 1
    if (at === start) throw new FieldsError(raw.slice(start) || raw)
    return raw.slice(start, at)
  }
  const list = (): Selection => {
    const out: Selection = new Map()
    for (;;) {
      skip()
      const path = [name()]
      while (raw[at] === '/') {
        at += 1
        path.push(name())
      }
      skip()
      let inner: Selection | null = null
      if (raw[at] === '(') {
        at += 1
        inner = list()
        if (raw[at] !== ')') throw new FieldsError(raw.slice(at) || raw)
        at += 1
      }
      let sub: Selection | null = inner
      for (const part of path.slice(1).reverse()) sub = new Map([[part, sub]])
      merge(out, path[0] ?? '', sub)
      skip()
      if (raw[at] !== ',') return out
      at += 1
    }
  }
  skip()
  if (at >= raw.length) return new Map()
  const sel = list()
  if (at < raw.length) throw new FieldsError(raw.slice(at))
  return sel
}

/**
 * Refuses the first field of `sel` that `schema` does not have, a field
 * selected inside a scalar included, as Google names it.
 */
export function checkFields(sel: Selection, schema: Schema): void {
  for (const [key, sub] of sel) {
    if (key === '*') continue
    if (!(key in schema)) throw new FieldsError(key)
    const inner = schema[key]
    if (sub === null || inner === 'keys') continue
    if (inner === null || inner === undefined) throw new FieldsError(sub.keys().next().value ?? key)
    checkFields(sub, inner)
  }
}

/** Keeps of `value` what `sel` selects, in `value`'s own key order. */
export function selectFields(value: JsonValue, sel: Selection | null): JsonValue {
  if (sel === null) return value
  if (Array.isArray(value)) return value.map((one) => selectFields(one, sel))
  if (value === null || typeof value !== 'object') return value
  const all = sel.has('*') ? (sel.get('*') ?? null) : undefined
  const out: JsonObj = {}
  for (const [key, inner] of Object.entries(value)) {
    if (sel.has(key)) out[key] = selectFields(inner, sel.get(key) ?? null)
    else if (all !== undefined) out[key] = selectFields(inner, all)
  }
  return out
}

/** `value` with its keys in `order`, any it does not name after them. */
export function ordered(value: JsonObj, order: readonly string[]): JsonObj {
  const out: JsonObj = {}
  for (const key of order) if (key in value) out[key] = value[key] as JsonValue
  for (const [key, inner] of Object.entries(value)) if (!(key in out)) out[key] = inner
  return out
}
