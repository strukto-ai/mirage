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

import { expect, it } from 'vitest'
import { MAX_SCHEMA_DEPTH } from './constants.ts'
import { OpenAPISpecError } from './errors.ts'
import { decodedPointer, pointer, resolved } from './pointer.ts'

const DOCUMENT = {
  components: {
    Pet: { type: 'object' },
    'a/b~c': { type: 'string' },
    Größe: { type: 'integer' },
    Alias: { $ref: '#/components/Pet', title: 'A pet' },
    First: { $ref: '#/components/Second' },
    Second: { $ref: '#/components/First' },
    Name: 'pet',
  },
  list: [{ type: 'number' }, { type: 'boolean' }],
}

it.each([
  ['#/components/Pet', { type: 'object' }],
  ['#/components/a~1b~0c', { type: 'string' }],
  ['#/components/Gr%C3%B6%C3%9Fe', { type: 'integer' }],
  ['#/list/1', { type: 'boolean' }],
])('finds what %s points at', (ref, expected) => {
  expect(pointer(DOCUMENT, ref)).toEqual(expected)
})

it.each([
  ['#/components/Gone', "'#/components/Gone' points at nothing"],
  ['#/components/toString', "'#/components/toString' points at nothing"],
  ['#/list/2', "'#/list/2' points at nothing"],
  ['#/list/01', "'#/list/01' points at nothing"],
  ['#/list/-1', "'#/list/-1' points at nothing"],
  ['other.yaml#/Pet', "only local $ref is supported: 'other.yaml#/Pet'"],
  [5, "only local $ref is supported: ''"],
])('says why %s cannot be followed', (ref, message) => {
  expect(() => pointer(DOCUMENT, ref)).toThrow(OpenAPISpecError)
  expect(() => pointer(DOCUMENT, ref)).toThrow(message)
})

it('keeps a pointer that is not percent-encoded as written', () => {
  expect(decodedPointer('a%20b')).toBe('a b')
  expect(decodedPointer('100%')).toBe('100%')
  expect(decodedPointer('%FF')).toBe('%FF')
})

it('follows a chain of references, keeping the keys beside each', () => {
  const plain = { type: 'object', x: { $ref: '#/components/Pet' } }
  expect(resolved(DOCUMENT, plain)).toBe(plain)
  expect(resolved(DOCUMENT, { $ref: '#/components/Alias', description: 'Mine.' })).toEqual({
    type: 'object',
    title: 'A pet',
    description: 'Mine.',
  })
})

it('follows so many references and no more', () => {
  const chain = Array.from({ length: 300 }, (_, i) => ({ $ref: `#/chain/${String(i + 1)}` }))
  const document = { chain: [...chain, { type: 'string' }] }
  const from = (at: number) => resolved(document, { $ref: `#/chain/${String(at)}` })
  expect(from(300 - MAX_SCHEMA_DEPTH + 1)).toEqual({ type: 'string' })
  expect(() => from(300 - MAX_SCHEMA_DEPTH)).toThrow(
    new OpenAPISpecError("$ref '#/chain/44' goes through more than 256 others"),
  )
})

it.each([
  [{ $ref: '#/components/First' }, "$ref '#/components/First' refers back to itself"],
  [{ $ref: '#/components/Name' }, "$ref '#/components/Name' is not a mapping"],
  [null, 'not a mapping'],
])('refuses %j, which ends at no mapping', (node, message) => {
  expect(() => resolved(DOCUMENT, node)).toThrow(new OpenAPISpecError(message))
})
