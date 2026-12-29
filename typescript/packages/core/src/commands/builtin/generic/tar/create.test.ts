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
import { FileStat, FileType, PathSpec } from '../../../../types.ts'
import type { Walked } from '../archive/types.ts'
import { SiblingReads } from '../../../../workspace/planner/walk.ts'
import { planCreate, stripPrefix } from './create.ts'
import type { CreateResult, Notice } from './types.ts'

// A tiny in-memory backend: files by path, directories derived, and the
// directories a walk may not open. Mirrors the Python _Tree.
class Tree {
  readonly files: Map<string, string>
  readonly dirs: Set<string>
  closed: string[] = []

  constructor(files: Record<string, string>, dirs: string[] = []) {
    this.files = new Map(Object.entries(files))
    this.dirs = new Set(dirs)
    for (const path of this.files.keys()) {
      let parent = path.slice(0, path.lastIndexOf('/'))
      while (parent !== '') {
        this.dirs.add(parent)
        parent = parent.slice(0, parent.lastIndexOf('/'))
      }
    }
  }

  stat = async (path: PathSpec): Promise<FileStat> => {
    await Promise.resolve()
    const key = path.virtual.replace(/\/+$/, '') || '/'
    if (this.dirs.has(key)) return new FileStat({ name: key, type: FileType.DIRECTORY })
    const data = this.files.get(key)
    if (data !== undefined)
      return new FileStat({ name: key, type: FileType.FILE, size: data.length })
    throw fsError(path, 'ENOENT')
  }

  walk = async (path: PathSpec, findType: string): Promise<Walked> => {
    await Promise.resolve()
    const base = path.virtual.replace(/\/+$/, '') || '/'
    const pool = findType === 'd' ? [...this.dirs] : [...this.files.keys()]
    const under = (p: string): boolean => p === base || p.startsWith(`${base}/`)
    return {
      paths: pool.filter((p) => under(p) && !this.closed.some((c) => p.startsWith(`${c}/`))).sort(),
      unreadable: this.closed.filter((c) => c.startsWith(`${base}/`)),
    }
  }

  isDir = async (path: PathSpec): Promise<boolean> => {
    await Promise.resolve()
    return this.dirs.has(path.virtual.replace(/\/+$/, '') || '/')
  }
}

function plan(
  tree: Tree,
  operands: [string, string][],
  options: {
    archive?: string
    dereference?: boolean
    compressed?: boolean
    makeArchive?: () => Promise<void>
  } = {},
): Promise<CreateResult> {
  return planCreate(
    operands.map(([virtual, raw]) => typed(virtual, raw)),
    {
      archive: PathSpec.fromStrPath(options.archive ?? '/out.tar'),
      exclude: [],
      dereference: options.dereference ?? false,
      stat: tree.stat,
      walk: { subtree: tree.walk, reads: new SiblingReads(undefined) },
      isDir: tree.isDir,
      ...(options.compressed !== undefined ? { compressed: options.compressed } : {}),
      ...(options.makeArchive !== undefined ? { makeArchive: options.makeArchive } : {}),
    },
  )
}

const names = (result: CreateResult): string[] => result.members.map((member) => member.name)

function typed(virtual: string, raw: string): PathSpec {
  const directory = virtual.slice(0, virtual.lastIndexOf('/') + 1)
  return new PathSpec({
    virtual,
    directory,
    vfsPath: virtual.slice(1),
    resolved: true,
    rawPath: raw,
  })
}

describe('planCreate', () => {
  // Mirrors python's test_create_places_each_notice_where_the_walk_met_it.
  // GNU tar 1.35, `tar -cvf x.tar d missing g`: d/, d/f, the missing
  // operand's line, then g.
  it('places each notice where the walk met it', async () => {
    const tree = new Tree({ '/d/f': 'a', '/g': 'b' }, ['/d'])
    const result = await plan(tree, [
      ['/d', 'd'],
      ['/missing', 'missing'],
      ['/g', 'g'],
    ])
    expect(result.notices).toEqual([
      { line: 'tar: missing: Cannot stat: No such file or directory', before: 2 },
    ])
    expect(names(result)).toEqual(['d/', 'd/f', 'g'])
  })

  // Mirrors python's test_create_places_a_closed_directory_among_its_siblings.
  it('places a closed directory among its siblings', async () => {
    const tree = new Tree({ '/d/a': 'a', '/d/m/s': 's', '/d/z': 'z' }, ['/d', '/d/m'])
    tree.closed = ['/d/m']
    const result = await plan(tree, [['/d', 'd']])
    expect(result.notices).toEqual([
      { line: 'tar: d/m: Cannot open: Permission denied', before: 2 },
    ])
    expect(names(result)).toEqual(['d/', 'd/a', 'd/z'])
  })

  // Mirrors python's test_create_says_once_which_prefix_a_recorded_name_lost.
  it.each<[string, [string, string][], boolean, Notice[]]>([
    [
      'one operand',
      [['/g', '/g']],
      false,
      [{ line: "tar: Removing leading `/' from member names", before: 0 }],
    ],
    [
      'one file twice',
      [
        ['/g', '/g'],
        ['/g', '../g'],
      ],
      false,
      [
        { line: "tar: Removing leading `/' from member names", before: 0 },
        { line: "tar: Removing leading `/' from hard link targets", before: 1 },
        { line: "tar: Removing leading `../' from member names", before: 1 },
      ],
    ],
    [
      'two files',
      [
        ['/g', '/g'],
        ['/h', '../h'],
      ],
      false,
      [
        { line: "tar: Removing leading `/' from member names", before: 0 },
        { line: "tar: Removing leading `/' from hard link targets", before: 1 },
        { line: "tar: Removing leading `../' from member names", before: 1 },
        { line: "tar: Removing leading `../' from hard link targets", before: 2 },
      ],
    ],
    [
      'dereference',
      [['/g', '/g']],
      true,
      [
        { line: "tar: Removing leading `/' from member names", before: 0 },
        { line: "tar: Removing leading `/' from hard link targets", before: 1 },
      ],
    ],
  ])(
    'says once which prefix a recorded name lost: %s',
    async (_, operands, dereference, expected) => {
      const result = await plan(new Tree({ '/g': 'b', '/h': 'c' }), operands, { dereference })
      expect(result.notices).toEqual(expected)
    },
  )

  // Mirrors python's test_create_leaves_the_archive_out_of_itself_unless_compressed.
  it.each<[string, boolean, string[], Notice[]]>([
    [
      'plain',
      false,
      ['d/', 'd/f'],
      [{ line: 'tar: d/x.tar: archive cannot contain itself; not dumped', before: 2 }],
    ],
    // Through a compressor the archive is a pipe to tar, which stores the
    // file as it stands.
    ['compressed', true, ['d/', 'd/f', 'd/x.tar'], []],
  ])(
    'leaves the archive out of itself unless compressed: %s',
    async (_, compressed, kept, said) => {
      const tree = new Tree({ '/d/f': 'a', '/d/x.tar': '' }, ['/d'])
      const result = await plan(tree, [['/d', 'd']], { archive: '/d/x.tar', compressed })
      expect(names(result)).toEqual(kept)
      expect(result.notices).toEqual(said)
    },
  )

  // Mirrors python's test_create_opens_the_archive_before_the_walk_and_not_on_a_refusal.
  it('opens the archive before the walk and not on a refusal', async () => {
    const tree = new Tree({ '/d/f': 'a' }, ['/d'])
    const seen: string[] = []
    const makeArchive = async (): Promise<void> => {
      await Promise.resolve()
      tree.files.set('/d/x.tar', '')
      seen.push('made')
    }
    const refused = await plan(tree, [], { archive: '/d/x.tar', makeArchive })
    expect(refused.write).toBe(false)
    expect(seen).toEqual([])
    const result = await plan(tree, [['/d', 'd']], { archive: '/d/x.tar', makeArchive })
    expect(seen).toEqual(['made'])
    expect(result.notices.map((notice) => notice.line)).toEqual([
      'tar: d/x.tar: archive cannot contain itself; not dumped',
    ])
  })
})

describe('stripPrefix', () => {
  // Every row is GNU tar 1.35 on debian:stable-slim: `tar -cf` for the
  // notice, `tar -tf` for the stored name. Mirrors the Python
  // STRIP_PREFIX_ROWS table.
  const rows: [string, string, string][] = [
    ['x/../y/f3', 'y/f3', 'x/../'],
    // A `.` climbs nowhere, so GNU stores it and says nothing.
    ['./file', './file', ''],
    // Nothing survives the traversal; memberName supplies the name.
    ['sub/..', '', 'sub/..'],
    // The whole run of leading slashes goes, and is named as typed.
    ['//data/g', 'data/g', '//'],
  ]

  it.each(rows)('drops through the last .. in %s', (spelled, name, prefix) => {
    expect(stripPrefix(spelled)).toEqual([name, prefix])
  })
})
