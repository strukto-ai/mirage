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
import { strictJson } from './json.ts'

it('reads what JSON holds', () => {
  expect(strictJson('{"a": [1, 2.5, null]}')).toEqual({ a: [1, 2.5, null] })
  expect(strictJson('1e999')).toBe(Infinity)
})

it.each(['NaN', '[Infinity]', '{', ''])('refuses %j', (text) => {
  expect(() => strictJson(text)).toThrow(SyntaxError)
})

it('refuses a number past a double when it must be finite', () => {
  expect(strictJson('[1.5, 2]', true)).toEqual([1.5, 2])
  expect(() => strictJson('[1e999]', true)).toThrow('a number is not finite')
})
