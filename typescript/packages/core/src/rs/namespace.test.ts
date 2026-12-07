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

  // A read made once per file lays the node out in one reply, an owner, a
  // group and an access time after its target. A stat never shows an
  // extended attribute, so a node read leaves its values in the table,
  // where xattrs reads them.
  it('reads every field a stat reads and leaves xattrs behind', () => {
    const table = new Namespace()
    table.setAttrs('/f', 0o600, 'r\u{f6}\udc80t', 7, '2026-12-07', 3)
    expect(table.setXattr('/f', 'user.k', Uint8Array.of(1)).xattrs).toEqual([
      ['user.k', Uint8Array.of(1)],
    ])
    expect(table.metaFor('/f')).toEqual({
      ...EMPTY,
      mtime: 3,
      mode: 0o600,
      uid: 'r\u{f6}\udc80t',
      gid: 7,
      atime: '2026-12-07',
    })
    expect(table.xattrs('/f')).toEqual([['user.k', Uint8Array.of(1)]])
    table.clearTimes('/g', 5, false)
    table.setXattr('/x', 'user.k', Uint8Array.of(2))
    table.symlink('/l', 'there', 1)
    expect(table.metaFor('/g')).toEqual({ ...EMPTY, observedMtime: 5 })
    expect(table.metaForEach(['/x', '/l', '/f', '/h', '/g'])).toEqual([
      EMPTY,
      { ...EMPTY, target: 'there', mtime: 1 },
      { ...EMPTY, mtime: 3, mode: 0o600, uid: 'r\u{f6}\udc80t', gid: 7, atime: '2026-12-07' },
      null,
      { ...EMPTY, observedMtime: 5 },
    ])
    expect(table.metaFor('/h')).toBeNull()
  })

  it('frees the table on close, once', () => {
    const table = new Namespace()
    table.symlink('/l', 't', 1)
    table.close()
    table.close()
    expect(() => table.metaFor('/l')).toThrow(/no namespace/)
  })

  it('holds every owner id an i64 does and refuses the rest', () => {
    const table = new Namespace()
    table.load([['/f', { ...EMPTY, uid: 2 ** 60, gid: -(2 ** 63) }]], false, 0)
    expect(table.metaFor('/f')).toEqual({ ...EMPTY, uid: 2 ** 60, gid: -(2 ** 63) })
    expect(() => table.setAttrs('/g', null, 2 ** 63, null, null, null)).toThrow(RangeError)
    expect(() => table.setAttrs('/g', null, null, 1.5, null, null)).toThrow(RangeError)
    expect(table.metaFor('/g')).toBeNull()
  })
})
