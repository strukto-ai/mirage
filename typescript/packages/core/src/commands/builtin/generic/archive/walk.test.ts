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
import { fsError } from '../../../../errors/fs.ts'
import { posixPhrase } from '../../../../errors/posix.ts'
import { FileStat, FileType, LINK_TARGET_KEY, PathSpec } from '../../../../types.ts'
import { resolveSymlinks } from '../../../../utils/path.ts'
import type { LinkView, MountView } from '../../../../view/types.ts'
import type { Scan } from './types.ts'
import { recordedStamp, scanOperand } from './walk.ts'
import { OTHER_FILESYSTEM } from '../../constants.ts'

const REFUSALS = ['EACCES', 'EPERM', 'EROFS'] as const

function linkTo(link: string, target: string): LinkView {
  const row = new FileStat({ name: link, type: FileType.SYMLINK, size: target.length })
  return {
    statAt: (p) => (p === link ? row : null),
    subtree: () => [],
    resolve: (p) => (p === link ? target : p),
    exists: () => Promise.resolve(true),
    targetStat: () => Promise.resolve(null),
  }
}

// A dereferencing scan of `operand` over a tree of `dirs` and `files`, whose
// links resolve as the namespace resolves them.
function scanTree(
  operand: string,
  dirs: readonly string[],
  files: readonly string[],
  targets: Record<string, string>,
  mounts: MountView | null = null,
): Promise<Scan> {
  const table = new Map(Object.entries(targets))
  const row = (link: string): FileStat =>
    new FileStat({
      name: link,
      type: FileType.SYMLINK,
      extra: { [LINK_TARGET_KEY]: table.get(link) },
    })
  const below = (names: Iterable<string>, base: string): string[] =>
    [...names].filter((name) => name.startsWith(`${base}/`)).sort()
  return scanOperand(PathSpec.fromStrPath(operand, operand.slice(1)), {
    stat: (path) => {
      if (dirs.includes(path.virtual))
        return Promise.resolve(new FileStat({ name: path.virtual, type: FileType.DIRECTORY }))
      if (files.includes(path.virtual))
        return Promise.resolve(new FileStat({ name: path.virtual, type: FileType.FILE, size: 1 }))
      return Promise.reject(fsError(path, 'ENOENT'))
    },
    walk: (path, kind) =>
      Promise.resolve({ paths: below(kind === 'd' ? dirs : files, path.virtual) }),
    links: {
      statAt: (p) => (table.has(p) ? row(p) : null),
      subtree: (p) => below(table.keys(), p).map((link) => [link, row(link)]),
      resolve: (p) => resolveSymlinks(p, table),
      exists: () => Promise.resolve(true),
      targetStat: () => Promise.resolve(null),
    },
    mounts,
    dereference: true,
    recurse: true,
  })
}

describe('scanOperand', () => {
  // Mirrors python's test_the_links_a_followed_folder_holds_are_followed_in_place.
  // GNU tar -h and Info-ZIP both store what every one of them leads to.
  it('follows in place the links a followed folder holds', async () => {
    const scan = await scanTree('/a', ['/a', '/b', '/c', '/c/k'], ['/b/p', '/c/k/m'], {
      '/a/l': '/b',
      '/b/x': '../c',
      '/c/f': 'k/m',
      '/c/gone': 'no',
    })
    expect(scan.entries.map((e) => [e.namePath, e.kind, e.read?.virtual ?? null])).toEqual([
      ['/a', 'dir', null],
      ['/a/l', 'dir', null],
      ['/a/l/p', 'file', '/b/p'],
      ['/a/l/x', 'dir', null],
      ['/a/l/x/f', 'file', '/c/k/m'],
      ['/a/l/x/k', 'dir', null],
      ['/a/l/x/k/m', 'file', '/c/k/m'],
    ])
    expect(scan.problems).toEqual([
      { path: '/a/l/x/gone', reason: posixPhrase('ENOENT'), fatal: true },
    ])
  })

  // Mirrors python's test_a_link_back_to_a_folder_above_it_is_a_loop.
  it.each<[string, string[], string[]]>([
    ['/d', ['/d', '/d/f', '/d/s', '/d/z'], ['/d/s/up', '/d/z/back']],
    [
      '/d/s',
      ['/d/s', '/d/s/up', '/d/s/up/f', '/d/s/up/s', '/d/s/up/z'],
      ['/d/s/up/s/up', '/d/s/up/z/back'],
    ],
    [
      '/d/z',
      ['/d/z', '/d/z/back', '/d/z/back/f', '/d/z/back/s'],
      ['/d/z/back/s/up', '/d/z/back/z'],
    ],
  ])('calls a link back to a folder above it a loop: %s', async (operand, names, looped) => {
    const scan = await scanTree(operand, ['/d', '/d/s', '/z'], ['/d/f'], {
      '/d/s/up': '..',
      '/d/z': '../z',
      '/z/back': '/d',
    })
    expect(scan.entries.map((e) => e.namePath)).toEqual(names)
    expect(scan.problems).toEqual(
      looped.map((path) => ({ path, reason: posixPhrase('ELOOP'), fatal: true })),
    )
  })

  // Mirrors python's test_a_link_across_a_mount_inside_a_followed_folder_is_refused.
  it('refuses a link across a mount inside a followed folder', async () => {
    const mounts: MountView = {
      descendants: () => [],
      visibleDescendants: () => [],
      isRoot: (p) => p === '/' || p === '/m',
      rootOf: (p) => (p === '/m' || p.startsWith('/m/') ? '/m' : '/'),
      answers: () => false,
      searchable: () => null,
    }
    const targets = { '/a/l': '/b', '/b/away': '/m' }
    const scan = await scanTree('/a', ['/a', '/b'], ['/b/p'], targets, mounts)
    expect(scan.entries.map((e) => e.namePath)).toEqual(['/a', '/a/l', '/a/l/p'])
    expect(scan.problems).toEqual([{ path: '/a/l/away', reason: OTHER_FILESYSTEM }])
  })

  // Mirrors python's test_a_refused_operand_is_one_fatal_problem_said_as_refused.
  // GNU tar: `Cannot stat: Permission denied`, the other operands go on; a
  // refusal keeps its own errno.
  it.each(REFUSALS)('says a refused operand is refused: %s', async (code) => {
    const scan = await scanOperand(PathSpec.fromStrPath('/rd/b.txt', 'rd/b.txt'), {
      stat: (path) => Promise.reject(fsError(path, code)),
      walk: () => Promise.reject(new Error('no walk')),
      dereference: false,
      recurse: true,
    })
    expect(scan.missing).toBe(true)
    expect(scan.problems).toEqual([{ path: '/rd/b.txt', reason: posixPhrase(code), fatal: true }])
  })

  // Mirrors python's test_a_link_to_a_refused_target_is_one_fatal_problem.
  // GNU tar -h: `l: Cannot stat: Permission denied`, the rest go on.
  it.each(REFUSALS)('says a link to a refused target is refused: %s', async (code) => {
    const scan = await scanOperand(PathSpec.fromStrPath('/rd/l', 'rd/l'), {
      stat: (path) => Promise.reject(fsError(path, code)),
      walk: () => Promise.reject(new Error('no walk')),
      links: linkTo('/rd/l', '/rd/b.txt'),
      dereference: true,
      recurse: true,
    })
    expect(scan.missing).toBe(true)
    expect(scan.problems).toEqual([{ path: '/rd/l', reason: posixPhrase(code), fatal: true }])
  })

  it.each<[string, string | null, [number | null, number | null, number | null]]>([
    ['time and bits', '/f', [1_000_000_000, 0o640, 7]],
    ['no time', '/timeless', [null, 0o640, null]],
    ['empty time', '/blank', [null, 0o640, null]],
    ['unreadable', '/gone', [null, null, null]],
    ['not a file', null, [null, null, null]],
  ])('records a stamp: %s', async (_name, path, expected) => {
    const stat = async (p: PathSpec): Promise<FileStat> => {
      await Promise.resolve()
      if (p.virtual === '/gone') throw fsError(p, 'ENOENT')
      const modified =
        p.virtual === '/timeless' ? null : p.virtual === '/blank' ? '' : '2001-09-09T01:46:40Z'
      const size = p.virtual === '/f' ? 7 : null
      return new FileStat({ name: 'f', type: FileType.FILE, modified, mode: 0o100640, size })
    }
    const spec = path === null ? null : PathSpec.fromStrPath(path)
    expect(await recordedStamp(stat, spec)).toEqual(expected)
  })
})
