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

import type { JsonObject } from '../../types.ts'
import { codePointCount, rstripChars } from '../../stdlib/str.ts'
import { getLogger } from '../../utils/log.ts'
import { UniqueNames } from '../../utils/naming.ts'
import { asArray, asObject, isRecord } from '../../utils/records.ts'
import {
  ANNOTATION_KEYS,
  LITERAL_KEYS,
  MAP_KEYS,
  MAX_INLINE_NODES,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_NODES,
  NODE_CHARS,
  SAFE_NAME,
} from './constants.ts'
import { OpenAPISpecError } from './errors.ts'
import { decodedPointer, pointer, resolved } from './pointer.ts'

const logger = getLogger('mirage.core.openapi.schema')

/** What a property marked so is left out of: a request, or an answer. */
type Mark = 'readOnly' | 'writeOnly'

/** Schemas read past their limit or nested past `MAX_SCHEMA_DEPTH`; its message says which. */
export class TooLarge extends Error {}

/** `name` in the characters every tool API takes, and with a number where another has it. */
function safeName(name: string, names: UniqueNames): string {
  const words = rstripChars(name.replace(/[^a-zA-Z0-9_.-]+/g, '_'), '_').replace(/^_+/, '')
  const base = SAFE_NAME.test(name) ? name : words.slice(0, 60) || 'input'
  return names.give(base, base.slice(0, 60))
}

/**
 * Names as every tool API takes them: letters, digits, `_`, `.` and `-`, at
 * most 64. One that is so already keeps its spelling, and no other becomes it.
 */
export function safeNames(names: readonly string[]): string[] {
  const others = new UniqueNames(new Set(names.filter((name) => SAFE_NAME.test(name))), '_')
  return names.map((name) => (SAFE_NAME.test(name) ? name : safeName(name, others)))
}

/** What a reference calls its type: the last part of its pointer. */
function nameOf(ref: string): string {
  return decodedPointer(ref).split('/').at(-1) ?? ''
}

/** A schema and every member of its `allOf`s: together they describe one object. */
function partsOf(schema: JsonObject): JsonObject[] {
  return [schema, ...asArray(schema.allOf).filter(isRecord).flatMap(partsOf)]
}

function marked(schema: unknown, mark: Mark): boolean {
  return isRecord(schema) && partsOf(schema).some((part) => part[mark] === true)
}

/**
 * Take a read schema's `readOnly` properties out of a request, or its
 * `writeOnly` ones out of an answer, at any depth, and out of what is
 * required there: OpenAPI counts each in the other direction only. A property
 * that some part of an `allOf` declares without the mark stays.
 *
 * @param outer - properties taken out of the object `schema` is a `oneOf` or
 *   `anyOf` branch of.
 */
function dropMarked(schema: unknown, mark: Mark, outer: ReadonlySet<string> = new Set()): void {
  if (!isRecord(schema)) return
  const parts = partsOf(schema)
  const declared = parts.flatMap((part) => Object.entries(asObject(part.properties)))
  const open = new Set(declared.filter(([, prop]) => !marked(prop, mark)).map(([name]) => name))
  const gone = new Set(
    [...outer, ...declared.map(([name]) => name)].filter((name) => !open.has(name)),
  )
  for (const part of parts) {
    const properties = Object.entries(asObject(part.properties)).filter(([name]) => !gone.has(name))
    if (isRecord(part.properties)) part.properties = Object.fromEntries(properties)
    if (Array.isArray(part.required)) {
      part.required = (part.required as unknown[]).filter((name) => !gone.has(String(name)))
      if ((part.required as unknown[]).length === 0) delete part.required
    }
    for (const [, prop] of properties) dropMarked(prop, mark)
    for (const key of ['items', 'additionalProperties', 'not']) dropMarked(part[key], mark)
    for (const key of ['oneOf', 'anyOf'])
      for (const branch of asArray(part[key])) dropMarked(branch, mark, gone)
  }
}

/**
 * Let a read schema be null. One made of others becomes a union with null,
 * its description kept beside it. A plain type lists null, or with
 * `jsonInput` becomes a union too, so its option takes JSON and can send one.
 */
function allowNull(schema: JsonObject, jsonInput: boolean): void {
  if (['$ref', 'allOf', 'oneOf', 'anyOf'].some((key) => key in schema)) {
    const own: JsonObject = {}
    for (const key of Object.keys(schema)) {
      if (ANNOTATION_KEYS.has(key)) continue
      own[key] = schema[key]
      Reflect.deleteProperty(schema, key)
    }
    schema.anyOf = [own, { type: 'null' }]
    return
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(null))
    schema.enum = [...(schema.enum as unknown[]), null]
  if (typeof schema.type !== 'string') return
  if (jsonInput) {
    schema.anyOf = [{ type: schema.type }, { const: null }]
    delete schema.type
  } else schema.type = [schema.type, 'null']
}

/**
 * Translate a read schema's OpenAPI 3.0 and Swagger keywords to JSON
 * Schema's. `json` is how many levels of a JSON body are inputs of their
 * own: 1 for its schema and the properties right under it, none below 0.
 */
function normalizeV30(schema: unknown, json = -1): void {
  if (!isRecord(schema)) return
  for (const child of Object.values(asObject(schema.properties))) normalizeV30(child, json - 1)
  for (const key of ['items', 'additionalProperties', 'not']) normalizeV30(schema[key])
  for (const key of ['allOf', 'oneOf', 'anyOf'])
    for (const branch of asArray(schema[key])) normalizeV30(branch)
  for (const [bound, exclusive] of [
    ['minimum', 'exclusiveMinimum'],
    ['maximum', 'exclusiveMaximum'],
  ] as const) {
    if (typeof schema[exclusive] !== 'boolean') continue
    if (schema[exclusive] && bound in schema) {
      schema[exclusive] = schema[bound]
      Reflect.deleteProperty(schema, bound)
    } else {
      Reflect.deleteProperty(schema, exclusive)
    }
  }
  const nullable = schema.nullable === true || schema['x-nullable'] === true
  delete schema.nullable
  delete schema['x-nullable']
  if (nullable) allowNull(schema, json >= 0)
}

/**
 * Reads one operation's schemas out of a document, as plain JSON Schema and
 * without the properties `mark` keeps out. What a `$ref` points at is written
 * in its place, as some MCP clients follow none, but a type that contains
 * itself is kept once under `$defs`. With `shared` so is every type below an
 * input's own, for an operation that would pass `limit` nodes otherwise. A
 * type the document does not hold is given by its name.
 */
export class SchemaReader {
  /** The nodes read so far. */
  spent = 0
  /** The steps taken so far to see what is marked in types that are only referred to. */
  looked = 0
  private readonly kept: (readonly [string, string])[] = []
  private readonly known = new Map<string, readonly [string, boolean]>()
  private readonly names = new UniqueNames(new Set(), '_')
  /** Whether the document writes OpenAPI 3.0's keywords, which are Swagger's too. */
  private readonly v30: boolean

  constructor(
    private readonly document: JsonObject,
    private readonly mark: Mark,
    private readonly shared: boolean,
    private readonly limit: number,
  ) {
    this.v30 = !/^3\.[1-9]/.test(String(document.openapi))
  }

  /**
   * `schema` read. `levels` is how far below it types are always written in
   * place: 0 for an input's own schema, 1 for a body whose properties are
   * inputs; `json` says such a body is JSON. Throws TooLarge past the limit.
   */
  read(schema: unknown, levels = 0, json = false): JsonObject {
    return this.finished(schema, this.shared ? levels : MAX_SCHEMA_DEPTH, json ? levels : -1)
  }

  /**
   * The types kept under `$defs`, each naming its own there; called once every
   * schema is read. Those nearest an input come first, and from the one that
   * would pass the limit on, each is given by its name, type and description.
   */
  definitions(): Record<string, JsonObject> {
    const defs: [string, JsonObject][] = []
    let full = false
    for (const [ref, name] of this.kept) {
      const schema = pointer(this.document, ref)
      const known = this.kept.length
      try {
        if (!full) defs.push([name, this.finished(schema, -1, -1)])
      } catch (error) {
        if (!(error instanceof TooLarge)) throw error
        full = true
        this.kept.length = known
      }
      if (!full) continue
      const { type, description } = asObject(schema)
      const about = Object.entries({ type, description }).filter(([, v]) => typeof v === 'string')
      defs.push([name, { title: name, ...Object.fromEntries(about) }])
    }
    return Object.fromEntries(defs)
  }

  private finished(schema: unknown, levels: number, json: number): JsonObject {
    const read = asObject(this.expand(schema, levels, [], 0))
    dropMarked(read, this.mark)
    if (this.v30) normalizeV30(read, json)
    return read
  }

  /** The name of a type kept under `$defs`, and whether it has the mark, which is then its property's too. */
  private keep(ref: string, type: unknown): readonly [string, boolean] {
    let known = this.known.get(ref)
    if (known === undefined) {
      known = [safeName(nameOf(ref), this.names), this.hasMark(type)]
      this.known.set(ref, known)
      this.kept.push([ref, known[0]])
    }
    return known
  }

  /** Count a step of looking through types. Throws TooLarge past `MAX_SCHEMA_NODES` of them. */
  private readonly step = (): void => {
    this.looked += 1
    if (this.looked > MAX_SCHEMA_NODES)
      throw new TooLarge(`its schemas are made of more than ${String(MAX_SCHEMA_NODES)} others`)
  };

  /** What a type is made of, as the document writes it: itself and every member of its `allOf`s, each with its references followed. */
  private *madeOf(type: unknown): Generator<JsonObject> {
    const parts = [type]
    const seen = new Set<JsonObject>()
    for (const part of parts) {
      this.step()
      if (!isRecord(part) || seen.has(part)) continue
      seen.add(part)
      let read = part
      try {
        read = resolved(this.document, part, this.step)
      } catch (error) {
        if (!(error instanceof OpenAPISpecError)) throw error
        logger.debug?.(`a type is made of one the document lacks: ${error.message}`)
      }
      yield read
      for (const member of asArray(read.allOf)) parts.push(member)
    }
  }

  /** Whether a type, or one it is made of, has the mark. */
  private hasMark(type: unknown): boolean {
    for (const part of this.madeOf(type)) if (part[this.mark] === true) return true
    return false
  }

  /** Whether a type has a property of this name only with the mark. */
  private leavesOut(type: unknown, name: string): boolean {
    let marked = false
    for (const part of this.madeOf(type)) {
      const properties = asObject(part.properties)
      if (!Object.hasOwn(properties, name)) continue
      if (!this.hasMark(properties[name])) return false
      marked = true
    }
    return marked
  }

  /** `read`, a type as read, without what it requires that one it only refers to leaves out. */
  private asked(type: unknown, read: JsonObject): JsonObject {
    const parts = partsOf(read)
    if (!parts.some((part) => '$ref' in part)) return read
    for (const part of parts) {
      if (!Array.isArray(part.required)) continue
      part.required = part.required.filter((name) => !this.leavesOut(type, String(name)))
      if ((part.required as unknown[]).length === 0) delete part.required
    }
    return read
  }

  /**
   * Charge one node, and one more per `NODE_CHARS` of a string or of a
   * mapping's keys: every operation keeps its own copy.
   */
  private spend(node: unknown): void {
    let chars = 0
    if (typeof node === 'string') chars = codePointCount(node)
    else if (isRecord(node)) for (const key of Object.keys(node)) chars += codePointCount(key)
    this.spent += 1 + Math.floor(chars / NODE_CHARS)
    if (this.spent > this.limit) {
      throw new TooLarge(`its schemas expand past ${String(this.limit)} nodes`)
    }
  }

  /** Charge every node of instance data, kept as written. */
  private spendAll(value: unknown): void {
    const stack = [value]
    while (stack.length > 0) {
      const node = stack.pop()
      this.spend(node)
      for (const item of Array.isArray(node) ? (node as unknown[]) : Object.values(asObject(node)))
        stack.push(item)
    }
  }

  /**
   * `node` with its references read, the keys beside one kept over its
   * target's. `stack` holds each reference being written in place with the
   * level it was met at: met again further down it is a type within itself,
   * and at the same level, as by an `allOf` of its own, it adds nothing.
   * `part` is whether it is one that another type is made of, which is then
   * the one that says what is asked for.
   */
  private expand(
    node: unknown,
    levels: number,
    stack: readonly (readonly [string, number])[],
    depth: number,
    part = false,
  ): unknown {
    this.spend(node)
    if (depth > MAX_SCHEMA_DEPTH) {
      throw new TooLarge(`its schemas nest past ${String(MAX_SCHEMA_DEPTH)} levels`)
    }
    if (Array.isArray(node))
      return (node as unknown[]).map((item) => this.expand(item, levels, stack, depth + 1, part))
    if (!isRecord(node)) return node
    const own: JsonObject = Object.fromEntries(
      Object.entries(node)
        .filter(([key]) => key !== '$ref')
        .map(([key, value]) => [key, this.child(key, value, levels, stack, depth)]),
    )
    const whole = (read: JsonObject): JsonObject => (part ? read : this.asked(node, read))
    if (!('$ref' in node)) return whole(own)
    const ref = String(node.$ref)
    let target: unknown
    try {
      target = pointer(this.document, node.$ref)
    } catch (error) {
      logger.debug?.(`giving a type by its name: ${String(error)}`)
      return { title: nameOf(ref), ...own }
    }
    const open = stack.find(([name]) => name === ref)
    if (open?.[1] === levels) return own
    if (open !== undefined || levels < 0) {
      const [name, marked] = this.keep(ref, target)
      const mark = marked ? { [this.mark]: true } : {}
      return whole({ ...mark, ...own, $ref: `#/$defs/${name}` })
    }
    const inlined = this.expand(target, levels, [...stack, [ref, levels]], depth + 1, true)
    return isRecord(inlined) ? whole({ ...inlined, ...own }) : inlined
  }

  /**
   * One keyword's value: instance data (`example`, `default`, ...) is kept as
   * written, and a property map's names are names, never keywords.
   */
  private child(
    key: string,
    value: unknown,
    levels: number,
    stack: readonly (readonly [string, number])[],
    depth: number,
  ): unknown {
    if (LITERAL_KEYS.has(key) || key.startsWith('x-')) {
      this.spendAll(value)
      return value
    }
    const below = key === 'allOf' ? levels : Math.max(levels - 1, -1)
    if (!MAP_KEYS.has(key) || !isRecord(value))
      return this.expand(value, below, stack, depth + 1, key === 'allOf')
    this.spend(value)
    return Object.fromEntries(
      Object.entries(value).map(([name, schema]) => [
        name,
        this.expand(schema, below, stack, depth + 1),
      ]),
    )
  }
}

/**
 * What `make` builds from the schemas of one operation's request (`mark` is
 * `readOnly`) or answer (`writeOnly`), at most `limit` nodes of them, which
 * `budget` is charged for. Every type is written in place, or, where that
 * takes more than `MAX_INLINE_NODES`, kept once under `$defs`. Throws TooLarge
 * for schemas past the limit even so.
 */
export function readSchemas<T>(
  document: JsonObject,
  mark: Mark,
  budget: { left: number },
  limit: number,
  make: (reader: SchemaReader) => T,
): T {
  let reader = new SchemaReader(document, mark, false, Math.min(MAX_INLINE_NODES, limit))
  try {
    return make(reader)
  } catch (error) {
    if (!(error instanceof TooLarge)) throw error
    reader = new SchemaReader(document, mark, true, limit)
    return make(reader)
  } finally {
    budget.left -= reader.spent + reader.looked
  }
}
