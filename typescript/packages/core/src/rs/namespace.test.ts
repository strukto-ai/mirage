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
import { Namespace } from './namespace.ts'

const EMPTY = {
  target: null,
  mtime: null,
  mode: null,
  uid: null,
  gid: null,
  atime: null,
  observedMtime: null,
  xattrs: [],
}

describe('the node table', () => {
  // Text crosses as UTF-8 with a lone surrogate written as its own three
  // bytes, so a path is never folded into another (U+FFFD included).
  it('hands back lone surrogates and astral characters as they went in', () => {
    const table = new Namespace()
    const link = '/d/\ud800-\udcff-😀'
    const target = '/t/\udbff-é'
    table.symlink(link, target, 4)
    expect(table.symlinkTargets()).toEqual([[link, target]])
    expect(table.metaFor(link)).toEqual({ ...EMPTY, target, mtime: 4 })
    expect(table.metaForEach([link, '/none', link]).map((row) => row?.target ?? null)).toEqual([
      target,
      null,
      target,
    ])
    expect(table.metaFor('/d/\u{fffd}-\udcff-😀')).toBeNull()
    expect(table.metaFor('/d/\ud801-\udcff-😀')).toBeNull()
    expect(table.keys()).toEqual([link])
  })

  // A read made once per file lays the node out in fixed fields; an owner,
  // a group, an access time or an xattr only the full row carries.
  it('reads every field of a node, its rare ones in full', () => {
    const table = new Namespace()
    table.setAttrs('/f', 0o600, 'root', 7, '2026-12-07', 3)
    table.setXattr('/f', 'user.k', Uint8Array.of(1))
    expect(table.metaFor('/f')).toEqual({
      ...EMPTY,
      mtime: 3,
      mode: 0o600,
      uid: 'root',
      gid: 7,
      atime: '2026-12-07',
      xattrs: [['user.k', Uint8Array.of(1)]],
    })
    table.clearTimes('/g', 5, false)
    expect(table.metaFor('/g')).toEqual({ ...EMPTY, observedMtime: 5 })
    expect(table.metaForEach(['/g', '/f', '/h']).map((row) => row?.uid ?? null)).toEqual([
      null,
      'root',
      null,
    ])
    expect(table.metaFor('/h')).toBeNull()
  })
})
