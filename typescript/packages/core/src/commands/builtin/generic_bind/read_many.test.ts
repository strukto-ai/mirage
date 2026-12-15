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
import { enoent } from '../../../errors/fs.ts'
import { type FileRead, FileStat, FileType, type PathSpec } from '../../../types.ts'
import { BaseVFS } from '../../../vfs/base.ts'
import type { Handed } from '../../../vfs/types.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'

const FILES = new Map([
  ['a', 'one\ntwo\n'],
  ['b', 'three\nfour'],
  ['empty', ''],
])
const encoder = new TextEncoder()

class GroupedVFS extends BaseVFS {
  readonly reads: string[] = []
  readonly stats: string[] = []
  readonly groups: [string[], number | undefined, number | undefined][] = []
  closed = 0

  constructor(private readonly issue = '') {
    super({ name: 'documents' })
  }

  override stat(path: PathSpec): Promise<FileStat> {
    const key = path.vfsPath
    this.stats.push(key)
    if (key === '') return Promise.resolve(new FileStat({ name: '/', type: FileType.DIRECTORY }))
    const data = FILES.get(key)
    if (data === undefined) return Promise.reject(enoent(path))
    return Promise.resolve(new FileStat({ name: key, type: FileType.FILE, size: data.length }))
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    if (path.vfsPath !== '') return Promise.reject(enoent(path))
    return Promise.resolve(
      [...FILES].map(
        ([name, data]) => new FileStat({ name, type: FileType.FILE, size: data.length }),
      ),
    )
  }

  override read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    this.reads.push(path.vfsPath)
    return Promise.resolve(
      encoder
        .encode(FILES.get(path.vfsPath))
        .slice(offset, size === null ? undefined : offset + size),
    )
  }

  override readMany(
    paths: readonly PathSpec[],
    { firstLines, lastLines }: { firstLines?: number; lastLines?: number },
  ): Promise<AsyncIterable<FileRead> | null> {
    this.groups.push([paths.map((p) => p.vfsPath), firstLines, lastLines])
    if (this.issue === 'decline') return Promise.resolve(null)
    return Promise.resolve(this.rows(paths, firstLines, lastLines))
  }

  private async *rows(
    paths: readonly PathSpec[],
    first?: number,
    last?: number,
  ): AsyncIterable<FileRead> {
    try {
      for (const path of [...paths].reverse()) {
        await Promise.resolve()
        const key = path.vfsPath
        const body = FILES.get(key)
        if (body === undefined) continue
        const lines = body.split(/(?<=\n)/)
        const data = encoder.encode(lines.slice(last === undefined ? 0 : -last, first).join(''))
        if (key === 'b') {
          if (this.issue === 'omit') continue
          if (this.issue === 'duplicate') yield { path, data: encoder.encode('wrong') }
          if (this.issue === 'fail') throw enoent(path)
          yield { path, data: this.issue === 'oversize' ? new Uint8Array((1 << 20) + 1) : data }
        } else {
          const stat = new FileStat({ name: key, type: FileType.FILE, size: body.length })
          yield { path, data, stat }
        }
      }
    } finally {
      this.closed++
    }
  }
}

class CountingVFS extends GroupedVFS {
  override lineCount(path: PathSpec): Promise<number> {
    return Promise.resolve((FILES.get(path.vfsPath)?.split('\n').length ?? 1) - 1)
  }
}

async function run(vfs: GroupedVFS, command: string): Promise<[string, string, number]> {
  const workspace = new Workspace({ '/db': vfs })
  try {
    const result = await workspace.shell(command)
    const decoder = new TextDecoder()
    return [decoder.decode(result.stdout), decoder.decode(result.stderr), result.exitCode]
  } finally {
    await workspace.close()
  }
}

describe('grouped reads through Workspace.shell', () => {
  it.each([
    ['cat', undefined, undefined, 'one\ntwo\nthree\nfourone\ntwo\n'],
    ['head -qn 1', 1, undefined, 'one\nthree\none\n'],
    ['tail -qn 1', undefined, 1, 'two\nfourtwo\n'],
    ['wc -l', undefined, undefined, ' 2 /db/a\n 1 /db/b\n 2 /db/a\n 5 total\n'],
  ] as const)('%s opens in order without per-file stats', async (command, first, last, output) => {
    const vfs = new GroupedVFS()
    expect(await run(vfs, command + ' /db/a /db/b /db/a')).toEqual([output, '', 0])
    expect(vfs.groups).toEqual([[['a', 'b'], first, last]])
    expect(vfs.reads).toEqual([])
    expect(vfs.stats).toEqual([])
    expect(vfs.closed).toBe(1)
  })

  it.each(['omit', 'duplicate', 'oversize', 'decline', 'fail'])(
    'falls back for dropped rows (%s)',
    async (issue) => {
      const vfs = new GroupedVFS(issue)
      expect(await run(vfs, 'cat /db/b /db/a /db/empty')).toEqual(['three\nfourone\ntwo\n', '', 0])
      expect(vfs.reads).toContain('b')
      expect(vfs.reads.includes('a')).toBe(issue === 'decline' || issue === 'fail')
      expect(vfs.closed).toBe(issue === 'decline' ? 0 : 1)
    },
  )

  it('reports a missing path and reads a declined window', async () => {
    const vfs = new GroupedVFS('omit')
    const result = await run(vfs, 'head -qn 1 /db/a /db/missing /db/b')
    expect(result[0]).toBe('one\nthree\n')
    expect(result[1]).toContain('/db/missing')
    expect(result[2]).toBe(1)
    expect(vfs.reads).toEqual(['b'])
  })

  it.each([
    ['wc -l /db/a', '2 /db/a\n', 0],
    ['wc -c /db/a', '8 /db/a\n', 0],
    ['wc --total=BAD /db/a', '', 1],
    ['wc --files0-from=/db/a /db/b', '', 1],
  ] as const)('%s reads no file bodies', async (command, output, code) => {
    const vfs = new CountingVFS()
    const result = await run(vfs, command)
    expect([result[0], result[2]]).toEqual([output, code])
    expect(vfs.groups).toEqual([])
    expect(vfs.reads).toEqual([])
  })

  it('only groups positive line windows and keeps them separate from full reads', async () => {
    const vfs = new GroupedVFS()
    const result = await run(vfs, 'head -n 1 /db/a; tail -n +1 /db/a; head -c 2 /db/a; cat /db/a')
    expect(result).toEqual(['one\none\ntwo\nonone\ntwo\n', '', 0])
    expect(vfs.groups).toEqual([
      [['a'], 1, undefined],
      [['a'], undefined, undefined],
    ])
    expect(vfs.reads).toEqual(['a', 'a'])
  })
})
