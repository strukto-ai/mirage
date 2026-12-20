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
import type { FileEntryWithStats } from 'ssh2'
import { wallNs } from '@struktoai/mirage-core/utils/dates'
import { type FileStat, FileType, PathSpec } from '@struktoai/mirage-core/types'
import { mountKey } from '@struktoai/mirage-core/utils/key_prefix'
import {
  RunAccessor,
  makeFakeAccessor,
  type FakeSftp,
  type RunAnswer,
} from '../../../../tests/core/ssh/_test_utils.ts'
import { treeCommand } from '@struktoai/mirage-core/core/posix/fs/stat'
import { readdir, readTree } from './readdir.ts'
import { attrsToFileStat, stat } from './stat.ts'

function spec(p: string): PathSpec {
  return PathSpec.fromStrPath(p)
}

function paths(rows: readonly FileStat[], virtual: string): string[] {
  return rows.map((row) => `${virtual}/${row.name}`)
}

describe('core/ssh/fs/readdir', () => {
  it('returns sorted virtual paths under a directory', async () => {
    const accessor = makeFakeAccessor({
      files: new Map([
        ['/data/b.txt', { data: new Uint8Array() }],
        ['/data/a.txt', { data: new Uint8Array() }],
      ]),
      dirs: new Map([
        ['/', {}],
        ['/data', {}],
      ]),
    })
    const out = await readdir(accessor, spec('/data'))
    expect(paths(out, '/data')).toEqual(['/data/a.txt', '/data/b.txt'])
  })

  it('throws ENOENT for a missing directory', async () => {
    const accessor = makeFakeAccessor({
      files: new Map(),
      dirs: new Map([['/', {}]]),
    })
    await expect(readdir(accessor, spec('/missing'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('throws ENOTDIR for an operand under a file', async () => {
    // SFTP 3 answers `/a.txt/x` with NO_SUCH_FILE exactly as it does a name
    // that is simply absent, so only the ancestor walk can tell GNU's "Not a
    // directory" from "No such file or directory".
    const accessor = makeFakeAccessor({
      files: new Map([['/a.txt', { data: new Uint8Array() }]]),
      dirs: new Map([['/', {}]]),
    })
    await expect(readdir(accessor, spec('/a.txt/x'))).rejects.toMatchObject({
      code: 'ENOTDIR',
    })
    await expect(readdir(accessor, spec('/nope/deeper'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('preserves the mount prefix in returned paths', async () => {
    const accessor = makeFakeAccessor({
      files: new Map([['/data/a.txt', { data: new Uint8Array() }]]),
      dirs: new Map([
        ['/', {}],
        ['/data', {}],
      ]),
    })
    const p = new PathSpec({
      virtual: '/mnt/ssh/data',
      directory: '/mnt/ssh/data',
      vfsPath: mountKey('/mnt/ssh/data', '/mnt/ssh'),
    })
    const out = await readdir(accessor, p)
    expect(paths(out, '/mnt/ssh/data')).toEqual(['/mnt/ssh/data/a.txt'])
  })
})

function dataState(): FakeSftp {
  return {
    files: new Map([['/data/a.txt', { data: new TextEncoder().encode('hello') }]]),
    dirs: new Map([
      ['/', {}],
      ['/data', {}],
      ['/data/docs', { mtime: 1700000000 }],
    ]),
  }
}

describe('core/ssh/fs/readdir rows', () => {
  it('answers each row as stat does', async () => {
    const accessor = makeFakeAccessor(dataState())
    const rows = await readdir(accessor, spec('/data'))
    expect(rows.map((row) => [row.name, row.type, row.size])).toEqual([
      ['a.txt', 'file', 5],
      ['docs', 'directory', null],
    ])
    for (const row of rows) expect(row).toEqual(await stat(accessor, spec(`/data/${row.name}`)))
  })

  // An SFTP server may leave the time fields out of a readdir entry; ssh2
  // then carries no mtime, and the row still lists the entry.
  it('lists an entry whose attrs carry no mtime', async () => {
    const accessor = makeFakeAccessor({ files: new Map(), dirs: new Map([['/', {}]]) })
    const sftp = await accessor.sftp()
    const entry = { filename: 'x.txt', longname: '', attrs: { mode: 0o100644, size: 1 } }
    sftp.readdir = ((_path: string, cb: (err: undefined, list: FileEntryWithStats[]) => void) => {
      cb(undefined, [entry as unknown as FileEntryWithStats])
    }) as typeof sftp.readdir
    const rows = await readdir(accessor, spec('/'))
    expect(rows.map((row) => [row.name, row.size, row.modified])).toEqual([['x.txt', 1, null]])
  })
})

const ENC = new TextEncoder()
const TOP = 'd 755 4096 1700000000.5 1700000001.0 1000 1000 3 8 \0'

function bytes(text: string): Uint8Array {
  return ENC.encode(text)
}

function scope(vfsPath = ''): PathSpec {
  const virtual = vfsPath === '' ? '/s' : `/s/${vfsPath}`
  return new PathSpec({ virtual, directory: virtual, vfsPath, rawPath: virtual })
}

describe('readTree', () => {
  it('renders each entry as stat does', async () => {
    const out =
      TOP +
      'f 644 5 1700000000.9 1700000002.0 1000 1000 1 8 a.txt\0' +
      'd 700 4096 1700000003.0 1700000003.0 1000 1000 2 8 sub\0' +
      'f 4600 0 1700000004.2 1700000004.0 1000 1000 1 0 sub/b b.md\0'
    const accessor = new RunAccessor('data', [0, ENC.encode(out), new Uint8Array()])
    const rows = await readTree(accessor, scope('in'))
    expect(accessor.sent).toEqual([treeCommand('data/in')])
    expect([...(rows?.keys() ?? [])].sort()).toEqual(['a.txt', 'sub', 'sub/b b.md'])
    expect(rows?.get('a.txt')).toEqual(
      attrsToFileStat(
        'a.txt',
        {
          mode: 0o100644,
          size: 5,
          atime: 1700000002,
          mtime: 1700000000,
        },
        wallNs(),
      ),
    )
    expect(rows?.get('a.txt')?.fingerprint).toBe('5:1700000000')
    expect(rows?.get('sub')?.type).toBe(FileType.DIRECTORY)
    expect(rows?.get('sub')?.size).toBeNull()
    expect(rows?.get('sub/b b.md')?.name).toBe('b b.md')
    expect(rows?.get('sub/b b.md')?.mode).toBe(0o4600)
  })

  it('has no rows for an empty directory', async () => {
    const rows = await readTree(
      new RunAccessor('/', [0, ENC.encode(TOP), new Uint8Array()]),
      scope(),
    )
    expect(rows).toEqual(new Map())
  })

  it.each<[string, RunAnswer]>([
    ['a failed find', [1, bytes(TOP), new Uint8Array()]],
    ['stderr', [0, bytes(TOP), bytes("find: 'x': Permission denied\n")]],
    ['a broken link', [0, bytes(`${TOP}l 777 7 1.0 1.0 0 0 1 0 gone\0`), new Uint8Array()]],
    ['a fifo', [0, bytes(`${TOP}p 644 0 1.0 1.0 0 0 1 0 fifo\0`), new Uint8Array()]],
    ['a file at the scope', [0, bytes('f 644 5 1.0 1.0 0 0 1 0 \0'), new Uint8Array()]],
    ['a short record', [0, bytes(`${TOP}f 644 5 1.0\0`), new Uint8Array()]],
    ['no closing NUL', [0, bytes(TOP.slice(0, -1)), new Uint8Array()]],
    [
      'an sftp-only server',
      [1, bytes('This service allows sftp connections only.\n'), new Uint8Array()],
    ],
    ['a closed connection', new Error('closed')],
  ])('leaves the walk on %s', async (_name, answer) => {
    expect(await readTree(new RunAccessor('/', answer), scope())).toBeNull()
  })
})
