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

import type { JsonValue } from '../../../types.ts'
import { getLogger } from '../../../utils/log.ts'
import { CONSTANTS, closing, readAnnotation, splitAtCommas, stringConstant } from './syntax.ts'
import { numberValue, tokens } from './tokens.ts'
import { type Expression, type Name, type Subscript, type Token, TokenKind } from './types.ts'

const logger = getLogger('mirage.commands.cli.functions.schema')

type Schema = Record<string, JsonValue>

const KINDS: ReadonlyMap<string, string> = new Map([
  ['builtins.str', 'string'],
  ['builtins.int', 'integer'],
  ['builtins.float', 'number'],
  ['builtins.bool', 'boolean'],
  ['builtins.object', 'any'],
  ['typing.Any', 'any'],
  ['builtins.list', 'list'],
  ['typing.List', 'list'],
  ['typing.Sequence', 'list'],
  ['typing.MutableSequence', 'list'],
  ['typing.Iterable', 'list'],
  ['typing.Collection', 'list'],
  ['collections.abc.Sequence', 'list'],
  ['collections.abc.MutableSequence', 'list'],
  ['collections.abc.Iterable', 'list'],
  ['collections.abc.Collection', 'list'],
  ['builtins.tuple', 'tuple'],
  ['typing.Tuple', 'tuple'],
  ['builtins.set', 'set'],
  ['builtins.frozenset', 'set'],
  ['typing.Set', 'set'],
  ['typing.FrozenSet', 'set'],
  ['typing.AbstractSet', 'set'],
  ['typing.MutableSet', 'set'],
  ['collections.abc.Set', 'set'],
  ['collections.abc.MutableSet', 'set'],
  ['builtins.dict', 'dict'],
  ['typing.Dict', 'dict'],
  ['typing.Mapping', 'dict'],
  ['typing.MutableMapping', 'dict'],
  ['collections.abc.Mapping', 'dict'],
  ['collections.abc.MutableMapping', 'dict'],
  ['typing.Optional', 'optional'],
  ['typing.Union', 'union'],
  ['typing.Literal', 'literal'],
  ['typing.Annotated', 'annotated'],
])
const SCALARS: readonly string[] = ['string', 'integer', 'number', 'boolean']
const UNBOUND: readonly string[] = ['builtins', 'typing']
const CODE: readonly TokenKind[] = [
  TokenKind.NAME,
  TokenKind.NUMBER,
  TokenKind.STRING,
  TokenKind.OP,
]
const ELLIPSIS = '...'
const EMPTY_TUPLE = '()'
const NULL: Schema = { type: 'null' }

/**
 * The JSON schema an annotation states, as the MCP Python SDK states it for
 * the same parameter, less its titles. A name means what the file's imports
 * bind it to, and a name they do not bind means the builtin or `typing` name it
 * spells, as Monty, which never evaluates an annotation, runs it. `str`, `int`,
 * `float` and `bool` are their JSON types; a list, sequence or set is an array
 * of what it holds, a set's items unique; a tuple an array of its items; a dict
 * or mapping an object of its values; `Optional` and `|` or `Union` are
 * `anyOf`; `Literal` is an `enum`, or a `const` for one value; `Annotated` is
 * what it annotates; a string is the annotation it holds. Anything else, and no
 * annotation, takes any value. Mirrors Python's `schema_of`.
 */
export function schemaOf(
  annotation: Expression | null,
  imports: ReadonlyMap<string, string>,
): Schema {
  if (annotation === null || annotation.kind === 'other') return {}
  if (annotation.kind === 'constant') {
    if (annotation.value === null) return { type: 'null' }
    if (typeof annotation.value === 'string') return schemaOf(forward(annotation.value), imports)
    return {}
  }
  if (annotation.kind === 'union') {
    return either(annotation.members.map((member) => schemaOf(member, imports)))
  }
  if (annotation.kind === 'name') return bare(KINDS.get(qualified(annotation, imports)) ?? '')
  return subscripted(annotation, imports)
}

/** Restore the containers whose JSON schema alone loses their type. */
export function conversionOf(
  annotation: Expression | null,
  imports: ReadonlyMap<string, string>,
  value: string,
  depth = 0,
): string {
  if (annotation?.kind === 'constant' && typeof annotation.value === 'string') {
    annotation = forward(annotation.value)
  }
  let kind: string
  let items: readonly Expression[]
  if (annotation?.kind === 'union') {
    kind = 'union'
    items = annotation.members
  } else if (annotation?.kind === 'subscript' || annotation?.kind === 'name') {
    const name = qualified(annotation.kind === 'subscript' ? annotation.value : annotation, imports)
    kind =
      name === 'builtins.frozenset' || name === 'typing.FrozenSet'
        ? 'frozenset'
        : (KINDS.get(name) ?? '')
    items = annotation.kind === 'subscript' ? annotation.items : []
  } else return value
  const [first, second] = items
  if (kind === 'annotated' && first !== undefined) return conversionOf(first, imports, value, depth)
  if (kind === 'optional' || kind === 'union') {
    return unionConversion(items, imports, value, depth)
  }
  const member = `_v${String(depth)}`
  if (kind === 'dict' && items.length === 2 && second !== undefined) {
    const cast = conversionOf(second, imports, member, depth + 1)
    if (cast !== member) return `{_k: ${cast} for _k, ${member} in ${value}.items()}`
  }
  const last = items.at(-1)
  if (kind === 'tuple' && last !== undefined && !isOther(last, ELLIPSIS)) {
    const parts = items.map((_, i) => `${value}[${String(i)}]`)
    const casts = items.map((item, i) => conversionOf(item, imports, parts[i] ?? value, depth + 1))
    if (casts.some((cast, i) => cast !== parts[i])) return `(${casts.join(', ')},)`
  } else if (['list', 'set', 'frozenset', 'tuple'].includes(kind) && first !== undefined) {
    const cast = conversionOf(first, imports, member, depth + 1)
    if (cast !== member) value = `[${cast} for ${member} in ${value}]`
  }
  if (kind === 'set') return `{*${value}}`
  if (kind === 'frozenset') return `frozenset(${value})`
  if (kind === 'tuple') return `(*${value},)`
  return value
}

/** Flatten nested alternatives without losing their Python annotations. */
function* unionMembers(
  items: readonly Expression[],
  imports: ReadonlyMap<string, string>,
): Generator<Expression> {
  for (const item of items) {
    const member =
      item.kind === 'constant' && typeof item.value === 'string' ? forward(item.value) : item
    if (member.kind === 'union') {
      yield* unionMembers(member.members, imports)
      continue
    }
    if (member.kind === 'subscript' && member.items.length > 0) {
      const kind = KINDS.get(qualified(member.value, imports))
      if (kind === 'union' || kind === 'optional') {
        yield* unionMembers(member.items, imports)
        continue
      }
      if (kind === 'annotated') {
        yield* unionMembers(member.items.slice(0, 1), imports)
        continue
      }
    }
    yield member
  }
}

/** Prefer the decoded JSON value if accepted, then declaration order. */
function unionConversion(
  items: readonly Expression[],
  imports: ReadonlyMap<string, string>,
  value: string,
  depth: number,
): string {
  const casts = new Map<string, string>()
  for (const member of unionMembers(items, imports)) {
    const schema = schemaOf(member, imports)
    if (Object.keys(schema).length === 0) return value
    const shape = schema.type
    if (shape === 'null') continue
    const key = typeof shape === 'string' ? shape : 'enum'
    const cast = conversionOf(member, imports, value, depth)
    if (!casts.has(key) || cast === value) casts.set(key, cast)
  }
  let result = value
  for (const [key, cast] of casts) {
    if (cast === value) continue
    if (casts.size === 1) return `(${cast} if ${value} is not None else None)`
    const start = key === 'object' ? '{' : '['
    const check = `{p}json.dumps(${value}).startswith('${start}')`
    result = `(${cast} if ${check} else ${result})`
  }
  return result
}

/**
 * The JSON value a default states when it is a literal: a string, a number
 * both hosts hold exactly, `True`, `False`, `None`, or a list, tuple or
 * string-keyed dict of those. Undefined for any other expression, whose value
 * only running the file tells; Python names it `UNSTATED`. Mirrors Python's
 * `literal_value`.
 */
export function literalValue(found: readonly Token[]): JsonValue | undefined {
  const parsed = literal(found, 0)
  if (parsed?.[1] !== found.length) return undefined
  return parsed[0]
}

function subscripted(annotation: Subscript, imports: ReadonlyMap<string, string>): Schema {
  const kind = KINDS.get(qualified(annotation.value, imports)) ?? ''
  const items = annotation.items
  const first = items[0]
  if (kind === 'annotated' && first !== undefined) return schemaOf(first, imports)
  if (kind === 'optional' && items.length === 1 && first !== undefined) {
    return either([schemaOf(first, imports), { type: 'null' }])
  }
  if (kind === 'union' && items.length > 0) {
    return either(items.map((item) => schemaOf(item, imports)))
  }
  if (kind === 'literal' && items.length > 0) return literalSchema(items)
  if ((kind === 'list' || kind === 'set') && items.length === 1 && first !== undefined) {
    const array: Schema = { type: 'array', items: schemaOf(first, imports) }
    if (kind === 'set') array.uniqueItems = true
    return array
  }
  if (kind === 'tuple') return tupleSchema(items, imports)
  const value = items[1]
  if (kind === 'dict' && items.length === 2 && value !== undefined) {
    const held = schemaOf(value, imports)
    return { type: 'object', additionalProperties: Object.keys(held).length > 0 ? held : true }
  }
  return {}
}

function bare(kind: string): Schema {
  if (SCALARS.includes(kind)) return { type: kind }
  if (kind === 'list' || kind === 'tuple') return { type: 'array', items: {} }
  if (kind === 'set') return { type: 'array', items: {}, uniqueItems: true }
  if (kind === 'dict') return { type: 'object', additionalProperties: true }
  return {}
}

function tupleSchema(items: readonly Expression[], imports: ReadonlyMap<string, string>): Schema {
  const [first, second] = items
  if (
    items.length === 2 &&
    first !== undefined &&
    second !== undefined &&
    isOther(second, ELLIPSIS)
  ) {
    return { type: 'array', items: schemaOf(first, imports) }
  }
  if (items.length === 1 && first !== undefined && isOther(first, EMPTY_TUPLE)) {
    return { type: 'array', minItems: 0, maxItems: 0 }
  }
  if (items.length === 0 || items.some((item) => isOther(item, ELLIPSIS))) return {}
  return {
    type: 'array',
    prefixItems: items.map((item) => schemaOf(item, imports)),
    minItems: items.length,
    maxItems: items.length,
  }
}

function literalSchema(items: readonly Expression[]): Schema {
  const values: JsonValue[] = []
  for (const item of items) {
    if (item.kind !== 'constant') return {}
    values.push(item.value)
  }
  const kinds = new Set(values.map(jsonType))
  const schema: Schema = {}
  const [only] = kinds
  if (kinds.size === 1 && only !== undefined) schema.type = only
  if (values.length === 1) schema.const = values[0] ?? null
  else schema.enum = values
  return schema
}

function either(schemas: readonly Schema[]): Schema {
  let branches: JsonValue[] = []
  const seen = new Set<string>()
  for (const schema of schemas) {
    const nested = schema.anyOf
    const flat = Array.isArray(nested) && Object.keys(schema).length === 1
    for (const branch of flat ? nested : [schema]) {
      const text = JSON.stringify(branch)
      if (!seen.has(text)) {
        seen.add(text)
        branches.push(branch)
      }
    }
  }
  const nullText = JSON.stringify(NULL)
  if (seen.has(nullText)) {
    branches = [...branches.filter((one) => JSON.stringify(one) !== nullText), NULL]
  }
  const [only] = branches
  if (branches.length === 1 && isSchema(only)) return only
  return { anyOf: branches }
}

function jsonType(value: JsonValue): string {
  if (value === null) return 'null'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return 'string'
}

function qualified(name: Name, imports: ReadonlyMap<string, string>): string {
  const [head = '', ...rest] = name.parts
  const bound = imports.get(head)
  if (bound === undefined && rest.length === 0) {
    const known = UNBOUND.map((space) => `${space}.${head}`).find((one) => KINDS.has(one))
    return known ?? head
  }
  const dotted = [bound ?? head, ...rest].join('.')
  if (dotted.startsWith('typing_extensions.')) {
    return `typing.${dotted.slice('typing_extensions.'.length)}`
  }
  return dotted
}

function forward(text: string): Expression {
  let found: Token[]
  try {
    found = tokens(text.trim())
  } catch (error) {
    logger.debug?.('a string annotation is left unread', error)
    return { kind: 'other', text }
  }
  return readAnnotation(found.filter((one) => CODE.includes(one.kind)))
}

function literal(found: readonly Token[], at: number): [JsonValue, number] | null {
  const one = found[at]
  if (one === undefined) return null
  if (one.kind === TokenKind.STRING) {
    let end = at
    while (found[end]?.kind === TokenKind.STRING) end += 1
    const text = stringConstant(found.slice(at, end))
    return text === null ? null : [text, end]
  }
  if (one.kind === TokenKind.NAME && CONSTANTS.has(one.text)) {
    return [CONSTANTS.get(one.text) ?? null, at + 1]
  }
  const signed = is(one, '-') || is(one, '+')
  const number = signed ? found[at + 1] : one
  if (number?.kind === TokenKind.NUMBER) {
    const value = numberValue(number.text)
    if (value === null) return null
    return [is(one, '-') ? -value : value, at + (signed ? 2 : 1)]
  }
  if (is(one, '[') || is(one, '(')) {
    const shut = closing(found, at)
    const values: JsonValue[] = []
    const parts = splitAtCommas(found.slice(at + 1, shut))
    for (const part of parts) {
      const parsed = literal(part, 0)
      if (parsed?.[1] !== part.length) return null
      values.push(parsed[0])
    }
    const last = found[shut - 1]
    const grouped = parts.length === 1 && !(last !== undefined && is(last, ','))
    if (is(one, '(') && grouped) return [values[0] ?? null, shut + 1]
    return [values, shut + 1]
  }
  if (is(one, '{')) {
    const shut = closing(found, at)
    const held: Record<string, JsonValue> = {}
    for (const part of splitAtCommas(found.slice(at + 1, shut))) {
      const colon = part.findIndex((token, index) => is(token, ':') && depth(part, index) === 0)
      const key = colon > 0 ? literal(part.slice(0, colon), 0) : null
      const value = colon > 0 ? literal(part.slice(colon + 1), 0) : null
      if (
        key === null ||
        value === null ||
        typeof key[0] !== 'string' ||
        key[1] !== colon ||
        value[1] !== part.length - colon - 1
      ) {
        return null
      }
      Object.defineProperty(held, key[0], {
        value: value[0],
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return [held, shut + 1]
  }
  return null
}

function depth(found: readonly Token[], at: number): number {
  let level = 0
  for (const one of found.slice(0, at)) {
    if (one.kind === TokenKind.OP && '([{'.includes(one.text)) level += 1
    else if (one.kind === TokenKind.OP && ')]}'.includes(one.text)) level -= 1
  }
  return level
}

function is(one: Token, text: string): boolean {
  return one.kind === TokenKind.OP && one.text === text
}

function isOther(item: Expression, text: string): boolean {
  return item.kind === 'other' && item.text === text
}

function isSchema(value: JsonValue | undefined): value is Schema {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
