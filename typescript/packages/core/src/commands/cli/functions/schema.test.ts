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
import type { JsonValue } from '../../../types.ts'
import { literalValue, schemaOf } from './schema.ts'
import { readModule } from './syntax.ts'
import { tokens } from './tokens.ts'
import { TokenKind } from './types.ts'

const IMPORTS =
  'import typing\n' +
  'import typing as t\n' +
  'import collections.abc\n' +
  'from collections import abc\n' +
  'from typing import Annotated, Any, Dict, FrozenSet, Iterable, List, ' +
  'Literal, Mapping, MutableMapping, Optional, Sequence, Set, Tuple, Union\n'

function parameterSchema(source: string): Record<string, JsonValue> {
  const module = readModule(source)
  const parameter = module.definitions[0]?.parameters[0]
  if (parameter === undefined) throw new Error('no parameter')
  const schema = schemaOf(parameter.annotation, module.imports)
  if (parameter.default !== null) {
    const value = literalValue(parameter.default)
    if (value !== undefined) schema.default = value
  }
  return schema
}

describe('schemaOf', () => {
  // The schema the MCP Python SDK publishes for each annotation, less its titles;
  // the Python twin checks these against the SDK itself.
  it.each([
    ['str', null, { type: 'string' }],
    ['int', null, { type: 'integer' }],
    ['float', null, { type: 'number' }],
    ['bool', null, { type: 'boolean' }],
    ['list', null, { type: 'array', items: {} }],
    ['list[int]', null, { type: 'array', items: { type: 'integer' } }],
    [
      'List[list[str]]',
      null,
      { type: 'array', items: { type: 'array', items: { type: 'string' } } },
    ],
    ['dict', null, { type: 'object', additionalProperties: true }],
    ['dict[str, int]', null, { type: 'object', additionalProperties: { type: 'integer' } }],
    ['Dict[str, Any]', null, { type: 'object', additionalProperties: true }],
    ['Mapping[str, float]', null, { type: 'object', additionalProperties: { type: 'number' } }],
    [
      'MutableMapping[str, bool]',
      null,
      { type: 'object', additionalProperties: { type: 'boolean' } },
    ],
    ['tuple', null, { type: 'array', items: {} }],
    ['tuple[int, ...]', null, { type: 'array', items: { type: 'integer' } }],
    [
      'tuple[int, str]',
      null,
      {
        type: 'array',
        prefixItems: [{ type: 'integer' }, { type: 'string' }],
        minItems: 2,
        maxItems: 2,
      },
    ],
    ['tuple[()]', null, { type: 'array', minItems: 0, maxItems: 0 }],
    ['Tuple[int, ...]', null, { type: 'array', items: { type: 'integer' } }],
    ['set[str]', null, { type: 'array', items: { type: 'string' }, uniqueItems: true }],
    ['frozenset[int]', null, { type: 'array', items: { type: 'integer' }, uniqueItems: true }],
    ['Set[int]', null, { type: 'array', items: { type: 'integer' }, uniqueItems: true }],
    ['FrozenSet[str]', null, { type: 'array', items: { type: 'string' }, uniqueItems: true }],
    ['Sequence[str]', null, { type: 'array', items: { type: 'string' } }],
    ['Iterable[int]', null, { type: 'array', items: { type: 'integer' } }],
    ['collections.abc.Sequence[int]', null, { type: 'array', items: { type: 'integer' } }],
    ['abc.Mapping[str, str]', null, { type: 'object', additionalProperties: { type: 'string' } }],
    ['str | None', 'None', { anyOf: [{ type: 'string' }, { type: 'null' }], default: null }],
    ['None | int', 'None', { anyOf: [{ type: 'integer' }, { type: 'null' }], default: null }],
    ['Optional[bool]', 'None', { anyOf: [{ type: 'boolean' }, { type: 'null' }], default: null }],
    ['int | str', null, { anyOf: [{ type: 'integer' }, { type: 'string' }] }],
    [
      'Union[None, int, str]',
      'None',
      { anyOf: [{ type: 'integer' }, { type: 'string' }, { type: 'null' }], default: null },
    ],
    [
      'Optional[int | str]',
      'None',
      { anyOf: [{ type: 'integer' }, { type: 'string' }, { type: 'null' }], default: null },
    ],
    [
      'typing.Optional[int]',
      'None',
      { anyOf: [{ type: 'integer' }, { type: 'null' }], default: null },
    ],
    ['t.Optional[int]', 'None', { anyOf: [{ type: 'integer' }, { type: 'null' }], default: null }],
    ['t.List[str]', null, { type: 'array', items: { type: 'string' } }],
    ["Literal['a', 'b']", "'a'", { type: 'string', enum: ['a', 'b'], default: 'a' }],
    ['Literal[1, 2]', '1', { type: 'integer', enum: [1, 2], default: 1 }],
    ["Literal['only']", "'only'", { type: 'string', const: 'only', default: 'only' }],
    ["Literal['a', 1]", "'a'", { enum: ['a', 1], default: 'a' }],
    ['Literal[True]', 'True', { type: 'boolean', const: true, default: true }],
    ['Literal[None]', 'None', { type: 'null', const: null, default: null }],
    ["Literal['a', None]", 'None', { enum: ['a', null], default: null }],
    ['Literal[-1, 2]', '-1', { type: 'integer', enum: [-1, 2], default: -1 }],
    [
      "Optional[Literal['a', 'b']]",
      'None',
      { anyOf: [{ type: 'string', enum: ['a', 'b'] }, { type: 'null' }], default: null },
    ],
    ["Annotated[int, 'n']", '1', { type: 'integer', default: 1 }],
    ["Annotated[list[str], 'tags']", null, { type: 'array', items: { type: 'string' } }],
    ['Any', null, {}],
    ['object', null, {}],
    ["'int'", null, { type: 'integer' }],
    ["'int | None'", 'None', { anyOf: [{ type: 'integer' }, { type: 'null' }], default: null }],
    ["list['int']", null, { type: 'array', items: { type: 'integer' } }],
    ['Optional[Any]', 'None', { anyOf: [{}, { type: 'null' }], default: null }],
    ['Union[int, Any]', null, { anyOf: [{ type: 'integer' }, {}] }],
    ['int | int', null, { type: 'integer' }],
    [
      'Optional[dict]',
      'None',
      { anyOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }], default: null },
    ],
    ['str', "'a=b, (c)'", { type: 'string', default: 'a=b, (c)' }],
    ['float', '1.5', { type: 'number', default: 1.5 }],
    ['float', '1e16', { type: 'number', default: 1e16 }],
    ['int', '-2', { type: 'integer', default: -2 }],
    ['int', '0x1F', { type: 'integer', default: 31 }],
    ['bool', 'False', { type: 'boolean', default: false }],
    ['list[int]', '[1, 2]', { type: 'array', items: { type: 'integer' }, default: [1, 2] }],
    ['tuple[int, ...]', '(1, 2)', { type: 'array', items: { type: 'integer' }, default: [1, 2] }],
    [
      'dict[str, int]',
      "{'a': 1}",
      { type: 'object', additionalProperties: { type: 'integer' }, default: { a: 1 } },
    ],
    ['list[str]', '[]', { type: 'array', items: { type: 'string' }, default: [] }],
    ['dict', '{}', { type: 'object', additionalProperties: true, default: {} }],
    ['str', "'a' 'b'", { type: 'string', default: 'ab' }],
    ['str', "r'\\d+'", { type: 'string', default: '\\d+' }],
    ['int', '1_000', { type: 'integer', default: 1000 }],
  ])('states %s = %s as the MCP SDK does', (annotation, given, schema) => {
    const tail = given === null ? '' : ` = ${given}`
    expect(parameterSchema(`${IMPORTS}def f(x: ${annotation}${tail}):\n    """F."""\n`)).toEqual(
      schema,
    )
  })

  it.each([
    ['def f(x: Optional[int]): pass\n', { anyOf: [{ type: 'integer' }, { type: 'null' }] }],
    ['from mylib import Optional\ndef f(x: Optional[int]): pass\n', {}],
    ['def f(x: t.Optional[int]): pass\n', {}],
    [
      "import typing_extensions as te\ndef f(x: te.Literal['a']): pass\n",
      { type: 'string', const: 'a' },
    ],
    [
      'from typing import List as L\ndef f(x: L[str]): pass\n',
      { type: 'array', items: { type: 'string' } },
    ],
    ['def f(x: Decimal): pass\n', {}],
    ['def f(x): pass\n', {}],
    ['def f(x: bytes): pass\n', {}],
    ["def f(x: 'not valid ('): pass\n", {}],
    ['def f(x: Callable[[int], str]): pass\n', {}],
    ['def f(x: 1): pass\n', {}],
  ])('reads a name as what the file imports or the name it spells (%j)', (source, schema) => {
    expect(parameterSchema(source)).toEqual(schema)
  })
})

describe('literalValue', () => {
  it('reads a dict whose key sits in brackets', () => {
    const found = tokens('{("k"): (1, [2])}').filter(
      (one) => one.kind !== TokenKind.NEWLINE && one.kind !== TokenKind.END,
    )
    expect(literalValue(found)).toEqual({ k: [1, [2]] })
  })

  it.each([
    'set()',
    'DEFAULT',
    "f'{x}'",
    "b'x'",
    String(2 ** 60),
    '1j',
    '{1, 2}',
    "{1: 'a'}",
    '-x',
    'lambda: 0',
    "'\\N{BULLET}'",
  ])('states no value for %s, which is no literal', (text) => {
    const found = tokens(text).filter(
      (one) => one.kind !== TokenKind.NEWLINE && one.kind !== TokenKind.END,
    )
    expect(literalValue(found)).toBeUndefined()
  })
})
