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
import { scan } from './scan.ts'

const SOURCE = `from typing import Literal

RATES = {"standard": 5, "express": 15}


def quote(weight: float, service: Literal["standard", "express"] = "standard") -> dict:
    """Price a shipment.

    A second paragraph.

    Args:
        weight: Kilograms.
        service (str): standard or express,
            whichever the sender picked.

    Returns:
        dict: the price.
    """
    return {"service": service, "price": weight * RATES[service]}


async def cheapest(
    weights: list[float],
    *,
    note: str = "a=b, (c)",
    limit: "int | None" = None,
) -> str:
    """Name the cheapest of several shipments."""

    def inner(x):
        return x

    return "none"


def bare(thing, flags: dict[str, bool] = {}, tags: Optional[list[str]] = None):
    """Hold a thing."""
    return thing


def _private(x: int):
    return x


class Holder:
    def method(self, y: int):
        return y
`

describe('scan', () => {
  it('reads each public top-level function with its signature', () => {
    const [quote, cheapest, bare] = scan(SOURCE)
    expect([quote?.name, quote?.awaits]).toEqual(['quote', false])
    expect(quote?.description).toBe('Price a shipment.\n\nA second paragraph.')
    expect(quote?.inputSchema).toEqual({
      type: 'object',
      properties: {
        weight: { type: 'number', description: 'Kilograms.' },
        service: {
          type: 'string',
          enum: ['standard', 'express'],
          description: 'standard or express, whichever the sender picked.',
          default: 'standard',
        },
      },
      required: ['weight'],
    })
    expect([cheapest?.name, cheapest?.awaits]).toEqual(['cheapest', true])
    expect(cheapest?.description).toBe('Name the cheapest of several shipments.')
    expect(cheapest?.inputSchema).toEqual({
      type: 'object',
      properties: {
        weights: { type: 'array', items: { type: 'number' } },
        note: { type: 'string', default: 'a=b, (c)' },
        limit: { anyOf: [{ type: 'integer' }, { type: 'null' }], default: null },
      },
      required: ['weights'],
    })
    expect([bare?.name, bare?.description]).toEqual(['bare', 'Hold a thing.'])
    expect(bare?.inputSchema).toEqual({
      type: 'object',
      properties: {
        thing: {},
        flags: { type: 'object', additionalProperties: { type: 'boolean' }, default: {} },
        tags: {
          anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'null' }],
          default: null,
        },
      },
      required: ['thing'],
    })
  })

  it.each([
    ['x = 1\n', 'the file defines no functions'],
    ['def _only():\n    pass\n', 'the file defines no functions'],
    ["if True:\n    def hidden():\n        '''H.'''\n", 'the file defines no functions'],
    ['def a():\n    """A."""\n\ndef a(x):\n    """A."""\n', "function 'a' is defined twice"],
    ['def a(x, *rest):\n    """A."""\n', "function 'a': takes named arguments only, not *rest"],
    [
      'def a(**named: int):\n    """A."""\n',
      "function 'a': takes named arguments only, not **named",
    ],
    ['def a(x\n', "line 1: '(' was never closed"],
    ["def a(x='oops):\n", 'line 1: unterminated string literal'],
    [
      'def a(x):\n    return x\n',
      "function 'a' has no docstring: its first line is the description an agent reads",
    ],
    [
      "def a(x):\n    f'A {x}.'\n",
      "function 'a' has no docstring: its first line is the description an agent reads",
    ],
    ['def a(_x):\n    """A."""\n', "function 'a': parameter '_x' starts with '_'"],
    [
      'def a(x, /, y):\n    """A."""\n',
      "function 'a': takes named arguments only, not positional-only ones",
    ],
    [
      'def a(x):\n    """A.\n\n    Args:\n        y: gone.\n    """\n',
      "function 'a': its docstring describes 'y', which it does not take",
    ],
    [
      'import functools\n\n@functools.cache\ndef a(x):\n    """A."""\n',
      "function 'a' is decorated, and a decorator can change what it takes",
    ],
    [
      'def a(x):\n    """A \\N{BULLET} point."""\n',
      "function 'a': its docstring holds a \\N{...} escape, which this reader does not decode; write the character itself",
    ],
    [
      'def print(x):\n    """Print it."""\n',
      "the file binds 'print' at its top level, which a call prints its answer with",
    ],
    [
      'from rich import print\n\ndef a(x):\n    """A."""\n',
      "the file binds 'print' at its top level, which a call prints its answer with",
    ],
  ])('refuses a file no CLI can be made from (%j)', (source, reason) => {
    expect(() => scan(source)).toThrow(new FunctionsError(reason))
  })

  it('reads a def in a string and a bracket in a comment as no code', () => {
    const source =
      '"""Tools.\n' +
      '\n' +
      'def phantom(x: int):\n' +
      '"""\n' +
      '\n' +
      '\n' +
      'def lookup(\n' +
      "    key: str,  # the user's key, (a 'quoted' word\n" +
      '    phantom: str = "#",\n' +
      ") -> str:  # it's done\n" +
      '    """Look a key up."""\n' +
      '    return key\n' +
      '\n' +
      '\n' +
      'def phantom(x: int) -> int:\n' +
      '    """The real one."""\n' +
      '    return x\n'
    const [lookup, phantom] = scan(source)
    expect(lookup?.inputSchema).toEqual({
      type: 'object',
      properties: { key: { type: 'string' }, phantom: { type: 'string', default: '#' } },
      required: ['key'],
    })
    expect([phantom?.name, phantom?.description]).toEqual(['phantom', 'The real one.'])
  })

  it('reads a function as Python reads it', () => {
    const source =
      'import typing\n' +
      'from typing import Annotated\n' +
      '\n' +
      'def café(n: int) -> int:\n' +
      '    """Café."""\n' +
      '    return n\n' +
      '\n' +
      'def \\\n' +
      '  joined(key=lambda a, b: a, mode: typing.Optional[str] = None):\n' +
      '    "Tab\\there, " "and joined."\n' +
      '\n' +
      'def annotated() -> Annotated[str, {"x": 1}]:\n' +
      '    """Annotated.\n' +
      '\n' +
      '    Parameters:\n' +
      '        None here.\n' +
      '    """\n'
    const [cafe, joined, annotated] = scan(source)
    expect([cafe?.name, cafe?.description]).toEqual(['café', 'Café.'])
    expect(joined?.description).toBe('Tab     here, and joined.')
    expect(joined?.inputSchema).toEqual({
      type: 'object',
      properties: {
        key: {},
        mode: { anyOf: [{ type: 'string' }, { type: 'null' }], default: null },
      },
    })
    expect([annotated?.description, annotated?.inputSchema]).toEqual([
      'Annotated.',
      { type: 'object', properties: {} },
    ])
  })
})
