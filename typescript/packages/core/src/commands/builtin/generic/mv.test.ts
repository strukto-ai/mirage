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

import { materialize, type ByteSource, type IOResult } from '../../../io/types.ts'

import { mountKey } from '../../../utils/key_prefix.ts'
import { describe, expect, it } from 'vitest'
import {
  ContentType,
  FileStat,
  FileType,
  MountMode,
  PathSpec,
  type PrimitiveMove,
  type ReaddirFn,
} from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { eacces, enoent, enotdir, enotsup } from '../../../errors/fs.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { mvFlags, mvGeneric, parseFlags, type MvFlags } from './mv.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { type FlagValue } from '../../spec/types.ts'
import { specOf } from '../../spec/builtins.ts'
import { FaultRAM } from '../../../test-utils.ts'

const DEC = new TextDecoder()

function key(p: PathSpec | string): string {
  return rstripSlash(typeof p === 'string' ? p : p.virtual)
}

function spec(path: string): PathSpec {
  return new PathSpec({
    virtual: path,
    directory: path,
    resolved: false,
    vfsPath: mountKey(path, ''),
  })
}

function slashed(path: string): PathSpec {
  return new PathSpec({
    virtual: path,
    directory: path.slice(0, path.lastIndexOf('/')) || '/',
    resolved: false,
    vfsPath: mountKey(path, ''),
    rawPath: `${path}/`,
  })
}

function fileMap(entries: Record<string, number>): Map<string, Uint8Array> {
  return new Map(Object.entries(entries).map(([k, v]) => [k, new Uint8Array([v])]))
}

function contents(files: Map<string, Uint8Array>): Record<string, number | undefined> {
  return Object.fromEntries([...files].map(([k, v]) => [k, v[0]]))
}

function makeBackend(files: Map<string, Uint8Array>, dirs: Set<string>) {
  const stat = (p: PathSpec): Promise<FileStat> => {
    const k = key(p)
    if (dirs.has(k)) {
      return Promise.resolve(
        new FileStat({ name: k.split('/').pop() ?? '', type: FileType.DIRECTORY }),
      )
    }
    if (!files.has(k)) return Promise.reject(enoent(k))
    return Promise.resolve(
      new FileStat({
        name: k.split('/').pop() ?? '',
        type: FileType.FILE,
        content: ContentType.TEXT,
      }),
    )
  }
  const rename = (src: PathSpec, dst: PathSpec): Promise<void> => {
    const data = files.get(key(src))
    if (data === undefined) return Promise.reject(enoent(key(src)))
    files.delete(key(src))
    files.set(key(dst), data)
    return Promise.resolve()
  }
  return { stat, rename }
}

interface RunOpts {
  no_clobber?: boolean
  verbose?: boolean
  flags?: MvFlags
  readdir?: ReaddirFn
}

async function run(
  files: Map<string, Uint8Array>,
  dirs: Set<string>,
  paths: string[],
  opts: RunOpts = {},
): Promise<[ByteSource | null, IOResult]> {
  const { stat, rename } = makeBackend(files, dirs)
  const flags =
    opts.flags ?? mvFlags({ noClobber: opts.no_clobber === true, verbose: opts.verbose === true })
  return mvGeneric(paths.map(spec), stat, { rename }, flags, undefined, opts.readdir)
}

describe('mvGeneric guards', () => {
  it('names a failed operand as typed', async () => {
    // GNU (coreutils 9.7) keeps the trailing slash when the operand itself
    // failed: mv: cannot move 'd/' to 'nonexist/sub/'.
    const files = new Map([['/d/a.txt', new Uint8Array([1])]])
    const { stat } = makeBackend(files, new Set(['/d']))
    const rename = (_src: PathSpec, dst: PathSpec): Promise<void> =>
      Promise.reject(enoent(dst.virtual))
    const [, io] = await mvGeneric(['/d/', '/gone/x/'].map(spec), stat, { rename }, mvFlags({}))
    expect(await io.stderrStr()).toBe(
      "mv: cannot move '/d/' to '/gone/x/': No such file or directory\n",
    )
  })

  it('reports a rename that hits a non-directory parent as Not a directory', async () => {
    const files = new Map([['/a.txt', new Uint8Array([1])]])
    const { stat } = makeBackend(files, new Set())
    const rename = (): Promise<void> => Promise.reject(enotdir('/plain/c.txt'))
    const [, io] = await mvGeneric(
      ['/a.txt', '/plain/c.txt'].map(spec),
      stat,
      { rename },
      mvFlags({}),
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "mv: cannot move '/a.txt' to '/plain/c.txt': Not a directory\n",
    )
  })

  it('keeps moving the remaining sources after a rename failure', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/b.txt', new Uint8Array([2])],
    ])
    const dirs = new Set(['/d'])
    const backend = makeBackend(files, dirs)
    const rename = (src: PathSpec, dst: PathSpec): Promise<void> => {
      if (src.virtual === '/a.txt') return Promise.reject(enoent(dst.virtual))
      return backend.rename(src, dst)
    }
    const [, io] = await mvGeneric(
      ['/a.txt', '/b.txt', '/d'].map(spec),
      backend.stat,
      { rename },
      mvFlags({}),
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toContain("mv: cannot move '/a.txt' to '/d/a.txt'")
    expect(files.has('/d/b.txt')).toBe(true)
    expect(files.has('/a.txt')).toBe(true)
  })

  it.each([
    [spec('/dst.txt'), 'ENOTDIR'],
    [slashed('/missing'), 'ENOENT'],
  ])('refuses many sources onto %s as %s', async (target, code) => {
    const files = fileMap({ '/a.txt': 1, '/b.txt': 2, '/dst.txt': 3, '/reg': 4 })
    const { stat, rename } = makeBackend(files, new Set())
    await expect(
      mvGeneric([spec('/a.txt'), spec('/b.txt'), target], stat, { rename }, mvFlags({})),
    ).rejects.toMatchObject({ code })
    expect(contents(files)).toEqual({ '/a.txt': 1, '/b.txt': 2, '/dst.txt': 3, '/reg': 4 })
  })

  it('no-clobber with duplicate basenames keeps the skipped source', async () => {
    const files = new Map([
      ['/x/a.txt', new Uint8Array([1])],
      ['/y/a.txt', new Uint8Array([2])],
    ])
    await run(files, new Set(['/d']), ['/x/a.txt', '/y/a.txt', '/d'], { no_clobber: true })
    expect(files.get('/d/a.txt')).toEqual(new Uint8Array([1]))
    expect(files.has('/x/a.txt')).toBe(false)
    expect(files.get('/y/a.txt')).toEqual(new Uint8Array([2]))
  })
})

interface PrimitiveFails {
  readFails?: Map<string, Error>
  writeFails?: Map<string, Error>
  unlinkFails?: Map<string, Error>
  rmdirFails?: Map<string, Error>
}

function makePrimitive(files: Map<string, Uint8Array>, dirs: Set<string>, fails: PrimitiveFails) {
  const { stat } = makeBackend(files, dirs)
  const readErr = fails.readFails ?? new Map<string, Error>()
  const writeErr = fails.writeFails ?? new Map<string, Error>()
  const unlinkErr = fails.unlinkFails ?? new Map<string, Error>()
  const rmdirErr = fails.rmdirFails ?? new Map<string, Error>()
  const read = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    const err = readErr.get(key(p))
    if (err !== undefined) throw err
    const data = files.get(key(p))
    if (data === undefined) throw enoent(key(p))
    yield data
  }
  const write = async (p: PathSpec, data: ByteSource): Promise<void> => {
    const err = writeErr.get(key(p))
    if (err !== undefined) return Promise.reject(err)
    files.set(key(p), await materialize(data))
    return Promise.resolve()
  }
  const mkdir = (p: PathSpec): Promise<void> => {
    dirs.add(key(p))
    return Promise.resolve()
  }
  const readdir = (p: PathSpec): Promise<string[]> => {
    const base = key(p) + '/'
    const children = new Set<string>()
    for (const k of [...files.keys(), ...dirs]) {
      if (k.startsWith(base)) children.add(base + (k.slice(base.length).split('/')[0] ?? ''))
    }
    return Promise.resolve([...children].sort())
  }
  const unlink = (p: PathSpec): Promise<void> => {
    const err = unlinkErr.get(key(p))
    if (err !== undefined) return Promise.reject(err)
    files.delete(key(p))
    return Promise.resolve()
  }
  const rmdir = (p: PathSpec): Promise<void> => {
    const err = rmdirErr.get(key(p))
    if (err !== undefined) return Promise.reject(err)
    dirs.delete(key(p))
    return Promise.resolve()
  }
  const strategy: PrimitiveMove = { read, write, mkdir, readdir, unlink, rmdir }
  return { stat, strategy }
}

async function runPrimitive(
  files: Map<string, Uint8Array>,
  dirs: Set<string>,
  paths: string[],
  fails: PrimitiveFails = {},
  flags: MvFlags = mvFlags(),
): Promise<[ByteSource | null, IOResult]> {
  const { stat, strategy } = makePrimitive(files, dirs, fails)
  return mvGeneric(paths.map(spec), stat, strategy, flags)
}

const TWO = { '/src/a.txt': 1, '/src/b.txt': 2, '/d/keep': 9 }
const TWO_MOVED = { '/src/a.txt': 1, '/d/keep': 9, '/d/a.txt': 1, '/d/b.txt': 2 }
const DENIED_A = "mv: cannot remove '/src/a.txt': Permission denied\n"

function unsup(op: string, ...paths: string[]): Map<string, Error> {
  return new Map(paths.map((p) => [p, enotsup('email', op, p)]))
}

describe('mvGeneric exit status', () => {
  it.each([
    {
      name: 'a native move into a directory',
      primitive: false,
      files: { '/a.txt': 1, '/d/keep': 9 },
      dirs: ['/d'],
      paths: ['/a.txt', '/d'],
      exit: 0,
    },
    {
      name: 'a move across backends',
      primitive: true,
      files: { '/src/a.txt': 1, '/d/keep': 9 },
      dirs: ['/src', '/d'],
      paths: ['/src/a.txt', '/d'],
      exit: 0,
    },
    {
      name: 'an unsupported unlink',
      primitive: true,
      files: { '/src/a.txt': 1, '/d/keep': 9 },
      dirs: ['/src', '/d'],
      paths: ['/src/a.txt', '/d'],
      fails: { unlinkFails: unsup('unlink', '/src/a.txt') },
      exit: 1,
    },
    {
      name: 'a failed read',
      primitive: true,
      files: { '/src/a.txt': 1, '/d/keep': 9 },
      dirs: ['/src', '/d'],
      paths: ['/src/a.txt', '/d'],
      fails: { readFails: new Map([['/src/a.txt', eacces('/src/a.txt')]]) },
      exit: 1,
    },
    {
      name: 'a backup',
      primitive: false,
      files: { '/a.txt': 1, '/b.txt': 2 },
      dirs: [],
      paths: ['/a.txt', '/b.txt'],
      flags: mvFlags({ backup: 'simple' }),
      exit: 0,
    },
    {
      name: 'an exchange',
      primitive: false,
      files: { '/a.txt': 1, '/b.txt': 2 },
      dirs: [],
      paths: ['/a.txt', '/b.txt'],
      flags: mvFlags({ exchange: true }),
      exit: 0,
    },
  ])('for $name', async ({ primitive, files, dirs, paths, flags, fails, exit }) => {
    const [, io] = primitive
      ? await runPrimitive(fileMap(files), new Set(dirs), paths, fails)
      : await run(fileMap(files), new Set(dirs), paths, flags === undefined ? {} : { flags })
    expect(io.exitCode).toBe(exit)
  })
})

describe('mvGeneric primitive transfer errors', () => {
  it.each([
    {
      name: 'an unlink failure keeps moving the remaining sources',
      files: TWO,
      dirs: ['/src', '/d'],
      paths: ['/src/a.txt', '/src/b.txt', '/d'],
      fails: { unlinkFails: new Map([['/src/a.txt', eacces('/src/a.txt')]]) },
      exit: 1,
      out: null,
      err: DENIED_A,
      after: TWO_MOVED,
    },
    {
      name: 'verbose names each copy, and each removal that landed',
      files: TWO,
      dirs: ['/src', '/d'],
      paths: ['/src/a.txt', '/src/b.txt', '/d'],
      fails: { unlinkFails: new Map([['/src/a.txt', eacces('/src/a.txt')]]) },
      flags: mvFlags({ verbose: true }),
      exit: 1,
      out:
        "copied '/src/a.txt' -> '/d/a.txt'\n" +
        "copied '/src/b.txt' -> '/d/b.txt'\n" +
        "removed '/src/b.txt'\n",
      err: DENIED_A,
      after: TWO_MOVED,
    },
    {
      name: 'a read failure reports cannot open and keeps the source',
      files: { '/src/a.txt': 1, '/d/keep': 9 },
      dirs: ['/src', '/d'],
      paths: ['/src/a.txt', '/d'],
      fails: { readFails: new Map([['/src/a.txt', eacces('/src/a.txt')]]) },
      exit: 1,
      out: null,
      err: "mv: cannot open '/src/a.txt' for reading: Permission denied\n",
      after: { '/src/a.txt': 1, '/d/keep': 9 },
    },
    {
      name: 'a tree unlink failure reports files, never ancestor dirs',
      files: { '/src/t/a.txt': 1, '/src/t/sub/b.txt': 2 },
      dirs: ['/src', '/src/t', '/src/t/sub', '/d'],
      paths: ['/src/t', '/d/t'],
      fails: {
        unlinkFails: unsup('unlink', '/src/t/a.txt', '/src/t/sub/b.txt'),
        rmdirFails: unsup('rmdir', '/src/t', '/src/t/sub'),
      },
      exit: 1,
      out: null,
      err:
        "mv: cannot remove '/src/t/sub/b.txt': Operation not supported\n" +
        "mv: cannot remove '/src/t/a.txt': Operation not supported\n",
      after: { '/src/t/a.txt': 1, '/src/t/sub/b.txt': 2, '/d/t/a.txt': 1, '/d/t/sub/b.txt': 2 },
    },
    {
      name: 'a tree copy failure keeps the whole source and skips removal',
      files: { '/src/t/a.txt': 1, '/src/t/nr.txt': 2 },
      dirs: ['/src', '/src/t', '/d'],
      paths: ['/src/t', '/d/t'],
      fails: { readFails: new Map([['/src/t/nr.txt', eacces('/src/t/nr.txt')]]) },
      exit: 1,
      out: null,
      err: "mv: cannot open '/src/t/nr.txt' for reading: Permission denied\n",
      after: { '/src/t/a.txt': 1, '/src/t/nr.txt': 2, '/d/t/a.txt': 1 },
    },
    {
      name: 'an unsupported rmdir on an emptied dir is a completed removal',
      files: { '/src/t/x.txt': 1, '/d/keep': 9 },
      dirs: ['/src', '/src/t', '/d'],
      paths: ['/src/t', '/d'],
      fails: { rmdirFails: new Map([['/src/t', enotsup('hf', 'rmdir', '/src/t')]]) },
      exit: 0,
      out: null,
      err: '',
      after: { '/d/keep': 9, '/d/t/x.txt': 1 },
    },
    {
      name: 'an empty target directory that cannot be removed keeps the source',
      files: { '/src/t/x.txt': 1 },
      dirs: ['/src', '/src/t', '/d', '/d/t'],
      paths: ['/src/t', '/d'],
      fails: { rmdirFails: new Map([['/d/t', enotsup('hf', 'rmdir', '/d/t')]]) },
      exit: 1,
      out: null,
      err:
        "mv: inter-device move failed: '/src/t' to '/d/t'; " +
        'unable to remove target: Operation not supported\n',
      after: { '/src/t/x.txt': 1 },
    },
  ])('$name', async ({ files, dirs, paths, fails, flags, exit, out, err, after }) => {
    const map = fileMap(files)
    const [stdout, io] = await runPrimitive(map, new Set(dirs), paths, fails, flags)
    expect(io.exitCode).toBe(exit)
    expect(stdout === null ? null : DEC.decode(stdout as Uint8Array)).toBe(out)
    expect(await io.stderrStr()).toBe(err)
    expect(contents(map)).toEqual(after)
  })
})

function dirReaddir(files: Map<string, Uint8Array>, dirs: Set<string>): ReaddirFn {
  return (p: PathSpec) => {
    const base = key(p) !== '/' ? key(p) + '/' : '/'
    const children = new Set<string>()
    for (const k of [...files.keys(), ...dirs]) {
      if (k.startsWith(base) && k !== key(p)) {
        children.add(base + (k.slice(base.length).split('/')[0] ?? ''))
      }
    }
    return Promise.resolve([...children].sort())
  }
}

describe('mvGeneric -t/-T', () => {
  it('-T refuses a directory destination for a file', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/d/keep', new Uint8Array([9])],
    ])
    const [, io] = await run(files, new Set(['/d']), ['/a.txt', '/d'], {
      flags: mvFlags({ noTargetDir: true }),
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "mv: cannot overwrite directory '/d' with non-directory '/a.txt'\n",
    )
  })

  it('a missing target directory fails the whole command', async () => {
    const files = new Map([['/a.txt', new Uint8Array([1])]])
    const [, io] = await run(files, new Set(), ['/a.txt'], {
      flags: mvFlags({ targetDir: PathSpec.fromStrPath('/nosuch') }),
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe("mv: target directory '/nosuch': No such file or directory\n")
    expect(files.get('/a.txt')).toEqual(new Uint8Array([1]))
  })
})

// Flag bags reach parseFlags through a spec-bound view, the way the
// builder and the crossmount relay build it.
function view(bag: Record<string, FlagValue>): FlagView {
  return new FlagView(bag, specOf('mv'))
}

describe('parseFlags', () => {
  it('rejects conflicting combinations', () => {
    expect(() => parseFlags(view({ backup: true, no_clobber: true }))).toThrow(
      'mv: cannot combine --backup with --exchange, -n, or --update=none-fail',
    )
  })

  it('resolves the update and exchange grammars', () => {
    const parsed = parseFlags(view({ update: true, exchange: true }))
    expect(parsed.update).toBe('older')
    expect(parsed.exchange).toBe(true)
  })
})

describe('mv --exchange staging safety', () => {
  it.each([
    {
      name: 'rolls the operands back when a later rename fails',
      fails: (n: number) => n === 2,
      err: "mv: cannot exchange '/a.txt' and '/b.txt': Permission denied\n",
      after: { '/a.txt': 65, '/b.txt': 66 },
    },
    {
      name: 'reports the leftover staging path when the rollback also fails',
      fails: (n: number) => n >= 2,
      err:
        "mv: cannot exchange '/a.txt' and '/b.txt': Permission denied\n" +
        "mv: '/a.txt' left at '/b.txt.~xchg~' after a failed exchange\n",
      after: { '/b.txt': 66, '/b.txt.~xchg~': 65 },
    },
  ])('$name', async ({ fails, err, after }) => {
    const files = fileMap({ '/a.txt': 65, '/b.txt': 66 })
    const { stat, rename } = makeBackend(files, new Set())
    let calls = 0
    const flaky = (src: PathSpec, dst: PathSpec): Promise<void> => {
      calls += 1
      if (fails(calls)) return Promise.reject(eacces(dst.virtual))
      return rename(src, dst)
    }
    const [, io] = await mvGeneric(
      ['/a.txt', '/b.txt'].map(spec),
      stat,
      { rename: flaky },
      mvFlags({ exchange: true }),
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(err)
    expect(contents(files)).toEqual(after)
  })
})

describe('mv -b -T over a nonempty directory', () => {
  it('still refuses when --backup=none displaces nothing', async () => {
    const files = new Map([
      ['/d1/x.txt', new Uint8Array([88])],
      ['/d2/y.txt', new Uint8Array([89])],
    ])
    const dirs = new Set(['/d1', '/d2'])
    const [, io] = await run(files, dirs, ['/d1', '/d2'], {
      flags: mvFlags({ noTargetDir: true, backup: 'none' }),
      readdir: dirReaddir(files, dirs),
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toContain("mv: cannot overwrite '/d2': Directory not empty")
  })

  it('reports a failed emptiness probe instead of assuming empty', async () => {
    const files = new Map([
      ['/d1/x.txt', new Uint8Array([88])],
      ['/d2/y.txt', new Uint8Array([89])],
    ])
    const dirs = new Set(['/d1', '/d2'])
    const [, io] = await run(files, dirs, ['/d1', '/d2'], {
      flags: mvFlags({ noTargetDir: true }),
      readdir: () => Promise.reject(enotsup('ram', 'readdir', '/d2')),
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toContain("mv: cannot overwrite '/d2': Operation not supported")
    expect(files.get('/d2/y.txt')).toEqual(new Uint8Array([89]))
  })
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_mv.py.
it.each([
  ['printf a > f; mv -v f g; cat g', "renamed 'f' -> 'g'\na", '', 0],
  ['printf a > f; printf b > g; mv -n f g; cat g f', 'ba', '', 0],
  ['printf a > f; printf b > g; mv -b f g; cat g g~', 'ab', '', 0],
  ['printf a > f; printf b > g; mv --backup=numbered f g; ls', 'g\ng.~1~\n', '', 0],
  ['printf a > f; mkdir t; mv -t t f; ls t', 'f\n', '', 0],
  [
    'printf a > f; mkdir t; mv -T f t; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite directory 't' with non-directory 'f'\n",
    0,
  ],
  [
    'mkdir -p d/s; mv d d/s; echo rc=$?',
    'rc=1\n',
    "mv: cannot move 'd' to a subdirectory of itself, 'd/s/d'\n",
    0,
  ],
  ['mv nope x; echo rc=$?', 'rc=1\n', "mv: cannot stat 'nope': No such file or directory\n", 0],
  ['printf a > f; mv f f; echo rc=$?', 'rc=1\n', "mv: 'f' and 'f' are the same file\n", 0],
  [
    'printf a > f; mkdir d; mv d f; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite non-directory 'f' with directory 'd'\n",
    0,
  ],
  [
    'printf a > f; mkdir -p t/f; mv f t; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite directory 't/f' with non-directory 'f'\n",
    0,
  ],
  [
    'printf a > f; printf b > g; mv f g h; echo rc=$?',
    'rc=1\n',
    "mv: target 'h': No such file or directory\n",
    0,
  ],
  ['printf a > f; printf b > g; mv -u f g; cat g', 'b', '', 0],
  ['printf new > f; touch -d 2000-01-01 g; mv -u f g; cat g', 'new', '', 0],
  ['printf a > f; printf b > g; mv -f f g; cat g', 'a', '', 0],
  ['mkdir d; mv d/ e; ls', 'e\n', '', 0],
  [
    'printf a > f; mv f nope/g; echo rc=$?',
    'rc=1\n',
    "mv: cannot move 'f' to 'nope/g': No such file or directory\n",
    0,
  ],
  ['printf a > f; ln -s f l; mv l m; readlink m', 'f\n', '', 0],
  ['mkdir d; printf a > d/x; mv -v d e; ls e', "renamed 'd' -> 'e'\nx\n", '', 0],
  ['printf a > f; printf b > g; echo n | mv -i f g; cat g', 'b', "mv: overwrite 'g'? ", 0],
  ['printf a > f; printf b > g; echo y | mv -i f g; cat g', 'a', "mv: overwrite 'g'? ", 0],
  [
    'mv; echo rc=$?',
    'rc=1\n',
    "mv: missing file operand\nTry 'mv --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; mv f; echo rc=$?',
    'rc=1\n',
    "mv: missing destination file operand after 'f'\nTry 'mv --help' for more information.\n",
    0,
  ],
  ['printf a > f; printf b > g; mv --backup=simple -S .old f g; ls', 'g\ng.old\n', '', 0],
  ['printf a > f; mv -v f g; echo rc=$?; cat g', "renamed 'f' -> 'g'\nrc=0\na", '', 0],
  ['printf a > f; printf b > g; mv -n f g; echo rc=$?; cat f g', 'rc=0\nab', '', 0],
  ['printf a > f; printf b > g; mv -u f g; echo rc=$?; cat g', 'rc=0\nb', '', 0],
  [
    'printf a > f; touch -d 2000-01-01 f; printf b > g; mv -u f g; echo rc=$?; cat g; ls',
    'rc=0\nbf\ng\n',
    '',
    0,
  ],
  ['printf a > f; printf b > g; mv -i f g; echo rc=$?; cat g', 'rc=1\nb', "mv: overwrite 'g'? ", 0],
  [
    "printf a > f; printf b > g; printf 'y\\n' > ans; mv -i f g < ans; echo rc=$?; cat g; ls",
    'rc=0\naans\ng\n',
    "mv: overwrite 'g'? ",
    0,
  ],
  [
    "printf a > f; printf b > g; printf 'n\\n' > ans; mv -iv f g < ans; echo rc=$?; cat g",
    'rc=1\nb',
    "mv: overwrite 'g'? ",
    0,
  ],
  ['printf a > f; printf b > g; mv -b f g; echo rc=$?; cat g g~', 'rc=0\nab', '', 0],
  [
    'printf a > f; printf b > g; mv --backup=numbered f g; echo rc=$?; ls',
    'rc=0\ng\ng.~1~\n',
    '',
    0,
  ],
  ['printf a > f; printf b > g; mv -S .old -b f g; echo rc=$?; ls', 'rc=0\ng\ng.old\n', '', 0],
  [
    'printf a > f; printf b > g; mv -bv f g; echo rc=$?',
    "renamed 'f' -> 'g' (backup: 'g~')\nrc=0\n",
    '',
    0,
  ],
  ['mkdir d; printf a > f; mv -t d f; echo rc=$?; ls d', 'rc=0\nf\n', '', 0],
  [
    'mkdir d; printf a > f; mv -T f d; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite directory 'd' with non-directory 'f'\n",
    0,
  ],
  ['mkdir d e; printf a > d/f; mv -T d e; echo rc=$?; ls e', 'rc=0\nf\n', '', 0],
  [
    'mkdir d e; printf a > d/f; printf b > e/g; mv -T d e; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite 'e': Directory not empty\n",
    0,
  ],
  ['mkdir d e; printf a > d/f; mv d e; echo rc=$?; find e | sort', 'rc=0\ne\ne/d\ne/d/f\n', '', 0],
  [
    'mkdir -p d e/d; printf a > d/f; printf b > e/d/g; mv d e; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite 'e/d': Directory not empty\n",
    0,
  ],
  [
    'mkdir -p d e/d; printf a > d/f; mv d e; echo rc=$?; find e | sort',
    'rc=0\ne\ne/d\ne/d/f\n',
    '',
    0,
  ],
  [
    'mkdir d; printf z > e; mv d e; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite non-directory 'e' with directory 'd'\n",
    0,
  ],
  [
    'mkdir -p e/d; printf a > d; mv d e; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite directory 'e/d' with non-directory 'd'\n",
    0,
  ],
  [
    'mkdir d; mv d d/x; echo rc=$?',
    'rc=1\n',
    "mv: cannot move 'd' to a subdirectory of itself, 'd/x'\n",
    0,
  ],
  [
    'mkdir -p d/x; mv d d/x; echo rc=$?',
    'rc=1\n',
    "mv: cannot move 'd' to a subdirectory of itself, 'd/x/d'\n",
    0,
  ],
  ['printf a > f; mv f f; echo rc=$?', 'rc=1\n', "mv: 'f' and 'f' are the same file\n", 0],
  ['printf a > f; mv f ./f; echo rc=$?', 'rc=1\n', "mv: 'f' and './f' are the same file\n", 0],
  ['printf a > f; ln -s f l; mv l m; echo rc=$?; readlink m', 'rc=0\nf\n', '', 0],
  ['printf a > f; ln -s f l; mv f l; echo rc=$?; cat l; ls', 'rc=0\nal\n', '', 0],
  ['printf a > f; ln -s nowhere l; mv l m; echo rc=$?; readlink m', 'rc=0\nnowhere\n', '', 0],
  ['printf a > f; mkdir d; ln -s d l; mv f l; echo rc=$?; ls d', 'rc=0\nf\n', '', 0],
  ['printf a > f; mkdir d; ln -s d l; mv f l/; echo rc=$?; ls d', 'rc=0\nf\n', '', 0],
  [
    'mkdir d; ln -s d l; mv l/ m; echo rc=$?; ls',
    'rc=1\nd\nl\n',
    "mv: cannot move 'l/' to 'm': Not a directory\n",
    0,
  ],
  [
    'printf a > f; mv f g/; echo rc=$?',
    'rc=1\n',
    "mv: cannot move 'f' to 'g/': Not a directory\n",
    0,
  ],
  [
    'printf a > f; mv; echo rc=$?',
    'rc=1\n',
    "mv: missing file operand\nTry 'mv --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; mv f; echo rc=$?',
    'rc=1\n',
    "mv: missing destination file operand after 'f'\nTry 'mv --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; mv -t nope f; echo rc=$?',
    'rc=1\n',
    "mv: target directory 'nope': No such file or directory\n",
    0,
  ],
  [
    'printf a > f; ln -s loop loop; mv -tloop/ f; echo rc=$?; cat f',
    'rc=1\na',
    "mv: target directory 'loop/': Too many levels of symbolic links\n",
    0,
  ],
  [
    'mkdir d; ln -s d dir; ln -s missing bad; touch x; mv -t dir dir/ bad/ x; echo rc=$?; readlink dir bad; ls d',
    'rc=1\nd\nmissing\nx\n',
    "mv: cannot move 'dir/' to 'dir/dir': Not a directory\nmv: cannot stat 'bad/': No such file or directory\n",
    0,
  ],
  [
    'mkdir d e; ln -s d dir; ln -s missing bad; touch x; mv -n bad/ x; echo rc=$?; mv -T dir/ e; mv -T dir/ d; readlink dir',
    'rc=0\nd\n',
    "mv: cannot move 'dir/' to 'e': Not a directory\nmv: 'dir/' and 'd' are the same file\n",
    0,
  ],
  [
    'mkdir d; ln -s loop loop; mv -vt d --strip-trailing-slashes loop/; readlink d/loop',
    "renamed 'loop' -> 'd/loop'\nloop\n",
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; mv -t g f; echo rc=$?',
    'rc=1\n',
    "mv: target directory 'g': Not a directory\n",
    0,
  ],
  [
    'printf a > f; mv nope g; echo rc=$?',
    'rc=1\n',
    "mv: cannot stat 'nope': No such file or directory\n",
    0,
  ],
  ['printf a > f; printf b > g; mv --exchange f g; echo rc=$?; cat f g', 'rc=0\nba', '', 0],
  ['printf a > f; mv --no-copy f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['printf a > f; mkdir d; mv --strip-trailing-slashes f d/; echo rc=$?; ls d', 'rc=0\nf\n', '', 0],
  ['printf a > f; printf b > g; mv -f f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['printf a > f; printf b > g; mv --update=none f g; echo rc=$?; cat f g', 'rc=0\nab', '', 0],
  [
    'printf a > f; printf b > g; mv --update=none-fail f g; echo rc=$?; cat f g',
    'rc=1\nab',
    "mv: not replacing 'g'\n",
    0,
  ],
  [
    'printf a > f; printf b > g; mv -n -b f g; echo rc=$?',
    'rc=1\n',
    "mv: cannot combine --backup with --exchange, -n, or --update=none-fail\nTry 'mv --help' for more information.\n",
    0,
  ],
])('answers %s as GNU coreutils does', async (line, stdout, stderr, status) => {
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

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory holding a directory m, which mirage mounts on its own; the -v rows
// were pinned with a tmpfs mounted at m. Mirrors test_mv.py.
it.each([
  ['printf a > f; mv f m/g; ls; cat m/g', 'm\na', '', 0],
  ['printf a > f; printf b > m/g; mv -n f m/g; cat m/g; ls', 'bf\nm\n', '', 0],
  ['printf a > f; printf b > m/g; mv -b f m/g; ls m; cat m/g m/g~', 'g\ng~\nab', '', 0],
  ['printf a > f; printf b > m/g; mv -f f m/g; cat m/g; ls', 'am\n', '', 0],
  [
    'mkdir -p d/e; printf a > d/e/f; mv d m; ls -R m; ls',
    'm:\nd\n\nm/d:\ne\n\nm/d/e:\nf\nm\n',
    '',
    0,
  ],
  [
    'mkdir -p d; printf a > d/f; mkdir -p m/d; mv d m; echo rc=$?; ls m/d; ls',
    'rc=0\nf\nm\n',
    '',
    0,
  ],
  [
    'mkdir -p d; printf a > d/f; printf b > m/d; mv d m; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite non-directory 'm/d' with directory 'd'\n",
    0,
  ],
  [
    'printf a > f; mkdir -p m/f; mv f m; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite directory 'm/f' with non-directory 'f'\n",
    0,
  ],
  ['printf a > m/f; mv m/f g; cat g; ls m', 'a', '', 0],
  ['mkdir -p m/d; printf a > m/d/f; mv m/d e; ls e; ls m', 'f\n', '', 0],
  [
    'printf a > f; mv f m/nope/g; echo rc=$?',
    'rc=1\n',
    "mv: cannot move 'f' to 'm/nope/g': No such file or directory\n",
    0,
  ],
  ['printf a > f; ln -s f l; mv l m; readlink m/l', 'f\n', '', 0],
  ['mkdir -p d; ln -s nope d/l; mv d m; readlink m/d/l', 'nope\n', '', 0],
  ['printf a > f; chmod 640 f; mv f m; ls -l m/f | cut -c1-10', '-rw-r-----\n', '', 0],
  ['printf a > f; printf b > m/g; mv -u f m/g; cat m/g', 'b', '', 0],
  ['printf a > f; printf b > m/g; mv --backup=numbered f m/g; ls m', 'g\ng.~1~\n', '', 0],
  [
    'printf a > f; printf b > m/g; mv -i f m/g < /dev/null; echo rc=$?; cat m/g',
    'rc=1\nb',
    "mv: overwrite 'm/g'? ",
    0,
  ],
  [
    'printf a > f; mv -T f m; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite directory 'm' with non-directory 'f'\n",
    0,
  ],
  ['printf a > f; mv -t m f; ls m', 'f\n', '', 0],
  [
    'printf a > f; mv -v f m; echo rc=$?; ls; ls m',
    "copied 'f' -> 'm/f'\nremoved 'f'\nrc=0\nm\nf\n",
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mv -v d m; echo rc=$?; ls -R m',
    "created directory 'm/d'\ncopied 'd/f' -> 'm/d/f'\nremoved 'd/f'\nremoved directory 'd'\nrc=0\nm:\nd\n\nm/d:\nf\n",
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf a > d/e/f; mv -v d m/x; echo rc=$?',
    "created directory 'm/x'\ncreated directory 'm/x/e'\ncopied 'd/e/f' -> 'm/x/e/f'\nremoved 'd/e/f'\nremoved directory 'd/e'\nremoved directory 'd'\nrc=0\n",
    '',
    0,
  ],
  [
    'printf a > f; printf b > m/f; mv -v f m; echo rc=$?; cat m/f',
    "copied 'f' -> 'm/f'\nremoved 'f'\nrc=0\na",
    '',
    0,
  ],
  [
    'printf a > f; printf b > m/f; mv -bv f m; echo rc=$?; ls m',
    "copied 'f' -> 'm/f' (backup: 'm/f~')\nremoved 'f'\nrc=0\nf\nf~\n",
    '',
    0,
  ],
  [
    'printf a > m/f; mv -v m/f g; echo rc=$?; cat g',
    "copied 'm/f' -> 'g'\nremoved 'm/f'\nrc=0\na",
    '',
    0,
  ],
  ['mkdir d; printf a > d/f; mkdir -p m/d; mv d m; echo rc=$?; ls m/d', 'rc=0\nf\n', '', 0],
  [
    'mkdir d; printf a > d/f; mkdir -p m/d; printf b > m/d/g; mv d m; echo rc=$?; ls m/d',
    'rc=1\ng\n',
    "mv: inter-device move failed: 'd' to 'm/d'; unable to remove target: Directory not empty\n",
    0,
  ],
  ['printf a > f; printf b > m/f; mv -n f m; echo rc=$?; cat m/f; ls', 'rc=0\nbf\nm\n', '', 0],
  ['printf a > f; printf b > m/f; mv -u f m; echo rc=$?; cat m/f', 'rc=0\nb', '', 0],
  ['printf new > f; touch -d 2000-01-01 m/f; mv -u f m; echo rc=$?; cat m/f', 'rc=0\nnew', '', 0],
  [
    'printf a > f; printf b > m/f; mv -i f m < /dev/null; echo rc=$?; cat m/f',
    'rc=1\nb',
    "mv: overwrite 'm/f'? ",
    0,
  ],
  [
    'printf a > f; printf b > m/f; echo y | mv -i f m; echo rc=$?; cat m/f',
    'rc=0\na',
    "mv: overwrite 'm/f'? ",
    0,
  ],
  ['printf a > f; printf b > m/f; mv --backup=numbered f m; ls m', 'f\nf.~1~\n', '', 0],
  ['printf a > f; mv -T f m/g; echo rc=$?; cat m/g', 'rc=0\na', '', 0],
  [
    'mkdir d; mv -T d m; echo rc=$?',
    'rc=1\n',
    "mv: cannot move 'd' to 'm': Device or resource busy\n",
    0,
  ],
  [
    'printf a > f; ln -s f l; mv -v l m; readlink m/l',
    "copied 'l' -> 'm/l'\nremoved 'l'\nf\n",
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf a > d/e/f; chmod 750 d/e; mv d m; stat -c '%a %n' m/d/e",
    '750 m/d/e\n',
    '',
    0,
  ],
  [
    "printf a > f; chmod 640 f; touch -d '2000-01-02 03:04:05' f; mv f m; stat -c '%a %Y' m/f",
    '640 946782245\n',
    '',
    0,
  ],
  ['printf a > f; printf b > m/f; mv -f f m; cat m/f; ls', 'am\n', '', 0],
  ['printf a > m/f; printf b > g; mv -b g m/f; ls m', 'f\nf~\n', '', 0],
  ['mkdir -p m/d; printf a > m/d/f; mv m/d e; ls -R e; ls m', 'e:\nf\n', '', 0],
  ['printf a > m/f; mv m/f m/g; ls m', 'g\n', '', 0],
  ['mkdir d; printf a > d/f; printf b > m/d; mv -b d m; echo rc=$?; ls m', 'rc=0\nd\nd~\n', '', 0],
  [
    'mkdir d; printf a > d/f; printf b > m/d; mv d m; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite non-directory 'm/d' with directory 'd'\n",
    0,
  ],
  [
    'printf a > f; mkdir -p m/f; mv f m; echo rc=$?',
    'rc=1\n',
    "mv: cannot overwrite directory 'm/f' with non-directory 'f'\n",
    0,
  ],
  [
    'mkdir -p d/x; mkdir -p m/d; printf a > m/d/x; mv d m; echo rc=$?',
    'rc=1\n',
    "mv: inter-device move failed: 'd' to 'm/d'; unable to remove target: Directory not empty\n",
    0,
  ],
])('answers %s across mounts as GNU coreutils does', async (line, stdout, stderr, status) => {
  const ws = new Workspace(
    { '/data': new RAMVFS(), '/data/m': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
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

// Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_mv.py.
it.each([
  [
    [
      ['rename_to', '/d/f', 'EACCES'],
      ['write', '/d/f', 'EACCES'],
      ['copy_to', '/d/f', 'EACCES'],
      ['create', '/d/f', 'EACCES'],
    ],
    'mkdir d; printf a > f; mv f d/; echo rc=$?; cat f',
    'rc=1\na',
    "mv: cannot move 'f' to 'd/f': Permission denied\n",
    0,
  ],
  [
    [
      ['rename', '/d/f', 'EACCES'],
      ['unlink', '/d/f', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; mv d/f g; echo rc=$?; cat d/f',
    'rc=1\na',
    "mv: cannot move 'd/f' to 'g': Permission denied\n",
    0,
  ],
  [
    [
      ['rename', '/d/f', 'EACCES'],
      ['unlink', '/d/f', 'EACCES'],
    ],
    'mkdir d e; printf a > d/f; mv d/f e/; echo rc=$?; ls e',
    'rc=1\n',
    "mv: cannot move 'd/f' to 'e/f': Permission denied\n",
    0,
  ],
  [
    [
      ['rename_to', '/e/d', 'EACCES'],
      ['mkdir', '/e/d', 'EACCES'],
    ],
    'mkdir d e; printf a > d/f; mv d e/; echo rc=$?; ls',
    'rc=1\nd\ne\n',
    "mv: cannot move 'd' to 'e/d': Permission denied\n",
    0,
  ],
  [
    [
      ['rename', '/d', 'EACCES'],
      ['rmdir', '/d', 'EACCES'],
      ['rm_r', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; mv d e; echo rc=$?; ls',
    'rc=1\nd\n',
    "mv: cannot move 'd' to 'e': Permission denied\n",
    0,
  ],
  [
    [
      ['rename_to', '/d/f', 'EACCES'],
      ['write', '/d/f', 'EACCES'],
      ['copy_to', '/d/f', 'EACCES'],
      ['create', '/d/f', 'EACCES'],
    ],
    'mkdir d; printf a > f; mv -v f d/; echo rc=$?',
    'rc=1\n',
    "mv: cannot move 'f' to 'd/f': Permission denied\n",
    0,
  ],
  [
    [
      ['rename_to', '/d/f', 'EACCES'],
      ['write', '/d/f', 'EACCES'],
      ['copy_to', '/d/f', 'EACCES'],
      ['create', '/d/f', 'EACCES'],
      ['rename_to', '/d/g', 'EACCES'],
      ['write', '/d/g', 'EACCES'],
      ['copy_to', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
    ],
    'mkdir d; printf a > f; printf b > g; mv f g d/; echo rc=$?; ls',
    'rc=1\nd\nf\ng\n',
    "mv: cannot move 'f' to 'd/f': Permission denied\nmv: cannot move 'g' to 'd/g': Permission denied\n",
    0,
  ],
  [
    [
      ['rename_to', '/d/f', 'EACCES'],
      ['write', '/d/f', 'EACCES'],
      ['copy_to', '/d/f', 'EACCES'],
      ['create', '/d/f', 'EACCES'],
      ['unlink', '/d/f', 'EACCES'],
    ],
    'mkdir d; printf a > f; printf b >> d/f; mv -f f d/; echo rc=$?; cat d/f',
    'rc=1\nb',
    "mv: cannot move 'f' to 'd/f': Permission denied\n",
    0,
  ],
  [
    [
      ['rename', '/f', 'EACCES'],
      ['unlink', '/f', 'EACCES'],
    ],
    'printf a > f; mv f g; echo rc=$?; ls',
    'rc=1\nf\n',
    "mv: cannot move 'f' to 'g': Permission denied\n",
    0,
  ],
  [
    [
      ['rename', '/f', 'EACCES'],
      ['unlink', '/f', 'EACCES'],
    ],
    'mkdir d; printf a > f; mv f d/; echo rc=$?; ls',
    'rc=1\nd\nf\n',
    "mv: cannot move 'f' to 'd/f': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['rename', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > d/f; test -e .arm; mv d/f g; echo rc=$?',
    'rc=1\n',
    "mv: cannot stat 'd/f': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/g', 'EACCES'],
      ['rename_to', '/d/g', 'EACCES'],
      ['write', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
      ['copy_to', '/d/g', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > f; test -e .arm; mv f d/g; echo rc=$?; ls f',
    'rc=1\nf\n',
    "mv: cannot stat 'd/g': Permission denied\n",
    0,
  ],
  [
    [
      ['rename', '/d/g', 'EACCES'],
      ['rename_to', '/d/g~', 'EACCES'],
      ['create', '/d/g~', 'EACCES'],
      ['write', '/d/g~', 'EACCES'],
      ['copy_to', '/d/g~', 'EACCES'],
      ['unlink', '/d/g', 'EACCES'],
      ['rename_to', '/d/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > f; printf b >> d/g; test -e .arm; mv -b f d/g; echo rc=$?; ls',
    'rc=1\nd\nf\n',
    "mv: cannot backup 'd/g': Permission denied\n",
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
