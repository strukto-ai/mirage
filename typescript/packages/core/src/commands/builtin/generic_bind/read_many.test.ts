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
import { enoent, MissingPathError } from '../../../errors/fs.ts'
import { type FileRead, FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { VFS } from '../../../vfs/base.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import type { Handed } from '../../../vfs/types.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'

const FILES = new Map([
  ['a', 'one\ntwo\n'],
  ['b', 'three\nfour'],
  ['empty', ''],
])
const encoder = new TextEncoder()

class GroupedVFS extends VFS {
  readonly files = new Map(FILES)
  readonly reads: string[] = []
  readonly stats: string[] = []
  readonly listings: string[] = []
  readonly groups: [string[], number | undefined, number | undefined][] = []
  readonly budgets: (number | undefined)[] = []
  closed = 0

  constructor(private readonly issue = '') {
    super({ name: 'documents' })
  }

  override stat(path: PathSpec): Promise<FileStat> {
    const key = path.vfsPath
    this.stats.push(key)
    if (key === '') return Promise.resolve(new FileStat({ name: '/', type: FileType.DIRECTORY }))
    const data = this.files.get(key)
    if (data === undefined) return Promise.reject(enoent(path))
    return Promise.resolve(new FileStat({ name: key, type: FileType.FILE, size: data.length }))
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    this.listings.push(path.vfsPath)
    if (path.vfsPath !== '') return Promise.reject(enoent(path))
    return Promise.resolve(
      [...this.files].map(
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
        .encode(this.files.get(path.vfsPath))
        .slice(offset, size === null ? undefined : offset + size),
    )
  }

  override readMany(
    paths: readonly PathSpec[],
    {
      firstLines,
      lastLines,
      inlineBytes,
    }: { firstLines?: number; lastLines?: number; inlineBytes?: number },
  ): Promise<AsyncIterable<FileRead | MissingPathError> | null> {
    this.budgets.push(inlineBytes)
    this.groups.push([paths.map((p) => p.vfsPath), firstLines, lastLines])
    if (this.issue === 'decline') return Promise.resolve(null)
    return Promise.resolve(this.rows(paths, firstLines, lastLines, inlineBytes))
  }

  private async *rows(
    paths: readonly PathSpec[],
    first?: number,
    last?: number,
    inlineBytes?: number,
  ): AsyncIterable<FileRead | MissingPathError> {
    try {
      let left = inlineBytes
      for (const path of [...paths].reverse()) {
        await Promise.resolve()
        const key = path.vfsPath
        const body = this.files.get(key)
        if (body === undefined) {
          if (this.issue === 'missing') yield new MissingPathError(path)
          if (this.issue === 'duplicate_missing') {
            yield new MissingPathError(path)
            yield { path, data: new Uint8Array() }
          }
          if (this.issue === 'wrong_missing') {
            yield new MissingPathError(PathSpec.fromStrPath(path.virtual, 'wrong'))
          }
          if (this.issue === 'partial_missing') {
            yield new MissingPathError(path)
            throw enoent(path)
          }
          continue
        }
        if (this.boundedReadAhead && left !== undefined) {
          if (body.length > left) {
            const stat = new FileStat({ name: key, type: FileType.FILE, size: body.length })
            yield { path, data: new Uint8Array(), stat }
            continue
          }
          left -= body.length
        }
        const lines = body.split(/(?<=\n)/)
        const data = encoder.encode(lines.slice(last === undefined ? 0 : -last, first).join(''))
        if (this.issue === 'reuse') {
          yield { path, data }
          data.fill(0)
          continue
        }
        if (this.issue === 'bulky') {
          const fingerprint = 'f'.repeat(64 * 1024)
          const stat = new FileStat({
            name: key,
            type: FileType.FILE,
            size: body.length,
            fingerprint,
          })
          yield { path, data, stat }
          continue
        }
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

class BoundedVFS extends GroupedVFS {
  override readonly boundedReadAhead = true
}

class CountingVFS extends GroupedVFS {
  override lineCount(path: PathSpec): Promise<number> {
    return Promise.resolve((this.files.get(path.vfsPath)?.split('\n').length ?? 1) - 1)
  }
}

class ListedPastBudgetVFS extends GroupedVFS {
  override async readdir(path: PathSpec): Promise<FileStat[]> {
    const rows = await super.readdir(path)
    return [
      ...rows,
      new FileStat({ name: 'big', type: FileType.FILE, size: 2 << 20 }),
      new FileStat({ name: 'dir', type: FileType.DIRECTORY }),
    ]
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    if (path.vfsPath !== 'big') return super.read(path, handed, offset, size)
    this.reads.push('big')
    const data = encoder.encode('big\n')
    return Promise.resolve(data.slice(offset, size === null ? undefined : offset + size))
  }
}

/** A mount that sends each file whole, and counts the most stats and the most reads it was asked for at once. */
class WholeVFS extends GroupedVFS {
  private readonly asking = { stat: 0, read: 0, list: 0 }
  readonly together = { stat: 0, read: 0, list: 0 }

  protected async asked(kind: 'stat' | 'read' | 'list'): Promise<void> {
    this.asking[kind] += 1
    this.together[kind] = Math.max(this.together[kind], this.asking[kind])
    for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve))
    this.asking[kind] -= 1
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    await this.asked('stat')
    return super.stat(path)
  }

  override async read(path: PathSpec): Promise<Uint8Array> {
    await this.asked('read')
    return super.read(path)
  }

  override async readMany(
    paths: readonly PathSpec[],
    options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
  ): Promise<AsyncIterable<FileRead | MissingPathError> | null> {
    await this.asked('read')
    return super.readMany(paths, options)
  }
}

/** The files, kept in folders. */
class FoldersVFS extends WholeVFS {
  constructor() {
    super()
    this.files.clear()
    this.files.set('x/a', 'one\n').set('x/b', 'two\n').set('x/only', 'three\n')
    this.files.set('y/a', 'one\n').set('y/b', 'four\n')
  }

  override stat(path: PathSpec): Promise<FileStat> {
    if (path.vfsPath === 'x' || path.vfsPath === 'y')
      return Promise.resolve(new FileStat({ name: path.vfsPath, type: FileType.DIRECTORY }))
    return super.stat(path)
  }

  override async readdir(path: PathSpec): Promise<FileStat[]> {
    await this.asked('list')
    this.listings.push(path.vfsPath)
    if (path.vfsPath === '')
      return ['x', 'y'].map((name) => new FileStat({ name, type: FileType.DIRECTORY }))
    const folder = `${path.vfsPath}/`
    return [...this.files]
      .filter(([key]) => key.startsWith(folder))
      .map(
        ([key, data]) =>
          new FileStat({
            name: key.slice(folder.length),
            type: FileType.FILE,
            size: data.length,
          }),
      )
  }
}

/** Folders whose listings are not kept, so each entry is stat'ed. */
class LiveVFS extends FoldersVFS {
  override readonly indexTtl = 0
}

async function run(vfs: GroupedVFS, command: string): Promise<[string, string, number]> {
  const workspace = new Workspace({
    '/': [new RAMVFS(), MountMode.WRITE],
    '/db': [vfs, MountMode.READ],
  })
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
    ['grep -c one', undefined, undefined, '/db/a:1\n/db/b:0\n/db/a:1\n'],
    ['rg -c one', undefined, undefined, '/db/a:1\n/db/a:1\n'],
    ['rg --count-matches e', undefined, undefined, '/db/a:1\n/db/b:2\n/db/a:1\n'],
  ] as const)('%s opens in order without per-file stats', async (command, first, last, output) => {
    const vfs = new BoundedVFS()
    expect(await run(vfs, command + ' /db/a /db/b /db/a')).toEqual([output, '', 0])
    expect(vfs.groups).toEqual([[['a', 'b'], first, last]])
    expect(vfs.reads).toEqual([])
    expect(vfs.stats).toEqual([])
    expect(vfs.closed).toBe(1)
    expect(vfs.budgets).toEqual([1 << 20])
  })

  it.each([
    'rg -c -q one /db/a /db/b',
    'rg -c -m0 one /db/a /db/b',
    'rg --files /db/a /db/b',
    "rg -c '[' /db/a /db/b",
  ])('skips unneeded batches for %s', async (line) => {
    const vfs = new BoundedVFS()
    await run(vfs, line)
    expect(vfs.groups).toEqual([])
  })

  it.each(['fmt', 'fold', 'expand', 'unexpand'])(
    '%s leaves later operands untouched when the pipe closes',
    async (command) => {
      const vfs = new BoundedVFS()
      vfs.files.set('a', 'first\n\n' + ('x'.repeat(70) + '\n\n').repeat(16384))
      expect(await run(vfs, command + ' /db/a /db/b | head -n 1')).toEqual(['first\n', '', 0])
      expect(vfs.stats).not.toContain('b')
      expect(vfs.reads).not.toContain('b')
      expect(vfs.groups).toEqual([])
    },
  )

  it.each([
    'column /db/a /db/b',
    'iconv -f utf-8 -t latin1 /db/a /db/b',
    'od -c /db/a /db/b',
    'hexdump -C /db/a /db/b',
    'tac /db/a /db/b',
    'file /db/a /db/b',
    'cmp /db/a /db/b',
    'join /db/a /db/b',
    'zgrep -n o /db/a /db/b',
    'zcat -f /db/a /db/b',
    'gzip -v -c /db/a /db/b > /out',
    'bzip2 -c /db/a /db/b > /out',
    'zcmp /db/a /db/b',
  ])('reads the files of %s in one batch', async (line) => {
    const expected = await run(new WholeVFS('decline'), line)
    const vfs = new WholeVFS()
    expect(await run(vfs, line)).toEqual(expected)
    expect(vfs.groups.map(([keys]) => keys)).toEqual([['a', 'b']])
    expect(vfs.reads).toEqual([])
    expect(vfs.stats).toEqual([])
  })

  it.each(['tac /db/a /db/b', 'cmp -l /db/a /db/b', 'zcmp -l /db/a /db/b', 'rg o /db/a /db/b'])(
    'gives %s no batch into a pipe its reader may close',
    async (line) => {
      const vfs = new WholeVFS()
      const [out, , code] = await run(vfs, `${line} | head -n 1`)
      expect([out.split('\n').length, code]).toEqual([2, 0])
      expect(vfs.groups.map(([keys]) => keys)).not.toContainEqual(['a', 'b'])
      expect(vfs.together.read).toBe(1)
    },
  )

  it('reads nothing for cmp -s where the sizes differ', async () => {
    const vfs = new WholeVFS()
    expect(await run(vfs, 'cmp -s /db/a /db/empty')).toEqual(['', '', 1])
    expect(vfs.reads).toEqual([])
    expect(vfs.groups).toEqual([])
  })

  it.each([
    'od -N 3 /db/a /db/b',
    'hexdump -n 3 /db/a /db/b',
    'cd /db; od --traditional a 2',
    'cd /db; od a +2',
    'cmp -n 2 /db/a /db/b',
    'zcmp -n 2 /db/a /db/b',
    'zgrep -q o /db/a /db/b',
  ])('starts with the first file of %s, whose read is cut short', async (line) => {
    const vfs = new WholeVFS()
    await run(vfs, line)
    expect(vfs.reads[0]).toBe('a')
  })

  it.each([
    'cp /db/a /db/b /db/empty /',
    'tar -cf /x.tar /db/a /db/b /db/empty',
    'zip -q /x.zip /db/a /db/b /db/empty',
    'rg o /db/a /db/b /db/empty',
  ])('asks what the files of %s are together', async (line) => {
    const vfs = new WholeVFS()
    expect((await run(vfs, line))[2]).toBe(0)
    expect(vfs.stats).toHaveLength(3)
    // The first file goes out beside the batch of the others.
    expect(vfs.reads[0]).toBe('a')
    expect(vfs.together).toEqual({ stat: 3, read: 2, list: 0 })
  })

  it('asks for a source cp has just made in its turn', async () => {
    const line = 'mkdir /s /d; echo hi > /s/x; cp /s/x /d/x /d; cat /d/x'
    expect(await run(new WholeVFS(), line)).toEqual([
      'hi\n',
      "cp: '/d/x' and '/d/x' are the same file\n",
      0,
    ])
  })

  it.each([
    [
      'echo old > /d/x; ln -s /d/x~ /alias; cp -L --backup=simple /s/x /alias /d; cat /d/alias',
      'old\n',
    ],
    ['cp -r --parents /s/x /d/s /d; cat /d/d/s/x', 'hi\n'],
    ['mkdir /s/n; cp /s/x /s/n/f; cp -r /s/. /n/f /; cat /f', 'hi\n'],
    ['echo f > /f; cp -r /s /d/s/../../f /d; cat /d/f', 'f\n'],
  ])('finds a source the line made beside its targets: %s', async (line, made) => {
    const told = await run(new WholeVFS(), `mkdir /s /d; echo hi > /s/x; ${line}`)
    expect(told).toEqual([made, '', 0])
  })

  it.each([
    [
      '-r',
      ['x/a', 'x/b', 'y/a', 'y/b'],
      'diff -r /db/x/b /db/y/b\n1c1\n< two\n---\n> four\nOnly in /db/x: only\n',
    ],
    ['-rq', ['x/a', 'y/a'], 'Files /db/x/b and /db/y/b differ\nOnly in /db/x: only\n'],
  ])("reads two folders' files together for diff %s", async (option, read, output) => {
    const vfs = new FoldersVFS()
    expect(await run(vfs, `diff ${option} /db/x /db/y`)).toEqual([output, '', 1])
    expect(vfs.groups.map(([keys]) => [...keys].sort())).toEqual([read])
    expect(vfs.reads).toEqual([])
  })

  it.each([1, 2])('has diff ask for %i at once where its mount takes no more', async (width) => {
    class NarrowVFS extends LiveVFS {
      override readonly concurrentReads = width
    }
    const vfs = new NarrowVFS()
    expect((await run(vfs, 'diff -ru /db/x /db/y'))[2]).toBe(1)
    expect([vfs.together.list, vfs.together.stat]).toEqual([width, width])
  })

  it('ends a cancelled diff beside a stat that never answers', async () => {
    const cancel = new AbortController()
    class StalledVFS extends LiveVFS {
      override stat(path: PathSpec): Promise<FileStat> {
        if (path.vfsPath !== 'y/b') return super.stat(path)
        cancel.abort()
        return new Promise<FileStat>(() => undefined)
      }
    }
    const workspace = new Workspace({ '/db': [new StalledVFS(), MountMode.READ] })
    try {
      await expect(
        workspace.shell('diff -r /db/x /db/y', { signal: cancel.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      await workspace.close()
    }
  })

  it('asks once for an entry diff has on both sides', async () => {
    const vfs = new LiveVFS()
    expect((await run(vfs, 'diff -y /db/x /db/x'))[2]).toBe(0)
    expect(vfs.stats.filter((name) => name.includes('/')).sort()).toEqual(['x/a', 'x/b', 'x/only'])
  })

  it('keeps streaming counts into a pipe', async () => {
    const vfs = new BoundedVFS()
    expect(await run(vfs, 'rg -c e /db/a /db/b | head -n1')).toEqual(['/db/a:1\n', '', 0])
    expect(vfs.reads[0]).toBe('a')
    for (const [keys] of vfs.groups) expect(keys).not.toContain('a')
  })

  it('still stats before reading count operands without opt-in', async () => {
    const vfs = new GroupedVFS()
    expect(await run(vfs, 'rg -c e /db/a /db/b')).toEqual(['/db/a:1\n/db/b:1\n', '', 0])
    expect(vfs.stats).toEqual(['a', 'b'])
    expect(vfs.reads[0]).toBe('a')
    for (const [keys] of vfs.groups) expect(keys).not.toContain('a')
  })

  it('streams oversized files using their batched stats', async () => {
    const vfs = new BoundedVFS()
    const large = 'one\n'.repeat((1 << 18) + 1)
    vfs.files.set('a', large).set('b', large)
    expect(await run(vfs, 'rg -c one /db/a /db/b')).toEqual(['/db/a:262145\n/db/b:262145\n', '', 0])
    expect(vfs.groups).toEqual([[['a', 'b'], undefined, undefined]])
    expect(vfs.stats).toEqual([])
    expect(vfs.reads).toEqual(['a', 'b'])
  })

  it('owns the bytes before a cursor can reuse its buffer', async () => {
    const vfs = new BoundedVFS('reuse')
    expect(await run(vfs, 'rg -c e /db/a /db/b')).toEqual(['/db/a:1\n/db/b:1\n', '', 0])
    expect(vfs.groups).toHaveLength(1)
    expect(vfs.reads).toEqual([])
  })

  it('preserves aliases of a named file', async () => {
    const vfs = new BoundedVFS()
    const ws = new Workspace({ '/db': [vfs, MountMode.WRITE] })
    try {
      await ws.vfs.symlink('/db/link', '/db/a')
      const result = await ws.shell('rg -c one /db/a /db/link')
      expect(result.stdoutText).toBe('/db/a:1\n/db/link:1\n')
      expect(result.exitCode).toBe(0)
      expect(vfs.groups).toEqual([[['a'], undefined, undefined]])
      expect(vfs.reads).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it.each(['omit', 'duplicate', 'oversize', 'decline', 'fail'])(
    'falls back for dropped rows (%s)',
    async (issue) => {
      const vfs = new GroupedVFS(issue)
      expect(await run(vfs, 'cat /db/b /db/a /db/empty')).toEqual(['three\nfourone\ntwo\n', '', 0])
      expect(vfs.reads).toContain('b')
      // After a failed batch the read-ahead asks again for the files left to
      // their own reads, and its batch answers a.
      expect(vfs.reads.includes('a')).toBe(issue === 'decline')
      expect(vfs.closed).toBe(issue === 'decline' ? 0 : issue === 'fail' ? 2 : 1)
    },
  )

  // A batch whose rows do not fit in what the workspace has left is
  // declined, and so is the read-ahead's for the files a read then reads
  // whole, so each file is read on its own as without one.
  it.each([
    ['cat /db/a /db/b', 'one\ntwo\nthree\nfour', 2],
    ['wc -c /db/a /db/b', ' 8 /db/a\n10 /db/b\n18 total\n', 1],
    ['rg -c e /db/a /db/b', '/db/a:1\n/db/b:1\n', 2],
  ] as const)('falls back when a batch passes max_memory (%s)', async (command, output, groups) => {
    const vfs = new BoundedVFS('bulky')
    const workspace = new Workspace({ '/db': vfs }, { maxMemory: 32 * 1024 })
    try {
      const result = await workspace.shell(command)
      const decoder = new TextDecoder()
      expect([
        decoder.decode(result.stdout),
        decoder.decode(result.stderr),
        result.exitCode,
      ]).toEqual([output, '', 0])
    } finally {
      await workspace.close()
    }
    expect(vfs.groups).toHaveLength(groups)
    expect(vfs.budgets[0]).toBeLessThanOrEqual(32 * 1024)
  })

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

/**
 * A VFS whose stat takes the stored row, so the stored listing proves a name
 * it leaves out absent even outside the command that fetched it.
 */
class ProvenListingVFS extends ListedPastBudgetVFS {
  override readonly handed = { stat: ['entry'] } as const
}

/** A batch-reading VFS that cannot list, so its mount keeps no listings. */
class UnlistedVFS extends GroupedVFS {
  override supports(name: string): boolean {
    return name !== 'readdir' && super.supports(name)
  }
}

describe('MountEntry.readMany and the stored listings', () => {
  it.each([
    ['cat', 'cat:', "'/db/gone*'", 1],
    ['jq .', 'jq: error: Could not open file', '/db/gone*', 2],
  ] as const)(
    '%s uses the glob listing for misses without a batch',
    async (command, error, first, code) => {
      const vfs = new GroupedVFS()
      expect(await run(vfs, command + ' /db/gone* /db/missing')).toEqual([
        '',
        `${error} ${first}: No such file or directory\n${error} /db/missing: No such file or directory\n`,
        code,
      ])
      expect(vfs.listings).toEqual([''])
      expect(vfs.groups).toEqual([])
      expect(vfs.stats).toEqual([])
      expect(vfs.reads).toEqual([])
    },
  )

  it('leaves only files in the batch after a glob', async () => {
    const vfs = new GroupedVFS()
    expect(await run(vfs, 'cat /db/missing /db/a*')).toEqual([
      'one\ntwo\n',
      'cat: /db/missing: No such file or directory\n',
      1,
    ])
    expect(vfs.groups).toEqual([[['a'], undefined, undefined]])
    expect(vfs.stats).toEqual([])
    expect(vfs.reads).toEqual([])
  })

  it.each([false, true])(
    'does not hide a new file with an old listing (handed %s)',
    async (handed) => {
      const vfs = handed ? new ProvenListingVFS() : new GroupedVFS()
      const ws = new Workspace({ '/db': vfs })
      try {
        await ws.shell('ls /db >/dev/null')
        vfs.files.set('added', 'new\n')
        const result = await ws.shell('cat /db/added')
        expect(result.stdoutText).toBe('new\n')
        expect(result.exitCode).toBe(0)
        expect(vfs.groups).toEqual([[['added'], undefined, undefined]])
      } finally {
        await ws.close()
      }
    },
  )

  // Called outside a command, so no memory budget lowers the limit.
  it('skips listed folders and large files in a whole batch', async () => {
    const vfs = new ProvenListingVFS()
    const workspace = new Workspace({ '/db': vfs })
    try {
      await workspace.shell('ls /db >/dev/null')
      const paths = ['/db/a', '/db/gone', '/db/big', '/db/dir']
      expect(await workspace.mount('/db/').readMany(paths, 1 << 20, {})).not.toBeNull()
      expect(vfs.groups).toEqual([[['a', 'gone'], undefined, undefined]])
    } finally {
      await workspace.close()
    }
  })

  it('sends no stat batch when the listings answer every path, a miss included', async () => {
    const vfs = new ProvenListingVFS()
    const workspace = new Workspace({ '/db': vfs })
    try {
      await workspace.shell('ls /db >/dev/null')
      const paths = ['/db/a', '/db/gone']
      expect(await workspace.mount('/db/').readMany(paths, 1 << 20, { firstLines: 0 })).toBeNull()
      expect(vfs.groups).toEqual([])
    } finally {
      await workspace.close()
    }
  })

  it('sends every path on a mount that keeps no listings', async () => {
    const vfs = new UnlistedVFS()
    const workspace = new Workspace({ '/db': vfs })
    try {
      const mount = workspace.mount('/db/')
      expect(await mount.readMany(['/db/a', '/db/b'], 1 << 20, {})).not.toBeNull()
      expect(await mount.readMany(['/db/a', '/db/b'], 1 << 20, { firstLines: 0 })).not.toBeNull()
      expect(vfs.groups).toEqual([
        [['a', 'b'], undefined, undefined],
        [['a', 'b'], 0, undefined],
      ])
    } finally {
      await workspace.close()
    }
  })
})

// A mount whose batch leaves missing files out, as readMany may, and whose
// stat of one waits, a bounded number of scheduler turns, until the stats of
// all three have been in flight at once.
class StatsTogetherVFS extends GroupedVFS {
  inFlight = 0
  most = 0
  readonly alone: string[] = []

  override async stat(path: PathSpec): Promise<FileStat> {
    this.inFlight += 1
    this.most = Math.max(this.most, this.inFlight)
    try {
      let turns = 0
      while (this.most < 3 && turns < 1000) {
        await Promise.resolve()
        turns += 1
      }
      if (this.most < 3) this.alone.push(path.vfsPath)
      return await super.stat(path)
    } finally {
      this.inFlight -= 1
    }
  }
}

// A mount whose first stat of a path fails with an error that names no file
// condition, as a store's client may, and answers after.
class FlakyStatVFS extends GroupedVFS {
  readonly failed = new Set<string>()

  override async stat(path: PathSpec): Promise<FileStat> {
    if (!this.failed.has(path.vfsPath)) {
      this.failed.add(path.vfsPath)
      this.stats.push(path.vfsPath)
      throw new Error('store hiccup')
    }
    return super.stat(path)
  }
}

// A mount whose root listing also names a folder `dir`, and whose file `a`
// grows to 20 bytes once `grown` is set.
class GrownVFS extends BoundedVFS {
  grown = false

  override async stat(path: PathSpec): Promise<FileStat> {
    if (path.vfsPath === 'a' && this.grown) {
      this.stats.push('a')
      return new FileStat({ name: 'a', type: FileType.FILE, size: 20 })
    }
    if (path.vfsPath === 'dir') {
      this.stats.push('dir')
      return new FileStat({ name: 'dir', type: FileType.DIRECTORY })
    }
    return super.stat(path)
  }

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    if (path.vfsPath === 'a' && this.grown) {
      this.reads.push('a')
      return encoder.encode('x'.repeat(20)).slice(offset, size === null ? undefined : offset + size)
    }
    return super.read(path, handed, offset, size)
  }

  override async readdir(path: PathSpec): Promise<FileStat[]> {
    const rows = await super.readdir(path)
    if (path.vfsPath !== '') return rows
    return [...rows, new FileStat({ name: 'dir', type: FileType.DIRECTORY })]
  }
}

describe('confirmed absence through Workspace.shell', () => {
  it('reports a failed listing beside the counts of batched files', async () => {
    const vfs = new GrownVFS()
    expect(await run(vfs, 'rg -c one /db/dir /db/a /db/b')).toEqual([
      '/db/a:1\n',
      'rg: /db/dir: No such file or directory (os error 2)\n',
      2,
    ])
    expect(vfs.stats).toEqual(['dir'])
    expect(vfs.listings).toContain('dir')
    expect(vfs.reads).toEqual([])
  })

  it.each(['rg -l one /db/dir /db/dir', 'rg -c one /db/dir/ /db/dir/'])(
    'skips the operand batch for %s',
    async (line) => {
      const vfs = new GrownVFS()
      await run(vfs, line)
      expect(vfs.listings).toContain('dir')
      expect(vfs.groups).toEqual([])
    },
  )

  it.each(['missing', 'omit', 'oversize', 'fail'])(
    'keeps missing errors and reads omitted files for rg counts (%s)',
    async (issue) => {
      const vfs = new ConfirmedVFS(issue)
      expect(await run(vfs, 'rg -c e /db/a /db/nope /db/b')).toEqual([
        '/db/a:1\n/db/b:1\n',
        'rg: /db/nope: No such file or directory (os error 2)\n',
        2,
      ])
      expect(vfs.groups[0]).toEqual([['a', 'nope', 'b'], undefined, undefined])
      if (issue === 'missing') {
        expect(vfs.stats).toEqual([])
        expect(vfs.reads).toEqual([])
      } else {
        expect(vfs.reads).toContain('b')
      }
    },
  )

  it.each([true, false])('uses one batch with or without a file (%s)', async (withFile) => {
    const vfs = new GroupedVFS('missing')
    const operands = withFile ? '/db/a /db/missing /db/missing' : '/db/missing'
    expect(await run(vfs, 'cat ' + operands)).toEqual([
      withFile ? 'one\ntwo\n' : '',
      'cat: /db/missing: No such file or directory\n'.repeat(withFile ? 2 : 1),
      1,
    ])
    expect(vfs.groups).toEqual([[withFile ? ['a', 'missing'] : ['missing'], undefined, undefined]])
    expect(vfs.reads).toEqual([])
    expect(vfs.stats).toEqual([])
    expect(vfs.listings).toEqual([])
  })

  // Missing files the batch left out are stat'ed in one round and never
  // read, rather than read or stat'ed one after another.
  it.each([
    ['cat', 'cat: ', '', 1],
    ['jq .', 'jq: error: Could not open file ', '', 2],
    ['grep -c x', 'grep: ', '', 2],
    ['md5sum', 'md5sum: ', '', 1],
    ['wc -l', 'wc: ', '0 total\n', 1],
  ] as const)(
    'checks the files a batch leaves out together (%s)',
    async (command, prefix, stdout, code) => {
      const vfs = new StatsTogetherVFS()
      const operands = ['/db/m1', '/db/m2', '/db/m3']
      expect(await run(vfs, `${command} ${operands.join(' ')}`)).toEqual([
        stdout,
        operands.map((path) => `${prefix}${path}: No such file or directory\n`).join(''),
        code,
      ])
      expect(vfs.groups).toEqual([[['m1', 'm2', 'm3'], undefined, undefined]])
      expect([...vfs.stats].sort()).toEqual(['m1', 'm2', 'm3'])
      expect(vfs.alone).toEqual([])
      expect(vfs.reads).toEqual([])
      expect(vfs.listings).toEqual([])
    },
  )

  // The batch keeps what it answered, and a file whose check failed is asked
  // again when the command reaches it.
  it('leaves a left-out file whose stat fails to its own read', async () => {
    const vfs = new FlakyStatVFS()
    expect(await run(vfs, 'cat /db/a /db/m1')).toEqual([
      'one\ntwo\n',
      'cat: /db/m1: No such file or directory\n',
      1,
    ])
    expect(vfs.groups).toEqual([[['a', 'm1'], undefined, undefined]])
    expect(vfs.stats).toEqual(['m1', 'm1'])
    expect(vfs.reads).toEqual([])
  })

  // A batch whose misses outgrow what the workspace has left is dropped, as
  // one whose own rows do, and each file is then checked on its own.
  it('counts misses toward the batch memory', async () => {
    const deep = Array.from({ length: 40 }, () => 'd'.repeat(200)).join('/')
    const keys = ['x', 'y', 'z'].map((name) => `${name}/${deep}`)
    const vfs = new GroupedVFS()
    const workspace = new Workspace({ '/db': vfs }, { maxMemory: 32 * 1024 })
    try {
      const result = await workspace.shell('cat ' + keys.map((key) => `/db/${key}`).join(' '))
      const decoder = new TextDecoder()
      expect([
        decoder.decode(result.stdout),
        decoder.decode(result.stderr),
        result.exitCode,
      ]).toEqual([
        '',
        keys.map((key) => `cat: /db/${key}: No such file or directory\n`).join(''),
        1,
      ])
    } finally {
      await workspace.close()
    }
    expect(vfs.groups).toEqual([[keys, undefined, undefined]])
    expect([...vfs.stats].sort()).toEqual([...keys, ...keys].sort())
  })

  // A batch for stats alone gains no row of its own: a file the stored listing
  // sizes still meets its own fresh check beside a miss, so a file grown since
  // the listing is counted whole.
  it('keeps a listed file fresh beside a miss', async () => {
    const vfs = new GrownVFS()
    const workspace = new Workspace({ '/db': vfs })
    try {
      await workspace.shell('ls /db > /dev/null')
      vfs.grown = true
      vfs.stats.length = 0
      vfs.groups.length = 0
      const result = await workspace.shell('wc -c /db/a /db/dir/m')
      const decoder = new TextDecoder()
      expect([
        decoder.decode(result.stdout),
        decoder.decode(result.stderr),
        result.exitCode,
      ]).toEqual(['20 /db/a\n20 total\n', 'wc: /db/dir/m: No such file or directory\n', 1])
    } finally {
      await workspace.close()
    }
    expect(vfs.groups).toEqual([[['dir/m'], 0, undefined]])
  })

  it.each(['duplicate_missing', 'wrong_missing', 'partial_missing'])(
    'falls back for an ambiguous missing member (%s)',
    async (issue) => {
      const vfs = new GroupedVFS(issue)
      expect(await run(vfs, 'cat /db/missing')).toEqual([
        '',
        'cat: /db/missing: No such file or directory\n',
        1,
      ])
      expect(vfs.stats).toEqual(['missing'])
      expect(vfs.listings).toEqual([])
    },
  )

  it.each(['preVfs', 'postVfs'] as const)(
    'defers missing batches with a live %s hook',
    async (hook) => {
      const vfs = new ConfirmedVFS('missing')
      const ws = new Workspace({ '/db': vfs })
      ws.policies.add({ [hook]: () => Promise.resolve(null) })
      try {
        const result = await ws.shell('cat /db/missing')
        expect(new TextDecoder().decode(result.stderr)).toBe(
          'cat: /db/missing: No such file or directory\n',
        )
        expect(result.exitCode).toBe(1)
        expect(vfs.groups).toEqual([])
        expect(vfs.stats).toEqual(['missing'])
        expect(vfs.listings).toEqual([])
      } finally {
        await ws.close()
      }
    },
  )

  it('preserves the link target for an unconfirmed miss', async () => {
    const ws = new Workspace({ '/db': [new ConfirmedVFS(), MountMode.WRITE] })
    try {
      await ws.vfs.symlink('/db/link', '/db/missing')
      await expect(ws.stat('/db/link')).rejects.toMatchObject({
        code: 'ENOENT',
        virtualPath: '/db/missing',
      })
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['missing', []],
    ['', ['p/a', 'q/b', 'r/c']],
  ] as const)(
    'uses a definitive stat without listing parents for wc -c (%s)',
    async (issue, stats) => {
      const vfs = new ConfirmedVFS(issue)
      const names = ['p/a', 'q/b', 'r/c']
      expect(await run(vfs, 'wc -c ' + names.map((name) => '/db/' + name).join(' '))).toEqual([
        '0 total\n',
        names.map((name) => `wc: /db/${name}: No such file or directory\n`).join(''),
        1,
      ])
      expect(vfs.groups).toEqual([[names, 0, undefined]])
      expect(vfs.stats).toEqual(stats)
      expect(vfs.reads).toEqual([])
      expect(vfs.listings).toEqual([])
    },
  )

  it('takes wc -c sizes from the stat batch', async () => {
    const vfs = new GroupedVFS()
    expect(await run(vfs, 'wc -c /db/a /db/b /db/empty')).toEqual([
      ' 8 /db/a\n10 /db/b\n 0 /db/empty\n18 total\n',
      '',
      0,
    ])
    expect(vfs.groups).toEqual([[['a', 'b', 'empty'], 0, undefined]])
    expect(vfs.stats).toEqual(['b', 'b'])
    expect(vfs.reads).toEqual([])
    expect(vfs.listings).toEqual([])
  })

  it.each([
    [
      "stat -c '%n %s' /db/a /db/missing /db/empty",
      '/db/a 8\n/db/empty 0\n',
      "stat: cannot statx '/db/missing': No such file or directory\n",
      1,
    ],
    [
      'ls /db/a /db/missing /db/empty',
      '/db/a\n/db/empty\n',
      "ls: cannot access '/db/missing': No such file or directory\n",
      2,
    ],
    [
      'ls -d /db/a /db/missing /db/empty',
      '/db/a\n/db/empty\n',
      "ls: cannot access '/db/missing': No such file or directory\n",
      2,
    ],
  ] as const)(
    'shares one stat batch across operands (%s)',
    async (command, output, error, code) => {
      const vfs = new ConfirmedVFS('missing')
      expect(await run(vfs, command)).toEqual([output, error, code])
      expect(vfs.groups).toEqual([[['a', 'missing', 'empty'], 0, undefined]])
      expect(vfs.stats).toEqual([])
      expect(vfs.listings).toEqual([])
      expect(vfs.reads).toEqual([])
    },
  )

  it('leaves files listed past the budget out of a whole batch', async () => {
    const vfs = new ListedPastBudgetVFS()
    expect(await run(vfs, 'ls /db >/dev/null; cat /db/a /db/big /db/gone /db/b')).toEqual([
      'one\ntwo\nbig\nthree\nfour',
      'cat: /db/gone: No such file or directory\n',
      1,
    ])
    expect(vfs.groups).toHaveLength(1)
    expect(vfs.groups[0]?.[0]).toEqual(expect.arrayContaining(['a', 'b']))
    expect(vfs.groups[0]?.[0]).not.toContain('big')
    expect(vfs.reads).toContain('big')
  })

  it('leaves listed paths out of a stat batch', async () => {
    const vfs = new GroupedVFS()
    expect(await run(vfs, 'ls /db >/dev/null; stat -c %s /db/a /db/empty')).toEqual([
      '8\n0\n',
      '',
      0,
    ])
    expect(vfs.listings).toEqual([''])
    expect(vfs.groups).toEqual([])
    expect(vfs.stats).toEqual([])
  })

  // jq's batch asks for every input, and the files it leaves out are stat'ed
  // together, so three missing inputs cost one round, not a read each in
  // turn; under -n there is no batch, and an input the program never reads is
  // never asked for.
  it.each([
    ['', 'jq . /db/p/a /db/q/b /db/r/c', [], ['p/a', 'q/b', 'r/c'], true],
    ['missing', 'jq . /db/p/a /db/q/b /db/r/c', [], [], true],
    ['missing', 'jq -n 1 /db/missing', [], [], false],
    ['', "jq -n 'first(inputs)' /db/value /db/missing", ['value'], [], false],
  ] as const)(
    'lets jq learn absence only of inputs it asks for (%s, %s)',
    async (issue, command, reads, stats, batched) => {
      const vfs = new ConfirmedVFS(issue)
      const result = await run(vfs, command)
      if (command.startsWith('jq . ')) {
        expect(result).toEqual([
          '',
          ['p/a', 'q/b', 'r/c']
            .map(
              (name) => `jq: error: Could not open file /db/${name}: No such file or directory\n`,
            )
            .join(''),
          2,
        ])
      } else {
        expect(result).toEqual(['1\n', '', 0])
      }
      expect(vfs.reads).toEqual(reads)
      expect([...vfs.stats].sort()).toEqual(stats)
      expect(vfs.groups.length > 0).toBe(batched)
      expect(vfs.listings).toEqual([])
    },
  )

  it('lets a file test use the definitive stat', async () => {
    const vfs = new ConfirmedVFS()
    expect(await run(vfs, 'test -e /db/missing; echo $?')).toEqual(['1\n', '', 0])
    expect(vfs.stats).toEqual(['missing'])
    expect(vfs.listings).toEqual([])
    expect(vfs.reads).toEqual([])
    expect(vfs.groups).toEqual([])
  })

  it.each(['rg needle', 'grep -r needle'])('shares the definitive stat for %s', async (command) => {
    const vfs = new ConfirmedVFS()
    const [stdout, stderr, code] = await run(vfs, command + ' /db/missing')
    expect(stdout).toBe('')
    expect(stderr).toContain('/db/missing: No such file or directory')
    expect(code).toBe(2)
    expect(vfs.stats).toEqual(['missing'])
    expect(vfs.reads).toEqual([])
    expect(vfs.groups).toEqual([])
    expect(vfs.listings).toEqual([])
  })
})

class ConfirmedVFS extends BoundedVFS {
  override async stat(path: PathSpec): Promise<FileStat> {
    try {
      return await super.stat(path)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      throw new MissingPathError(path)
    }
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    if (this.files.has(path.vfsPath)) return super.read(path, handed, offset, size)
    this.reads.push(path.vfsPath)
    return path.vfsPath === 'value'
      ? Promise.resolve(encoder.encode('1\n'))
      : Promise.reject(new MissingPathError(path))
  }

  override searchFiles(path: PathSpec): never {
    throw new Error('unexpected search of ' + path.virtual)
  }
}
