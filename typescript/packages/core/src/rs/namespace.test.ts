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
import { ident } from '../utils/stat_view.ts'
import { Checked, StatAnswer } from './namespace.ts'
import { Namespace } from './wasm/namespace.ts'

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

  // One crossing per op: the walk asks for the probes its dots need, then
  // hands back each argument as walked and followed, the gate's questions
  // and any refusal, the follow of other path arguments left for later
  // where one needs a probe.
  it('walks an op and names what the host does in order', () => {
    const table = new Namespace()
    table.symlink('/d/l', '/real', 1)
    const dotted = ['/f', 'x/../f', '/x/../f', false] as const
    expect(table.walk(0, dotted, null, [], false, null, [])).toEqual([[0, '/x', 0]])
    const answered = [['/x', true, true]] as const
    expect(table.walk(0, dotted, null, [], false, null, answered)).toEqual([
      [7],
      [
        1,
        [
          [0, -1],
          [1, -1],
          [2, -1],
        ],
      ],
      [10],
    ])
    const linked = ['/d/l/f', '/d/l/f', null, false] as const
    expect(table.walk(0, linked, null, [], false, null, [])[0]).toEqual([3, -1, '/real/f'])
    const hides = '{"visibility": {"hidden": {"paths": [[47,115]]}}}'
    const hidden = ['/s/\ud800x', '/s/\ud800x', null, false] as const
    expect(table.walk(0, hidden, null, [], false, hides, [])).toEqual([[2, 0, [3, '/s/\ud800x']]])
    const plain = ['/f', '/f', null, false] as const
    expect(table.walk(0, plain, null, [dotted], false, null, []).slice(-2)).toEqual([[10], [8]])
    expect(table.followLater(0, plain, null, [dotted], null, null, [])).toEqual([
      [10],
      [0, '/x', 0],
    ])
    expect(table.followLater(0, plain, null, [dotted], null, null, answered).at(-1)).toEqual([
      1,
      [
        [0, 0],
        [1, 0],
        [2, 0],
      ],
    ])
    const moved = [['/y', true, true]] as const
    expect(table.followLater(0, plain, null, [dotted], null, null, moved).at(-1)).toEqual([
      0,
      '/x',
      0,
    ])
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

// A session that hides /other and /top/secret: hiding is how a role puts a
// mount out of reach, so only a hide keeps a name out of the namespace.
const SCOPED =
  '{"visibility": {"hidden": {"paths": ' +
  '[[47,111,116,104,101,114],[47,116,111,112,47,115,101,99,114,101,116]]}}}'
const PREFIXES = ['/base/', '/base/inner/', '/base/inner/deep/', '/other/', '/']

function mounted(prefixes: readonly string[]): Namespace {
  const table = new Namespace()
  table.setMounts(prefixes)
  return table
}

describe('the stat answer', () => {
  // The device is a mount's, so a walk tells a boundary by it; a path no
  // mount serves is on the namespace's own, a root mount's.
  it('puts a path on the device of its longest visible mount', () => {
    const table = mounted(['/base/inner/', '/base/'])
    expect(table.device('/base/inner/f', [])).toBe(ident('/base/inner/'))
    expect(table.device('/base/f', [])).toBe(ident('/base/'))
    expect(table.device('/base/inner/f', [0])).toBe(ident('/base/'))
    expect(table.device('/etc', [])).toBe(ident('/'))
  })

  // ln permits a link below a chain no backend serves; every ancestor of
  // the link stats as a directory, or the link is reachable by its path yet
  // invisible to a walk from above. The link itself is no structure.
  it('stats structure as a directory that agrees with the listing', () => {
    const linked = new Namespace()
    linked.symlink('/ghost/deep/lnk', '/base', 1)
    expect(linked.namespaceStat('/ghost', null, [])).toEqual(['ghost', 3])
    expect(linked.namespaceStat('/ghost/deep/lnk', null, [])).toBeNull()
    const table = mounted(PREFIXES)
    expect(table.namespaceStat('/base', null, [])).toEqual(['base', 3])
    expect(table.namespaceStat('/', null, [])).toEqual(['/', 4])
    expect(table.namespaceStat('/base/ghost', null, [])).toBeNull()
  })

  // /top exists only because a hidden mount sits below it: the namespace
  // must deny knowing anything there, or /top hands back the name below.
  it('hides structure a hidden mount makes', () => {
    const table = mounted(['/top/secret/', ...PREFIXES])
    expect(table.namespaceStat('/top', SCOPED, [])).toBeNull()
    expect(table.namespaceStat('/top', null, [])).toEqual(['top', 3])
    expect(table.namespaceStat('/', SCOPED, [])).toEqual(['/', 3])
  })

  // A mount point is a folder of the directory it sits in, and so is a
  // folder above a deeper link; a link of its own is no folder. Each one
  // the store holds nothing (or no directory) at adds a link.
  it('counts the folders a store holds no directory at', () => {
    const table = mounted(PREFIXES)
    table.symlink('/base/lnk', '/other', 1)
    table.symlink('/base/up/deep/l', '/other', 1)
    const held = [true, false, true, 2] as const
    expect(table.statAnswer('/base', null, [], held, [])).toEqual([
      StatAnswer.CHECK,
      ['inner', 'up'],
    ])
    const checked = [Checked.DIRECTORY, Checked.MISSING]
    expect(table.statAnswer('/base', null, [], held, checked)).toEqual([
      StatAnswer.ROW,
      { dev: ident('/base/'), nlink: 3 },
    ])
    expect(table.statAnswer('/base/ghost', null, [], null, [])).toEqual([StatAnswer.MISSING])
  })

  it('names a mount root as it is mounted', () => {
    const table = mounted(PREFIXES)
    const root = [true, true, true, null] as const
    expect(table.statAnswer('/base/inner/', null, [], root, [])).toEqual([
      StatAnswer.ROW,
      { dev: ident('/base/inner/'), name: 'inner' },
    ])
    expect(table.statAnswer('/', null, [], root, [])).toEqual([StatAnswer.ROW, { dev: ident('/') }])
  })

  // The time mirage last wrote a file shows only where its backend keeps
  // none, and a time set on purpose beats it; a link keeps its own.
  it('lays the overlay over a row per field and fills a missing time', () => {
    const table = mounted(['/'])
    table.setAttrs('/f', 0o640, 7, 'staff', '2026-12-08', null)
    const file = [false, false, true, 1] as const
    expect(table.statAnswer('/f', null, [], file, [])).toEqual([
      StatAnswer.ROW,
      { dev: ident('/'), mode: 0o640, uid: 7, gid: 'staff', atime: '2026-12-08' },
    ])
    table.clearTimes('/o', 1767312000, false)
    expect(table.statAnswer('/o', null, [], file, [])).toEqual([
      StatAnswer.ROW,
      { dev: ident('/') },
    ])
    const bare = [false, false, false, 1] as const
    expect(table.statAnswer('/o', null, [], bare, [])[1]).toEqual({
      dev: ident('/'),
      modified: 1767312000,
    })
    table.setAttrs('/o', null, null, null, null, 1767398400)
    expect(table.statAnswer('/o', null, [], bare, [])[1]).toEqual({
      dev: ident('/'),
      modified: 1767398400,
    })
    table.symlink('/l', '/f', 1767312000)
    expect(table.statAnswer('/l', null, [], bare, [])[1]).toEqual({ dev: ident('/') })
  })

  // A subtree read meets a mount point a directory in it holds where the
  // read holds nothing, as a stat of that directory counts one.
  it('gives a tree read a link per deeper mount point and each overlay', () => {
    const table = mounted(['/base/', '/base/a/m/'])
    table.setAttrs('/base/a/f', 0o600, null, null, null, null)
    const dev = ident('/base/')
    expect(
      table.treeAnswer(
        '/base',
        null,
        [],
        [
          ['a', true, 2],
          ['a/f', true, 1],
          ['b', true, null],
        ],
      ),
    ).toEqual([{ dev, nlink: 3 }, { dev, mode: 0o600 }, { dev }])
  })
})
