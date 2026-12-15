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

/** What a token of Python source is, as Python's tokenizer names it. Mirrors Python's `TokenKind`. */
export const TokenKind = Object.freeze({
  NAME: 'name',
  NUMBER: 'number',
  STRING: 'string',
  OP: 'op',
  NEWLINE: 'newline',
  INDENT: 'indent',
  DEDENT: 'dedent',
  END: 'end',
})
export type TokenKind = (typeof TokenKind)[keyof typeof TokenKind]

/**
 * One token of Python source: a name normalized as Python normalizes it, a
 * string literal whole, its prefix and quotes included, and empty text for a
 * `NEWLINE`, `INDENT`, `DEDENT` or `END`; `line` counts from 1. Mirrors
 * Python's `Token`.
 */
export interface Token {
  readonly kind: TokenKind
  readonly text: string
  readonly line: number
}

/** A name in an annotation, dotted or not: `typing.Optional`. Mirrors Python's `Name`. */
export interface Name {
  readonly kind: 'name'
  readonly parts: readonly string[]
}

/** A name with its arguments in brackets: `list[str]`. Mirrors Python's `Subscript`. */
export interface Subscript {
  readonly kind: 'subscript'
  readonly value: Name
  readonly items: readonly Expression[]
}

/** Annotations joined with `|`: `int | None`. Mirrors Python's `Union`. */
export interface Union {
  readonly kind: 'union'
  readonly members: readonly Expression[]
}

/** A literal in an annotation: a string, a number, `True`, `False` or `None`. Mirrors Python's `Constant`. */
export interface Constant {
  readonly kind: 'constant'
  readonly value: JsonValue
}

/** An expression the annotation reader leaves unread: `...`, a call, a list. Mirrors Python's `Other`. */
export interface Other {
  readonly kind: 'other'
  readonly text: string
}

export type Expression = Name | Subscript | Union | Constant | Other

/** How a parameter is passed, as `inspect.Parameter` names it. Mirrors Python's `ParameterKind`. */
export const ParameterKind = Object.freeze({
  POSITIONAL_ONLY: 'positional-only',
  POSITIONAL_OR_KEYWORD: 'positional-or-keyword',
  VAR_POSITIONAL: 'var-positional',
  KEYWORD_ONLY: 'keyword-only',
  VAR_KEYWORD: 'var-keyword',
})
export type ParameterKind = (typeof ParameterKind)[keyof typeof ParameterKind]

/**
 * One parameter of a function's signature: its annotation, null when it has
 * none, and its default's tokens, null when it has none. Mirrors Python's
 * `Parameter`.
 */
export interface Parameter {
  readonly name: string
  readonly kind: ParameterKind
  readonly annotation: Expression | null
  readonly default: readonly Token[] | null
}

/**
 * A `def` or `async def` statement at a file's top level: whether a decorator
 * stands above it, its signature, the string literals its body opens with (the
 * docstring Python reads from them; null when the body opens with anything
 * else), and the line its `def` is on. Mirrors Python's `Definition`.
 */
export interface Definition {
  readonly name: string
  readonly awaits: boolean
  readonly decorated: boolean
  readonly parameters: readonly Parameter[]
  readonly docstring: readonly Token[] | null
  readonly line: number
}

/**
 * What a Python file states at its top level: its `def` statements, in order,
 * and each name its `import` statements bind, to the dotted name it binds
 * (`t` to `typing` for `import typing as t`). Mirrors Python's `Module`.
 */
export interface Module {
  readonly definitions: readonly Definition[]
  readonly imports: ReadonlyMap<string, string>
}

/** One function a script file defines, as the command it becomes. */
export interface ScriptFunction {
  /** The function's name in the file. */
  readonly name: string
  /** Its docstring, less the `Args:` section. */
  readonly description: string
  /** The JSON schema of its keyword arguments, read from its signature. */
  readonly inputSchema: Readonly<Record<string, JsonValue>>
  /** It is an `async def`, so a call awaits it. */
  readonly awaits: boolean
  /** Expressions restoring Python containers that JSON represents as arrays. */
  readonly conversions?: ReadonlyMap<string, string>
}

/** What a CLI is built from: a script file and the functions it defines. */
export interface FunctionsSource {
  /** The file's text, a Python program. */
  readonly source: string
  /** Every public function at its top level, in the file's order. */
  readonly functions: readonly ScriptFunction[]
}
