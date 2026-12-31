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

import type { JsonValue } from '../../../engine/index.ts'
import type { JsonObj } from './json.ts'

// A `fields` selection, Google's partial response: each field kept, with the
// selection inside it, or null for the whole value. `*` keeps every field.
type Selection = Map<string, Selection | null>

// What a field may hold, for checking a selection: a nested schema, null for
// a value with nothing selectable inside (a scalar, or a map Google keeps
// closed), or `keys` for a map whose keys the caller names, any of which a
// selection may reach. A map of messages is a schema of the one field `*`.
type Held = Schema | null | 'keys'
export interface Schema {
  readonly [field: string]: Held
}

// A field the resource does not have, which Google refuses by name.
export class FieldsError extends Error {
  constructor(readonly field: string) {
    super(`Invalid field selection ${field}`)
  }
}

// What either selection keeps.
function joined(a: Selection | null, b: Selection | null): Selection | null {
  if (a === null || b === null) return null
  const out = new Map(a)
  for (const [key, sub] of b) {
    const held = out.get(key)
    out.set(key, held === undefined ? sub : joined(held, sub))
  }
  return out
}

/**
 * Parses a `fields` value: comma-separated items, each a field path
 * (`capabilities/canEdit`) with an optional parenthesised selection inside its
 * last field (`files(id,name)`). Spaces around items are ignored, as Google
 * ignores them; an empty value selects nothing. One that does not parse is
 * refused whole.
 */
function parseFields(raw: string): Selection {
  let at = 0
  const skip = (): void => {
    while (at < raw.length && raw[at] === ' ') at += 1
  }
  const name = (): string => {
    const start = at
    while (at < raw.length && /[A-Za-z0-9_*@.$-]/.test(raw[at] ?? '')) at += 1
    if (at === start) throw new FieldsError(raw)
    return raw.slice(start, at)
  }
  const list = (): Selection => {
    let out: Selection = new Map()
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
        skip()
        inner = raw[at] === ')' ? new Map() : list()
        if (raw[at] !== ')') throw new FieldsError(raw)
        at += 1
      }
      let sub: Selection | null = inner
      for (const part of path.slice(1).reverse()) sub = new Map([[part, sub]])
      out = joined(out, new Map([[path[0] ?? '', sub]])) ?? out
      skip()
      if (raw[at] !== ',') return out
      at += 1
    }
  }
  skip()
  if (at >= raw.length) return new Map()
  const sel = list()
  if (at < raw.length) throw new FieldsError(raw)
  return sel
}

// What `key` holds in a value, or undefined where the value has no such field.
function heldAt(held: Held, key: string): Held | undefined {
  if (held === null) return undefined
  if (held === 'keys') return null
  if (Object.hasOwn(held, key)) return held[key]
  return Object.hasOwn(held, '*') ? held['*'] : undefined
}

// Refuses a field named that is not there. What is under a `*` is left to `pick`.
function check(sel: Selection, held: Held): void {
  for (const [key, sub] of sel) {
    if (key === '*') continue
    const inner = heldAt(held, key)
    if (inner === undefined) throw new FieldsError(key)
    if (sub !== null) check(sub, inner)
  }
}

// What `sel` keeps of `value`, or undefined for an object left with nothing.
function pick(value: JsonValue, sel: Selection | null, held: Held): JsonValue | undefined {
  if (sel === null || value === null || typeof value !== 'object') return value
  if (Array.isArray(value))
    return value.map((one) => pick(one, sel, held)).filter((one) => one !== undefined)
  const all = sel.get('*')
  if (all === null) return value
  const out: JsonObj = {}
  for (const [key, inner] of Object.entries(value)) {
    const named = sel.get(key)
    const sub = all === undefined ? named : named === undefined ? all : joined(named, all)
    if (sub === undefined) continue
    const below = heldAt(held, key) ?? null
    if (all !== undefined && below !== null) check(all, below)
    const kept = pick(inner, sub, below)
    if (kept !== undefined) out[key] = kept
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/**
 * Keeps of `value`, a resource of `schema`, what the `fields` value `raw`
 * selects, in `value`'s own key order. Throws FieldsError for a field that is
 * not there. What is under a `*` is asked only of the fields `value` has,
 * and an object left with nothing is left out, as live Drive and Calendar did
 * on 2026-12-31.
 */
export function selectFields(value: JsonObj, raw: string, schema: Schema): JsonValue {
  const sel = parseFields(raw)
  check(sel, schema)
  return pick(value, sel, schema) ?? {}
}

/** `value` with its keys in `order`, any it does not name after them. */
export function ordered(value: JsonObj, order: readonly string[]): JsonObj {
  const out: JsonObj = {}
  for (const key of order) if (key in value) out[key] = value[key] as JsonValue
  for (const [key, inner] of Object.entries(value)) if (!(key in out)) out[key] = inner
  return out
}
