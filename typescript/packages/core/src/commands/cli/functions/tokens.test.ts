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

import { describe, expect, it } from 'vitest'
import { FunctionsError } from './errors.ts'
import { joinedString, numberValue, stringValue, tokens } from './tokens.ts'
import { TokenKind } from './types.ts'

const shape = (source: string): [string, string, number][] =>
  tokens(source).map((one) => [one.kind, one.text, one.line])

describe('tokens', () => {
  it('reads a program as Python tokenizes it', () => {
    const source =
      'def f(a,  # a comment\n' +
      '      b):\n' +
      '\n' +
      '    # only a comment\n' +
      '    x = 1 + \\\n' +
      '        2\n' +
      '    return x\n' +
      'y = 3'
    expect(shape(source)).toEqual([
      ['name', 'def', 1],
      ['name', 'f', 1],
      ['op', '(', 1],
      ['name', 'a', 1],
      ['op', ',', 1],
      ['name', 'b', 2],
      ['op', ')', 2],
      ['op', ':', 2],
      ['newline', '', 2],
      ['indent', '', 5],
      ['name', 'x', 5],
      ['op', '=', 5],
      ['number', '1', 5],
      ['op', '+', 5],
      ['number', '2', 6],
      ['newline', '', 6],
      ['name', 'return', 7],
      ['name', 'x', 7],
      ['newline', '', 7],
      ['dedent', '', 8],
      ['name', 'y', 8],
      ['op', '=', 8],
      ['number', '3', 8],
      ['newline', '', 8],
      ['end', '', 8],
    ])
  })

  it('takes a tab to the next multiple of eight columns', () => {
    const kinds = tokens('if x:\n\tif y:\n\t\tpass\n        z\n').map((one) => one.kind)
    expect(kinds.filter((kind) => kind === TokenKind.INDENT)).toHaveLength(2)
    expect(kinds.filter((kind) => kind === TokenKind.DEDENT)).toHaveLength(2)
  })

  it('starts a column over after a form feed in indentation', () => {
    const kinds = tokens('if x:\n\f    y\n').map((one) => one.kind)
    expect(kinds.filter((kind) => kind === TokenKind.INDENT)).toHaveLength(1)
  })

  it('normalizes a name as Python normalizes it', () => {
    const names = tokens('ﬁle = café\n𝔘 = 1\n')
      .filter((one) => one.kind === TokenKind.NAME)
      .map((one) => one.text)
    expect(names).toEqual(['file', 'café', 'U'])
  })

  it.each([
    "'a'",
    '"a\\"b"',
    "'''a\n'b'\n'''",
    'rb"\\d"',
    "Rb'x'",
    'f"{x!r:>{width}}"',
    'f"{value  # user\'s label\n}"',
    'f"{value:#{width  # } ignored\n}x}"',
    'f"{row["#"]:#x}"',
    'f"{d["k"]}"',
    `f'{f"{y}"}'`,
    'rf"\\bmod\\s+({name})\\s*\\{{"',
    'f"\\N{BULLET} {x}"',
    'f"{{literal}} {x}"',
    'f"{\'a\\nb\'}"',
    "u'x'",
  ])('reads a string literal as one token whole (%s)', (literal) => {
    const found = tokens(`value = ${literal}\n`)
    expect(found[2]?.text).toBe(literal)
    expect(found[3]?.kind).toBe(TokenKind.NEWLINE)
  })

  it.each([
    ["x = 'open\n", 'line 1: unterminated string literal'],
    ['x = """open\n\n', 'line 1: unterminated triple-quoted string literal'],
    ['x = (1,\n2\n', "line 1: '(' was never closed"],
    ['x = 1)\n', "line 1: unmatched ')'"],
    ['x = (1]\n', "line 1: closing parenthesis ']' does not match opening parenthesis '('"],
    [
      'x = (1,\n2]\n',
      "line 2: closing parenthesis ']' does not match opening parenthesis '(' on line 1",
    ],
    ['if x:\n        y\n    z\n', 'line 3: unindent does not match any outer indentation level'],
    ['x = 1 \\ 2\n', 'line 1: unexpected character after line continuation character'],
    ['x = 1 $ 2\n', "line 1: invalid character '$' (U+0024)"],
    ['x = 1\u00a0+ 2\n', 'line 1: invalid non-printable character U+00A0'],
    ['x = f"{a', 'line 1: unterminated f-string literal'],
    ['x = f"{a:', 'line 1: unterminated f-string literal'],
    ['x = f"{value # }"', 'line 1: unterminated f-string literal'],
  ])('refuses a file Python cannot tokenize (%j)', (source, reason) => {
    expect(() => tokens(source)).toThrow(new FunctionsError(reason))
  })
})

describe('stringValue', () => {
  it.each([
    ["'plain'", 'plain'],
    ["'tab\\there, quote \\' and \\\" too'", 'tab\there, quote \' and " too'],
    ["'\\101\\x41\\u00e9\\U0001F600'", 'AAé😀'],
    ["'keeps \\q and \\8'", 'keeps \\q and \\8'],
    ["'joined \\\nline'", 'joined line'],
    ["r'\\d+\\n'", '\\d+\\n'],
    ["u'x'", 'x'],
    ['"""multi\nline"""', 'multi\nline'],
  ])('reads %j as Python reads it', (literal, value) => {
    expect(stringValue(literal)).toBe(value)
  })

  it('holds no str for a bytes literal or an f-string', () => {
    expect(stringValue("b'x'")).toBeNull()
    expect(stringValue("f'{x}'")).toBeNull()
    expect(stringValue("Rb'x'")).toBeNull()
  })

  it('does not decode a named escape', () => {
    expect(() => stringValue("'\\N{BULLET}'")).toThrow('a \\N{...} escape')
    expect(stringValue("r'\\N{BULLET}'")).toBe('\\N{BULLET}')
  })

  it('joins adjacent strings, and a bytes one holds no str', () => {
    expect(joinedString(tokens("'a' \"b\" '''c'''\n").slice(0, 3))).toBe('abc')
    expect(joinedString(tokens("'a' b'b'\n").slice(0, 2))).toBeNull()
  })
})

describe('numberValue', () => {
  it.each([
    ['0', 0],
    ['1_000', 1000],
    ['0x1F', 31],
    ['0o17', 15],
    ['0b101', 5],
    ['1.5', 1.5],
    ['.5', 0.5],
    ['1e16', 1e16],
    ['1_0.5e-3', 0.0105],
    [String(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER],
    ['9007199254740992', null],
    ['1e999', null],
    ['2j', null],
  ])('reads %s as a value both hosts hold exactly', (literal, value) => {
    expect(numberValue(literal)).toBe(value)
  })
})
