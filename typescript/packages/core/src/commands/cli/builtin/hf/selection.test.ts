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
import { parseEntry } from '../../../../core/hf_hub/tree_entry.ts'
import { deletionsFor, filterRepoPaths, repoFiles } from './selection.ts'

it('lists only files in path order', () => {
  const tree = new Map([
    ['d/z', parseEntry({ path: 'd/z', type: 'file', oid: 'oid' })],
    ['d', parseEntry({ path: 'd', type: 'directory', oid: 'oid' })],
    ['a', parseEntry({ path: 'a', type: 'file', oid: 'oid' })],
  ])
  expect(repoFiles(tree)).toEqual(['a', 'd/z'])
})

describe('upstream glob patterns', () => {
  // huggingface_hub's filter_repo_objects: fnmatch over the whole path, so
  // `*` crosses `/`, and a trailing `/` names a folder.
  const files = ['.gitattributes', 'a.txt', 'data/b.json', 'data/sub/c.json', 'sub/d.bin']

  it.each([
    [['*.txt'], [], ['a.txt']],
    [['data/*.json'], [], ['data/b.json', 'data/sub/c.json']],
    [['data/'], [], ['data/b.json', 'data/sub/c.json']],
    [['**'], ['*.json'], ['.gitattributes', 'a.txt', 'sub/d.bin']],
    [[], ['sub/'], ['.gitattributes', 'a.txt', 'data/b.json', 'data/sub/c.json']],
  ])('include %j exclude %j keeps %j', (include, exclude, kept) => {
    expect(filterRepoPaths(files, include, exclude)).toEqual(kept)
  })

  it.each([
    [['**'], '', ['a.txt', 'data/b.json', 'data/sub/c.json', 'sub/d.bin']],
    [['*.json'], '', ['data/b.json', 'data/sub/c.json']],
    [['sub/'], '', ['sub/d.bin']],
    [['*.json'], 'data', ['data/b.json', 'data/sub/c.json']],
    [['sub/*'], 'data', ['data/sub/c.json']],
    [['nothing*'], '', []],
    [[], '', []],
  ])('deletes %j under %j as %j', (patterns, base, doomed) => {
    expect(deletionsFor(files, patterns, base)).toEqual(doomed)
  })
})
