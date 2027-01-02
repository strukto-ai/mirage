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

import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { describe, expect, it } from 'vitest'
import { FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { setMountGate } from '../../../context/session_context.ts'
import { rstripSlash } from '../../../stdlib/str.ts'
import type { Context } from '../../types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { Files } from '../../../workspace/files.ts'
import { parseFlags, segmentsMatch, treeGeneric as generic, type TreeFlags } from './tree.ts'
import { specOf } from '../../spec/builtins.ts'
import { parseFlags as parseLineFlags } from '../../../workspace/executor/command/flags.ts'
import { FaultRAM, readers } from '../../../test-utils.ts'

const DEC = new TextDecoder()

type Operands<T> = T extends [unknown, ...infer R] ? R : never

// The output read through, so the status has settled.
async function whole(
  parsed: TreeFlags | IOResult,
  ...args: Operands<Parameters<typeof generic>>
): Promise<[Uint8Array, IOResult]> {
  if (parsed instanceof IOResult) return [await parsed.materializeStdout(), parsed]
  const [out, io] = await generic(parsed, ...args)
  return [await materialize(out), io]
}

// tree as its builder runs it: the options read first, a refusal returned.
function treeGeneric(...args: Operands<Parameters<typeof generic>>) {
  return whole(parseFlags(args[1].flags), ...args)
}

const FOLDERS = new Set(['/', '/docs', '/.secret'])

function key(p: PathSpec): string {
  return rstripSlash(p.virtual) || '/'
}

function spec(path: string): PathSpec {
  return new PathSpec({
    virtual: path,
    directory: path,
    resolved: false,
    vfsPath: mountKey(path, ''),
  })
}

function ctx(flags: Record<string, string | boolean | number | string[]>): Context {
  return {
    stdin: null,
    flags,
    cwd: PathSpec.fromStrPath('/'),
  }
}

const stat = (p: PathSpec): Promise<FileStat> =>
  Promise.resolve(
    new FileStat({
      name: key(p).split('/').pop() ?? '',
      type: FOLDERS.has(key(p)) ? FileType.DIRECTORY : FileType.FILE,
    }),
  )

const boxReaddir = (p: PathSpec): Promise<string[]> => {
  const k = key(p)
  if (k === '/') return Promise.resolve(['/docs/', '/readme.txt', '/.secret/'])
  if (k === '/docs') return Promise.resolve(['/docs/a.txt'])
  return Promise.resolve([])
}

const s3Readdir = (p: PathSpec): Promise<string[]> => {
  const k = key(p)
  if (k === '/') return Promise.resolve(['/docs', '/readme.txt', '/.secret'])
  if (k === '/docs') return Promise.resolve(['/docs/a.txt'])
  return Promise.resolve([])
}

async function run(
  readdir: (p: PathSpec) => Promise<string[]>,
  flags: Record<string, string | boolean | number | string[]>,
): Promise<string> {
  const [out] = await treeGeneric([spec('/')], ctx(flags), readdir, stat)
  return DEC.decode(out)
}

describe('treeGeneric with trailing-slash folder entries', () => {
  it.each([
    ['slash-suffixed', boxReaddir],
    ['slash-free', s3Readdir],
  ])('draws %s folder entries by name', async (_shape, readdir) => {
    expect(await run(readdir, {})).toBe(
      '/\n|-- docs\n|   `-- a.txt\n`-- readme.txt\n\n2 directories, 2 files\n',
    )
    expect(await run(readdir, { a: true })).toBe(
      '/\n|-- .secret\n|-- docs\n|   `-- a.txt\n`-- readme.txt\n\n3 directories, 2 files\n',
    )
  })
})

describe('treeGeneric operand that is not a directory', () => {
  function optsWith(start: FileStat | null): Context {
    const dispatch: DispatchFn = () => Promise.resolve([start, new IOResult()])
    return {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: new Files(dispatch, null, null, { logOps: false }),
    }
  }

  const unreached = (): Promise<never> => {
    throw new Error('a non-directory operand must not be listed')
  }

  it('counts no bytes for a missing path', async () => {
    const [out, io] = await treeGeneric(
      [spec('/gone')],
      { ...optsWith(null), flags: { du: true } },
      unreached,
      unreached,
    )
    expect(DEC.decode(out).trimEnd().split('\n').pop()?.trim()).toBe(
      '0 bytes used in 0 directories, 0 files',
    )
    expect(io.exitCode).toBe(2)
  })

  // An unreadable directory that does exist still reaches the walk, which
  // renders the same marker with exit 2 (a permission error, not absence).
  // tree 2.2.1 run as an unprivileged user counts a directory operand it may
  // not open as a file, as it does a non-directory, and exits 0.
  it('counts a directory it cannot list as a file', async () => {
    const dirStat = new FileStat({ name: 'locked', type: FileType.DIRECTORY })
    const failing = (): Promise<string[]> => {
      const err = new Error('/locked') as Error & { code: string }
      err.code = 'EACCES'
      return Promise.reject(err)
    }
    const [out, io] = await treeGeneric([spec('/locked')], optsWith(dirStat), failing, unreached)
    expect(io.exitCode).toBe(0)
    expect(DEC.decode(out)).toBe('/locked  [error opening dir]\n\n0 directories, 1 file\n')
  })

  // tree 2.2.1 on a readable directory without search permission lists its
  // names, stats none, and draws the root plainly with exit 0. Mirrors
  // test_tree.py.
  it('draws a root whose entries all fail to stat plainly', async () => {
    const dirStat = new FileStat({ name: 'r', type: FileType.DIRECTORY })
    const denied = (): Promise<never> => {
      const err = new Error('/r/x') as Error & { code: string }
      err.code = 'EACCES'
      return Promise.reject(err)
    }
    const [out, io] = await treeGeneric(
      [spec('/r')],
      optsWith(dirStat),
      () => Promise.resolve(['/r/x', '/r/y']),
      denied,
    )
    expect(io.exitCode).toBe(0)
    expect(DEC.decode(out)).toBe('/r\n\n0 directories, 0 files\n')
  })
})

describe('treeGeneric across a nested mount', () => {
  const PARENT: Record<string, FileType> = {
    '/base': FileType.DIRECTORY,
    '/base/top.txt': FileType.FILE,
    '/base/inner': FileType.DIRECTORY,
    '/base/inner/leftover.txt': FileType.FILE,
  }
  const CHILD: Record<string, FileType> = {
    '/base/inner': FileType.DIRECTORY,
    '/base/inner/real.txt': FileType.FILE,
    '/base/inner/deep': FileType.DIRECTORY,
    '/base/inner/deep/d.txt': FileType.FILE,
  }
  const ROOT = '/base/inner'

  // Each path is answered by its OWNING mount: a key the parent holds
  // under the mount root is shadowed and cannot be reached through it,
  // which is the whole point of crossing.
  function owner(virtual: string): Record<string, FileType> {
    return virtual === ROOT || virtual.startsWith(ROOT + '/') ? CHILD : PARENT
  }

  function listing(rows: Record<string, FileType>, dir: string): string[] {
    const prefix = rstripSlash(dir) + '/'
    return Object.keys(rows)
      .filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
      .sort()
  }

  function backendReaddir(p: PathSpec): Promise<string[]> {
    return Promise.resolve(listing(PARENT, key(p)))
  }

  function backendStat(p: PathSpec): Promise<FileStat> {
    const type = PARENT[key(p)]
    if (type === undefined) return Promise.reject(new Error(`ENOENT ${key(p)}`))
    return Promise.resolve(new FileStat({ name: key(p).split('/').pop() ?? '', type }))
  }

  function crossOpts(): Context {
    const dispatch: DispatchFn = (op, path) => {
      const virtual = path.virtual
      if (op === 'readdir') {
        return Promise.resolve([listing(owner(virtual), virtual), new IOResult()])
      }
      const type = owner(virtual)[virtual]
      return Promise.resolve([
        type === undefined ? null : new FileStat({ name: virtual.split('/').pop() ?? '', type }),
        new IOResult(),
      ])
    }
    return {
      ...ctx({}),
      vfs: new Files(dispatch, readers(['/', `${ROOT}/`]), null, { logOps: false }),
    }
  }

  // Real tree draws the mounted filesystem's entries under the mount
  // point, never the ones it covers, and counts the whole thing once
  // (pinned on tree 2.2.1 over a tmpfs at the same spot). Concatenating a
  // per-mount run cannot do that: it would print two roots and two
  // summaries.
  it('draws the mounted entries and none of the covered ones', async () => {
    // A run on the parent mount, so the nested mount is a boundary.
    const [out] = await setMountGate('/', MountMode.WRITE, () =>
      treeGeneric([spec('/base')], crossOpts(), backendReaddir, backendStat),
    )
    expect(DEC.decode(out)).toBe(
      [
        '/base',
        '|-- inner',
        '|   |-- deep',
        '|   |   `-- d.txt',
        '|   `-- real.txt',
        '`-- top.txt',
        '',
        '3 directories, 3 files',
        '',
      ].join('\n'),
    )
  })

  it.each([
    ['its own row', true],
    ['the mount table alone', false],
  ])('prints a mount root from %s', async (_name, known) => {
    const dispatch: DispatchFn = (op, path) =>
      Promise.resolve([
        op === 'readdir'
          ? listing(owner(path.virtual), path.virtual)
          : known
            ? new FileStat({ name: '', type: FileType.DIRECTORY, mode: 0o40700 })
            : null,
        new IOResult(),
      ])
    const withRow = {
      ...ctx({ p: true, noreport: true }),
      vfs: new Files(dispatch, readers(['/', `${ROOT}/`]), null, { logOps: false }),
    }
    const [out] = await setMountGate('/', MountMode.WRITE, () =>
      treeGeneric([spec('/base')], withRow, backendReaddir, backendStat),
    )
    const row =
      DEC.decode(out)
        .split('\n')
        .find((line) => line.endsWith('inner')) ?? ''
    expect(row.includes('drwx------')).toBe(known)
  })

  it.each<[Record<string, string | boolean>, string[]]>([
    [{}, []],
    [{ s: true }, []],
    [{ a: true }, ['/base/.log']],
    [{ a: true, args_I: '.l*' }, []],
    [{ p: true }, [ROOT]],
    [{ D: true }, [ROOT]],
    [{ u: true }, [ROOT]],
    [{ g: true }, [ROOT]],
    [{ t: true }, [ROOT]],
    [{ sort: 'ctime' }, [ROOT]],
  ])('asks a mount for its root where the line needs it: %j', async (flags, asked) => {
    const rows: Record<string, FileType> = {
      '/base': FileType.DIRECTORY,
      '/base/.log': FileType.FILE,
      [ROOT]: FileType.DIRECTORY,
    }
    const roots = ['/base/.log', ROOT]
    const seen: string[] = []
    const row = (virtual: string): FileStat | null =>
      rows[virtual] === undefined
        ? null
        : new FileStat({ name: virtual.split('/').pop() ?? '', type: rows[virtual] })
    const dispatch: DispatchFn = (op, path) => {
      if (op === 'readdir') return Promise.resolve([[], new IOResult()])
      if (roots.includes(path.virtual)) seen.push(path.virtual)
      return Promise.resolve([row(path.virtual), new IOResult()])
    }
    const crossing = {
      ...ctx(flags),
      vfs: new Files(dispatch, readers(['/', ...roots.map((root) => `${root}/`)]), null, {
        logOps: false,
      }),
    }
    const [out] = await setMountGate('/', MountMode.WRITE, () =>
      treeGeneric(
        [spec('/base')],
        crossing,
        () => Promise.resolve([]),
        (p) => Promise.resolve(row(key(p)) ?? new FileStat({ name: '', type: FileType.FILE })),
      ),
    )
    expect(seen).toEqual(asked)
    if (flags.a === true && asked.length > 0) {
      expect(DEC.decode(out)).toBe(
        ['/base', '|-- .log', '`-- inner', '', '2 directories, 1 file', ''].join('\n'),
      )
    }
  })

  it('stops at the mount point under -L 1', async () => {
    const withDepth = { ...crossOpts(), flags: { L: '1' } }
    const [out] = await setMountGate('/', MountMode.WRITE, () =>
      treeGeneric([spec('/base')], withDepth, backendReaddir, backendStat),
    )
    expect(DEC.decode(out)).toBe(
      ['/base', '|-- inner', '`-- top.txt', '', '2 directories, 1 file', ''].join('\n'),
    )
  })
})

// tree reads -L as strtoul at base 0 cast to an int, and refuses a level under
// 1 whatever was typed, exit 1. Mirrors test_tree.py.
describe('tree -L', () => {
  it.each([
    ['2', 2],
    ['0x10', 16],
    ['010', 8],
  ])('reads %j as %s', (raw, level) => {
    const parsed = parseFlags({ L: raw })
    if (parsed instanceof IOResult) throw new Error('tree refused a level')
    expect(parsed.maxDepth).toBe(level)
  })

  it.each(['0', '-1', 'x', ''])('refuses %j', (raw) => {
    const parsed = parseFlags({ L: raw })
    if (!(parsed instanceof IOResult)) throw new Error('tree read a refused level')
    expect([parsed.exitCode, DEC.decode(parsed.stderr as Uint8Array)]).toEqual([
      1,
      'tree: Invalid level, must be greater than 0.\n',
    ])
  })
})

async function* readGitignore(p: PathSpec): AsyncGenerator<Uint8Array> {
  await Promise.resolve()
  expect(p.virtual).toBe('/r/.gitignore')
  yield new TextEncoder().encode('*.log\n')
}

function lineFlags(argv: string[]): TreeFlags | IOResult {
  return parseFlags(parseLineFlags(argv, specOf('tree'), 'tree', '/').flagKwargs)
}

describe('tree sizes, orders and JSON', () => {
  const sized: Record<string, FileStat> = {
    '/r': new FileStat({ name: 'r', type: FileType.DIRECTORY }),
    '/r/a.txt': new FileStat({ name: 'a.txt', size: 6, type: FileType.FILE }),
    '/r/b': new FileStat({ name: 'b', type: FileType.DIRECTORY }),
    '/r/b/z10': new FileStat({ name: 'z10', size: 6, type: FileType.FILE }),
    '/r/b/z9': new FileStat({ name: 'z9', size: 1, type: FileType.FILE }),
    '/r/empty': new FileStat({ name: 'empty', type: FileType.DIRECTORY }),
    '/r/.gitignore': new FileStat({ name: '.gitignore', size: 6, type: FileType.FILE }),
    '/r/x.log': new FileStat({ name: 'x.log', size: 3, type: FileType.FILE }),
  }
  const sizedStat = (p: PathSpec): Promise<FileStat> => {
    const row = sized[key(p)]
    return row === undefined ? Promise.reject(new Error(key(p))) : Promise.resolve(row)
  }
  const sizedReaddir = (p: PathSpec): Promise<string[]> => {
    const prefix = `${key(p)}/`
    return Promise.resolve(
      Object.keys(sized).filter(
        (path) => path.startsWith(prefix) && !path.slice(prefix.length).includes('/'),
      ),
    )
  }

  it.each([
    [
      ['--du', '-s'],
      '[      12304]  /r\n|-- [          6]  a.txt\n|-- [       4103]  b\n|   |-- [          6]  z10\n' +
        '|   `-- [          1]  z9\n|-- [       4096]  empty\n`-- [          3]  x.log\n\n' +
        '       12304 bytes used in 3 directories, 4 files\n',
    ],
    [
      ['--gitignore', '--prune', '--dirsfirst', '--sort=size'],
      '/r\n|-- b\n|   |-- z10\n|   `-- z9\n`-- a.txt\n\n2 directories, 3 files\n',
    ],
    [
      ['-J', '-f', '--filelimit', '1'],
      '[\n  {"type":"directory","name":"/r","contents":[{"error": ' +
        '"4 entries exceeds filelimit, not opening dir"}\n  ]}\n,\n' +
        '  {"type":"report","directories":1,"files":0}\n]\n',
    ],
    [
      ['-J', '-i', '--noreport', '-L', '1'],
      '[{"type":"directory","name":"/r","contents":[{"type":"file","name":"a.txt"},' +
        '{"type":"directory","name":"b"},{"type":"directory","name":"empty"},' +
        '{"type":"file","name":"x.log"}]}]\n',
    ],
  ])('draws %j', async (argv, expected) => {
    const flags = lineFlags(argv)
    const root = new PathSpec({
      virtual: '/r',
      directory: '/r',
      resolved: false,
      vfsPath: 'r',
      rawPath: '/r',
    })
    const [out, io] = await whole(flags, [root], ctx({}), sizedReaddir, sizedStat, readGitignore)
    expect([DEC.decode(out), io.exitCode]).toEqual([expected, 0])
  })

  it('draws a tree too long for one call', { timeout: 60_000 }, async () => {
    const names = Array.from({ length: 200_000 }, (_, i) => `/r/f${String(i)}`)
    const flags = lineFlags(['--noreport'])
    const [out] = await whole(
      flags,
      [
        new PathSpec({
          virtual: '/r',
          directory: '/r',
          resolved: false,
          vfsPath: 'r',
          rawPath: '/r',
        }),
      ],
      ctx({}),
      (p: PathSpec) => Promise.resolve(p.virtual === '/r' ? names : []),
      (p: PathSpec) =>
        Promise.resolve(
          new FileStat({
            name: p.virtual.split('/').pop() ?? '',
            type: p.virtual === '/r' ? FileType.DIRECTORY : FileType.FILE,
          }),
        ),
    )
    expect(DEC.decode(out).split('\n').length).toBe(200_002)
  })

  it('sorts by status change where a backend keeps one', async () => {
    const rootStat = new FileStat({ name: 'r', type: FileType.DIRECTORY })
    const times = new Map([
      ['/r', rootStat],
      [
        '/r/a',
        new FileStat({
          name: 'a',
          type: FileType.FILE,
          modified: '2001-01-01T00:00:00Z',
          ctime: '2003-01-01T00:00:00Z',
        }),
      ],
      ['/r/b', new FileStat({ name: 'b', type: FileType.FILE, modified: '2002-01-01T00:00:00Z' })],
    ])
    const root = new PathSpec({
      virtual: '/r',
      directory: '/r',
      resolved: false,
      vfsPath: 'r',
      rawPath: '/r',
    })
    const last = async (sort: string): Promise<string | undefined> => {
      const flags = lineFlags([`--sort=${sort}`, '--noreport'])
      const [out] = await whole(
        flags,
        [root],
        ctx({}),
        (p: PathSpec) => Promise.resolve(p.virtual === '/r' ? ['/r/a', '/r/b'] : []),
        (p: PathSpec) => Promise.resolve(times.get(p.virtual) ?? rootStat),
      )
      return DEC.decode(out).trim().split(/\s+/).pop()
    }
    expect([await last('mtime'), await last('ctime')]).toEqual(['b', 'a'])
  })

  it.each([
    ['a/b', 'a/b', true],
    ['a/b', 'a/c', false],
    ['a', 'a/**', false],
    ['a/b/c', 'a/**', true],
    ['a/b/c', '**/c', true],
    ['c', '**/c', true],
    ['a/x/b/y/c', 'a/**/b/**/c', true],
    ['a/b', 'a/**/b/**/c', false],
    ['b/a', 'a/**/b', false],
    ['a/b/x', '**/b', false],
    ['a/b', '**', true],
  ])('fits %j to the ignore pattern %j: %j', (path, pattern, hit) => {
    expect(segmentsMatch(path.split('/'), pattern.split('/'))).toBe(hit)
  })

  it('ends over many globstars and a deep path', () => {
    const parts = Array.from({ length: 200 }, () => 'a')
    expect(segmentsMatch(parts, [...Array.from({ length: 200 }, () => '**'), 'absent'])).toBe(false)
  })

  it.each([
    [[], 'name', null],
    [['-t', '--sort=size'], 'size', null],
    [['--sort=size', '-U'], 'none', null],
    [['-v', '--filelimit', '3'], 'version', 3],
    [['--filelimit=0'], 'name', null],
  ])('reads %j as the last order typed', (argv, sort, limit) => {
    const flags = lineFlags(argv) as TreeFlags
    expect([flags.sort, flags.fileLimit]).toEqual([sort, limit])
  })

  it('names the orders when one is unknown', () => {
    const io = lineFlags(['--sort=n']) as IOResult
    expect([
      io.exitCode,
      DEC.decode(io.stdout as Uint8Array),
      DEC.decode(io.stderr as Uint8Array),
    ]).toEqual([
      1,
      'name,version,size,mtime,ctime,none\n',
      "tree: Sort type 'n' not valid, should be one of: ",
    ])
  })
})

// Mirrors test_tree_reads_no_further_than_its_reader_when_it_can.
describe('treeGeneric while it is read', () => {
  // Mirrors test_tree_writes_a_flat_directory_a_bounded_run_at_a_time.
  it('writes a flat directory a bounded run at a time', async () => {
    const flat = Array.from({ length: 3000 }, (_, n) => `/f${String(n).padStart(4, '0')}`)
    const noting = (): Promise<string[]> => Promise.resolve(flat)
    const parsed = parseFlags({})
    if (parsed instanceof IOResult) throw new Error('tree refused the default flags')
    const [output] = await generic(parsed, [spec('/')], ctx({}), noting, stat)
    if (output === null || output instanceof Uint8Array)
      throw new Error('tree did not stream output')
    const out = output[Symbol.asyncIterator]()
    const step = await out.next()
    await out.return?.()
    expect(step.done === true ? 0 : DEC.decode(step.value).split('\n').length - 1).toBe(1024)
  })

  it.each([
    ['plain text', false, ['/']],
    ['-J', true, ['/', '/.secret', '/docs']],
  ])('reads as far as %s needs', async (_name, json, opened) => {
    const parsed = parseFlags({ a: json })
    if (parsed instanceof IOResult) throw new Error('tree refused its flags')
    const seen: string[] = []
    const noting = (p: PathSpec): Promise<string[]> => {
      seen.push(key(p))
      return boxReaddir(p)
    }
    const [output] = await generic({ ...parsed, json }, [spec('/')], ctx({}), noting, stat)
    if (output === null || output instanceof Uint8Array)
      throw new Error('tree did not stream output')
    const out = output[Symbol.asyncIterator]()
    await out.next()
    await out.return?.()
    expect(seen).toEqual(opened)
  })
})

it.each([
  ['touch /d/a; tree -u -g --noreport /d', '[root     root    ]  /d\n`-- [root     root    ]  a\n'],
  ['touch /d/a; tree --inodes --noreport /d', '[      ?]  /d\n`-- [      ?]  a\n'],
  [
    'touch /d/a; tree -J -u -g --noreport /d',
    '[\n  {"type":"directory","name":"/d","user":"root","group":"root","contents":[\n    {"type":"file","name":"a","user":"root","group":"root"}\n  ]}\n\n]\n',
  ],
  ['truncate -s 9947 /d/a; tree --si --noreport -L 1 /d | tail -n 1', '`-- [9.9k]  a\n'],
  ['truncate -s 9948 /d/a; tree --si --noreport -L 1 /d | tail -n 1', '`-- [ 10k]  a\n'],
  ['truncate -s 10500 /d/a; tree --si --noreport -L 1 /d | tail -n 1', '`-- [ 10k]  a\n'],
  ['truncate -s 1250 /d/a; tree --si --noreport -L 1 /d | tail -n 1', '`-- [1.2k]  a\n'],
  ['truncate -s 999500 /d/a; tree --si --noreport -L 1 /d | tail -n 1', '`-- [1000k]  a\n'],
  ['truncate -s 1000000 /d/a; tree --si --noreport -L 1 /d | tail -n 1', '`-- [1.0M]  a\n'],
  ["touch '/d/x y'; LC_ALL=C.UTF-8 tree --noreport /d | tail -n 1", '└── x y\n'],
])('%s', async (line, stdout) => {
  const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
  const io = await ws.shell(line)
  await ws.close()
  expect([io.stdoutText, io.stderrText]).toEqual([stdout, ''])
})

it('tree -lx stays out of a mount below a link', async () => {
  const ws = new Workspace(
    { '/d': new RAMVFS(), '/d/real/m': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  await ws.shell(
    'mkdir -p /d/root /d/real; printf x > /d/real/f; printf y > /d/real/m/g; ln -s ../real /d/root/a',
  )
  const kept = await ws.shell('tree -lx --noreport /d/root')
  const crossed = await ws.shell('tree -l --noreport /d/root')
  await ws.close()
  expect(kept.stdoutText).toBe('/d/root\n`-- a -> ../real\n    |-- f\n    `-- m\n')
  expect(crossed.stdoutText).toBe(
    '/d/root\n`-- a -> ../real\n    |-- f\n    `-- m\n        `-- g\n',
  )
})

it('tree goes as deep as asked through a mount', async () => {
  const ws = new Workspace({ '/d': new RAMVFS(), '/d/m': new RAMVFS() }, { mode: MountMode.WRITE })
  await ws.shell('mkdir -p /d/m/x/y; printf x > /d/m/x/y/f; ln -s m/x /d/to')
  const plain = await ws.shell('tree -L 3 --noreport /d')
  const linked = await ws.shell('tree -l -L 2 --noreport /d')
  const apart = await ws.shell('tree -x -L 3 --noreport /d')
  await ws.close()
  for (const io of [plain, linked, apart]) expect([io.exitCode, io.stderrText]).toEqual([0, ''])
  expect(plain.stdoutText).toBe('/d\n|-- m\n|   `-- x\n|       `-- y\n`-- to -> m/x\n')
  expect(linked.stdoutText).toBe('/d\n|-- m\n|   `-- x\n`-- to -> m/x\n    `-- y\n')
  expect(apart.stdoutText).toBe('/d\n|-- m\n`-- to -> m/x\n')
})

it('tree -v orders names by their bytes', async () => {
  const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
  // 0x80 stands before the bytes of an e with an accent, 0xff after any.
  const io = await ws.shell(
    "cd /d; : > $'v\\xff'; : > v\u00e9; : > $'v\\x80'; tree -v -N -i --noreport . | od -An -tx1",
  )
  await ws.close()
  expect(io.stdoutText.trim().split(/\s+/)).toEqual(
    '2e 0a 76 80 0a 76 c3 a9 0a 76 ff 0a'.split(' '),
  )
})

it('tree -l keeps a hidden mount below a link hidden', async () => {
  const ws = new Workspace(
    { '/d': new RAMVFS(), '/d/real/m': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  await ws.shell(
    'mkdir -p /d/root /d/real; printf x > /d/real/f; printf y > /d/real/m/g; ln -s ../real /d/root/a',
  )
  ws.createSession('agent', { profile: { paths: { hide: ['/d/root/a/m'] } } })
  const io = await ws.shell('tree -lx --noreport /d/root', { sessionId: 'agent' })
  await ws.close()
  expect(io.stdoutText).toBe('/d/root\n`-- a -> ../real\n    `-- f\n')
})

it('tree -l draws no mount added under a link name', async () => {
  const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
  await ws.shell('mkdir -p /d/root /d/real; printf x > /d/real/f; ln -s ../real /d/root/a')
  ws.addMount('/d/root/a/m', new RAMVFS(), MountMode.WRITE)
  const io = await ws.shell('tree -l --noreport /d/root')
  await ws.close()
  expect(io.stdoutText).toBe('/d/root\n`-- a -> ../real\n    `-- f\n')
  expect(io.exitCode).toBe(0)
})

// Outputs from tree 2.2.1 (debian:stable-slim), each line in a fresh
// directory, ASCII lines as it draws them without a UTF-8 locale. Mirrors
// test_tree.py.
it.each([
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; touch t/.h; tree t',
    't\n|-- a\n|   |-- b\n|   `-- f.txt\n`-- c\n    `-- g.py\n\n4 directories, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; touch t/.h; tree -a t',
    't\n|-- .h\n|-- a\n|   |-- b\n|   `-- f.txt\n`-- c\n    `-- g.py\n\n4 directories, 3 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -d t',
    't\n|-- a\n|   `-- b\n`-- c\n\n4 directories\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -L 1 t',
    't\n|-- a\n`-- c\n\n3 directories, 0 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -f t',
    't\n|-- t/a\n|   |-- t/a/b\n|   `-- t/a/f.txt\n`-- t/c\n    `-- t/c/g.py\n\n4 directories, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -i t',
    't\na\nb\nf.txt\nc\ng.py\n\n4 directories, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -s t',
    '[       4096]  t\n|-- [       4096]  a\n|   |-- [       4096]  b\n|   `-- [          5]  f.txt\n`-- [       4096]  c\n    `-- [          1]  g.py\n\n4 directories, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -F t',
    't/\n|-- a/\n|   |-- b/\n|   `-- f.txt\n`-- c/\n    `-- g.py\n\n4 directories, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -P '*.py' t",
    't\n|-- a\n|   `-- b\n`-- c\n    `-- g.py\n\n4 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -I '*.py' t",
    't\n|-- a\n|   |-- b\n|   `-- f.txt\n`-- c\n\n4 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -P '*.py' --prune t",
    't\n`-- c\n    `-- g.py\n\n2 directories, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree --noreport t',
    't\n|-- a\n|   |-- b\n|   `-- f.txt\n`-- c\n    `-- g.py\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -J t',
    '[\n  {"type":"directory","name":"t","contents":[\n    {"type":"directory","name":"a","contents":[\n      {"type":"directory","name":"b"},\n      {"type":"file","name":"f.txt"}\n    ]},\n    {"type":"directory","name":"c","contents":[\n      {"type":"file","name":"g.py"}\n    ]}\n  ]}\n,\n  {"type":"report","directories":4,"files":2}\n]\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree --du -s t',
    '[      16390]  t\n|-- [       8197]  a\n|   |-- [       4096]  b\n|   `-- [          5]  f.txt\n`-- [       4097]  c\n    `-- [          1]  g.py\n\n       16390 bytes used in 4 directories, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree --filelimit 1 t',
    't  [2 entries exceeds filelimit, not opening dir]\n\n1 directory, 0 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -r t',
    't\n|-- c\n|   `-- g.py\n`-- a\n    |-- f.txt\n    `-- b\n\n4 directories, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree --dirsfirst t',
    't\n|-- a\n|   |-- b\n|   `-- f.txt\n`-- c\n    `-- g.py\n\n4 directories, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -Q t',
    '"t"\n|-- "a"\n|   |-- "b"\n|   `-- "f.txt"\n`-- "c"\n    `-- "g.py"\n\n4 directories, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -N t',
    't\n|-- a\n|   |-- b\n|   `-- f.txt\n`-- c\n    `-- g.py\n\n4 directories, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -L 0 t',
    '',
    'tree: Invalid level, must be greater than 0.\n',
    1,
  ],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree -L x t',
    '',
    'tree: Invalid level, must be greater than 0.\n',
    1,
  ],
  [
    "mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree --matchdirs -P 'c*' t",
    't\n|-- a\n|   `-- b\n`-- c\n    `-- g.py\n\n4 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree --ignore-case -P '*.PY' t",
    't\n|-- a\n|   `-- b\n`-- c\n    `-- g.py\n\n4 directories, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t; ln -s nope t/dl; ln -s a t/la; mkdir t/a; tree t',
    't\n|-- a\n|-- dl -> nope\n`-- la -> a\n\n3 directories, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t; ln -s a t/la; mkdir t/a; touch t/a/z; tree -l t',
    't\n|-- a\n|   `-- z\n`-- la -> a  [recursive, not followed]\n\n3 directories, 1 file\n',
    '',
    0,
  ],
  ['tree nope', 'nope  [error opening dir]\n\n0 directories, 0 files\n', '', 2],
  [
    'mkdir -p t/a; tree t nope; echo rc=$?',
    't\n`-- a\nnope  [error opening dir]\n\n2 directories, 0 files\nrc=2\n',
    '',
    0,
  ],
  ['mkdir -p t/a; tree -o out.txt t; cat out.txt', 't\n`-- a\n\n2 directories, 0 files\n', '', 0],
  [
    'mkdir -p t/a/b t/c; printf 12345 > t/a/f.txt; printf x > t/c/g.py; tree --charset=ascii t',
    't\n|-- a\n|   |-- b\n|   `-- f.txt\n`-- c\n    `-- g.py\n\n4 directories, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a t/build t/c; touch t/a/x.log t/a/y.txt t/c/z.log t/build/o t/keep.log; printf '*.log\\n!keep.log\\nbuild/\\n' > t/.gitignore; tree --gitignore t",
    't\n|-- a\n|   `-- y.txt\n|-- c\n`-- keep.log\n\n3 directories, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a t/c; touch t/a/x t/c/x t/x; printf '/x\\n' > t/.gitignore; tree --gitignore t",
    't\n|-- a\n|   `-- x\n`-- c\n    `-- x\n\n3 directories, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch 't/#h' t/g; printf '\\\\#h\\n# comment\\n\\n' > t/.gitignore; tree --gitignore t",
    't\n`-- g\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch t/a1 t/b1 t/c1 t/d1; printf '[ab]1\\n' > t/.gitignore; tree --gitignore t",
    't\n|-- c1\n`-- d1\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch t/a1 t/b1 t/c1 t/d1; printf '[a-c]1\\n' > t/.gitignore; tree --gitignore t",
    't\n`-- d1\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch t/a1 t/b1; printf '[^a]1\\n' > t/.gitignore; tree --gitignore t",
    't\n`-- a1\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a/b/c; touch t/a/b/c/f t/a/f; printf '**/c\\n' > t/.gitignore; tree --gitignore t",
    't\n`-- a\n    |-- b\n    `-- f\n\n3 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a/b; touch t/a/b/f t/a/g; printf 'a/b\\n' > t/.gitignore; tree --gitignore t",
    't\n`-- a\n    `-- g\n\n2 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a; touch t/a/f t/a/g; printf 'a/*\\n!a/g\\n' > t/.gitignore; tree --gitignore t",
    't\n`-- a\n    `-- g\n\n2 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch 't/a\\b' t/c; printf 'a\\\\\\\\b\\n' > t/.gitignore; tree --gitignore t",
    't\n|-- a\\\\b\n`-- c\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch t/a1 t/a2; printf 'a[\\\\1]\\n' > t/.gitignore; tree --gitignore t",
    't\n`-- a2\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/sub; touch t/sub/f.o t/sub/g; printf '*.o\\n' > t/sub/.gitignore; tree --gitignore t",
    't\n`-- sub\n    `-- g\n\n2 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch t/fa t/ga t/ha; tree -P '[fg]*' t",
    't\n|-- fa\n`-- ga\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch t/fa t/ga t/ha; tree -P '[^g]*' t",
    't\n|-- fa\n`-- ha\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch t/fa t/ga t/ha; tree -P '[!g]*' t",
    't\n`-- ga\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  ["mkdir -p t; touch 't/*a' t/ba; tree -P '\\*a' t", 't\n`-- *a\n\n1 directory, 1 file\n', '', 0],
  [
    "mkdir -p t; touch t/fa t/ga t/ha; tree -P 'fa|ha' t",
    't\n|-- fa\n`-- ha\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch t/fa t/ga; tree -P '[f' t",
    't\n|-- fa\n`-- ga\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  ["mkdir -p t; touch t/fa t/ga; tree -P '[a-f]a' t", 't\n`-- fa\n\n1 directory, 1 file\n', '', 0],
  [
    "mkdir -p t/d1 t/d2; touch t/d1/f t/d2/g; tree -I 'd1' t",
    't\n`-- d2\n    `-- g\n\n2 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/d1 t/d2; touch t/d1/f t/d2/g; tree -I 'd*|g' t",
    't\n\n0 directories, 0 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch t/f10 t/f9 t/f1; tree -v t',
    't\n|-- f1\n|-- f9\n`-- f10\n\n1 directory, 3 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch t/f10 t/f9 t/f1; tree --sort=version t',
    't\n|-- f1\n|-- f9\n`-- f10\n\n1 directory, 3 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch t/b t/a t/c; tree --sort=name -r t',
    't\n|-- c\n|-- b\n`-- a\n\n1 directory, 3 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; printf 333 > t/b; printf 1 > t/a; printf 22 > t/c; tree --sort=size t',
    't\n|-- b\n|-- c\n`-- a\n\n1 directory, 3 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch -d 2000-01-01 t/b; touch -d 2001-01-01 t/a; touch -d 1999-01-01 t/c; tree -t t',
    't\n|-- c\n|-- b\n`-- a\n\n1 directory, 3 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch -d 2000-01-01 t/b; touch -d 2001-01-01 t/a; touch -d 1999-01-01 t/c; tree --sort=mtime -r t',
    't\n|-- a\n|-- b\n`-- c\n\n1 directory, 3 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch t/b t/a; tree --sort=bogus t; echo rc=$?',
    'name,version,size,mtime,ctime,none\nrc=1\n',
    "tree: Sort type 'bogus' not valid, should be one of: ",
    0,
  ],
  [
    'mkdir -p t; touch t/f; chmod +x t/f; touch t/g; tree -F t',
    't/\n|-- f*\n`-- g\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%2000s' x > t/big; printf x > t/small; tree --si t",
    '[4.1k]  t\n|-- [2.0k]  big\n`-- [   1]  small\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%2000000s' x > t/big; tree --si t",
    '[4.1k]  t\n`-- [2.0M]  big\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch -d '2000-01-02 03:04' t/f t; tree -D --timefmt='%Y-%m' t",
    '[2000-01]  t\n`-- [2000-01]  f\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch t/f; chmod 640 t/f; tree -p t',
    '[drwxr-xr-x]  t\n`-- [-rw-r-----]  f\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch 't/a b' 't/c\"d' 't/e\\f'; tree t",
    't\n|-- a\\ b\n|-- c"d\n`-- e\\\\f\n\n1 directory, 3 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch 't/a b' 't/c\"d' 't/e\\f'; tree -Q t",
    '"t"\n|-- "a b"\n|-- "c\\"d"\n`-- "e\\\\f"\n\n1 directory, 3 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; touch 't/a b' 't/c\"d' 't/e\\f'; tree -N t",
    't\n|-- a b\n|-- c"d\n`-- e\\f\n\n1 directory, 3 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch "$(printf \'t/a\\tb\')" "$(printf \'t/c\\001d\')"; tree t',
    't\n|-- a\\tb\n`-- c\\001d\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch "$(printf \'t/a\\tb\')" "$(printf \'t/c\\001d\')"; tree -q t',
    't\n|-- a\\tb\n`-- c?d\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch "$(printf \'t/a\\tb\')" "$(printf \'t/c\\001d\')"; tree -N t',
    't\n|-- a\tb\n`-- c\u0001d\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch "$(printf \'t/\\303\\251t\\303\\251\')" "$(printf \'t/x\\377y\')"; tree t',
    't\n|-- x\\377y\n`-- \\303\\251t\\303\\251\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch "$(printf \'t/\\303\\251t\\303\\251\')" "$(printf \'t/x\\377y\')"; tree -q t',
    't\n|-- x?y\n`-- ??t??\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t; touch "$(printf \'t/\\302\\205x\')"; tree t',
    't\n`-- \\302\\205x\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; touch t/a/f; tree -A t',
    't\n\u001b(0mqq \u001b(Ba\n\u001b(0    mqq \u001b(Bf\n\n2 directories, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; touch t/a/f; tree --charset=utf8 t',
    't\n\u2514\u2500\u2500 a\n    \u2514\u2500\u2500 f\n\n2 directories, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; touch t/a/f; ln -s a/f t/l; tree -J t',
    '[\n  {"type":"directory","name":"t","contents":[\n    {"type":"directory","name":"a","contents":[\n      {"type":"file","name":"f"}\n    ]},\n    {"type":"link","name":"l","target":"a/f"}\n  ]}\n,\n  {"type":"report","directories":2,"files":2}\n]\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; touch t/a/f; chmod 640 t/a/f; tree -J -p t',
    '[\n  {"type":"directory","name":"t","mode":"0755","prot":"drwxr-xr-x","contents":[\n    {"type":"directory","name":"a","mode":"0755","prot":"drwxr-xr-x","contents":[\n      {"type":"file","name":"f","mode":"0640","prot":"-rw-r-----"}\n    ]}\n  ]}\n,\n  {"type":"report","directories":2,"files":1}\n]\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; printf 12 > t/a/f; tree -J -s t',
    '[\n  {"type":"directory","name":"t","size":4096,"contents":[\n    {"type":"directory","name":"a","size":4096,"contents":[\n      {"type":"file","name":"f","size":2}\n    ]}\n  ]}\n,\n  {"type":"report","directories":2,"files":1}\n]\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; printf 12 > t/a/f; tree -J --du t',
    '[\n  {"type":"directory","name":"t","size":8194,"contents":[\n    {"type":"directory","name":"a","size":4098,"contents":[\n      {"type":"file","name":"f","size":2}\n    ]}\n  ]}\n,\n  {"type":"report","size":8194,"directories":2,"files":1}\n]\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; touch -d 2000-01-01 t/a/f t/a t; tree -J -D --timefmt=%Y t',
    '[\n  {"type":"directory","name":"t","time":"2000","contents":[\n    {"type":"directory","name":"a","time":"2000","contents":[\n      {"type":"file","name":"f","time":"2000"}\n    ]}\n  ]}\n,\n  {"type":"report","directories":2,"files":1}\n]\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; touch t/a/f; tree -J -d t',
    '[\n  {"type":"directory","name":"t","contents":[\n    {"type":"directory","name":"a"}\n  ]}\n,\n  {"type":"report","directories":2}\n]\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; touch t/a/f; tree -J --noreport t',
    '[\n  {"type":"directory","name":"t","contents":[\n    {"type":"directory","name":"a","contents":[\n      {"type":"file","name":"f"}\n    ]}\n  ]}\n\n]\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; touch t/a/f; ln -s a/f t/l; tree -F t',
    't/\n|-- a/\n|   `-- f\n`-- l -> a/f\n\n2 directories, 2 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; touch t/a/f; ln -s nope t/l; tree -F t',
    't/\n|-- a/\n|   `-- f\n`-- l -> nope\n\n2 directories, 2 files\n',
    '',
    0,
  ],
  ['mkdir -p t/a; tree -o t/a t; echo rc=$?', 'rc=1\n', "tree: invalid filename 't/a'\n", 0],
  ['mkdir -p t/a; tree -o nope/x t; echo rc=$?', 'rc=1\n', "tree: invalid filename 'nope/x'\n", 0],
  [
    'mkdir -p t/a; printf 12 > t/a/f; tree --du --si t',
    '[8.2k]  t\n`-- [4.1k]  a\n    `-- [   2]  f\n\n 8.2k used in 2 directories, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a t/b; touch t/a/f; tree --prune t',
    't\n`-- a\n    `-- f\n\n2 directories, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a t/b; touch t/a/f; tree --filesfirst t',
    't\n|-- a\n|   `-- f\n`-- b\n\n3 directories, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t; ln -s . t/self; tree -l t',
    't\n`-- self -> .  [recursive, not followed]\n\n2 directories, 0 files\n',
    '',
    0,
  ],
  ['mkdir -p t/a; touch t/a/f; tree -fi t', 't\nt/a\nt/a/f\n\n2 directories, 1 file\n', '', 0],
  ['mkdir -p t/a; touch t/a/f; tree -c t', 't\n`-- a\n    `-- f\n\n2 directories, 1 file\n', '', 0],
  [
    'mkdir -p t/a; touch t/a/f; tree -L 1 --du t',
    '[       8192]  t\n`-- [       4096]  a\n\n        8192 bytes used in 2 directories, 0 files\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a/b; touch t/a/b/f; tree --filelimit=0 t',
    't\n`-- a\n    `-- b\n        `-- f\n\n3 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a; touch t/a/f; tree -a -I '.*' t",
    't\n`-- a\n    `-- f\n\n2 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a; touch t/a/f t/.g; tree -a -P '.g' t",
    't\n|-- .g\n`-- a\n\n2 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%2000s' x > t/big; printf x > t/small; tree -h t",
    '[4.0K]  t\n|-- [2.0K]  big\n`-- [   1]  small\n\n1 directory, 2 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%2000000s' x > t/big; tree -h t",
    '[4.0K]  t\n`-- [1.9M]  big\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    'mkdir -p t/a; printf 12 > t/a/f; tree --du -h t',
    '[8.0K]  t\n`-- [4.0K]  a\n    `-- [   2]  f\n\n 8.0K used in 2 directories, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%1000s' x > t/a; printf '%1023s' x > t/b; printf '%1024s' x > t/c; printf '%10189s' x > t/d; printf '%10240s' x > t/e; printf '%20000s' x > t/f; tree -h t",
    '[4.0K]  t\n|-- [1000]  a\n|-- [1023]  b\n|-- [1.0K]  c\n|-- [ 10K]  d\n|-- [ 10K]  e\n`-- [ 20K]  f\n\n1 directory, 6 files\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%2000s' x > t/big; tree -J -h t",
    '[\n  {"type":"directory","name":"t","size":"4.0K","contents":[\n    {"type":"file","name":"big","size":"2.0K"}\n  ]}\n,\n  {"type":"report","directories":1,"files":1}\n]\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%2000s' x > t/big; tree -h --si t",
    '[4.1k]  t\n`-- [2.0k]  big\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%2000s' x > t/big; tree --si -h t",
    '[4.1k]  t\n`-- [2.0k]  big\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%2000s' x > t/big; tree -sh t",
    '[4.0K]  t\n`-- [2.0K]  big\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a; printf '%3000s' x > t/a/f; tree -h --du -J t",
    '[\n  {"type":"directory","name":"t","size":"11K","contents":[\n    {"type":"directory","name":"a","size":"6.9K","contents":[\n      {"type":"file","name":"f","size":"2.9K"}\n    ]}\n  ]}\n,\n  {"type":"report","size":11192,"directories":2,"files":1}\n]\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%2000s' x > t/big; tree -h -D --timefmt=X t",
    '[4.0K X]  t\n`-- [2.0K X]  big\n\n1 directory, 1 file\n',
    '',
    0,
  ],
  [
    "mkdir -p t; printf '%2000s' x > t/big; printf ab > t/small; tree -J --si t",
    '[\n  {"type":"directory","name":"t","size":"4.1k","contents":[\n    {"type":"file","name":"big","size":"2.0k"},\n    {"type":"file","name":"small","size":"2"}\n  ]}\n,\n  {"type":"report","directories":1,"files":2}\n]\n',
    '',
    0,
  ],
  [
    'mkdir -p t; printf ab > t/small; tree -J -h t',
    '[\n  {"type":"directory","name":"t","size":"4.0K","contents":[\n    {"type":"file","name":"small","size":"2"}\n  ]}\n,\n  {"type":"report","directories":1,"files":1}\n]\n',
    '',
    0,
  ],
  [
    "mkdir -p t/a; printf '%3000s' x > t/a/f; tree --si --du -J t",
    '[\n  {"type":"directory","name":"t","size":"11k","contents":[\n    {"type":"directory","name":"a","size":"7.1k","contents":[\n      {"type":"file","name":"f","size":"3.0k"}\n    ]}\n  ]}\n,\n  {"type":"report","size":11192,"directories":2,"files":1}\n]\n',
    '',
    0,
  ],
  [
    'mkdir -p t; printf ab > t/small; tree -J -s t',
    '[\n  {"type":"directory","name":"t","size":4096,"contents":[\n    {"type":"file","name":"small","size":2}\n  ]}\n,\n  {"type":"report","directories":1,"files":1}\n]\n',
    '',
    0,
  ],
  [
    "touch a b c '!' x; printf '[!a]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c '!' x; printf '[^a]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n`-- a\n',
    '',
    0,
  ],
  [
    "touch a b c '!' x; printf '[a\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- !\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c '[a' x; printf '[a\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- [a\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x; printf '[ab]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x; printf '[a-b]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x ']'; printf '[]]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x ']' '!'; printf '[!]]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- !\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x; printf '[!ab]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- c\n`-- x\n',
    '',
    0,
  ],
  ["touch a b c x; printf '?\\n' > .gitignore; tree --gitignore --noreport", '.\n', '', 0],
  [
    "touch ab ac ad x; printf 'a[!b]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- ac\n|-- ad\n`-- x\n',
    '',
    0,
  ],
  [
    "touch ab ac ad x; printf 'a[^b]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- ab\n`-- x\n',
    '',
    0,
  ],
  [
    "touch ab 'a!' ad x; printf 'a[!b]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- ad\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x; printf '*\\n!a\\n' > .gitignore; tree --gitignore --noreport",
    '.\n`-- a\n',
    '',
    0,
  ],
  [
    "touch 'a\\' b x; printf 'a\\\\\\\\\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- a\\\\\n|-- b\n`-- x\n',
    '',
    0,
  ],
  ["touch a b c x; tree -I '[!a]' --noreport", '.\n|-- b\n|-- c\n`-- x\n', '', 0],
  ["touch a b c x '!'; tree -I '[!a]' --noreport", '.\n|-- b\n|-- c\n`-- x\n', '', 0],
  ["touch a b c x '!'; tree -P '[!a]' --noreport", '.\n|-- !\n`-- a\n', '', 0],
  ["touch a b c x; tree -I '[^a]' --noreport", '.\n`-- a\n', '', 0],
  ["touch a b '[a' x; tree -I '[a' --noreport", '.\n', '', 0],
  [
    "touch a b c '-' ']' x; printf '[-a]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- ]\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c d x; printf '[c-a]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- a\n|-- b\n|-- c\n|-- d\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c d x; printf '[a-c]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- d\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c d x; printf '[a-cx]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n`-- d\n',
    '',
    0,
  ],
  [
    "touch a ab b ']b' x; printf '[a-]b\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- ]b\n|-- a\n|-- ab\n|-- b\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c ']' x; printf '[]a]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c ']' x; printf '[a]]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c ']' 'a]' x; printf '[a]]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x '\\'; printf '[\\\\]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- \\\\\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x; printf '[]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b '[]' x; printf '[]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- []\n|-- a\n|-- b\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x; printf 'a[\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a 'a[' b x; printf 'a[\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- a\n|-- a[\n|-- b\n`-- x\n',
    '',
    0,
  ],
  [
    "touch ab abc x; printf 'a[b\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- ab\n|-- abc\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x '^'; printf '[a^]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  ["touch a b c x '^'; printf '[^]\\n' > .gitignore; tree --gitignore --noreport", '.\n', '', 0],
  [
    "touch a b c x '^'; printf '[^^]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n`-- ^\n',
    '',
    0,
  ],
  [
    "touch a b c x; printf '[a-a]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch A a b x; printf '[A-a]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- b\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x; printf '*[!a]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x '-'; printf '[a-b-]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x '-'; printf '[-]\\n' > .gitignore; tree --gitignore --noreport",
    '.\n|-- a\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  [
    "touch a b c x; printf '[\\\\\\\\a]\\n' > .gitignore; cat .gitignore; tree --gitignore --noreport",
    '[\\\\a]\n.\n|-- b\n|-- c\n`-- x\n',
    '',
    0,
  ],
  ["touch a b c x '-'; tree -I '[a-]' --noreport", '.\n', '', 0],
  ["touch a b c x '-'; tree -I '[ab-]' --noreport", '.\n', '', 0],
  ["touch a b c x ']'; tree -I '[]]' --noreport", '.\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n', '', 0],
  ["touch a b c x ']'; tree -I '[a]]' --noreport", '.\n|-- ]\n|-- a\n|-- b\n|-- c\n`-- x\n', '', 0],
  [
    'tree --bogus; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument `--bogus'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree -Z; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument -`Z'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree -y; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument -`y'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree --nosuch=1; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument `--nosuch=1'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  ['tree -L; echo rc=$?', 'rc=1\n', 'tree: Missing argument to -L option.\n', 0],
  ['tree -L x; echo rc=$?', 'rc=1\n', 'tree: Invalid level, must be greater than 0.\n', 0],
  ['tree -L 0; echo rc=$?', 'rc=1\n', 'tree: Invalid level, must be greater than 0.\n', 0],
  [
    'tree --sort=bad; echo rc=$?',
    'name,version,size,mtime,ctime,none\nrc=1\n',
    "tree: Sort type 'bad' not valid, should be one of: ",
    0,
  ],
  ['tree --sort; echo rc=$?', 'rc=1\n', 'tree: Missing argument to --sort\n', 0],
  ['tree -P; echo rc=$?', 'rc=1\n', 'tree: Missing argument to -P option.\n', 0],
  ['tree -I; echo rc=$?', 'rc=1\n', 'tree: Missing argument to -I option.\n', 0],
  ['tree --filelimit; echo rc=$?', 'rc=1\n', 'tree: Missing argument to --filelimit\n', 0],
  ['tree --filelimit x; echo rc=$?', '.\n\n0 directories, 0 files\nrc=0\n', '', 0],
  ['tree -o; echo rc=$?', 'rc=1\n', 'tree: Missing argument to -o option.\n', 0],
  ['tree --timefmt; echo rc=$?', 'rc=1\n', 'tree: Missing argument to --timefmt\n', 0],
  [
    'tree --du=x; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument `--du=x'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree --noreport=x; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument `--noreport=x'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree -ab -Q; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument -`b'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree -aZ; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument -`Z'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree --help=x | head -3; echo rc=$?',
    'rc=0\n',
    "tree: Invalid argument `--help=x'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree --dirsfirst=x; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument `--dirsfirst=x'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree --sort=n; echo rc=$?',
    'name,version,size,mtime,ctime,none\nrc=1\n',
    "tree: Sort type 'n' not valid, should be one of: ",
    0,
  ],
  ['tree --sort=name; echo rc=$?', '.\n\n0 directories, 0 files\nrc=0\n', '', 0],
  ['tree -- -x; echo rc=$?', '-x  [error opening dir]\n\n0 directories, 0 files\nrc=2\n', '', 0],
  [
    'tree --ver; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument `--ver'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree --v; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument `--v'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree --no; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument `--no'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  [
    'tree --nore; echo rc=$?',
    'rc=1\n',
    "tree: Invalid argument `--nore'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H [-]baseHREF]\n\t[-T title] [-o filename] [-P pattern] [-I pattern] [--gitignore]\n\t[--gitfile[=]file] [--matchdirs] [--metafirst] [--ignore-case]\n\t[--nolinks] [--hintro[=]file] [--houtro[=]file] [--inodes] [--device]\n\t[--sort[=]name] [--dirsfirst] [--filesfirst] [--filelimit[=]#] [--si]\n\t[--du] [--prune] [--charset[=]X] [--timefmt[=]format] [--fromfile]\n\t[--fromtabfile] [--fflinks] [--info] [--infofile[=]file] [--noreport]\n\t[--hyperlink] [--scheme[=]schema] [--authority[=]host] [--opt-toggle]\n\t[--version] [--help] [--] [directory ...]\n",
    0,
  ],
  ['touch v1.10 v1.9 v1.9~; tree -v -i --noreport', '.\nv1.9\nv1.9~\nv1.10\n', '', 0],
  [
    'touch a; tree -J -i --noreport',
    '[{"type":"directory","name":".","contents":[{"type":"file","name":"a"}]}]\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; touch a d/1 d/2 d/3; tree -i --filelimit 2; echo $?; tree -i --filelimit 2 --prune; echo $?; tree -i --filelimit 2 --matchdirs --noreport; echo $?; tree --filelimit 2 d; echo $?',
    '.\na\nd  [4 entries exceeds filelimit, not opening dir]\n\n2 directories, 1 file\n2\n.\na\n\n1 directory, 1 file\n0\n.\na\nd  [4 entries exceeds filelimit, not opening dir]\n0\nd  [4 entries exceeds filelimit, not opening dir]\n\n1 directory, 0 files\n0\n',
    '',
    0,
  ],
  [
    "mkdir -p x/y e; printf '%0300d' 1 > x/f; printf '%0200d' 1 > x/y/g; printf '%0500d' 1 > z; tree -i -F -d --noreport; tree -i -F --noreport x; tree -f -i --du --sort size --noreport | tr -d '0-9[] '; tree -f -i --sort size -r --noreport",
    '.\ne\nx\ny\nx/\nf\ny/\ng\n.\n./x\n./x/y\n./x/y/g\n./x/f\n./e\n./z\n.\n./z\n./x\n./x/f\n./x/y\n./x/y/g\n./e\n',
    '',
    0,
  ],
  [
    "mkdir -p x e; touch x/f; ln -s x lx; ln -s e le; tree -i --prune; tree -i -l --prune --noreport; tree -i --prune --matchdirs -P 'e|lx'",
    '.\nx\nf\n\n2 directories, 1 file\n.\nlx -> x\nf\nx\nf\n.\ne\nlx -> x\n\n3 directories, 0 files\n',
    '',
    0,
  ],
])('answers %s as tree does', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})

// Outputs from GNU coreutils 9.7 and tree 2.2.1 (debian:stable-slim) run as an
// unprivileged user, each line in a fresh directory after a chmod that makes
// its refusals; here the mount refuses the same calls instead. Mirrors
// test_tree.py.
it.each([
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; tree --noreport; echo rc=$?',
    '.\n`-- d  [error opening dir]\nrc=2\n',
    '',
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; tree --noreport d; echo rc=$?',
    'd  [error opening dir]\nrc=0\n',
    '',
    0,
  ],
  [
    [
      ['stat', '/d/e', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d d/e; test -e .arm; tree --noreport d/e; echo rc=$?',
    'd/e  [error opening dir]\nrc=2\n',
    '',
    0,
  ],
] as const)('refuses %j for %s as GNU does', async (faults, line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new FaultRAM(faults) }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})

describe('a name that is not UTF-8', () => {
  it.each([
    [
      'tree -J --noreport .',
      0,
      '[\n  {"type":"directory","name":".","contents":[\n    {"type":"file","name":"f"},\n    {"type":"file","name":"g\xff"}\n  ]}\n\n]\n',
      '',
    ],
  ])('keeps its byte in JSON: %s', async (line, code, out, err) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.EXEC })
    const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1')
    try {
      await ws.shell("cd /data; printf 'b\\na\\n' > f; printf 'a\\nb\\n' > $'g\\xff'")
      const io = await ws.shell(line)
      expect([io.exitCode, text(io.stdout), text(io.stderr)]).toEqual([code, out, err])
    } finally {
      await ws.close()
    }
  })
})
