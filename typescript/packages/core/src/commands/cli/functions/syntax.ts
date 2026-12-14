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
import { FunctionsError } from './errors.ts'
import { joinedString, numberValue, tokens } from './tokens.ts'
import {
  type Definition,
  type Expression,
  type Module,
  type Parameter,
  ParameterKind,
  type Token,
  TokenKind,
} from './types.ts'

const logger = getLogger('mirage.commands.cli.functions.syntax')

const OPENS = '([{'
const SHUTS = ')]}'
export const CONSTANTS: ReadonlyMap<string, JsonValue> = new Map<string, JsonValue>([
  ['None', null],
  ['True', true],
  ['False', false],
])
const ENDS: readonly TokenKind[] = [TokenKind.NEWLINE, TokenKind.END]

/**
 * What a Python file states at its top level: each `def` and `async def`
 * statement, and the names its `import` statements bind. A statement nested in
 * another, such as a `def` under an `if`, is not read. Throws FunctionsError
 * when the file's tokens do not read or a `def` statement's header is not one
 * Python takes. Mirrors Python's `read_module`.
 */
export function readModule(source: string): Module {
  const found = tokens(source)
  const definitions: Definition[] = []
  const imports = new Map<string, string>()
  let decorated = false
  let at = 0
  while (kindAt(found, at) !== TokenKind.END) {
    const one = tokenAt(found, at)
    if (one.kind === TokenKind.INDENT) {
      throw new FunctionsError(`line ${String(one.line)}: unexpected indent`)
    }
    if (is(one, '@')) {
      decorated = true
      at = statementEnd(found, at)
      continue
    }
    if (is(one, 'def') || (is(one, 'async') && is(tokenAt(found, at + 1), 'def'))) {
      const [definition, next] = readDefinition(found, at, decorated)
      definitions.push(definition)
      at = next
    } else {
      if (is(one, 'import') || is(one, 'from')) bind(found, at, imports)
      at = statementEnd(found, at)
    }
    decorated = false
  }
  return { definitions, imports }
}

/**
 * An annotation's tokens as the expression they state: a name, a subscript, a
 * union with `|`, a literal, or `Other` for anything else. Mirrors Python's
 * `read_annotation`.
 */
export function readAnnotation(found: readonly Token[]): Expression {
  const parsed = union(found, 0)
  if (parsed?.[1] !== found.length) return { kind: 'other', text: text(found) }
  return parsed[0]
}

/**
 * Tokens cut at each comma outside brackets and outside a `lambda`'s
 * parameters, a trailing comma dropped. Mirrors Python's `split_at_commas`.
 */
export function splitAtCommas(found: readonly Token[]): (readonly Token[])[] {
  const parts: (readonly Token[])[] = []
  let at = 0
  while (at < found.length) {
    const end = extent(found, at, [','])
    parts.push(found.slice(at, end))
    at = end + 1
  }
  return parts
}

/**
 * Where the bracket at `at` closes; the tokenizer has refused a file whose
 * brackets do not balance. Mirrors Python's `closing`.
 */
export function closing(found: readonly Token[], at: number): number {
  let depth = 0
  for (let index = at; index < found.length; index += 1) {
    const one = tokenAt(found, index)
    if (one.kind === TokenKind.OP && OPENS.includes(one.text)) depth += 1
    else if (one.kind === TokenKind.OP && SHUTS.includes(one.text)) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return found.length
}

/**
 * The `str` adjacent string literals make, as `joinedString` reads it; null
 * when they make none, or hold an escape it does not decode. Mirrors Python's
 * `string_constant`.
 */
export function stringConstant(found: readonly Token[]): string | null {
  try {
    return joinedString(found)
  } catch (error) {
    logger.debug?.('a string literal is left unread', error)
    return null
  }
}

function readDefinition(found: Token[], start: number, decorated: boolean): [Definition, number] {
  const line = tokenAt(found, start).line
  const awaits = is(tokenAt(found, start), 'async')
  let at = start + (awaits ? 2 : 1)
  const name = tokenAt(found, at)
  if (name.kind !== TokenKind.NAME) throw new FunctionsError(`line ${String(line)}: invalid syntax`)
  at += 1
  if (is(tokenAt(found, at), '[')) at = closing(found, at) + 1
  if (!is(tokenAt(found, at), '(')) throw new FunctionsError(`line ${String(line)}: invalid syntax`)
  const shut = closing(found, at)
  const parameters = readParameters(found.slice(at + 1, shut), line)
  at = shut + 1
  if (is(tokenAt(found, at), '->')) at = extent(found, at + 1, [':'])
  if (!is(tokenAt(found, at), ':')) throw new FunctionsError(`line ${String(line)}: expected ':'`)
  at += 1
  if (kindAt(found, at) !== TokenKind.NEWLINE) {
    const docstring = readDocstring(found, at)
    return [
      { name: name.text, awaits, decorated, parameters, docstring, line },
      statementEnd(found, at),
    ]
  }
  if (kindAt(found, at + 1) !== TokenKind.INDENT) {
    throw new FunctionsError(
      `line ${String(tokenAt(found, at + 1).line)}: expected an indented block`,
    )
  }
  const docstring = readDocstring(found, at + 2)
  return [
    { name: name.text, awaits, decorated, parameters, docstring, line },
    blockEnd(found, at + 1),
  ]
}

function readParameters(found: readonly Token[], line: number): Parameter[] {
  let parameters: Parameter[] = []
  let keywordOnly = false
  for (const part of splitAtCommas(found)) {
    const first = part[0]
    if (first === undefined) throw new FunctionsError(`line ${String(line)}: invalid syntax`)
    if (is(first, '/') && part.length === 1) {
      parameters = parameters.map((one) => ({ ...one, kind: ParameterKind.POSITIONAL_ONLY }))
      continue
    }
    if (is(first, '*') && part.length === 1) {
      keywordOnly = true
      continue
    }
    const star = is(first, '*') || is(first, '**') ? first.text : ''
    const rest = star === '' ? part : part.slice(1)
    const named = rest[0]
    if (named?.kind !== TokenKind.NAME) {
      throw new FunctionsError(`line ${String(line)}: invalid syntax`)
    }
    const annotationEnd = extent(rest, 1, ['='])
    const colon = rest[1]
    const annotation =
      colon !== undefined && is(colon, ':') ? readAnnotation(rest.slice(2, annotationEnd)) : null
    let kind: ParameterKind
    if (star === '*') {
      kind = ParameterKind.VAR_POSITIONAL
      keywordOnly = true
    } else if (star === '**') kind = ParameterKind.VAR_KEYWORD
    else if (keywordOnly) kind = ParameterKind.KEYWORD_ONLY
    else kind = ParameterKind.POSITIONAL_OR_KEYWORD
    const given = annotationEnd < rest.length ? rest.slice(annotationEnd + 1) : null
    parameters.push({ name: named.text, kind, annotation, default: given })
  }
  return parameters
}

function readDocstring(found: readonly Token[], at: number): readonly Token[] | null {
  let end = at
  while (!ENDS.includes(kindAt(found, end)) && !is(tokenAt(found, end), ';')) end += 1
  let statement = found.slice(at, end)
  while (
    statement.length > 1 &&
    is(tokenAt(statement, 0), '(') &&
    closing(statement, 0) === statement.length - 1
  ) {
    statement = statement.slice(1, -1)
  }
  if (statement.length > 0 && statement.every((one) => one.kind === TokenKind.STRING)) {
    return statement
  }
  return null
}

function bind(found: readonly Token[], at: number, imports: Map<string, string>): void {
  let end = at
  while (!ENDS.includes(kindAt(found, end))) end += 1
  let statement: Token[] = []
  for (const one of [...found.slice(at, end), { kind: TokenKind.OP, text: ';', line: 0 }]) {
    if (!is(one, ';')) {
      statement.push(one)
      continue
    }
    const head = statement[0]
    if (head !== undefined && is(head, 'import')) {
      for (const part of splitAtCommas(statement.slice(1))) bindImport(part, imports)
    } else if (head !== undefined && is(head, 'from')) bindFrom(statement, imports)
    statement = []
  }
}

function bindImport(part: readonly Token[], imports: Map<string, string>): void {
  const words = part.map((one) => one.text)
  const alias = words.indexOf('as')
  if (alias >= 0) {
    const bound = words[alias + 1]
    if (bound !== undefined) imports.set(bound, words.slice(0, alias).join(''))
  } else if (words[0] !== undefined) imports.set(words[0], words[0])
}

function bindFrom(statement: readonly Token[], imports: Map<string, string>): void {
  const words = statement.map((one) => one.text)
  const split = words.indexOf('import')
  if (split < 0) return
  const source = words.slice(1, split).join('')
  const names = statement.slice(split + 1).filter((one) => !(is(one, '(') || is(one, ')')))
  for (const part of splitAtCommas(names)) {
    const held = part.map((one) => one.text)
    const first = held[0]
    if (first === undefined || (held.length === 1 && first === '*')) continue
    const bound = held.length === 3 && held[1] === 'as' ? (held[2] ?? first) : first
    imports.set(bound, `${source}.${first}`)
  }
}

function union(found: readonly Token[], at: number): [Expression, number] | null {
  const first = primary(found, at)
  if (first === null) return null
  const members = [first[0]]
  let next = first[1]
  while (next < found.length && is(tokenAt(found, next), '|')) {
    const following = primary(found, next + 1)
    if (following === null) return null
    members.push(following[0])
    next = following[1]
  }
  const only = members[0]
  if (members.length === 1 && only !== undefined) return [only, next]
  return [{ kind: 'union', members }, next]
}

function primary(found: readonly Token[], start: number): [Expression, number] | null {
  const read = atom(found, start)
  if (read === null) return null
  let [value, at] = read
  while (at < found.length) {
    const one = tokenAt(found, at)
    const following = found[at + 1]
    if (is(one, '.') && value.kind === 'name' && following?.kind === TokenKind.NAME) {
      value = { kind: 'name', parts: [...value.parts, following.text] }
      at += 2
    } else if (is(one, '[') || is(one, '(')) {
      const shut = closing(found, at)
      if (is(one, '[') && value.kind === 'name') {
        value = {
          kind: 'subscript',
          value,
          items: splitAtCommas(found.slice(at + 1, shut)).map(readAnnotation),
        }
      } else value = { kind: 'other', text: text(found.slice(start, shut + 1)) }
      at = shut + 1
    } else break
  }
  return [value, at]
}

function atom(found: readonly Token[], at: number): [Expression, number] | null {
  const one = found[at]
  if (one === undefined) return null
  if (one.kind === TokenKind.NAME) {
    if (CONSTANTS.has(one.text)) {
      return [{ kind: 'constant', value: CONSTANTS.get(one.text) ?? null }, at + 1]
    }
    return [{ kind: 'name', parts: [one.text] }, at + 1]
  }
  if (one.kind === TokenKind.STRING) {
    let end = at
    while (kindAt(found, end) === TokenKind.STRING) end += 1
    const value = stringConstant(found.slice(at, end))
    if (value === null) return [{ kind: 'other', text: text(found.slice(at, end)) }, end]
    return [{ kind: 'constant', value }, end]
  }
  const signed = is(one, '-') || is(one, '+')
  const number = signed ? found[at + 1] : one
  if (number?.kind === TokenKind.NUMBER) {
    const value = numberValue(number.text)
    const end = signed ? at + 2 : at + 1
    if (value === null) return [{ kind: 'other', text: text(found.slice(at, end)) }, end]
    return [{ kind: 'constant', value: is(one, '-') ? -value : value }, end]
  }
  if (is(one, '...')) return [{ kind: 'other', text: '...' }, at + 1]
  if (is(one, '(')) {
    const shut = closing(found, at)
    const inside = found.slice(at + 1, shut)
    if (inside.length === 0) return [{ kind: 'other', text: '()' }, shut + 1]
    const parsed = union(inside, 0)
    if (parsed?.[1] !== inside.length) {
      return [{ kind: 'other', text: text(found.slice(at, shut + 1)) }, shut + 1]
    }
    return [parsed[0], shut + 1]
  }
  if (is(one, '[')) {
    const shut = closing(found, at)
    return [{ kind: 'other', text: text(found.slice(at, shut + 1)) }, shut + 1]
  }
  return null
}

function extent(found: readonly Token[], start: number, stops: readonly string[]): number {
  let depth = 0
  let lambdas = 0
  let at = start
  while (at < found.length && !ENDS.includes(kindAt(found, at))) {
    const one = tokenAt(found, at)
    if (one.kind === TokenKind.NAME && one.text === 'lambda') {
      if (depth === 0) lambdas += 1
    } else if (one.kind === TokenKind.OP) {
      if (OPENS.includes(one.text)) depth += 1
      else if (SHUTS.includes(one.text)) {
        if (depth === 0) return at
        depth -= 1
      } else if (depth === 0 && one.text === ':' && lambdas > 0) lambdas -= 1
      else if (depth === 0 && lambdas === 0 && stops.includes(one.text)) return at
    }
    at += 1
  }
  return at
}

function statementEnd(found: readonly Token[], start: number): number {
  let at = start
  while (!ENDS.includes(kindAt(found, at))) at += 1
  if (kindAt(found, at) === TokenKind.NEWLINE) at += 1
  if (kindAt(found, at) === TokenKind.INDENT) return blockEnd(found, at)
  return at
}

function blockEnd(found: readonly Token[], start: number): number {
  let depth = 0
  let at = start
  while (kindAt(found, at) !== TokenKind.END) {
    const kind = kindAt(found, at)
    if (kind === TokenKind.INDENT) depth += 1
    else if (kind === TokenKind.DEDENT) depth -= 1
    at += 1
    if (depth === 0) break
  }
  return at
}

function is(one: Token, word: string): boolean {
  return (one.kind === TokenKind.OP || one.kind === TokenKind.NAME) && one.text === word
}

function text(found: readonly Token[]): string {
  return found.map((one) => one.text).join(' ')
}

function tokenAt(found: readonly Token[], at: number): Token {
  return found[at] ?? { kind: TokenKind.END, text: '', line: 0 }
}

function kindAt(found: readonly Token[], at: number): TokenKind {
  return tokenAt(found, at).kind
}
