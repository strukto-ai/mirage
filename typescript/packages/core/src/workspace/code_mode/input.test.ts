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
import { parseSource } from './input.ts'

it.each(['', '\n  \n'])('requires code after a directive followed by %j', (suffix) => {
  expect(() => parseSource(`// @exec: {}${suffix}`, true)).toThrow(
    'expected JavaScript after @exec',
  )
})

it('combines a directive output budget with the caller’s wait', () => {
  expect(parseSource('// @exec: {"max_output_tokens": 0}\ntext(1)', true, 50)).toEqual({
    code: 'text(1)',
    yieldTimeMs: 50,
    maxOutputTokens: 0,
  })
})

it('rejects a directive output budget when the caller supplied one', () => {
  expect(() =>
    parseSource('// @exec: {"max_output_tokens": 10}\ntext(1)', true, undefined, 0),
  ).toThrow('duplicate max_output_tokens')
})
