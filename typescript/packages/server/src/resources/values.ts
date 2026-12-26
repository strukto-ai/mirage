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

import { STRUKTO } from '@struktoai/mirage-core/resources/constants'
import { ResourceError } from '@struktoai/mirage-core/resources/errors'
import type { EntryKind, Fields } from '@struktoai/mirage-core/resources/types'
import type { JsonValue } from '@struktoai/mirage-core/types'
import type { Field, TypeTable } from './types.ts'

const MAX_BYTES = 16 * 1024
const POINTER_KEYS = new Set<string>(['from', 'ref', 'key'] satisfies (keyof StorePointer)[])

/** An entry's values split as they are kept: `config` plain, `sealed` write-only. */
export interface Checked {
  config: Fields
  sealed: Fields
}

function invalid(message: string): ResourceError {
  return new ResourceError('invalid', message)
}

/** A pointer to a store's secret: `ref` addresses the secret, `key` its field. */
interface StorePointer {
  from: string
  ref?: string | null
  key: string
}

/**
 * Whether a value is a `{from, ref, key}` pointer, by Mirage's rule: a mapping
 * of exactly those keys, so an ordinary field that holds a `from` is left alone.
 */
function isPointer(v: unknown): v is StorePointer {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return false
  const o = v as Record<string, unknown>
  return (
    Object.keys(o).every((k) => POINTER_KEYS.has(k)) &&
    typeof o.from === 'string' &&
    o.from !== '' &&
    typeof o.key === 'string' &&
    o.key !== '' &&
    (o.ref === undefined || o.ref === null || typeof o.ref === 'string')
  )
}

/** The stores an entry's fields point at, each once, in order. */
export function storesOf(config: Fields): string[] {
  const found: string[] = []
  for (const value of Object.values(config)) {
    if (isPointer(value) && !found.includes(value.from)) found.push(value.from)
  }
  return found
}

function fieldsOf(kind: EntryKind, type: string, types: TypeTable): Field[] {
  const fields = Object.hasOwn(types, type) ? types[type] : undefined
  if (fields === undefined)
    throw invalid(`type must be a ${kind}: ${Object.keys(types).join(', ')}`)
  return fields
}

/** A value as an option names it: JavaScript's `String` of a scalar. */
function textOf(value: JsonValue): string {
  return typeof value === 'object' ? JSON.stringify(value) : String(value)
}

function pointerOf(field: Field, raw: StorePointer, at: string): Fields {
  if (raw.from === STRUKTO) throw invalid(`${at} must be a value or a secret store`)
  if (field.options !== undefined) throw invalid(`${at} must be one of ${field.options.join(', ')}`)
  const ref = raw.ref?.trim() ?? ''
  if (ref === '') throw invalid(`${at} must be a pointer with a ref`)
  const key = raw.key.trim()
  if (key === '') throw invalid(`${at} must be a pointer with a key`)
  return { from: raw.from, ref, key }
}

/**
 * Check one field against its type. A connection can reference a host
 * secret only for a credential, never for its destination. A list holds
 * strings none of which is empty, but for a tool's `args`, an MCP server's
 * argv, where a word may be empty.
 */
export function valueOf(kind: EntryKind, field: Field, raw: unknown, at: string): JsonValue {
  const bad = (what: string) => invalid(`${at} must be ${what}`)
  if (isPointer(raw) && field.type === 'string') {
    if (kind === 'connection' && field.secret) return { ...raw }
    if (kind !== 'store' && kind !== 'connection') return pointerOf(field, raw, at)
  }
  let value: JsonValue
  if (field.type === 'list') {
    const argv = kind === 'tool' && field.name === 'args'
    if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string' && (argv || v !== ''))) {
      throw bad('a list of strings')
    }
    value = raw as string[]
  } else if (typeof raw !== field.type) {
    throw bad(`a ${field.type}`)
  } else {
    value = raw as JsonValue
  }
  if (field.options !== undefined && !field.options.includes(textOf(value))) {
    throw bad(`one of ${field.options.join(', ')}`)
  }
  return value
}

/** The checks a type needs beyond its fields' types. */
function checkRules(
  kind: EntryKind,
  type: string,
  config: Fields,
  given: ReadonlySet<string>,
): void {
  if (kind === 'tool' && type === 'mcp') {
    const command = given.has('command')
    if (command === given.has('url'))
      throw invalid(`mcp takes exactly one of url or command; got ${command ? 'both' : 'neither'}`)
    if (command && [...given].some((name) => ['auth', 'oauth'].includes(name.split('.')[0] ?? '')))
      throw invalid('auth and oauth go with a url, not a command')
    if (!command && (given.has('args') || given.has('cwd')))
      throw invalid('args and cwd go with a command')
    const program = config.command
    if (typeof program === 'string' && program.trim() === '')
      throw invalid('command must not be empty')
  }
  const url = config.url
  if (kind === 'tool' && type === 'mcp' && typeof url === 'string') {
    let parsed: URL | undefined
    try {
      parsed = new URL(url)
    } catch {
      parsed = undefined
    }
    if (parsed?.protocol !== 'https:') throw invalid("url must be the MCP server's https URL")
  }
  // GitHub accepts a token or an App. Only a mount may read anonymously.
  if (
    ((kind === 'vfs' || kind === 'connection') && type === 'github') ||
    (kind === 'tool' && type === 'gh')
  ) {
    const token = given.has('token')
    const app = [...given].some((name) => name.startsWith('app.'))
    const required = kind !== 'vfs'
    const quantity = required ? 'exactly' : 'at most'
    if (token && app) throw invalid(`${type} takes ${quantity} one of token or app; got both`)
    if (required && !token && !app) {
      throw invalid(`${type} takes ${quantity} one of token or app; got neither`)
    }
  }
}

/**
 * A body's fields checked against the type's, split into the plain and the
 * sealed. Empty values are left out; `kept` names the sealed fields an edit
 * keeps, which count as given.
 */
export function checkValues(
  kind: EntryKind,
  type: string,
  input: unknown,
  types: TypeTable,
  kept: ReadonlySet<string> = new Set(),
): Checked {
  const fields = fieldsOf(kind, type, types)
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('fields must be an object')
  }
  const config: Fields = {}
  const sealed: Fields = {}
  for (const [name, raw] of Object.entries(input)) {
    if (raw === null || raw === undefined || raw === '') continue
    const field = fields.find((f) => f.name === name)
    if (field === undefined) {
      throw invalid(
        `${type} has no field ${name}; it takes ${fields.map((f) => f.name).join(', ')}`,
      )
    }
    const value = valueOf(kind, field, raw, name)
    if (field.secret && (kind === 'connection' || !isPointer(value))) sealed[name] = value
    else config[name] = value
  }
  const given = new Set([...Object.keys(config), ...Object.keys(sealed), ...kept])
  for (const f of fields) {
    const used =
      f.group === undefined || fields.some((g) => g.group === f.group && given.has(g.name))
    if (f.required && used && !given.has(f.name)) throw invalid(`${f.name} is required`)
  }
  checkRules(kind, type, config, given)
  if (new TextEncoder().encode(JSON.stringify({ config, sealed })).length > MAX_BYTES) {
    throw invalid('fields are larger than 16 KB')
  }
  return { config, sealed }
}
