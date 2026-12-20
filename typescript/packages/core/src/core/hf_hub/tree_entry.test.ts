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
import { collect, parseEntry, type TreeEntry } from './tree_entry.ts'

describe('parseEntry', () => {
  it('keeps the LFS content size, not the pointer size', () => {
    // An LFS row carries both: `size` is the real content length and
    // `lfs.pointerSize` is the 135-byte stub git actually stores. Reporting
    // the stub makes wc -c and ls -l lie and risks a truncated copy.
    const entry = parseEntry({
      type: 'file',
      oid: 'abc',
      size: 4798702184,
      path: 'model.safetensors',
      lfs: { oid: 'sha256hex', size: 4798702184, pointerSize: 135 },
      xetHash: 'xethash',
    })
    expect(entry.size).toBe(4798702184)
    expect(entry.lfsOid).toBe('sha256hex')
    expect(entry.xetHash).toBe('xethash')
  })

  it('reads the last commit when expanded', () => {
    const entry = parseEntry({
      type: 'file',
      oid: 'abc',
      size: 1,
      path: 'f',
      lastCommit: { id: 'c1', date: '2025-01-01T00:00:00.000Z' },
    })
    expect(entry.lastModified).toBe('2025-01-01T00:00:00.000Z')
    expect(entry.lastCommit).toBe('c1')
  })

  it('leaves mtime empty without expansion', () => {
    expect(parseEntry({ type: 'file', oid: 'oid-f', size: 10, path: 'f' }).lastModified).toBe('')
  })
})

describe('collect', () => {
  it('strips the key prefix', () => {
    const into = new Map<string, TreeEntry>()
    collect([{ type: 'file', path: 'sub/dir/a.txt' }], 'sub/dir/', into)
    expect([...into.keys()]).toEqual(['a.txt'])
  })

  it('drops the row naming the prefix itself', () => {
    // `kp.strip` cannot drop it: the prefix carries a trailing slash, so the
    // bare directory path does not start with it and comes back unchanged.
    const into = new Map<string, TreeEntry>()
    collect(
      [
        { type: 'directory', path: 'sub/dir' },
        { type: 'file', path: 'sub/dir/a.txt' },
      ],
      'sub/dir/',
      into,
    )
    expect([...into.keys()]).toEqual(['a.txt'])
  })
})
