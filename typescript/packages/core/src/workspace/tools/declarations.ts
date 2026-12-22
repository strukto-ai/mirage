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
import { decodedPointer } from '../../core/openapi/spec.ts'
import type { Operation } from './search/types.ts'
import { isRecord } from '../../utils/records.ts'
import { compareCodePoints } from '../../utils/sort.ts'

const LIMIT = 16_384
const NODES = 512
const ENC = new TextEncoder()

function literal(value: unknown): string {
  if (typeof value === 'object' && value !== null) return 'unknown'
  if (typeof value === 'string' && value.length > LIMIT) return 'unknown'
  if (typeof value === 'number' && !Number.isFinite(value)) return 'unknown'
  return JSON.stringify(value)
    .replaceAll('`', '\\u0060')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function member(key: string): string {
  return /^[a-zA-Z_$][\w$]*$/.test(key) ? key : literal(key)
}

function union(parts: string[]): string {
  if (!parts.length || parts.includes('unknown')) return 'unknown'
  return [...new Set(parts)].join(' | ')
}

function intersection(parts: string[]): string {
  const known = [...new Set(parts)].filter((part) => part !== 'unknown')
  if (known.length < 2) return known[0] ?? 'unknown'
  return known.map((part) => (part.includes(' | ') ? `(${part})` : part)).join(' & ')
}

/**
 * What a local `$ref` such as `#/$defs/Page` names in `root`, array indices
 * included; undefined when it names nothing.
 */
export function localTarget(root: JsonObject, ref: unknown): unknown {
  if (typeof ref !== 'string' || !ref.startsWith('#')) return undefined
  const [before, ...parts] = decodedPointer(ref.slice(1)).split('/')
  if (before !== '') return undefined
  let node: unknown = root
  for (const part of parts) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
    if (isRecord(node) && Object.hasOwn(node, key)) node = node[key]
    else if (Array.isArray(node) && /^(0|[1-9][0-9]{0,8})$/.test(key))
      node = (node as unknown[])[Number(key)]
    else return undefined
  }
  return node
}

/** Bound traversal separately from output, even for recursive schemas. */
class Types {
  private left = NODES
  private readonly open: unknown[] = []

  constructor(
    private readonly root: JsonObject,
    // The idle budget: refs and allOf never crowd out plain arguments.
    private spare: number,
  ) {}

  /** A schema with a `$ref` or `allOf`: everything it must match. */
  private composed(schema: Readonly<Record<string, unknown>>, depth: number): string {
    const { $ref: ref, allOf: every, ...own } = schema
    const branches = Array.isArray(every) ? (every as unknown[]).slice() : []
    if (ref !== undefined && ref !== null && !this.open.includes(ref)) {
      branches.unshift(localTarget(this.root, ref))
    }
    const outermost = !this.open.length
    if (outermost) [this.left, this.spare] = [this.spare, this.left]
    this.open.push(ref)
    const parts = branches.slice(0, this.left).map((branch) => this.render(branch, depth + 1))
    this.open.pop()
    if (outermost) [this.left, this.spare] = [this.spare, this.left]
    return intersection([...parts, this.render(own, depth)])
  }

  render(schema: unknown, depth = 0): string {
    if (!isRecord(schema) || depth >= 12 || !this.left) return 'unknown'
    if (Object.hasOwn(schema, '$ref') || Object.hasOwn(schema, 'allOf')) {
      return this.composed(schema, depth)
    }
    this.left--
    if (Object.hasOwn(schema, 'const')) return literal(schema.const)
    for (const key of ['enum', 'oneOf', 'anyOf']) {
      const choices = schema[key]
      if (Array.isArray(choices)) {
        if (choices.length > this.left) return 'unknown'
        if (key === 'enum') {
          this.left -= choices.length
          return union(choices.map(literal))
        }
        return union(choices.map((part) => this.render(part, depth + 1)))
      }
    }
    const kind = schema.type
    if (Array.isArray(kind)) {
      if (kind.length > this.left) return 'unknown'
      return union(
        kind
          .filter((part) => typeof part === 'string')
          .map((part) => this.render({ ...schema, type: part }, depth + 1)),
      )
    }
    if (kind === 'number' || kind === 'integer') return 'number'
    if (kind === 'string' || kind === 'boolean' || kind === 'null') return kind
    if (kind === 'array') return `Array<${this.render(schema.items, depth + 1)}>`
    if (kind !== 'object' && !Object.hasOwn(schema, 'properties')) return 'unknown'
    const props = isRecord(schema.properties) ? schema.properties : {}
    const keys = Object.keys(props)
    if (!keys.length) {
      const value = this.render(schema.additionalProperties, depth + 1)
      return `{ [key: string]: ${value}; }`
    }
    const required = schema.required
    if (keys.length > this.left || (Array.isArray(required) && required.length > NODES))
      return 'unknown'
    const fields: string[] = []
    for (const key of keys.sort(compareCodePoints)) {
      if (key.length > LIMIT) return 'unknown'
      const prop = props[key]
      const note = isRecord(prop) ? prop.description : undefined
      if (typeof note === 'string' && note.slice(0, LIMIT).trim()) {
        fields.push('// ' + note.slice(0, LIMIT).trim().replace(/\s+/g, ' '))
      }
      const optional = Array.isArray(required) && required.includes(key) ? '' : '?'
      fields.push(`${member(key)}${optional}: ${this.render(prop, depth + 1)};`)
    }
    if (fields.some((line) => line.startsWith('//') || line.includes('\n'))) {
      return '{\n  ' + fields.join('\n').replaceAll('\n', '\n  ') + '\n}'
    }
    return '{ ' + fields.join(' ') + ' }'
  }
}

function typeOf(schema: JsonObject): string {
  for (const refs of [NODES, 0]) {
    const text = new Types(schema, refs).render(schema)
    if (ENC.encode(text).length <= LIMIT) return text
  }
  return 'unknown'
}

/** The description and TypeScript call signature in the JavaScript catalog. */
export function declaration(fn: Operation): string {
  const args = typeOf(fn.inputSchema)
  const output = fn.definition?.outputSchema
  let result = 'CallToolResult'
  if (isRecord(output)) result += `<${typeOf(output)}>`
  const description = fn.description.slice(0, LIMIT).trim()
  return (
    (description ? description + '\n\n' : '') +
    'exec tool declaration:\n```ts\n' +
    `declare const tools: { ${member(fn.name)}(args: ${args}): ` +
    `Promise<${result}>; };\n` +
    '```'
  )
}
