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
import { shlexSplit } from './shlex.ts'

// Each answer is what Python's shlex.split gives.
it.each([
  ['a b\tc\nd\re', ['a', 'b', 'c', 'd', 'e']],
  ['hello\\ world', ['hello world']],
  ['\'a b\' "c d"', ['a b', 'c d']],
  ['a\'b\'"c"d', ['abcd']],
  ['a "" \'\' b', ['a', '', '', 'b']],
  ['"a\\"b" "a\\\\b"', ['a"b', 'a\\b']],
  ['"a\\$b" "a\\`b" "a\\\nb"', ['a\\$b', 'a\\`b', 'a\\\nb']],
  ["'a\\b'", ['a\\b']],
  ['a # b', ['a', '#', 'b']],
  ['', []],
])('splits %j', (line, words) => {
  expect(shlexSplit(line)).toEqual(words)
})

it.each([
  ["'open", 'No closing quotation'],
  ['"open', 'No closing quotation'],
  ['a\\', 'No escaped character'],
])('refuses %j', (line, message) => {
  expect(() => shlexSplit(line)).toThrow(message)
})
