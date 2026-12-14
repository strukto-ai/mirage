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
import { FunctionsError } from './errors.ts'
import type { ScriptFunction } from './types.ts'

const HEADER = /^(async[ \t]+)?def[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t]*\(/gm
const SECTION = /^[A-Z][A-Za-z ]*:$/
const ARGUMENT = /^([A-Za-z_][A-Za-z0-9_]*)[ \t]*(?:\([^)]*\))?[ \t]*:[ \t]*(.*)$/
const OPEN = '([{'
const CLOSE = ')]}'
const SCALARS: Readonly<Record<string, string>> = {
  str: 'string',
  int: 'integer',
  float: 'number',
  bool: 'boolean',
}
const LISTS = ['list', 'List']
const OBJECTS = ['dict', 'Dict']

/**
 * Where the bracket open at `start` closes, in source whose string literals
 * and comments are blanked (`masked`); -1 when it never does. Mirrors
 * Python's `closing`.
 */
export function closing(text: string, start: number): number {
  let depth = 0
  for (let at = start; at < text.length; at += 1) {
    const char = text.charAt(at)
    if (OPEN.includes(char)) depth += 1
    else if (CLOSE.includes(char)) {
      depth -= 1
      if (depth === 0) return at
    }
  }
  return -1
}

/**
 * Where a function's header ends: the first `:` from `start` outside
 * brackets, past a return annotation such as `Annotated[str, {"x": 1}]`, in
 * source blanked as `closing` reads it; -1 when there is none. Mirrors
 * Python's `header_colon`.
 */
export function headerColon(text: string, start: number): number {
  let depth = 0
  for (let at = start; at < text.length; at += 1) {
    const char = text.charAt(at)
    if (OPEN.includes(char)) depth += 1
    else if (CLOSE.includes(char)) depth -= 1
    else if (char === ':' && depth === 0) return at
  }
  return -1
}

/**
 * The index past the string literal that opens at `start`, a triple-quoted
 * one included; -1 when it never closes. Mirrors Python's `quoted`.
 */
export function quoted(text: string, start: number): number {
  const one = text.charAt(start)
  const quote = text.startsWith(one.repeat(3), start) ? one.repeat(3) : one
  let at = start + quote.length
  while (at < text.length) {
    if (text.charAt(at) === '\\') {
      at += 2
      continue
    }
    if (text.startsWith(quote, at)) return at + quote.length
    at += 1
  }
  return -1
}

/**
 * The source with each comment blanked to spaces, and with `strings` each
 * string literal too, its newlines kept: what is left reads as code alone,
 * at the same offsets. Mirrors Python's `masked`.
 */
export function masked(source: string, strings: boolean): string {
  // By UTF-16 unit, as `charAt` and `indexOf` count.
  const out = Array.from({ length: source.length }, (_, index) => source.charAt(index))
  let at = 0
  while (at < source.length) {
    const char = source.charAt(at)
    if (char === '#') {
      const found = source.indexOf('\n', at)
      const stop = found < 0 ? source.length : found
      for (let index = at; index < stop; index += 1) out[index] = ' '
      at = stop
      continue
    }
    if (char === '"' || char === "'") {
      const end = quoted(source, at)
      const stop = end < 0 ? source.length : end
      if (strings) {
        for (let index = at; index < stop; index += 1) {
          if (out[index] !== '\n') out[index] = ' '
        }
      }
      at = stop
      continue
    }
    at += 1
  }
  return out.join('')
}

/**
 * `text` cut at each `mark` that sits outside brackets and quoted text.
 * Mirrors Python's `split`.
 */
export function split(text: string, mark: string): string[] {
  const parts: string[] = []
  let depth = 0
  let last = 0
  let at = 0
  while (at < text.length) {
    const char = text.charAt(at)
    if (char === '"' || char === "'") {
      const end = quoted(text, at)
      at = end < 0 ? text.length : end
      continue
    }
    if (OPEN.includes(char)) depth += 1
    else if (CLOSE.includes(char)) depth -= 1
    else if (char === mark && depth === 0) {
      parts.push(text.slice(last, at))
      last = at + 1
    }
    at += 1
  }
  parts.push(text.slice(last))
  return parts
}

/**
 * The JSON schema a parameter's annotation states: `str`, `int`, `float`
 * and `bool` as their JSON types, a `list` as an array of what it holds, a
 * `dict` as an object, and anything else as any value. `None` beside one
 * type, or `Optional` around it, is set aside. Mirrors Python's
 * `schema_of`.
 */
export function schemaOf(annotation: string): Record<string, JsonValue> {
  let plain = annotation.trim()
  if (plain.startsWith('Optional[') && plain.endsWith(']'))
    plain = plain.slice('Optional['.length, -1).trim()
  const kept = split(plain, '|')
    .map((kind) => kind.trim())
    .filter((kind) => kind !== 'None')
  const kind = kept[0]
  if (kept.length !== 1 || kind === undefined) return {}
  const scalar = Object.hasOwn(SCALARS, kind) ? SCALARS[kind] : undefined
  if (scalar !== undefined) return { type: scalar }
  const bracket = kind.indexOf('[')
  const head = bracket < 0 ? kind : kind.slice(0, bracket)
  if (LISTS.includes(head)) {
    if (bracket < 0) return { type: 'array' }
    return { type: 'array', items: schemaOf(kind.slice(bracket + 1, -1)) }
  }
  if (OBJECTS.includes(head)) return { type: 'object' }
  return {}
}

/**
 * The text of the string literal a function's body opens with, its lines
 * cleaned as Python's `inspect.cleandoc` cleans them; empty when the body
 * opens with anything else. Mirrors Python's `docstring`.
 */
export function docstring(body: string): string {
  const opened = /^\s*[rRuU]?(?=["'])/.exec(body)
  if (opened === null) return ''
  const start = opened[0].length
  const end = quoted(body, start)
  if (end < 0) return ''
  const quote = body.startsWith(body.charAt(start).repeat(3), start) ? 3 : 1
  const lines = body
    .slice(start + quote, end - quote)
    .replaceAll('\t', '        ')
    .split('\n')
  const indents = lines
    .slice(1)
    .filter((line) => line.trim() !== '')
    .map((line) => line.length - line.trimStart().length)
  const margin = indents.length === 0 ? 0 : Math.min(...indents)
  const cleaned = [
    (lines[0] ?? '').trim(),
    ...lines.slice(1).map((line) => line.slice(margin).trimEnd()),
  ]
  return cleaned.join('\n').trim()
}

/**
 * A docstring's own description, the text above its first section, and what
 * its `Args:` section says of each argument, a line that continues one
 * joined to it. Mirrors Python's `described`.
 */
export function described(doc: string): [string, Record<string, string>] {
  const lines = doc.split('\n')
  const found = lines.findIndex((line) => SECTION.test(line))
  const first = found < 0 ? lines.length : found
  const notes: Record<string, string> = {}
  let current = ''
  let inside = false
  for (const line of lines.slice(first)) {
    if (SECTION.test(line)) {
      inside = line === 'Args:'
      current = ''
      continue
    }
    if (!inside || line.trim() === '') continue
    const entry = ARGUMENT.exec(line.trim())
    const indent = line.length - line.trimStart().length
    if (entry !== null && indent <= 4) {
      current = entry[1] ?? ''
      notes[current] = (entry[2] ?? '').trim()
    } else if (current !== '') {
      notes[current] = `${notes[current] ?? ''} ${line.trim()}`.trim()
    }
  }
  return [lines.slice(0, first).join('\n').trim(), notes]
}

function halves(text: string, mark: string): [string, string] {
  const [first, ...rest] = split(text, mark)
  return [first ?? '', rest.join(mark)]
}

/**
 * Every public function a Python file defines at its top level, as the
 * command it becomes, held to what an MCP server asks of a tool.
 *
 * A function is a `def` or `async def` that opens a line outside a string;
 * one whose name opens with `_` is the file's own. Its docstring is the
 * tool's description, and it must have one. Each parameter is a keyword
 * argument: its annotation gives the type, a default makes it optional, and
 * the docstring's `Args:` section describes it. A parameter named with a
 * leading `_`, as the MCP SDK refuses one, and a positional-only one, which a
 * call by keyword cannot reach, are refused. Throws FunctionsError for no
 * function, one defined twice, one with no docstring, a header that never
 * closes, a `*args`, `**kwargs`, positional-only or `_` parameter, or an
 * `Args:` entry for no parameter. Mirrors Python's `scan`.
 */
export function scan(source: string): ScriptFunction[] {
  const code = masked(source, true)
  const bare = masked(source, false)
  const found = new Map<string, ScriptFunction>()
  for (const header of code.matchAll(HEADER)) {
    const name = header[2] ?? ''
    if (name.startsWith('_')) continue
    if (found.has(name)) throw new FunctionsError(`function '${name}' is defined twice`)
    const open = header.index + header[0].length
    const end = closing(code, open - 1)
    const colon = end < 0 ? -1 : headerColon(code, end + 1)
    if (colon < 0) throw new FunctionsError(`function '${name}': its header never closes`)
    const [doc, notes] = described(docstring(bare.slice(colon + 1)))
    if (doc === '') {
      throw new FunctionsError(
        `function '${name}' has no docstring: its first line is the description an agent reads`,
      )
    }
    const properties: Record<string, JsonValue> = {}
    const required: string[] = []
    for (const parameter of split(bare.slice(open, end), ',')) {
      const text = parameter.trim()
      if (text === '' || text === '*') continue
      if (text === '/') {
        throw new FunctionsError(
          `function '${name}': takes named arguments only, not positional-only ones`,
        )
      }
      if (text.startsWith('*'))
        throw new FunctionsError(`function '${name}': takes named arguments only, not ${text}`)
      const [named, fallback] = halves(text, '=')
      const [key, annotation] = halves(named.trim(), ':').map((part) => part.trim()) as [
        string,
        string,
      ]
      if (key.startsWith('_'))
        throw new FunctionsError(`function '${name}': parameter '${key}' starts with '_'`)
      const schema = schemaOf(annotation)
      const note = Object.hasOwn(notes, key) ? notes[key] : undefined
      if (note !== undefined) schema.description = note
      properties[key] = schema
      if (fallback.trim() === '') required.push(key)
    }
    const stray = Object.keys(notes).find((key) => !Object.hasOwn(properties, key))
    if (stray !== undefined) {
      throw new FunctionsError(
        `function '${name}': its docstring describes '${stray}', which it does not take`,
      )
    }
    found.set(name, {
      name,
      description: doc,
      inputSchema: {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required } : {}),
      },
      awaits: header[1] !== undefined,
    })
  }
  if (found.size === 0) throw new FunctionsError('the file defines no functions')
  return [...found.values()]
}
