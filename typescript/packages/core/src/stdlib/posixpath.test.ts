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
import { dirname, relpath, splitext } from './posixpath.ts'

it.each([
  ['a/b', 'a'],
  ['a', ''],
  ['/a', '/'],
  ['/a/b/', '/a/b'],
  ['', ''],
])('dirname(%j) is %j', (path, expected) => {
  expect(dirname(path)).toBe(expected)
})

// As Python's `posixpath.splitext` cuts them.
it.each([
  ['a.txt', 'a', '.txt'],
  ['/a.d/b.tar.gz', '/a.d/b.tar', '.gz'],
  ['v1.2', 'v1', '.2'],
  ['a.', 'a', '.'],
  ['..a.b', '..a', '.b'],
  ['a..b', 'a.', '.b'],
  ['a', 'a', ''],
  ['/a.d/b', '/a.d/b', ''],
  ['a.d/', 'a.d/', ''],
  ['.git', '.git', ''],
  ['a/..b', 'a/..b', ''],
  ['.', '.', ''],
  ['..', '..', ''],
  ['', '', ''],
])('splitext(%j) is %j and %j', (path, root, extension) => {
  expect(splitext(path)).toEqual([root, extension])
})

it.each([
  ['/a/b/c', '/a/d', '../b/c'],
  ['/a', '/a', '.'],
  ['/a/b', '/a', 'b'],
  ['/a', '/a/b', '..'],
  ['/x', '/', 'x'],
])('relpath(%j, %j) is %j', (target, start, expected) => {
  expect(relpath(target, start)).toBe(expected)
})
