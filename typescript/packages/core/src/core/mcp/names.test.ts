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
import { segmentsOf, uriOf } from './names.ts'

describe('segmentsOf and uriOf', () => {
  it.each<[string, string[]]>([
    ['items://catalog/apple.txt', ['resources', 'items', 'catalog', 'apple.txt']],
    ['skill://triage/SKILL.md', ['skills', 'triage', 'SKILL.md']],
    ['skill://triage/refs/a.md', ['skills', 'triage', 'refs', 'a.md']],
    ['file:///a/b c.txt', ['resources', 'file', '~empty', 'a', 'b c.txt']],
    ['urn:x:a/b', ['resources', 'urn', '~opaque', 'x:a%2Fb']],
    ['foo://a/b?x=1#f', ['resources', 'foo', 'a', 'b~suffix?x=1#f']],
    ['foo://a', ['resources', 'foo', 'a']],
    ['foo://a/', ['resources', 'foo', 'a', '~empty']],
    ['foo://h/%41/~x', ['resources', 'foo', 'h', '%2541', '%7Ex']],
    ['http://h:80/./..', ['resources', 'http', 'h:80', '%2E', '%2E%2E']],
    ['skill:///x', ['resources', 'skill', '~empty', 'x']],
  ])('maps %s to a path that names it back', (uri, segments) => {
    expect(segmentsOf(uri)).toEqual(segments)
    expect(uriOf(segments)).toBe(uri)
  })

  it('gives text that is not a URI no path', () => {
    expect(segmentsOf('not a uri')).toBeNull()
    expect(segmentsOf('/abs/path')).toBeNull()
  })

  it('reads a value name as the directory it sits in', () => {
    expect(uriOf(['resources', 'foo', 'a', '~value'])).toBe('foo://a')
  })

  it.each([[[]], [['resources']], [['resources', 'foo']], [['elsewhere', 'a', 'b']]])(
    'names no URI for %j',
    (segments) => {
      expect(uriOf(segments)).toBeNull()
    },
  )

  it.each([
    [['resources', 'items', 'catalog', '%61pple.txt']],
    [['resources', 'items', 'catalog', '%2e']],
    [['resources', 'items', 'catalog', '%FF']],
    [['resources', 'items', 'catalog', 'a%2']],
    [['resources', '%69tems', 'catalog']],
    [['skills', '%72eview', 'SKILL.md']],
    [['resources', 'items', 'search~suffix%3Fq=red']],
  ])('names no URI for a second spelling, %j', (segments) => {
    expect(uriOf(segments)).toBeNull()
  })

  it('reads back an escape the names write', () => {
    const segments = ['resources', 'items', 'catalog', 'a%25b~suffix?q']
    expect(uriOf(segments)).toBe('items://catalog/a%b?q')
    expect(segmentsOf('items://catalog/a%b?q')).toEqual(segments)
  })
})
