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
import { scan, schemaOf } from './scan.ts'

const SOURCE = `RATES = {"standard": 5, "express": 15}


def quote(weight: float, service: str = "standard") -> dict:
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
          description: 'standard or express, whichever the sender picked.',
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
        note: { type: 'string' },
        limit: {},
      },
      required: ['weights'],
    })
    expect([bare?.name, bare?.description]).toEqual(['bare', ''])
    expect(bare?.inputSchema).toEqual({
      type: 'object',
      properties: {
        thing: {},
        flags: { type: 'object' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['thing'],
    })
    expect(scan(SOURCE)).toHaveLength(3)
  })

  it.each([
    ['str', { type: 'string' }],
    ['int', { type: 'integer' }],
    ['float', { type: 'number' }],
    ['bool', { type: 'boolean' }],
    ['list', { type: 'array' }],
    ['list[int]', { type: 'array', items: { type: 'integer' } }],
    ['List[ list[str] ]', { type: 'array', items: { type: 'array', items: { type: 'string' } } }],
    ['dict', { type: 'object' }],
    ['Dict[str, int]', { type: 'object' }],
    ['str | None', { type: 'string' }],
    ['None | int', { type: 'integer' }],
    ['Optional[bool]', { type: 'boolean' }],
    ['int | str', {}],
    ['Decimal', {}],
    ['', {}],
  ])('an annotation states the JSON type it names: %s', (annotation, schema) => {
    expect(schemaOf(annotation)).toEqual(schema)
  })

  it.each([
    ['x = 1\n', 'the file defines no functions'],
    ['def _only():\n    pass\n', 'the file defines no functions'],
    ['def a():\n    pass\n\ndef a(x):\n    pass\n', "function 'a' is defined twice"],
    ['def a(x, *rest):\n    pass\n', "function 'a': takes named arguments only, not *rest"],
    ['def a(**named):\n    pass\n', "function 'a': takes named arguments only, not **named"],
    ['def a(x\n', "function 'a': its header never closes"],
  ])('refuses a file no CLI can be made from: %j', (source, reason) => {
    expect(() => scan(source)).toThrow(FunctionsError)
    expect(() => scan(source)).toThrow(reason)
  })
})
