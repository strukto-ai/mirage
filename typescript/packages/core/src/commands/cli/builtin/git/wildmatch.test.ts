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
import { literalLength, stepsOf, Wildmatch } from './wildmatch.ts'

// git 2.50.1, an ignore file's lines asked by `check-ignore`
it.each<[string, string[], string[]]>([
  ['[[:digit:]]x', ['5x'], ['ax']],
  ['[!a]x', ['-x'], ['ax', 'éx']],
  ['[]a]x', [']x', 'ax'], ['bx']],
  ['[a\\]b]x', [']x', 'ax', 'bx'], ['\\x']],
  ['[a\\-c]x', ['-x', 'ax', 'cx'], ['bx']],
  ['[a-c-e]x', ['bx', '-x', 'ex'], ['dx']],
  ['[b-a]x', ['bx'], ['ax', '-x']],
  ['a[/]b', [], ['a/b']],
  ['a[b/]x', ['abx'], ['a/x']],
  ['[abc', [], ['[abc', 'a']],
  ['[[:foo:]]x', [], ['fx']],
  ['a\\', [], ['a\\', 'a']],
  ['a\\/b', ['a/b'], ['a\\/b']],
  ['\\*x', ['*x'], ['ax']],
  ['*', ['a', '.a'], ['a/b']],
  ['**', ['a', 'a/b'], []],
  ['**/x', ['x', 'a/x', 'a/b/x'], ['ax']],
  ['x/**', ['x/a', 'x/a/b'], ['x']],
  ['a/**/b', ['a/b', 'a/x/b', 'a/x/y/b'], ['ab']],
  ['a**/b', ['ab', 'a/b', 'a/x/b'], ['axb']],
  ['a.b', ['a.b'], ['axb']],
])('%s matches the paths git says', (pattern, matches, misses) => {
  const read = new Wildmatch(pattern)
  expect(matches.filter((path) => !read.matches(path))).toEqual([])
  expect(misses.filter((path) => read.matches(path))).toEqual([])
})

it('takes the exact start as it stands', () => {
  const read = new Wildmatch('[d]/*.txt', 3)
  expect(read.matches('[d]/a.txt')).toBe(true)
  expect(read.matches('d/a.txt')).toBe(false)
  expect(literalLength('[d]/*.txt', 3)).toBe(4)
  expect(literalLength('plain')).toBe(5)
})

it('cuts no step at a slash inside brackets', () => {
  expect(stepsOf('a/[b/]*/c')).toEqual(['a', '[b/]*', 'c'])
  expect(stepsOf('a[')).toBeNull()
})
