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

import { FunctionsError } from './errors.ts'
import { type Token, TokenKind } from './types.ts'

const STRING_START = /(?:[rRuUbBfF]|[rR][bBfF]|[bBfF][rR])?['"]/y
const NUMBER =
  /0[xX](?:_?[0-9a-fA-F])+|0[oO](?:_?[0-7])+|0[bB](?:_?[01])+|(?:[0-9](?:_?[0-9])*\.(?:[0-9](?:_?[0-9])*)?|\.[0-9](?:_?[0-9])*|[0-9](?:_?[0-9])*)(?:[eE][+-]?[0-9](?:_?[0-9])*)?[jJ]?/y
const OPERATOR =
  /\*\*=|\/\/=|>>=|<<=|\.\.\.|->|:=|\*\*|\/\/|<<|>>|<=|>=|==|!=|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|@=|[()[\]{},:;.@=+\-*/%&|^~<>!]/y
const ESCAPE =
  /\\(\n|[\\'"abfnrtv]|[0-7]{1,3}|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|N\{|[\s\S])/g
const SIMPLE_ESCAPES: Readonly<Record<string, string>> = Object.freeze({
  '\n': '',
  '\\': '\\',
  "'": "'",
  '"': '"',
  a: '\x07',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
})
const CLOSES: Readonly<Record<string, string>> = Object.freeze({ ')': '(', ']': '[', '}': '{' })
const SAFE_INTEGER = BigInt(Number.MAX_SAFE_INTEGER)
const NAME_START = /[\p{XID_Start}_]/u
const NAME_GOES_ON = /\p{XID_Continue}/u
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]/u

/**
 * A Python file's tokens, as Python's tokenizer reads them: comments and blank
 * lines dropped, lines joined by a backslash or inside brackets, `NEWLINE` at
 * the end of each logical line, and `INDENT` and `DEDENT` where its
 * indentation changes, a tab reaching the next multiple of 8 columns. Throws
 * FunctionsError for a string that never closes, a bracket that never closes
 * or closes none, an unindent to no outer level, a character after a
 * line-continuation backslash, or a character Python does not take. Mirrors
 * Python's `tokens`.
 */
export function tokens(source: string): Token[] {
  let text = source.replaceAll('\r\n', '\n').replaceAll('\r', '\n')
  if (text.startsWith('﻿')) text = text.slice(1)
  const found: Token[] = []
  const indents = [0]
  const opened: [string, number][] = []
  let line = 1
  let at = 0
  let lineStart = true
  let content = false
  while (at < text.length) {
    if (lineStart && opened.length === 0) {
      const [column, next] = indentation(text, at)
      at = next
      if (at >= text.length) break
      if (text.charAt(at) === '#' || text.charAt(at) === '\n') {
        const stop = text.indexOf('\n', at)
        at = stop < 0 ? text.length : stop + 1
        line += 1
        continue
      }
      lineStart = false
      if (column > top(indents)) {
        indents.push(column)
        found.push({ kind: TokenKind.INDENT, text: '', line })
      }
      while (column < top(indents)) {
        indents.pop()
        found.push({ kind: TokenKind.DEDENT, text: '', line })
      }
      if (column !== top(indents)) {
        throw new FunctionsError(
          `line ${String(line)}: unindent does not match any outer indentation level`,
        )
      }
      continue
    }
    const char = text.charAt(at)
    if (char === ' ' || char === '\t' || char === '\f') at += 1
    else if (char === '#') {
      const stop = text.indexOf('\n', at)
      at = stop < 0 ? text.length : stop
    } else if (char === '\\') {
      if (!text.startsWith('\\\n', at)) {
        throw new FunctionsError(
          `line ${String(line)}: unexpected character after line continuation character`,
        )
      }
      at += 2
      line += 1
    } else if (char === '\n') {
      at += 1
      line += 1
      if (opened.length === 0) {
        if (content) {
          found.push({ kind: TokenKind.NEWLINE, text: '', line: line - 1 })
          content = false
        }
        lineStart = true
      }
    } else {
      content = true
      const [one, end] = token(text, at, line, opened)
      found.push(one)
      line += one.text.split('\n').length - 1
      at = end
    }
  }
  const unclosed = opened[opened.length - 1]
  if (unclosed !== undefined) {
    throw new FunctionsError(`line ${String(unclosed[1])}: '${unclosed[0]}' was never closed`)
  }
  if (content) found.push({ kind: TokenKind.NEWLINE, text: '', line })
  for (let index = 1; index < indents.length; index += 1) {
    found.push({ kind: TokenKind.DEDENT, text: '', line })
  }
  found.push({ kind: TokenKind.END, text: '', line })
  return found
}

/**
 * The value of a string literal's text, as Python reads it: its escapes
 * decoded unless it is raw. Null for a bytes literal or an f-string, which hold
 * no `str` constant. Throws for a `\N{...}` escape, which names a character by
 * the Unicode database this reader does not hold. Mirrors Python's
 * `string_value`.
 */
export function stringValue(text: string): string | null {
  const prefix = (/^[rRuUbBfF]*/.exec(text)?.[0] ?? '').toLowerCase()
  if (prefix.includes('b') || prefix.includes('f')) return null
  const body = text.slice(prefix.length)
  const size = body.startsWith('"""') || body.startsWith("'''") ? 3 : 1
  const inner = body.slice(size, body.length - size)
  return prefix.includes('r') ? inner : inner.replace(ESCAPE, escaped)
}

/**
 * The value of adjacent string literals, joined as Python joins them; null when
 * one is a bytes literal or an f-string. Throws as `stringValue` does. Mirrors
 * Python's `joined_string`.
 */
export function joinedString(found: readonly Token[]): string | null {
  const values = found.map((one) => stringValue(one.text))
  if (values.some((value) => value === null)) return null
  return values.join('')
}

/**
 * The value of a number literal's text, where both hosts hold it exactly: an
 * integer within 2**53 of zero or a finite float. Null for any other, an
 * imaginary one included. Mirrors Python's `number_value`.
 */
export function numberValue(text: string): number | null {
  const plain = text.replaceAll('_', '')
  if (plain.endsWith('j') || plain.endsWith('J')) return null
  const head = plain.slice(0, 2).toLowerCase()
  if (head !== '0x' && head !== '0o' && head !== '0b' && /[.eE]/.test(plain)) {
    const value = Number(plain)
    return Number.isFinite(value) ? value : null
  }
  const whole = BigInt(plain)
  return whole <= SAFE_INTEGER && whole >= -SAFE_INTEGER ? Number(whole) : null
}

function top(indents: readonly number[]): number {
  return indents[indents.length - 1] ?? 0
}

function indentation(text: string, at: number): [number, number] {
  let column = 0
  let look = at
  while (look < text.length) {
    const char = text.charAt(look)
    if (char === ' ') column += 1
    else if (char === '\t') column = (Math.floor(column / 8) + 1) * 8
    else if (char === '\f') column = 0
    else break
    look += 1
  }
  return [column, look]
}

function token(
  text: string,
  at: number,
  line: number,
  opened: [string, number][],
): [Token, number] {
  STRING_START.lastIndex = at
  const start = STRING_START.exec(text)
  if (start !== null) {
    const end = stringEnd(text, at + start[0].length - 1, start[0].toLowerCase(), line)
    return [{ kind: TokenKind.STRING, text: text.slice(at, end), line }, end]
  }
  const single = String.fromCodePoint(text.codePointAt(at) ?? 0)
  if (startsName(single)) {
    const end = nameEnd(text, at)
    const name = text.slice(at, end)
    return [{ kind: TokenKind.NAME, text: ascii(name) ? name : name.normalize('NFKC'), line }, end]
  }
  if ('0123456789.'.includes(single)) {
    NUMBER.lastIndex = at
    const number = NUMBER.exec(text)
    if (number !== null) {
      return [{ kind: TokenKind.NUMBER, text: number[0], line }, at + number[0].length]
    }
  }
  OPERATOR.lastIndex = at
  const operator = OPERATOR.exec(text)
  if (operator === null) {
    const point = (single.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')
    const said =
      single === ' ' || !UNPRINTABLE.test(single)
        ? `invalid character '${single}' (U+${point})`
        : `invalid non-printable character U+${point}`
    throw new FunctionsError(`line ${String(line)}: ${said}`)
  }
  const found = operator[0]
  if ('([{'.includes(found)) opened.push([found, line])
  else if (Object.hasOwn(CLOSES, found)) {
    const last = opened.pop()
    if (last === undefined) throw new FunctionsError(`line ${String(line)}: unmatched '${found}'`)
    const [bracket, where] = last
    if (bracket !== CLOSES[found]) {
      const place = where === line ? '' : ` on line ${String(where)}`
      throw new FunctionsError(
        `line ${String(line)}: closing parenthesis '${found}' does not match opening parenthesis '${bracket}'${place}`,
      )
    }
  }
  return [{ kind: TokenKind.OP, text: found, line }, at + found.length]
}

function stringEnd(text: string, at: number, prefix: string, line: number): number {
  const quote = text.charAt(at)
  const closing = text.startsWith(quote.repeat(3), at) ? quote.repeat(3) : quote
  const formatted = prefix.includes('f')
  const raw = prefix.includes('r')
  let look = at + closing.length
  while (look < text.length) {
    const char = text.charAt(look)
    if (char === '\\') {
      look = escapeEnd(text, look, formatted, raw)
      continue
    }
    if (text.startsWith(closing, look)) return look + closing.length
    if (char === '\n' && closing.length === 1) break
    if (formatted && (char === '{' || char === '}') && text.startsWith(char + char, look)) {
      look += 2
      continue
    }
    look = formatted && char === '{' ? fieldEnd(text, look + 1, line) : look + 1
  }
  const kind = closing.length === 3 ? 'triple-quoted string' : 'string'
  throw new FunctionsError(`line ${String(line)}: unterminated ${kind} literal`)
}

function escapeEnd(text: string, at: number, formatted: boolean, raw: boolean): number {
  const following = text.charAt(at + 1)
  if (formatted && (following === '{' || following === '}')) return at + 1
  if (formatted && !raw && text.startsWith('N{', at + 1)) {
    const stop = text.indexOf('}', at)
    return stop < 0 ? text.length : stop + 1
  }
  return at + 2
}

function fieldEnd(text: string, at: number, line: number): number {
  let depth = 0
  let look = at
  while (look < text.length) {
    const char = text.charAt(look)
    if (char === '#') {
      const stop = text.indexOf('\n', look)
      look = stop < 0 ? text.length : stop + 1
      continue
    }
    if (char === '\\') {
      look += 2
      continue
    }
    if (
      char === "'" ||
      char === '"' ||
      startsName(String.fromCodePoint(text.codePointAt(look) ?? 0))
    ) {
      STRING_START.lastIndex = look
      const start = STRING_START.exec(text)
      look =
        start === null
          ? nameEnd(text, look)
          : stringEnd(text, look + start[0].length - 1, start[0].toLowerCase(), line)
      continue
    }
    if (char === '(' || char === '[' || char === '{') depth += 1
    else if (char === ')' || char === ']' || (char === '}' && depth > 0)) depth -= 1
    else if (char === '}') return look + 1
    else if (char === ':' && depth === 0) return specEnd(text, look + 1, line)
    look += 1
  }
  throw new FunctionsError(`line ${String(line)}: unterminated f-string literal`)
}

function specEnd(text: string, at: number, line: number): number {
  let look = at
  while (look < text.length) {
    const char = text.charAt(look)
    if (char === '\\') look = escapeEnd(text, look, true, true)
    else if (char === '{') look = fieldEnd(text, look + 1, line)
    else if (char === '}') return look + 1
    else look += 1
  }
  throw new FunctionsError(`line ${String(line)}: unterminated f-string literal`)
}

function startsName(single: string): boolean {
  return NAME_START.test(single)
}

function ascii(text: string): boolean {
  for (let at = 0; at < text.length; at += 1) if (text.charCodeAt(at) > 0x7f) return false
  return true
}

function nameEnd(text: string, at: number): number {
  let end = at + String.fromCodePoint(text.codePointAt(at) ?? 0).length
  while (end < text.length) {
    const single = String.fromCodePoint(text.codePointAt(end) ?? 0)
    if (!NAME_GOES_ON.test(single)) break
    end += single.length
  }
  return end
}

function escaped(_match: string, code: string): string {
  const simple = SIMPLE_ESCAPES[code]
  if (simple !== undefined && Object.hasOwn(SIMPLE_ESCAPES, code)) return simple
  if (code === 'N{') throw new Error('a \\N{...} escape')
  if ('01234567'.includes(code.charAt(0))) return String.fromCodePoint(Number.parseInt(code, 8))
  if (code.length > 1) {
    const point = Number.parseInt(code.slice(1), 16)
    if (point > 0x10ffff) throw new Error(`\\${code} is past U+10FFFF`)
    return String.fromCodePoint(point)
  }
  return `\\${code}`
}
