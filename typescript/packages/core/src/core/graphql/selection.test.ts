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
import { selectionText } from './selection.ts'

it.each([
  ['id name', '{ id name }'],
  [' { id, name } ', '{ id name }'],
  ['id owner { name }', '{ id owner { name } }'],
  ['{ id owner { name } }', '{ id owner { name } }'],
  ['items: nodes(first: 2, after: "}") { id }', '{ items: nodes(first: 2, after: "}") { id } }'],
  ['... on User { id }', '{ ... on User { id } }'],
  ['id # the number\nname', '{ id name }'],
])('reads %j as fields', (text, expected) => {
  expect(selectionText(text).replace(/\s+/g, ' ')).toBe(expected)
})

it.each([
  ['', 'Syntax Error: Expected Name, found "}".'],
  ['{}', 'Syntax Error: Expected Name, found "}".'],
  ['id }', 'Syntax Error: Unexpected "}".'],
  ['id } remove(id: 1) { id', 'not one list of fields'],
  ['id } } mutation { remove { id', 'not one list of fields'],
  ['id } } query Other { a { id', 'not one list of fields'],
])('refuses %j', (text, message) => {
  expect(() => selectionText(text)).toThrow(message)
})
