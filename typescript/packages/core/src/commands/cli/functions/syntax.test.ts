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
import { readAnnotation, readModule } from './syntax.ts'
import { joinedString, tokens } from './tokens.ts'
import { type Definition, type Expression, TokenKind } from './types.ts'

const SOURCE = `import typing as t, collections.abc
from typing import (Optional as Maybe, Literal)
from . import sibling

@decorate
def wrapped(x): pass

async def fetch[T](url: str, /, retries: int = 3, *rest: T,
                   key=lambda a, b: a, **extra) -> dict[str, "int"]:
    ("Fetch a page. "
     "Retry on failure.")
    def inner():
        """Not read."""
    return {}

def short(a, *, b=(1, 2)): "One line."; return a

if True:
    def hidden(): pass

class Holder:
    def method(self): pass

def plain(x): return x
`

const signature = (one: Definition | undefined): [string, string, boolean][] =>
  (one?.parameters ?? []).map((parameter) => [
    parameter.name,
    parameter.kind,
    parameter.default !== null,
  ])

describe('readModule', () => {
  it("reads a file's top-level defs and imports", () => {
    const module = readModule(SOURCE)
    expect(module.definitions.map((one) => one.name)).toEqual([
      'wrapped',
      'fetch',
      'short',
      'plain',
    ])
    expect(Object.fromEntries(module.imports)).toEqual({
      t: 'typing',
      collections: 'collections',
      Maybe: 'typing.Optional',
      Literal: 'typing.Literal',
      sibling: '..sibling',
    })
    const [wrapped, fetch, short, plain] = module.definitions
    expect([wrapped?.decorated, fetch?.decorated]).toEqual([true, false])
    expect([fetch?.awaits, short?.awaits]).toEqual([true, false])
    expect(signature(fetch)).toEqual([
      ['url', 'positional-only', false],
      ['retries', 'positional-or-keyword', true],
      ['rest', 'var-positional', false],
      ['key', 'keyword-only', true],
      ['extra', 'var-keyword', false],
    ])
    expect(signature(short)).toEqual([
      ['a', 'positional-or-keyword', false],
      ['b', 'keyword-only', true],
    ])
    expect(joinedString(fetch?.docstring ?? [])).toBe('Fetch a page. Retry on failure.')
    expect(joinedString(short?.docstring ?? [])).toBe('One line.')
    expect([wrapped?.docstring, plain?.docstring]).toEqual([null, null])
  })

  it('keeps the line each def starts on', () => {
    expect(readModule(SOURCE).definitions.map((one) => one.line)).toEqual([6, 8, 16, 24])
  })

  it.each([
    ['  x = 1\n', 'line 1: unexpected indent'],
    ['def 1(): pass\n', 'line 1: invalid syntax'],
    ['def f(x) pass\n', "line 1: expected ':'"],
    ['def f(x):\nreturn x\n', 'line 2: expected an indented block'],
    ['def f(x,,y): pass\n', 'line 1: invalid syntax'],
    ['def f(1): pass\n', 'line 1: invalid syntax'],
    ['def f(**): pass\n', 'line 1: invalid syntax'],
  ])('refuses a header Python does not take (%j)', (source, reason) => {
    expect(() => readModule(source)).toThrow(new FunctionsError(reason))
  })
})

const name = (...parts: string[]): Expression => ({ kind: 'name', parts })

describe('readAnnotation', () => {
  it.each<[string, Expression]>([
    ['str', name('str')],
    ['typing.Optional', name('typing', 'Optional')],
    [
      'dict[str, list[int]]',
      {
        kind: 'subscript',
        value: { kind: 'name', parts: ['dict'] },
        items: [
          name('str'),
          { kind: 'subscript', value: { kind: 'name', parts: ['list'] }, items: [name('int')] },
        ],
      },
    ],
    ['int | None', { kind: 'union', members: [name('int'), { kind: 'constant', value: null }] }],
    ['(int | str)', { kind: 'union', members: [name('int'), name('str')] }],
    ["'int' 'eger'", { kind: 'constant', value: 'integer' }],
    [
      'Literal[-1, True]',
      {
        kind: 'subscript',
        value: { kind: 'name', parts: ['Literal'] },
        items: [
          { kind: 'constant', value: -1 },
          { kind: 'constant', value: true },
        ],
      },
    ],
    [
      'tuple[int, ...]',
      {
        kind: 'subscript',
        value: { kind: 'name', parts: ['tuple'] },
        items: [name('int'), { kind: 'other', text: '...' }],
      },
    ],
    [
      'tuple[()]',
      {
        kind: 'subscript',
        value: { kind: 'name', parts: ['tuple'] },
        items: [{ kind: 'other', text: '()' }],
      },
    ],
    [
      'Callable[[int], str]',
      {
        kind: 'subscript',
        value: { kind: 'name', parts: ['Callable'] },
        items: [{ kind: 'other', text: '[ int ]' }, name('str')],
      },
    ],
    ['make(1)', { kind: 'other', text: 'make ( 1 )' }],
    ['int + 1', { kind: 'other', text: 'int + 1' }],
    ["f'{x}'", { kind: 'other', text: "f'{x}'" }],
    ['(int, str)', { kind: 'other', text: '( int , str )' }],
    ['*Ts', { kind: 'other', text: '* Ts' }],
  ])('reads %s as the expression it states', (text, expression) => {
    const found = tokens(text).filter(
      (one) => one.kind !== TokenKind.NEWLINE && one.kind !== TokenKind.END,
    )
    expect(readAnnotation(found)).toEqual(expression)
  })
})
