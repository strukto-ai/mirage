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

import { ensureStream } from '../../../io/stream.ts'
import { materialize, type ByteSource, IOResult } from '../../../io/types.ts'

import { mountKey } from '../../../utils/key_prefix.ts'
import { describe, expect, it } from 'vitest'
import {
  ContentType,
  LINK_TARGET_KEY,
  FileStat,
  FileType,
  PathSpec,
  type PrimitiveCopy,
  type ReaddirFn,
  type StatFn,
} from '../../../types.ts'
import type { FindArgs } from '../../../core/generic/types.ts'
import { eacces, enoent, enotsup, fsError, walkDeclined } from '../../../errors/fs.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import {
  cpFlags,
  cpGeneric,
  destKind,
  overwriteGate,
  parseFlags,
  sourceKind,
  targetDirError,
  transferFile,
  updateMode,
  type CpFlags,
  type TransferLinks,
} from './cp.ts'
import { entryKind } from '../utils/paths.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { type FlagValue } from '../../spec/types.ts'
import { specOf } from '../../spec/builtins.ts'
import { SPECS, parseCommand } from '../../spec/index.ts'
import { parseToKwargs } from '../../spec/parser.ts'
import { MountMode } from '../../../types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import type { RAMAccessor } from '../../../accessor/ram.ts'
import { BaseVFS } from '../../../vfs/base.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { stderrStr, stdoutStr } from '../../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { FaultRAM } from '../../../test-utils.ts'

const DEC = new TextDecoder()
const ENC = new TextEncoder()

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

function makeBackend(
  files: Map<string, Uint8Array>,
  dirs: Set<string>,
  mtimes?: Map<string, string>,
) {
  const stat = (p: PathSpec): Promise<FileStat> => {
    const k = key(p)
    if (dirs.has(k)) {
      return Promise.resolve(
        new FileStat({ name: k.split('/').pop() ?? '', type: FileType.DIRECTORY }),
      )
    }
    const data = files.get(k)
    if (data === undefined) return Promise.reject(enoent(k))
    return Promise.resolve(
      new FileStat({
        name: k.split('/').pop() ?? '',
        type: FileType.FILE,
        content: ContentType.TEXT,
        modified: mtimes?.get(k) ?? null,
      }),
    )
  }
  const copy = (src: PathSpec, dst: PathSpec): Promise<void> => {
    const data = files.get(key(src))
    if (data === undefined) return Promise.reject(enoent(key(src)))
    files.set(key(dst), data)
    return Promise.resolve()
  }
  const find = (p: PathSpec): Promise<string[]> => {
    const base = key(p) + '/'
    return Promise.resolve([...files.keys()].filter((k) => k.startsWith(base)).sort())
  }
  return { stat, copy, find }
}

interface RunOpts {
  recursive?: boolean
  no_clobber?: boolean
  verbose?: boolean
  flags?: CpFlags
  mtimes?: Map<string, string>
  readdir?: ReaddirFn
}

async function run(
  files: Map<string, Uint8Array>,
  dirs: Set<string>,
  paths: string[],
  opts: RunOpts = {},
): Promise<[ByteSource | null, IOResult]> {
  const { stat, copy, find } = makeBackend(files, dirs, opts.mtimes)
  const flags =
    opts.flags ??
    cpFlags({
      recursive: opts.recursive === true,
      noClobber: opts.no_clobber === true,
      verbose: opts.verbose === true,
    })
  return cpGeneric(paths.map(spec), stat, { copy, find }, flags, undefined, opts.readdir)
}

async function symbolicCopyWithStatFailure(
  failure: Error,
  links: Map<string, string>,
): Promise<IOResult> {
  const files = new Map(['/src/a-good', '/src/z-bad'].map((p) => [p, new Uint8Array()]))
  const dirs = new Set(['/src'])
  const { stat, strategy } = makePrimitive(files, dirs, {
    statFails: new Map([['/src/z-bad', failure]]),
  })
  const dispatch: DispatchFn = (op, path, _args, kwargs = {}) => {
    if (op === 'mkdir') dirs.add(path.virtual)
    else if (op === 'symlink') links.set(path.virtual, String(kwargs.target))
    else throw new Error(`unexpected op: ${op}`)
    return Promise.resolve([null, new IOResult()])
  }
  const [, io] = await cpGeneric(
    [spec('/src'), spec('/out')],
    stat,
    strategy,
    cpFlags({ recursive: true, link: 'symbolic' }),
    undefined,
    strategy.readdir,
    undefined,
    undefined,
    undefined,
    dispatch,
  )
  return io
}

it.each([
  [eacces('/src/z-bad'), 'Permission denied'],
  [new RangeError('malformed metadata'), 'malformed metadata'],
])('cp -Rs links later siblings after a child stat fails with %s', async (failure, message) => {
  const links = new Map<string, string>()
  const io = await symbolicCopyWithStatFailure(failure, links)
  expect(io.exitCode).toBe(1)
  expect(await io.stderrStr()).toBe(`cp: cannot stat '/src/z-bad': ${message}\n`)
  expect(links).toEqual(new Map([['/out/a-good', '/src/a-good']]))
})

it('cp -Rs stops linking on abort', async () => {
  const links = new Map<string, string>()
  const abort = new DOMException('execute aborted', 'AbortError')
  await expect(symbolicCopyWithStatFailure(abort, links)).rejects.toBe(abort)
  expect(links.size).toBe(0)
})

describe('cpGeneric guards', () => {
  it('deep under a plain file still reports Not a directory', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/plain', new Uint8Array([2])],
    ])
    const [, io] = await run(files, new Set(['/']), ['/a.txt', '/plain/s/x.txt'])
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe("cp: cannot stat '/plain/s/x.txt': Not a directory\n")
  })

  it('a SOURCE deep under a plain file reports Not a directory', async () => {
    const files = new Map([['/plain', new Uint8Array([2])]])
    const [, io] = await run(files, new Set(['/', '/d']), ['/plain/a/b', '/d'])
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe("cp: cannot stat '/plain/a/b': Not a directory\n")
  })

  it('multiple sources with a slashed plain-file target report Not a directory', async () => {
    // GNU 9.7: `cp a b reg/` is `target 'reg/': Not a directory`, the
    // destination probe's verdict, where only a genuinely absent target is
    // `No such file or directory`.
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/b.txt', new Uint8Array([2])],
      ['/reg', new Uint8Array([3])],
    ])
    const { stat, copy, find } = makeBackend(files, new Set())
    await expect(
      cpGeneric(
        [spec('/a.txt'), spec('/b.txt'), slashed('/reg')],
        stat,
        { copy, find },
        cpFlags({}),
      ),
    ).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(
      cpGeneric(
        [spec('/a.txt'), spec('/b.txt'), slashed('/missing')],
        stat,
        { copy, find },
        cpFlags({}),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect([...files.keys()].sort()).toEqual(['/a.txt', '/b.txt', '/reg'])
  })

  it('refuses the same file via a directory target', async () => {
    const files = new Map([['/d/a.txt', new Uint8Array([1])]])
    const [, io] = await run(files, new Set(['/d']), ['/d/a.txt', '/d'])
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toContain('are the same file')
  })

  it('refuses recursive copy into a nested subtree', async () => {
    const files = new Map([['/d/a.txt', new Uint8Array([1])]])
    const [, io] = await run(files, new Set(['/d', '/d/sub']), ['/d', '/d/sub'], {
      recursive: true,
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toContain('into itself')
    expect([...files.keys()]).toEqual(['/d/a.txt', '/d/sub/d/a.txt'])
  })

  it('refuses multiple sources when the target is not a directory', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/b.txt', new Uint8Array([2])],
      ['/dst.txt', new Uint8Array([3])],
    ])
    await expect(run(files, new Set(), ['/a.txt', '/b.txt', '/dst.txt'])).rejects.toMatchObject({
      code: 'ENOTDIR',
    })
    expect(files.get('/dst.txt')).toEqual(new Uint8Array([3]))
  })

  it('no-clobber with duplicate basenames keeps the first', async () => {
    const files = new Map([
      ['/x/a.txt', new Uint8Array([1])],
      ['/y/a.txt', new Uint8Array([2])],
    ])
    await run(files, new Set(['/d']), ['/x/a.txt', '/y/a.txt', '/d'], { no_clobber: true })
    expect(files.get('/d/a.txt')).toEqual(new Uint8Array([1]))
  })

  it('duplicate basenames keep the first copy', async () => {
    const files = new Map([
      ['/x/a.txt', new Uint8Array([1])],
      ['/y/a.txt', new Uint8Array([2])],
    ])
    const [, io] = await run(files, new Set(['/d']), ['/x/a.txt', '/y/a.txt', '/d'])
    expect(files.get('/d/a.txt')).toEqual(new Uint8Array([1]))
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "cp: will not overwrite just-created '/d/a.txt' with '/y/a.txt'\n",
    )
  })
})

interface PrimitiveFails {
  readFails?: Map<string, Error>
  writeFails?: Map<string, Error>
  statFails?: Map<string, Error>
}

function makePrimitive(files: Map<string, Uint8Array>, dirs: Set<string>, fails: PrimitiveFails) {
  const backend = makeBackend(files, dirs)
  const statErr = fails.statFails ?? new Map<string, Error>()
  const stat: StatFn = (p) => {
    const err = statErr.get(key(p))
    return err === undefined ? backend.stat(p) : Promise.reject(err)
  }
  const readErr = fails.readFails ?? new Map<string, Error>()
  const writeErr = fails.writeFails ?? new Map<string, Error>()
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
  const strategy: PrimitiveCopy = { read, write, mkdir, readdir }
  return { stat, strategy }
}

async function runPrimitive(
  files: Map<string, Uint8Array>,
  dirs: Set<string>,
  paths: string[],
  fails: PrimitiveFails = {},
  flags: CpFlags = cpFlags(),
): Promise<[ByteSource | null, IOResult]> {
  const { stat, strategy } = makePrimitive(files, dirs, fails)
  return cpGeneric(paths.map(spec), stat, strategy, flags)
}

describe('transferFile', () => {
  it('moves the bytes when the store has no copy of its own', async () => {
    // Mirrors test_a_store_with_no_copy_moves_the_bytes.
    const files = new Map([['/src/a.txt', new Uint8Array([65, 65, 65])]])
    const { strategy } = makePrimitive(files, new Set(['/src', '/d']), {})
    const errors: string[] = []
    const copied = await transferFile(
      {
        ...strategy,
        copy: (_src, dst) => Promise.reject(enotsup('tidb_filesystem', 'copy', dst)),
      },
      spec('/src/a.txt'),
      spec('/d/a.txt'),
      'cp',
      errors,
    )
    expect(copied).toBe(true)
    expect(errors).toEqual([])
    expect(files.get('/d/a.txt')).toEqual(new Uint8Array([65, 65, 65]))
  })

  it('writes a forced copy of standard input as it arrives', async () => {
    // Mirrors test_a_forced_copy_of_standard_input_writes_as_it_arrives. The
    // source sends its second piece only once the destination took the first:
    // a copy that read standard input to its end before its first write would
    // wait on it for good.
    const files = new Map<string, Uint8Array>()
    const { strategy } = makePrimitive(files, new Set(['/d']), {})
    let took: () => void = () => undefined
    const taken = new Promise<void>((resolve) => {
      took = resolve
    })
    async function* read(): AsyncGenerator<Uint8Array> {
      yield ENC.encode('one')
      await taken
      yield ENC.encode('two')
    }
    const write = async (p: PathSpec, data: ByteSource): Promise<void> => {
      let got = ''
      for await (const chunk of ensureStream(data)) {
        got += DEC.decode(chunk)
        took()
      }
      files.set(p.virtual, ENC.encode(got))
    }
    const errors: string[] = []
    const copied = await transferFile(
      { ...strategy, read, write },
      spec('/dev/stdin'),
      spec('/d/out'),
      'cp',
      errors,
      (path) => Promise.reject(new Error(`nothing refused ${path.virtual}`)),
    )
    expect(copied).toBe(true)
    expect(errors).toEqual([])
    expect(DEC.decode(files.get('/d/out'))).toBe('onetwo')
  })

  it('gives the second try of a forced copy what the first took', async () => {
    // Mirrors test_a_forced_copy_gives_its_second_try_what_the_first_took.
    const files = new Map<string, Uint8Array>()
    const { strategy } = makePrimitive(files, new Set(['/d']), {})
    const opened: string[] = []
    const tries: string[] = []
    const removed: string[] = []
    async function* read(p: PathSpec): AsyncGenerator<Uint8Array> {
      opened.push(p.virtual)
      yield await Promise.resolve(ENC.encode('one'))
      yield ENC.encode('two')
    }
    const write = async (p: PathSpec, data: ByteSource): Promise<void> => {
      let got = ''
      for await (const chunk of ensureStream(data)) {
        got += DEC.decode(chunk)
        if (tries.length === 0) {
          tries.push(got)
          throw eacces(p)
        }
      }
      tries.push(got)
      files.set(p.virtual, ENC.encode(got))
    }
    const errors: string[] = []
    const copied = await transferFile(
      { ...strategy, read, write },
      spec('/dev/stdin'),
      spec('/d/out'),
      'cp',
      errors,
      (path) => {
        removed.push(path.virtual)
        return Promise.resolve()
      },
    )
    expect(copied).toBe(true)
    expect(errors).toEqual([])
    expect(opened, 'standard input is read once').toEqual(['/dev/stdin'])
    expect(tries).toEqual(['one', 'onetwo'])
    expect(removed).toEqual(['/d/out'])
    expect(DEC.decode(files.get('/d/out'))).toBe('onetwo')
  })
})

describe('cpGeneric primitive transfer errors', () => {
  it('a refused destination probe skips only its own tree', async () => {
    // A merge stats each destination it may find taken; one the backend
    // refuses is that directory's error, and the next source still copies.
    // Mirrors test_primitive_refused_destination_probe_skips_only_its_tree.
    const files = new Map([
      ['/src/t/sub/x', new Uint8Array([1])],
      ['/src/u/y', new Uint8Array([2])],
    ])
    const [, io] = await runPrimitive(
      files,
      new Set(['/src', '/src/t', '/src/t/sub', '/src/u', '/d', '/d/t']),
      ['/src/t', '/src/u', '/d'],
      { statFails: new Map([['/d/t/sub', eacces('/d/t/sub')]]) },
      cpFlags({ recursive: true }),
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe("cp: cannot create directory '/d/t/sub': Permission denied\n")
    expect(files.has('/d/t/sub/x')).toBe(false)
    expect(files.get('/d/u/y')).toEqual(new Uint8Array([2]))
  })

  // POSIX cp step 3(c) continues after a destination open fails. Apply the
  // same per-file rule when -n cannot read the destination's metadata.
  it.each([
    { failure: eacces('/dst/a'), message: 'Permission denied' },
    { failure: new Error('malformed metadata'), message: 'malformed metadata' },
  ])(
    'recursive no-clobber copy reports an unreadable destination and copies a later sibling ($message)',
    async ({ failure, message }) => {
      const files = new Map([
        ['/src/a', new Uint8Array([1])],
        ['/src/b', new Uint8Array([2])],
        ['/dst/a', new Uint8Array([3])],
      ])
      const [, io] = await runPrimitive(
        files,
        new Set(['/src', '/dst']),
        ['/src', '/dst'],
        { statFails: new Map([['/dst/a', failure]]) },
        cpFlags({ recursive: true, noClobber: true, noTargetDir: true }),
      )
      expect(io.exitCode).toBe(1)
      expect(files.get('/dst/a')).toEqual(new Uint8Array([3]))
      expect(files.get('/dst/b')).toEqual(new Uint8Array([2]))
      expect(await io.stderrStr()).toBe(`cp: cannot stat '/dst/a': ${message}\n`)
    },
  )

  it('read failure reports cannot open and continues remaining sources', async () => {
    const files = new Map([
      ['/src/a.txt', new Uint8Array([1])],
      ['/src/b.txt', new Uint8Array([2])],
      ['/d/keep', new Uint8Array([9])],
    ])
    const [, io] = await runPrimitive(
      files,
      new Set(['/src', '/d']),
      ['/src/a.txt', '/src/b.txt', '/d'],
      { readFails: new Map([['/src/a.txt', eacces('/src/a.txt')]]) },
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "cp: cannot open '/src/a.txt' for reading: Permission denied\n",
    )
    expect(files.has('/d/a.txt')).toBe(false)
    expect(files.get('/d/b.txt')).toEqual(new Uint8Array([2]))
  })

  it('write failure reports cannot create regular file', async () => {
    const files = new Map([
      ['/src/a.txt', new Uint8Array([1])],
      ['/d/keep', new Uint8Array([9])],
    ])
    const [, io] = await runPrimitive(files, new Set(['/src', '/d']), ['/src/a.txt', '/d'], {
      writeFails: new Map([['/d/a.txt', enotsup('notion', 'write', '/d/a.txt')]]),
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "cp: cannot create regular file '/d/a.txt': Operation not supported\n",
    )
    expect(files.get('/src/a.txt')).toEqual(new Uint8Array([1]))
  })

  it('recursive read failure still copies the rest of the tree', async () => {
    const files = new Map([
      ['/src/t/a.txt', new Uint8Array([1])],
      ['/src/t/nr.txt', new Uint8Array([2])],
    ])
    const dirs = new Set(['/src', '/src/t', '/d'])
    const [, io] = await runPrimitive(
      files,
      dirs,
      ['/src/t', '/d/t'],
      { readFails: new Map([['/src/t/nr.txt', eacces('/src/t/nr.txt')]]) },
      cpFlags({ recursive: true }),
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "cp: cannot open '/src/t/nr.txt' for reading: Permission denied\n",
    )
    expect(files.get('/d/t/a.txt')).toEqual(new Uint8Array([1]))
    expect(files.has('/d/t/nr.txt')).toBe(false)
  })
})

const OLD = '2020-01-01T00:00:00+00:00'

function rootReaddir(files: Map<string, Uint8Array>, dirs: Set<string>): ReaddirFn {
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

describe('cpGeneric --update', () => {
  // Freshness cannot be proven without mtimes: the copy proceeds.
  it.each([
    ['older', OLD, 2],
    ['older', undefined, 1],
    ['none', undefined, 2],
  ] as const)('%s with mtime %s keeps byte %d', async (update, stamp, kept) => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/b.txt', new Uint8Array([2])],
    ])
    const stamps: [string, string][] =
      stamp === undefined
        ? []
        : [
            ['/a.txt', stamp],
            ['/b.txt', stamp],
          ]
    const [, io] = await run(files, new Set(), ['/a.txt', '/b.txt'], {
      mtimes: new Map(stamps),
      flags: cpFlags({ update }),
    })
    expect([io.exitCode, io.stderr]).toEqual([0, null])
    expect(files.get('/b.txt')).toEqual(new Uint8Array([kept]))
  })
})

describe('cpGeneric --backup', () => {
  it.each([
    [{}, {}],
    [
      { '/b.txt': 2, '/b.txt.~3~': 3 },
      { '/b.txt.~3~': 3, '/b.txt.~4~': 2 },
    ],
  ] as [Record<string, number>, Record<string, number>][])(
    'existing follows the numbered versions of %j',
    async (before, backups) => {
      const files = new Map(
        Object.entries({ '/a.txt': 1, ...before }).map(([path, byte]) => [
          path,
          new Uint8Array([byte]),
        ]),
      )
      await run(files, new Set(), ['/a.txt', '/b.txt'], {
        readdir: rootReaddir(files, new Set()),
        flags: cpFlags({ backup: 'existing' }),
      })
      expect(Object.fromEntries([...files].map(([path, data]) => [path, data[0]]))).toEqual({
        '/a.txt': 1,
        '/b.txt': 1,
        ...backups,
      })
    },
  )

  it('a recursive merge backs up per file entry', async () => {
    const files = new Map([
      ['/src/f.txt', new Uint8Array([1])],
      ['/d/src/f.txt', new Uint8Array([2])],
    ])
    const dirs = new Set(['/src', '/d', '/d/src'])
    await runPrimitive(
      files,
      dirs,
      ['/src', '/d'],
      {},
      cpFlags({ recursive: true, verbose: true, backup: 'simple' }),
    )
    expect(files.get('/d/src/f.txt~')).toEqual(new Uint8Array([2]))
    expect(files.get('/d/src/f.txt')).toEqual(new Uint8Array([1]))
  })
})

describe('cpGeneric -t/-T', () => {
  it('accepts the target directory as a PathSpec', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/d/keep', new Uint8Array([9])],
    ])
    const [, io] = await run(files, new Set(['/d']), ['/a.txt'], {
      flags: cpFlags({ targetDir: spec('/d') }),
    })
    expect(io.exitCode).toBe(0)
    expect(files.get('/d/a.txt')).toEqual(new Uint8Array([1]))
  })

  it('a non-directory target directory fails the whole command', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/f.txt', new Uint8Array([2])],
    ])
    const [, io] = await run(files, new Set(), ['/a.txt'], {
      flags: cpFlags({ targetDir: PathSpec.fromStrPath('/f.txt') }),
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe("cp: target directory '/f.txt': Not a directory\n")
  })

  it('refuses to overwrite a non-directory with a directory', async () => {
    const files = new Map([
      ['/f.txt', new Uint8Array([1])],
      ['/d/x.txt', new Uint8Array([2])],
    ])
    const [, io] = await run(files, new Set(['/d']), ['/d', '/f.txt'], { recursive: true })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "cp: cannot overwrite non-directory '/f.txt' with directory '/d'\n",
    )
  })

  it('missing operands raise usage errors', async () => {
    await expect(run(new Map(), new Set(), [])).rejects.toThrow('cp: missing file operand')
    await expect(
      run(new Map([['/a.txt', new Uint8Array([1])]]), new Set(), ['/a.txt']),
    ).rejects.toThrow("missing destination file operand after '/a.txt'")
  })
})

// Flag bags reach parseFlags through a spec-bound view, the way the
// builder and the crossmount relay build it.
function view(bag: Record<string, FlagValue>): FlagView {
  return new FlagView(bag, specOf('cp'))
}

describe('parseFlags', () => {
  it('rejects conflicting and invalid combinations', () => {
    expect(() => parseFlags(view({ backup: true, update: 'none-fail' }))).toThrow(
      'mutually exclusive',
    )
  })

  // `n` is a prefix of `none` and of `none-fail`, which are two values, so
  // 9.7 refuses it rather than reading it as `none`.
  it.each(['n', 'no', 'non'])('refuses the --update prefix %s as ambiguous', (value) => {
    expect(() => parseFlags(view({ update: value }))).toThrow(
      `ambiguous argument '${value}' for '--update'`,
    )
  })

  it('resolves the GNU update and backup grammars', () => {
    expect(parseFlags(view({})).update).toBeNull()
    expect(parseFlags(view({ backup: 't' })).backup).toBe('numbered')
    expect(parseFlags(view({ backup: 'nil' })).backup).toBe('existing')
  })
})

// Backend whose find honors `type` and whose mkdir records directories.
function typedBackend(files: Map<string, Uint8Array>, dirs: Set<string>) {
  const { stat, copy } = makeBackend(files, dirs)
  const find = (p: PathSpec, options: FindArgs): Promise<string[]> => {
    const base = key(p) + '/'
    const source = options.type === 'd' ? [...dirs] : [...files.keys()]
    return Promise.resolve(source.filter((k) => k.startsWith(base)).sort())
  }
  const mkdir = (p: PathSpec): Promise<void> => {
    dirs.add(key(p))
    return Promise.resolve()
  }
  return { stat, copy, find, mkdir }
}

describe('per-entry policy still materializes directories', () => {
  // GNU (coreutils 9.7): `cp: cannot access 'src/locked': Permission
  // denied`, dst/locked is made, every other entry copies, exit 1.
  it('names a folder the walk may not open and copies the rest', async () => {
    const enc = new TextEncoder()
    const files = new Map<string, Uint8Array>([
      ['/t/locked/x.txt', enc.encode('x')],
      ['/t/open/y.txt', enc.encode('y')],
      ['/t/z.txt', enc.encode('z')],
    ])
    const dirs = new Set(['/t', '/t/locked', '/t/open'])
    const { stat, copy, mkdir } = typedBackend(files, dirs)
    const find = (
      p: PathSpec,
      options: { type: 'f' | 'd'; unreadable?: string[] },
    ): Promise<string[]> => {
      options.unreadable?.push('/t/locked')
      const base = key(p) + '/'
      const source = options.type === 'd' ? [...dirs] : [...files.keys()]
      return Promise.resolve(
        source.filter((k) => k.startsWith(base) && !k.startsWith('/t/locked/')).sort(),
      )
    }
    const [, io] = await cpGeneric(
      ['/t', '/c'].map(spec),
      stat,
      { copy, find, mkdir },
      cpFlags({ recursive: true }),
    )
    expect(io.exitCode).toBe(1)
    expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(
      "cp: cannot access '/t/locked': Permission denied\n",
    )
    expect(dirs.has('/c/locked')).toBe(true)
    expect(dirs.has('/c/open')).toBe(true)
    expect(files.has('/c/open/y.txt')).toBe(true)
    expect(files.has('/c/z.txt')).toBe(true)
    expect(files.has('/c/locked/x.txt')).toBe(false)
  })

  it('creates the destination for an entirely empty tree', async () => {
    const files = new Map<string, Uint8Array>()
    const dirs = new Set(['/t', '/t/a', '/t/a/b'])
    const { stat, copy, find, mkdir } = typedBackend(files, dirs)
    const [, io] = await cpGeneric(
      ['/t', '/c'].map(spec),
      stat,
      { copy, find, mkdir },
      cpFlags({ recursive: true, backup: 'simple' }),
    )
    expect(io.exitCode).toBe(0)
    expect(dirs.has('/c')).toBe(true)
    expect(dirs.has('/c/a/b')).toBe(true)
  })

  it('keeps the native dirCopy for the no-op policy modes', async () => {
    // --update=all and --backup=none decide nothing per entry.
    for (const flags of [
      cpFlags({ recursive: true, update: 'all' }),
      cpFlags({ recursive: true, backup: 'none' }),
    ]) {
      const files = new Map([['/t/f.txt', new Uint8Array([70])]])
      const dirs = new Set(['/t', '/t/empt'])
      const { stat, copy, find, mkdir } = typedBackend(files, dirs)
      let used = false
      const dirCopy = (_src: PathSpec, dst: PathSpec): Promise<void> => {
        used = true
        dirs.add(key(dst))
        return Promise.resolve()
      }
      const [, io] = await cpGeneric(
        ['/t', '/c'].map(spec),
        stat,
        { copy, find, dirCopy, mkdir },
        flags,
      )
      expect(io.exitCode).toBe(0)
      expect(used).toBe(true)
    }
  })

  it.each([
    [0o022, true],
    [0o077, false],
  ])('copies a tree entry by entry under a set umask (%o)', async (umask, whole) => {
    // A store's one-call tree copy makes each copy under its own umask, so a
    // session umask other than the default sends the copy entry by entry,
    // where each new copy takes its mode under the session's.
    const files = new Map([['/t/f.txt', new Uint8Array([70])]])
    const dirs = new Set(['/t', '/t/empt'])
    const { stat, copy, find, mkdir } = typedBackend(files, dirs)
    let used = false
    const dirCopy = (_src: PathSpec, dst: PathSpec): Promise<void> => {
      used = true
      dirs.add(key(dst))
      return Promise.resolve()
    }
    const dispatch: DispatchFn = () => Promise.resolve([null, new IOResult()])
    const [, io] = await cpGeneric(
      ['/t', '/c'].map(spec),
      stat,
      { copy, find, dirCopy, mkdir },
      cpFlags({ recursive: true }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      dispatch,
      umask,
    )
    expect(io.exitCode).toBe(0)
    expect(used).toBe(whole)
    expect(dirs.has('/c')).toBe(true)
  })

  it.each([walkDeclined, enotsup])(
    'copies entry by entry when the dirCopy is declined (%o)',
    async (refuse) => {
      // The dispatcher may turn a one-call tree copy down (a link below the
      // destination), and a backend may be unable to make it in one call (an
      // SSH server that runs no commands); the copy then goes per entry,
      // directories included.
      const files = new Map([['/t/f.txt', new Uint8Array([70])]])
      const dirs = new Set(['/t', '/t/empt'])
      const { stat, copy, find, mkdir } = typedBackend(files, dirs)
      const dirCopy = (_src: PathSpec, dst: PathSpec): Promise<void> =>
        Promise.reject(refuse('ram', 'dir_copy', dst))
      const [, io] = await cpGeneric(
        ['/t', '/c'].map(spec),
        stat,
        { copy, find, dirCopy, mkdir },
        cpFlags({ recursive: true, verbose: true }),
      )
      expect(io.exitCode).toBe(0)
      expect(files.get('/c/f.txt')).toEqual(new Uint8Array([70]))
      expect(dirs.has('/c/empt')).toBe(true)
    },
  )

  it('names a refused dirCopy and goes on', async () => {
    // A tree the backend copied in part is not copied again entry by entry:
    // its refusal is the operand's, and later sources still go.
    const files = new Map([
      ['/t/f.txt', new Uint8Array([70])],
      ['/u/g.txt', new Uint8Array([71])],
    ])
    const dirs = new Set(['/t', '/u', '/c'])
    const { stat, copy, find, mkdir } = typedBackend(files, dirs)
    const dirCopy = (_src: PathSpec, dst: PathSpec): Promise<void> => {
      if (key(dst) === '/c/t') return Promise.reject(eacces(dst))
      dirs.add(key(dst))
      return Promise.resolve()
    }
    const [, io] = await cpGeneric(
      ['/t', '/u', '/c'].map(spec),
      stat,
      { copy, find, dirCopy, mkdir },
      cpFlags({ recursive: true }),
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe("cp: cannot create directory '/c/t': Permission denied\n")
    expect(dirs.has('/c/u')).toBe(true)
    expect(files.has('/c/t/f.txt')).toBe(false)
  })

  it('names a refused entry copy and goes on', async () => {
    const files = new Map([
      ['/t/a.txt', new Uint8Array([65])],
      ['/t/b.txt', new Uint8Array([66])],
    ])
    const dirs = new Set(['/t'])
    const { stat, copy, find, mkdir } = typedBackend(files, dirs)
    const refusingCopy = (src: PathSpec, dst: PathSpec): Promise<void> =>
      key(dst) === '/c/a.txt' ? Promise.reject(eacces(dst)) : copy(src, dst)
    const [, io] = await cpGeneric(
      ['/t', '/c'].map(spec),
      stat,
      { copy: refusingCopy, find, mkdir },
      cpFlags({ recursive: true, backup: 'simple' }),
    )
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "cp: cannot create regular file '/c/a.txt': Permission denied\n",
    )
    expect(files.get('/c/b.txt')).toEqual(new Uint8Array([66]))
  })
})

describe('backup version scan failures', () => {
  it('aborts the overwrite instead of degrading to .~1~', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([78])],
      ['/b.txt', new Uint8Array([79])],
    ])
    const [, io] = await run(files, new Set(), ['/a.txt', '/b.txt'], {
      flags: cpFlags({ backup: 'numbered' }),
      readdir: () => Promise.reject(enotsup('ram', 'readdir', '/')),
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toContain("cp: cannot backup '/b.txt': Operation not supported")
    expect(files.get('/b.txt')).toEqual(new Uint8Array([79]))
  })
})

describe('cp path probes', () => {
  const policy = { cmdName: 'cp', noClobber: true, update: null, backup: null, suffix: '~' }
  const boom: StatFn = () => Promise.reject(new Error('401 Unauthorized'))
  const missing: StatFn = (p) => Promise.reject(enoent(key(p)))

  it('overwriteGate reports the backend error and refuses the overwrite', async () => {
    const errors: string[] = []
    expect(await overwriteGate(policy, boom, spec('/a.txt'), spec('/dst.txt'), errors)).toBe(false)
    expect(errors).toEqual(["cp: cannot stat '/dst.txt': 401 Unauthorized"])
  })

  it('overwriteGate allows writing to a missing destination', async () => {
    const errors: string[] = []
    expect(await overwriteGate(policy, missing, spec('/a.txt'), spec('/dst.txt'), errors)).toBe(
      true,
    )
    expect(errors).toEqual([])
  })

  it('overwriteGate propagates an abort', async () => {
    const abort = new DOMException('execute aborted', 'AbortError')
    const stat: StatFn = () => Promise.reject(abort)
    const errors: string[] = []
    await expect(overwriteGate(policy, stat, spec('/src'), spec('/dst'), errors)).rejects.toBe(
      abort,
    )
    expect(errors).toEqual([])
  })

  it('entryKind rethrows instead of reporting the path as absent', async () => {
    await expect(entryKind(boom, spec('/a.txt'))).rejects.toThrow('401 Unauthorized')
    expect(await entryKind(missing, spec('/a.txt'))).toEqual({ exists: false, isDir: false })
  })

  it('targetDirError rethrows instead of claiming No such file or directory', async () => {
    await expect(targetDirError('cp', boom, spec('/d'))).rejects.toThrow('401 Unauthorized')
    expect(await targetDirError('cp', missing, spec('/d'))).toBe(
      "cp: target directory '/d': No such file or directory",
    )
  })
})

// A probe refused in any way (a store's EACCES, EPERM, a read-only region)
// is GNU's Permission denied on the operand, at the operand or above it.
// Mirrors test_cp.py's test_a_refused_probe_reads_as_permission_denied.
describe('cp words a refused probe as Permission denied', () => {
  it.each(['EACCES', 'EPERM', 'EROFS'])('%s', async (code) => {
    const refused: StatFn = (p) => Promise.reject(fsError(key(p), code))
    const above: StatFn = (p) =>
      Promise.reject(p.virtual === '/d/x' ? enoent(key(p)) : fsError(key(p), code))
    expect(await targetDirError('cp', refused, spec('/d'))).toBe(
      "cp: target directory '/d': Permission denied",
    )
    for (const stat of [refused, above]) {
      expect(await destKind(stat, spec('/d/x'))).toEqual({
        exists: false,
        isDir: false,
        condition: 'EACCES',
      })
      expect(await sourceKind(stat, spec('/d/x'))).toEqual({ kind: null, condition: 'EACCES' })
    }
  })
})

// Both of cp's argument clauses name the refused word through gnulib's
// quote(), so a byte outside 0x20-0x7e comes back escaped rather than
// interpolated raw. Every row measured against GNU coreutils 9.4 under
// `LC_ALL=C` with a raw `bytes` argv (`cp --update=<w>`,
// `cp --backup=<w>`). Mirrors test_cp.py.
describe('cp quotes the word its argument clauses name', () => {
  const words: [string, string][] = [
    ['xé', 'x\\303\\251'],
    ['x\r', 'x\\r'],
    ['x\x01', 'x\\001'],
    ['x\x7f', 'x\\177'],
    ["x'", "x\\'"],
    ['x\\', 'x\\\\'],
  ]

  describe.each([
    ['update', '--update'],
    ['backup', 'backup type'],
  ])('in the --%s clause', (flag, clause) => {
    it.each(words)('escapes %j', (value, escaped) => {
      let message = ''
      try {
        parseFlags(view({ [flag]: value }))
      } catch (error) {
        message = error instanceof Error ? error.message : String(error)
      }
      expect(message.startsWith(`cp: invalid argument '${escaped}' for '${clause}'\n`)).toBe(true)
    })
  })
})

// Measured against GNU coreutils 9.7 on debian:stable-slim, LC_ALL=C.
describe('--update candidates', () => {
  it.each([
    ['cp', 'older', 'older'],
    ['cp', 'a', 'all'],
    ['cp', 'o', 'older'],
    ['cp', 'old', 'older'],
    ['mv', 'all', 'all'],
    ['mv', 'older', 'older'],
    ['mv', 'a', 'all'],
    ['mv', 'al', 'all'],
    ['mv', 'o', 'older'],
    ['mv', 'old', 'older'],
    ['mv', 'none-', 'none-fail'],
  ])('%s accepts %s as %s', (command, value, mode) => {
    expect(updateMode(command, new FlagView({ update: value }, specOf(command)))).toBe(mode)
  })
})

// The operand as the shell classifies `path/`: a normalized virtual path
// with the typed spelling, slash included, kept in rawPath.
function slashed(path: string): PathSpec {
  return new PathSpec({
    virtual: path,
    directory: path.slice(0, path.lastIndexOf('/')) || '/',
    resolved: false,
    vfsPath: mountKey(path, ''),
    rawPath: `${path}/`,
  })
}

describe('the link options', () => {
  function flagsOf(...argv: string[]): CpFlags {
    const spec = SPECS.cp
    if (spec === undefined) throw new Error('no cp spec')
    const words = [...argv, '/data/a', '/data/b']
    return parseFlags(new FlagView(parseToKwargs(parseCommand(spec, words, '/', 'cp')), spec))
  }

  // cp.c: -L, -P, -H, -d and -a each set the dereference policy, so the last
  // one wins; with none, a recursive copy copies links as links and any other
  // copy follows them. Mirrors test_cp.py.
  it.each([
    [['-R'], 'never'],
    [['-a'], 'never'],
    [['-d'], 'never'],
    [['-L', '-P'], 'never'],
    [['-P', '-L'], 'always'],
    [['-a', '-L'], 'always'],
  ] as const)('reads %j as %s', (argv, deref) => {
    expect(flagsOf(...argv).dereference).toBe(deref)
  })
})

describe('a link reached through a linked directory', () => {
  // The table keys a link by its resolved directory, so `dl/al` stands at
  // `dir/al`; coreutils 9.7 copies the link itself. Mirrors python's
  // test_a_link_reached_through_a_linked_directory_copies_as_a_link.
  it('cp -P copies it as a link', async () => {
    const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell(
      "cd /data && mkdir dir w && printf 'x\\n' > a.txt && ln -s ../a.txt dir/al && ln -s dir dl",
    )
    const r = await ws.shell('cd /data && cp -P dl/al w/x && ls -F w')
    expect([r.exitCode, DEC.decode(r.stdout)]).toEqual([0, 'x@\n'])
    await ws.close()
  })
})

describe('a backup onto a linked destination', () => {
  // The router followed `dst` to `f`; GNU moves the link itself aside (a dot
  // source removes it) and leaves `f` alone (coreutils 9.7). Mirrors python's
  // test_backup_moves_a_linked_destination_aside.
  it.each([
    ['s/.', 'xsub\n'],
    ['s/sub', 'xf\nb\n'],
  ])('cp -rb %s moves the link aside', async (source, after) => {
    const ws = new Workspace({ '/data/': new RAMVFS() }, { mode: MountMode.WRITE })
    await ws.shell(
      'cd /data && mkdir -p s/sub && printf b > s/sub/b && printf x > f && ln -s f dst',
    )
    const r = await ws.shell(`cd /data && cp -rb ${source} dst`)
    expect([r.exitCode, DEC.decode(r.stderr)]).toEqual([0, ''])
    const shown = source === 's/sub' ? 'readlink dst~ && ls dst' : 'ls dst'
    const rest = await ws.shell(`cd /data && cat f && test ! -L dst && ${shown}`)
    expect(DEC.decode(rest.stdout)).toBe(after)
    await ws.close()
  })
})

for (const native of [false, true]) {
  for (const failure of ['read', 'write', 'partial-write']) {
    it.each(['/safe', '/missing', '/dst~'])(
      `failed ${native ? 'native' : 'primitive'} backup ${failure} restores link to %s`,
      async (referent) => {
        const enc = new TextEncoder()
        const files = new Map<string, Uint8Array>([
          ['/src', enc.encode('new')],
          ['/dst', enc.encode('old')],
          ['/safe', enc.encode('safe')],
        ])
        const original = new Map(files)
        const links = new Map([['/dst~', referent]])
        const { stat, find } = makeBackend(files, new Set())
        const read = async function* (path: PathSpec): AsyncIterable<Uint8Array> {
          await Promise.resolve()
          if (failure === 'read' && path.virtual === '/dst') throw eacces(path.virtual)
          const data = files.get(path.virtual)
          if (data === undefined) throw enoent(path.virtual)
          yield data
        }
        const write = async (path: PathSpec, data: ByteSource): Promise<void> => {
          if (path.virtual === '/dst~') {
            if (failure === 'partial-write') files.set(path.virtual, enc.encode('partial'))
            throw eacces(path.virtual)
          }
          files.set(path.virtual, await materialize(data))
          return Promise.resolve()
        }
        const primitive: PrimitiveCopy = {
          read,
          write,
          mkdir: (path) => {
            expect(files.has(path.virtual)).toBe(false)
            return Promise.resolve()
          },
          readdir: (path) =>
            Promise.resolve(
              [...files.keys(), ...links.keys()].filter((p) => p.startsWith(path.virtual)),
            ),
        }
        const copies: TransferLinks = {
          cwd: '/',
          relay: primitive,
          relayStat: stat,
          links: {
            statAt: (path) =>
              links.has(path)
                ? new FileStat({
                    name: path,
                    type: FileType.SYMLINK,
                    extra: { [LINK_TARGET_KEY]: links.get(path) ?? '' },
                  })
                : null,
            subtree: (path) =>
              [...links.keys()]
                .filter((p) => p.startsWith(path))
                .flatMap((p): [string, FileStat][] => {
                  const row = copies.links.statAt(p)
                  return row === null ? [] : [[p, row]]
                }),
            resolve: (path) => links.get(path) ?? path,
            exists: (path) => Promise.resolve(files.has(path)),
            targetStat: (path) => stat(spec(links.get(path) ?? path)),
          },
          dispatch: (op, path, _args, kwargs = {}) => {
            if (op === 'unlink') {
              if (!links.delete(path.virtual)) files.delete(path.virtual)
            } else if (op === 'symlink') {
              expect(files.has(path.virtual)).toBe(false)
              links.set(path.virtual, String(kwargs.target))
            } else throw new Error(`unexpected op: ${op}`)
            return Promise.resolve([null, new IOResult()])
          },
        }
        const strategy = native
          ? { copy: (src: PathSpec, dst: PathSpec) => write(dst, read(src)), find }
          : primitive
        const [, io] = await cpGeneric(
          [spec('/src'), spec('/dst')],
          stat,
          strategy,
          cpFlags({ backup: 'simple' }),
          undefined,
          undefined,
          undefined,
          copies,
        )
        expect(io.exitCode).toBe(1)
        expect(await io.stderrStr()).toBe("cp: cannot backup '/dst': Permission denied\n")
        expect(links).toEqual(new Map([['/dst~', referent]]))
        expect(files).toEqual(original)
      },
    )
  }
}

it('cp -rL omits hidden links', async () => {
  const ws = new Workspace(
    { '/data': new RAMVFS(), '/other': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  try {
    await ws.shell(
      'mkdir -p /data/src/sec && echo visible > /data/src/a && ' +
        'ln -s a /data/src/public && ln -s /private/key /data/src/secret && ' +
        'ln -s /private/nested /data/src/sec/link',
    )
    ws.createSession('agent', {
      profile: { paths: { hide: ['/data/src/secret', '/data/src/sec'] } },
    })
    const result = await ws.shell('cp -rL /data/src /other/copy', { sessionId: 'agent' })
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(result.stderr)).toBe('')
    const copied = await ws.shell('ls -A /other/copy && cat /other/copy/public')
    expect(DEC.decode(copied.stdout)).toBe('a\npublic\nvisible\n')
    expect(ws.namespace.isLink('/other/copy/secret')).toBe(false)
    expect(ws.namespace.isLink('/other/copy/sec/link')).toBe(false)
  } finally {
    await ws.close()
  }
})

/** A mount that copies on the backend and has no write: RAM's calls minus write. */
class CopyOnly extends BaseVFS<RAMAccessor> {
  readonly ram: RAMVFS

  static {
    for (const name of 'read readdir stat mkdir copy unlink rmdir'.split(' ')) {
      Object.defineProperty(this.prototype, name, {
        value(this: CopyOnly, ...args: unknown[]) {
          const forward = (this.ram as unknown as Record<string, (...a: unknown[]) => unknown>)[
            name
          ]
          return forward?.apply(this.ram, args)
        },
      })
    }
  }

  constructor(ram: RAMVFS) {
    super({ name: 'copyonly', accessor: ram.accessor })
    this.ram = ram
  }
}

it('copies through a mount without write while a hide sits in the target directory', async () => {
  const ram = new RAMVFS()
  const seed = new Workspace({ '/t/': ram }, { mode: MountMode.WRITE })
  await seed.shell('mkdir -p /t/dir && echo s > /t/dir/secret && echo x > /t/x')
  await seed.close()
  const ws = new Workspace({ '/t/': new CopyOnly(ram) }, { mode: MountMode.WRITE })
  try {
    ws.createSession('hidden', { profile: { paths: { hide: ['/t/dir/secret'] } } })
    // The dispatcher judges the copy itself, so cp need not refuse it ahead.
    const into = await ws.shell('cp /t/x /t/dir/ && cat /t/dir/x', { sessionId: 'hidden' })
    expect([into.exitCode, stdoutStr(into), stderrStr(into)]).toEqual([0, 'x\n', ''])
    const onto = await ws.shell('cp /t/x /t/dir/secret', { sessionId: 'hidden' })
    expect([onto.exitCode, stderrStr(onto)]).toEqual([
      1,
      "cp: cannot create regular file '/t/dir/secret': Permission denied\n",
    ])
  } finally {
    await ws.close()
  }
})

describe('the preserve, link, parent and attribute options', () => {
  function flagsOf(...argv: string[]): CpFlags {
    const spec = SPECS.cp
    if (spec === undefined) throw new Error('no cp spec')
    const words = [...argv, '/data/a', '/data/b']
    return parseFlags(new FlagView(parseToKwargs(parseCommand(spec, words, '/', 'cp')), spec))
  }

  it.each([
    [['-p'], ['mode', 'ownership', 'timestamps']],
    [['--preserve'], ['mode', 'ownership', 'timestamps']],
    [['--preserve=mode,time'], ['mode', 'timestamps']],
    [
      ['-p', '--no-preserve=mode'],
      ['ownership', 'timestamps'],
    ],
    [
      ['--no-preserve=mode', '-p'],
      ['mode', 'ownership', 'timestamps'],
    ],
    [['--preserve=context', '--no-preserve=context'], []],
  ])('reads %j in the order typed', (argv, keep) => {
    expect([...flagsOf(...argv).preserve].sort()).toEqual(keep)
  })

  // Pinned on debian:stable-slim, which has no SELinux.
  it.each([
    [
      ['--preserve=context'],
      'cp: cannot preserve security context without an SELinux-enabled kernel',
    ],
    [['-l', '-s'], 'cp: cannot make both hard and symbolic links\n'],
  ])('refuses %j', (argv, message) => {
    expect(() => flagsOf(...argv)).toThrow(message)
  })

  const SETUP =
    "cd /d && printf abc > f && chmod 640 f && touch -d '2020-01-02 03:04:05' f && mkdir -p a/b dest && printf x > a/b/f; "

  // Each line pinned on debian:stable-slim (coreutils 9.7). Mirrors test_cp.py.
  it.each([
    ['cp --parents a/b/f dest; find dest | sort', 'dest\ndest/a\ndest/a/b\ndest/a/b/f\n', '', 0],
    [
      'cp --parents a/b/f g',
      '',
      "cp: with --parents, the destination must be a directory\nTry 'cp --help' for more information.\n",
      1,
    ],
    ['cp -s f g; readlink g', 'f\n', '', 0],
    ['cp -s f a/g', '', 'cp: a/g: can make relative symbolic links only in current directory\n', 1],
    [
      'ln -s t lnk; printf T > t; cp --remove-destination f lnk; test ! -L lnk && cat t lnk',
      'Tabc',
      '',
      0,
    ],
    ["printf zz > g; cp --attributes-only f g; cat g; stat -c '%s' g", 'zz2\n', '', 0],
    ["cp --attributes-only f h; stat -c '%s %a' h", '0 640\n', '', 0],
    ['printf zz > g; cp --attributes-only -b f g; cat g~; echo; cat g', 'zz\n', '', 0],
    ['cp -l f h; cat h', 'abc', '', 0],
    ['ln -s f l; cp --remove-destination f l; test ! -L l && cat l', 'abc', '', 0],
    ['ln -s f l; cp -b f l; echo rc=$?; test -L l~ && cat l', 'rc=0\nabc', '', 0],
  ])('%s', async (line, out, err, code) => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const result = await ws.shell(SETUP + line)
      expect(stdoutStr(result)).toBe(out)
      expect(stderrStr(result)).toBe(err)
      expect(result.exitCode).toBe(code)
    } finally {
      await ws.close()
    }
  })

  it('cp -p keeps the mode and times', async () => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const result = await ws.shell(SETUP + "cp -p f g; stat -c '%a %Y' f g")
      const [source, copy] = stdoutStr(result).split('\n')
      expect(copy).toBe(source)
      expect(source?.startsWith('640 ')).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it.each([
    ["chmod 750 f; cp f g; stat -c '%a' g", '750\n'],
    ["chmod 4777 f; cp f g; stat -c '%a' g", '755\n'],
    ["chmod 750 f; umask 077; cp f g; stat -c '%a' g", '700\n'],
    ["printf x > g; chmod 600 g; chmod 755 f; cp f g; stat -c '%a' g", '600\n'],
    ["mkdir -m 700 s; mkdir -m 750 s/t; cp -r s u; stat -c '%a' u u/t", '700\n750\n'],
    ["mkdir -m 777 s u; mkdir -m 700 u/s; cp -r s u; stat -c '%a' u/s", '700\n'],
    ["chmod 750 f; cp --attributes-only f h; stat -c '%a %s' h", '750 0\n'],
  ])('makes a new copy with the source mode under the umask: %s', async (line, out) => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const result = await ws.shell(SETUP + line)
      expect(stdoutStr(result)).toBe(out)
      expect(result.exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_cp.py.
it.each([
  ['printf a > f; cp -v f g; cat g', "'f' -> 'g'\na", '', 0],
  ['printf a > f; printf b > g; cp -n f g; cat g', 'b', '', 0],
  [
    'printf a > f; printf b > g; cp -i f g < /dev/null; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: overwrite 'g'? ",
    0,
  ],
  ['printf a > f; printf b > g; cp --backup f g; cat g g~', 'ab', '', 0],
  ['printf a > f; printf b > g; cp -b -S .orig f g; cat g.orig', 'b', '', 0],
  [
    'printf a > f; printf b > g; cp --backup=numbered f g; cp --backup=numbered f g; ls',
    'f\ng\ng.~1~\ng.~2~\n',
    '',
    0,
  ],
  ['mkdir -p d/e; printf a > d/e/f; cp -r d d2; ls -R d2', 'd2:\ne\n\nd2/e:\nf\n', '', 0],
  [
    'mkdir -p d/e; printf a > d/e/f; cp -rv d d2',
    "'d' -> 'd2'\n'd/e' -> 'd2/e'\n'd/e/f' -> 'd2/e/f'\n",
    '',
    0,
  ],
  ['mkdir d; cp d d2', '', "cp: -r not specified; omitting directory 'd'\n", 1],
  [
    'printf a > f; cp f nope/g',
    '',
    "cp: cannot create regular file 'nope/g': No such file or directory\n",
    1,
  ],
  ['printf a > f; mkdir t; cp -t t f; ls t', 'f\n', '', 0],
  [
    'printf a > f; mkdir t; cp -T f t',
    '',
    "cp: cannot overwrite directory 't' with non-directory 'f'\n",
    1,
  ],
  [
    'mkdir -p a/b; printf a > a/b/f; mkdir t; cp --parents a/b/f t; ls -R t',
    't:\na\n\nt/a:\nb\n\nt/a/b:\nf\n',
    '',
    0,
  ],
  ['printf a > f; cp f f', '', "cp: 'f' and 'f' are the same file\n", 1],
  ['printf a > f; ln -s f l; cp -P l l2; ls -l l2 | cut -c1', 'l\n', '', 0],
  ['printf a > f; ln -s f l; cp l l2; ls -l l2 | cut -c1', '-\n', '', 0],
  ['printf a > f; ln -s f l; cp -d l l2; readlink l2', 'f\n', '', 0],
  ['printf a > f; cp -s f s; readlink s', 'f\n', '', 0],
  ['printf a > f; chmod 600 f; cp -p f g; ls -l g | cut -c1-10', '-rw-------\n', '', 0],
  ['printf a > f; chmod 600 f; cp f g; ls -l g | cut -c1-10', '-rw-------\n', '', 0],
  ['cp', '', "cp: missing file operand\nTry 'cp --help' for more information.\n", 1],
  [
    'printf a > f; cp f',
    '',
    "cp: missing destination file operand after 'f'\nTry 'cp --help' for more information.\n",
    1,
  ],
  ['printf a > f; printf b > g; cp f g h', '', "cp: target 'h': No such file or directory\n", 1],
  [
    'mkdir d; printf a > f; cp -r f d d; echo rc=$?',
    'rc=1\n',
    "cp: cannot copy a directory, 'd', into itself, 'd/d'\n",
    0,
  ],
  ['printf a > f; printf b > g; cp -u f g; cat g', 'b', '', 0],
  ['printf new > f; touch -d 2000-01-01 g; cp -u f g; cat g', 'new', '', 0],
  ['mkdir -p d/e; printf a > d/e/f; cp -a d d2; ls d2/e', 'f\n', '', 0],
  ['printf a > f; cp --attributes-only f g; wc -c < g', '0\n', '', 0],
  ['printf a > f; mkdir d; cp -rT d e; ls -d e', 'e\n', '', 0],
  ['printf a > f; printf b > g; cp --remove-destination f g; cat g', 'a', '', 0],
  ['printf a > f; cp -f f g; cat g', 'a', '', 0],
  [
    'mkdir d; printf a > f; cp f d/f; cp d/f d; echo rc=$?',
    'rc=1\n',
    "cp: 'd/f' and 'd/f' are the same file\n",
    0,
  ],
  [
    'mkdir d; printf a > f; cp f f d; echo rc=$?; ls d',
    'rc=0\nf\n',
    "cp: warning: source file 'f' specified more than once\n",
    0,
  ],
  [
    'mkdir a b t; printf 1 > a/x; printf 2 > b/x; cp a/x b/x t; echo rc=$?; cat t/x',
    'rc=1\n1',
    "cp: will not overwrite just-created 't/x' with 'b/x'\n",
    0,
  ],
  [
    'mkdir -p t/d; printf a > d; cp d t; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 't/d' with non-directory 'd'\n",
    0,
  ],
  [
    'mkdir d t; touch t/d; cp -r d t; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite non-directory 't/d' with directory 'd'\n",
    0,
  ],
  [
    'mkdir -p d/sub; cp -r d d/sub; echo rc=$?',
    'rc=1\n',
    "cp: cannot copy a directory, 'd', into itself, 'd/sub/d'\n",
    0,
  ],
  ['printf a > f; cp -l f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  [
    'printf a > f; mkdir d; cp -s f d/s; echo rc=$?',
    'rc=1\n',
    'cp: d/s: can make relative symbolic links only in current directory\n',
    0,
  ],
  ['printf a > f; echo y | cp -i f g; cat g', 'a', '', 0],
  ['printf a > f; printf b > g; echo y | cp -i f g; cat g', 'a', "cp: overwrite 'g'? ", 0],
  [
    'printf a > f; printf b > g; echo n | cp -i f g; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: overwrite 'g'? ",
    0,
  ],
  ['mkdir -p d/e; printf a > d/e/f; ln -s e/f d/l; cp -a d d2; readlink d2/l', 'e/f\n', '', 0],
  [
    'mkdir -p d/e; printf a > d/e/f; ln -s e/f d/l; cp -rL d d2; ls -l d2/l | cut -c1; cat d2/l',
    '-\na',
    '',
    0,
  ],
  ['mkdir -p d; printf a > d/f; ln -s d ld; cp -rH ld x; ls x', 'f\n', '', 0],
  ['printf a > f; printf b > g; printf c > g~; cp --backup=existing f g; ls', 'f\ng\ng~\n', '', 0],
  [
    'printf a > f; printf b > g; printf c > g.~1~; cp --backup=existing f g; ls',
    'f\ng\ng.~1~\ng.~2~\n',
    '',
    0,
  ],
  ['printf a > f; printf b > g; cp --backup=simple f g; ls', 'f\ng\ng~\n', '', 0],
  [
    'printf a > f; printf b > g; cp --backup=bogus f g; echo rc=$?',
    'rc=1\n',
    "cp: invalid argument 'bogus' for 'backup type'\nValid arguments are:\n  - 'none', 'off'\n  - 'simple', 'never'\n  - 'existing', 'nil'\n  - 'numbered', 't'\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; cp -rv d d2; cp -rnv d d2; echo rc=$?',
    "'d' -> 'd2'\n'd/f' -> 'd2/f'\n'd' -> 'd2/d'\n'd/f' -> 'd2/d/f'\nrc=0\n",
    '',
    0,
  ],
  ['mkdir -p d/e; cp -r d/ d3; ls d3', 'e\n', '', 0],
  [
    'printf a > f; cp f d/; echo rc=$?',
    'rc=1\n',
    "cp: cannot create regular file 'd/': Not a directory\n",
    0,
  ],
  ['mkdir d; printf a > f; cp f d/; ls d', 'f\n', '', 0],
  [
    'printf a > f; cp -t nope f; echo rc=$?',
    'rc=1\n',
    "cp: target directory 'nope': No such file or directory\n",
    0,
  ],
  [
    'printf a > f; cp --no-target-directory f d/; echo rc=$?',
    'rc=1\n',
    "cp: cannot create regular file 'd/': Not a directory\n",
    0,
  ],
  ['mkdir d; touch d/f; cp -r d/. e; ls e', 'f\n', '', 0],
  ['printf a > f; ln -s f l; cp -L l m; ls -l m | cut -c1', '-\n', '', 0],
  [
    'printf a > f; ln -s nope dl; cp dl x; echo rc=$?',
    'rc=1\n',
    "cp: cannot stat 'dl': No such file or directory\n",
    0,
  ],
  ['printf a > f; ln -s nope dl; cp -P dl x; readlink x', 'nope\n', '', 0],
  ['mkdir s; ln -s s ls; cp -r ls t; ls -l t | cut -c1', 'l\n', '', 0],
  [
    'printf a > f; cp -v f f.bak f.bak2; echo rc=$?',
    'rc=1\n',
    "cp: target 'f.bak2': No such file or directory\n",
    0,
  ],
  [
    'printf a > f; cp --debug f g',
    "'f' -> 'g'\ncopy offload: yes, reflink: unsupported, sparse detection: no\n",
    '',
    0,
  ],
  [
    "printf '' > f; cp --debug f g",
    "'f' -> 'g'\ncopy offload: unknown, reflink: unsupported, sparse detection: no\n",
    '',
    0,
  ],
  ['printf a > f; cp --debug -l f g; echo rc=$?', "'f' -> 'g'\nrc=0\n", '', 0],
  ['printf a > f; mkdir d; cp --remove-destination f d; echo rc=$?; ls d', 'rc=0\nf\n', '', 0],
  ['printf a > f; mkdir -p g; cp --remove-destination f g; echo rc=$?', 'rc=0\n', '', 0],
  [
    'printf a > f; ln -s nope g; cp f g; echo rc=$?; ls',
    'rc=1\nf\ng\n',
    "cp: not writing through dangling symlink 'g'\n",
    0,
  ],
  [
    'printf a > f; ln -s nope g; cp -v f g; echo rc=$?',
    "'f' -> 'g'\nrc=1\n",
    "cp: not writing through dangling symlink 'g'\n",
    0,
  ],
  [
    'printf a > f; ln -s nope g; cp -f f g; echo rc=$?; readlink g',
    'rc=1\nnope\n',
    "cp: not writing through dangling symlink 'g'\n",
    0,
  ],
  ['printf a > f; ln -s nope g; cp --remove-destination f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  [
    'mkdir d; ln -s nope g; cp -r d g; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite non-directory 'g' with directory 'd'\n",
    0,
  ],
  ['printf a > f; printf b > g; cp -bf f f; echo rc=$?; ls', 'rc=0\nf\nf~\ng\n', '', 0],
  [
    'printf a > f; cp --backup f f; echo rc=$?; ls',
    'rc=1\nf\n',
    "cp: 'f' and 'f' are the same file\n",
    0,
  ],
  [
    'printf a > f; cp -b f ./f; echo rc=$?; ls',
    'rc=1\nf\n',
    "cp: 'f' and './f' are the same file\n",
    0,
  ],
  ['mkdir d; printf a > d/f; cp -r d e; cp -rb d e; echo rc=$?; ls e', 'rc=0\nd\nf\n', '', 0],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > e/d; cp -r d e; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite non-directory 'e/d' with directory 'd'\n",
    0,
  ],
  ['mkdir d; printf a > d/f; mkdir -p e/d; cp -rb d e; echo rc=$?; ls e', 'rc=0\nd\n', '', 0],
  [
    'printf a > f; mkdir -p e/f; cp -b f e; echo rc=$?; ls e',
    'rc=1\nf\n',
    "cp: cannot create regular file 'e/f': Is a directory\n",
    0,
  ],
  [
    'printf a > f; mkdir -p e/f; cp f e; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'e/f' with non-directory 'f'\n",
    0,
  ],
  [
    'printf a > f; mkdir -p d; cp -T f d; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'd' with non-directory 'f'\n",
    0,
  ],
  [
    'printf a > f; mkdir d; cp -T f d x; echo rc=$?',
    'rc=1\n',
    "cp: extra operand 'x'\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; mkdir d; cp -t d; echo rc=$?',
    'rc=1\n',
    "cp: missing file operand\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; cp -t f f; echo rc=$?',
    'rc=1\n',
    "cp: target directory 'f': Not a directory\n",
    0,
  ],
  [
    'printf a > f; cp --preserve=bogus f g; echo rc=$?',
    'rc=1\n',
    "cp: invalid argument 'bogus' for '--preserve'\nValid arguments are:\n  - 'mode'\n  - 'timestamps'\n  - 'ownership'\n  - 'links'\n  - 'context'\n  - 'xattr'\n  - 'all'\nTry 'cp --help' for more information.\n",
    0,
  ],
  ['printf a > f; cp --preserve=all f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['printf a > f; cp --preserve=mode,timestamps f g; echo rc=$?', 'rc=0\n', '', 0],
  ['printf a > f; cp --no-preserve=all f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['printf a > f; cp --preserve=xattr f g; echo rc=$?', 'rc=0\n', '', 0],
  ['printf a > f; cp --preserve f g; echo rc=$?', 'rc=0\n', '', 0],
  ['printf a > f; cp --preserve=m f g; echo rc=$?', 'rc=0\n', '', 0],
  ['printf a > f; cp --preserve=t f g; echo rc=$?', 'rc=0\n', '', 0],
  [
    'mkdir d; ln -s . d/self; cp -rL d e; echo rc=$?',
    'rc=1\n',
    "cp: cannot copy cyclic symbolic link 'd/self'\n",
    0,
  ],
  [
    'mkdir d; ln -s nope d/l; cp -rL d e; echo rc=$?; ls e',
    'rc=1\n',
    "cp: cannot stat 'd/l': No such file or directory\n",
    0,
  ],
  ['printf a > f; cp f f f; echo rc=$?', 'rc=1\n', "cp: target 'f': Not a directory\n", 0],
  [
    'mkdir d; printf a > f; cp f f d; echo rc=$?',
    'rc=0\n',
    "cp: warning: source file 'f' specified more than once\n",
    0,
  ],
  [
    'mkdir d; printf a > f; cp -l f f d; echo rc=$?',
    'rc=0\n',
    "cp: warning: source file 'f' specified more than once\n",
    0,
  ],
  [
    'mkdir d; printf a > f; printf b > d/f; cp -l f d; echo rc=$?',
    'rc=1\n',
    "cp: cannot create hard link 'd/f' to 'f': File exists\n",
    0,
  ],
  ['mkdir d; printf a > f; printf b > d/f; cp -lf f d; echo rc=$?; cat d/f', 'rc=0\na', '', 0],
  ['mkdir d; cp -l d e; echo rc=$?', 'rc=1\n', "cp: -r not specified; omitting directory 'd'\n", 0],
  ['mkdir d; cp -rl d e; echo rc=$?; ls -d e', 'rc=0\ne\n', '', 0],
  ['mkdir d; printf a > d/f; cp -rl d e; echo rc=$?; cat e/f', 'rc=0\na', '', 0],
  [
    'printf a > f; cp -s f g; cp -s f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create symbolic link 'g' to 'f': File exists\n",
    0,
  ],
  ['printf a > f; printf b > g; cp -sf f g; echo rc=$?; readlink g', 'rc=0\nf\n', '', 0],
  [
    'mkdir d; printf a > d/f; cp -rs d e; echo rc=$?',
    'rc=1\n',
    'cp: e/f: can make relative symbolic links only in current directory\n',
    0,
  ],
  ['printf a > f; mkdir d; cd d; cp -s ../f g; echo rc=$?', 'rc=0\n', '', 0],
  [
    'printf a > f; cp --attributes-only f g; cp --attributes-only f g; echo rc=$?; wc -c < g',
    'rc=0\n0\n',
    '',
    0,
  ],
  ['printf a > f; printf bb > g; cp --attributes-only f g; echo rc=$?; cat g', 'rc=0\nbb', '', 0],
  [
    'mkdir d; printf a > d/f; cp -r --attributes-only d e; echo rc=$?; wc -c < e/f',
    'rc=0\n0\n',
    '',
    0,
  ],
  ['printf a > f; cp -n f f; echo rc=$?', 'rc=0\n', '', 0],
  ['printf a > f; printf b > g; cp -n -v f g; echo rc=$?', 'rc=0\n', '', 0],
  ['printf a > f; printf b > g; cp --update=none f g; echo rc=$?; cat g', 'rc=0\nb', '', 0],
  ['printf a > f; printf b > g; cp --update=all f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['printf a > f; printf b > g; cp --update=older f g; echo rc=$?; cat g', 'rc=0\nb', '', 0],
  [
    'printf a > f; printf b > g; cp --update=bogus f g; echo rc=$?',
    'rc=1\n',
    "cp: invalid argument 'bogus' for '--update'\nValid arguments are:\n  - 'all'\n  - 'none'\n  - 'none-fail'\n  - 'older'\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; printf b > g; cp --update=none-fail f g; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: not replacing 'g'\n",
    0,
  ],
  [
    'mkdir -p a/b; printf a > a/b/f; cp --parents a/b/f nope; echo rc=$?',
    'rc=1\n',
    "cp: with --parents, the destination must be a directory\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'mkdir -p a/b t; printf a > a/b/f; cp --parents -v a/b/f t; echo rc=$?',
    "a -> t/a\na/b -> t/a/b\n'a/b/f' -> 't/a/b/f'\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir -p a/b t; printf a > a/b/f; cp -r --parents a/b t; echo rc=$?; ls -R t',
    'rc=0\nt:\na\n\nt/a:\nb\n\nt/a/b:\nf\n',
    '',
    0,
  ],
  [
    'mkdir -p a/b t; printf a > a/b/f; cp --parents a/b/f a/b/f t; echo rc=$?',
    'rc=0\n',
    "cp: warning: source file 'a/b/f' specified more than once\n",
    0,
  ],
  ['printf a > f; mkdir t; touch t/f; cp --parents f t; echo rc=$?', 'rc=0\n', '', 0],
  [
    'printf a > f; cp --parents f g; echo rc=$?',
    'rc=1\n',
    "cp: with --parents, the destination must be a directory\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; cp -r d d; echo rc=$?',
    'rc=1\n',
    "cp: cannot copy a directory, 'd', into itself, 'd/d'\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; cp -r d ./d/; echo rc=$?',
    'rc=1\n',
    "cp: cannot copy a directory, 'd', into itself, './d/d'\n",
    0,
  ],
  [
    'mkdir d; cp -r d/ d/x; echo rc=$?',
    'rc=1\n',
    "cp: cannot copy a directory, 'd/', into itself, 'd/x'\n",
    0,
  ],
  [
    'printf a > f; printf b > g; cp -i f g < /dev/null; echo rc=$?',
    'rc=1\n',
    "cp: overwrite 'g'? ",
    0,
  ],
  [
    "printf a > f; printf b > g; printf 'n\\n' | cp -iv f g; echo rc=$?",
    'rc=1\n',
    "cp: overwrite 'g'? ",
    0,
  ],
  [
    "printf a > f; mkdir d; printf b > d/f; printf 'y\\n' | cp -iv f d; echo rc=$?; cat d/f",
    "'f' -> 'd/f'\nrc=0\na",
    "cp: overwrite 'd/f'? ",
    0,
  ],
  [
    "mkdir d; printf a > d/f; mkdir e; printf b > e/f; printf 'n\\n' | cp -ri d/. e; echo rc=$?; cat e/f",
    'rc=1\nb',
    "cp: overwrite 'e/./f'? ",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > e/f; cp -rn d/. e; echo rc=$?; cat e/f',
    'rc=0\nb',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir -p e/f; cp -r d/. e; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'e/./f' with non-directory 'd/./f'\n",
    0,
  ],
  [
    'mkdir -p d/f; mkdir e; printf b > e/f; cp -r d/. e; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite non-directory 'e/./f' with directory 'd/./f'\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir -p e/f; cp -rb d/. e; echo rc=$?; ls e',
    'rc=1\nf\n',
    "cp: cannot create regular file 'e/./f': Is a directory\n",
    0,
  ],
  ['mkdir -p d/f; mkdir e; printf b > e/f; cp -rb d/. e; echo rc=$?; ls e', 'rc=0\nf\nf~\n', '', 0],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > e/f; cp -r --remove-destination d/. e; echo rc=$?; cat e/f',
    'rc=0\na',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -r d/. e; echo rc=$?',
    'rc=1\n',
    "cp: not writing through dangling symlink 'e/./f'\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -rv d/. e; echo rc=$?',
    "'d/./f' -> 'e/./f'\nrc=1\n",
    "cp: not writing through dangling symlink 'e/./f'\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > e/f; cp -rv --backup=numbered d/. e; echo rc=$?; ls e',
    "'d/./f' -> 'e/./f' (backup: 'e/./f.~1~')\nrc=0\nf\nf.~1~\n",
    '',
    0,
  ],
  ['mkdir d; printf a > d/f; ln -s d l; cp -r l/ m; echo rc=$?; ls m', 'rc=0\nf\n', '', 0],
  ['mkdir d; printf a > d/f; cp -rv d/f d/g; echo rc=$?', "'d/f' -> 'd/g'\nrc=0\n", '', 0],
  ['printf a > f; cp -rv f g; echo rc=$?', "'f' -> 'g'\nrc=0\n", '', 0],
  ['printf a > f; cp -x f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['printf a > f; cp --one-file-system -r f g; echo rc=$?', 'rc=0\n', '', 0],
  [
    'printf a > f; cp --strip-trailing-slashes f/ g; echo rc=$?',
    'rc=1\n',
    "cp: cannot stat 'f/': Not a directory\n",
    0,
  ],
  [
    'printf a > f; cp --strip-trailing-slashes f g/; echo rc=$?',
    'rc=1\n',
    "cp: cannot create regular file 'g/': Not a directory\n",
    0,
  ],
  ['printf a > f; cp -s f f; echo rc=$?', 'rc=1\n', "cp: 'f' and 'f' are the same file\n", 0],
  ['printf a > f; cp -s f g; cp -sf f g; echo rc=$?; readlink g', 'rc=0\nf\n', '', 0],
  [
    'printf a > f; ln -s f g; cp -s f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create symbolic link 'g' to 'f': File exists\n",
    0,
  ],
  [
    'printf a > f; ln -s f g; cp -sv f g; echo rc=$?',
    "'f' -> 'g'\nrc=1\n",
    "cp: cannot create symbolic link 'g' to 'f': File exists\n",
    0,
  ],
  ['printf a > f; ln -s f g; cp -sn f g; echo rc=$?', 'rc=0\n', '', 0],
  ['printf a > f; ln -s f g; cp -sb f g; echo rc=$?; ls; readlink g', 'rc=0\nf\ng\ng~\nf\n', '', 0],
  [
    'printf a > f; printf b > g; cp -s f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create symbolic link 'g' to 'f': File exists\n",
    0,
  ],
  ['printf a > f; cp -nv f f; echo rc=$?', 'rc=0\n', '', 0],
  [
    'printf a > f; cp -i f f < /dev/null; echo rc=$?',
    'rc=1\n',
    "cp: 'f' and 'f' are the same file\n",
    0,
  ],
  ['printf a > f; cp -u f f; echo rc=$?', 'rc=1\n', "cp: 'f' and 'f' are the same file\n", 0],
  ['printf a > f; cp --update=none f f; echo rc=$?', 'rc=0\n', '', 0],
  ['printf a > f; cp --update=none-fail f f; echo rc=$?', 'rc=1\n', "cp: not replacing 'f'\n", 0],
  ['printf a > f; cp -bf f f; echo rc=$?; ls; cat f~', 'rc=0\nf\nf~\na', '', 0],
  [
    'printf a > f; cp -b f f; echo rc=$?; ls',
    'rc=1\nf\n',
    "cp: 'f' and 'f' are the same file\n",
    0,
  ],
  ['printf a > f; cp -bf -S .x f f; echo rc=$?; ls', 'rc=0\nf\nf.x\n', '', 0],
  ['printf a > f; cp -f --backup=numbered f f; echo rc=$?; ls', 'rc=0\nf\nf.~1~\n', '', 0],
  ['printf a > f; cp -bfv f f; echo rc=$?; ls', "'f' -> 'f~'\nrc=0\nf\nf~\n", '', 0],
  [
    'printf a > f; cp -bf f ./f; echo rc=$?; ls',
    'rc=1\nf\n',
    "cp: 'f' and './f' are the same file\n",
    0,
  ],
  ['printf a > f; mkdir d; cd d; cp -bf ../f ../f; echo rc=$?; ls ..', 'rc=0\nd\nf\nf~\n', '', 0],
  [
    'mkdir d; cp -rbf d d; echo rc=$?; ls',
    'rc=1\nd\n',
    "cp: cannot copy a directory, 'd', into itself, 'd/d'\n",
    0,
  ],
  [
    'printf a > f; ln -s f l; cp -bf l f; echo rc=$?; ls',
    'rc=1\nf\nl\n',
    "cp: 'l' and 'f' are the same file\n",
    0,
  ],
  ['printf a > f; ln -s f l; cp -bf f l; echo rc=$?; ls', 'rc=0\nf\nl\nl~\n', '', 0],
  ['printf a > f; cp -bf --remove-destination f f; echo rc=$?; ls', 'rc=0\nf\nf~\n', '', 0],
  [
    'printf a > f; cp -f --backup=none f f; echo rc=$?; ls',
    'rc=1\nf\n',
    "cp: 'f' and 'f' are the same file\n",
    0,
  ],
  [
    'printf a > f; printf b > g; cp -l f g; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: cannot create hard link 'g' to 'f': File exists\n",
    0,
  ],
  ['printf a > f; printf b > g; cp -lf f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['printf a > f; printf b > g; cp -ln f g; echo rc=$?; cat g', 'rc=0\nb', '', 0],
  ['printf a > f; printf b > g; cp -lb f g; echo rc=$?; ls; cat g', 'rc=0\nf\ng\ng~\na', '', 0],
  [
    'printf a > f; printf b > g; cp -l --remove-destination f g; echo rc=$?; cat g',
    'rc=0\na',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; cp -lv f g; echo rc=$?',
    "'f' -> 'g'\nrc=1\n",
    "cp: cannot create hard link 'g' to 'f': File exists\n",
    0,
  ],
  [
    'printf a > f; ln -s f g; cp -l f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create hard link 'g' to 'f': File exists\n",
    0,
  ],
  [
    'printf a > f; ln -s nope g; cp -l f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create hard link 'g' to 'f': File exists\n",
    0,
  ],
  [
    'mkdir d; printf a > f; printf b > d/f; cp -lv f d; echo rc=$?',
    "'f' -> 'd/f'\nrc=1\n",
    "cp: cannot create hard link 'd/f' to 'f': File exists\n",
    0,
  ],
  [
    'mkdir -p d e; printf a > d/f; printf b > e/f; cp -rl d/. e; echo rc=$?; cat e/f',
    'rc=1\nb',
    "cp: cannot create hard link 'e/./f' to 'd/./f': File exists\n",
    0,
  ],
  [
    'mkdir -p d e; printf a > d/f; printf b > e/f; cp -rlf d/. e; echo rc=$?; cat e/f',
    'rc=0\na',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir -p e/d; ln -s nope e/d/f; cp -r d e; echo rc=$?',
    'rc=1\n',
    "cp: not writing through dangling symlink 'e/d/f'\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -rf d/. e; echo rc=$?; cat e/f',
    'rc=1\n',
    "cp: not writing through dangling symlink 'e/./f'\ncat: e/f: No such file or directory\n",
    1,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -rb d/. e; echo rc=$?; ls e',
    'rc=0\nf\nf~\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -rn d/. e; echo rc=$?',
    'rc=1\n',
    "cp: not writing through dangling symlink 'e/./f'\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -r --remove-destination d/. e; echo rc=$?; cat e/f',
    'rc=0\na',
    '',
    0,
  ],
  [
    'mkdir -p d/g; mkdir e; ln -s nope e/g; cp -r d/. e; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite non-directory 'e/./g' with directory 'd/./g'\n",
    0,
  ],
  ['printf a > f; printf b > g; cp -lfv f g; echo rc=$?', "'f' -> 'g'\nrc=0\n", '', 0],
  ['printf a > f; ln -s nope g; cp -lf f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['printf a > f; ln -s nope g; cp -lfv f g; echo rc=$?', "'f' -> 'g'\nrc=0\n", '', 0],
  ['printf a > f; ln -s f g; cp -lf f g; echo rc=$?; ls -l g | cut -c1', 'rc=0\n-\n', '', 0],
  ['printf a > f; ln -s nope g; cp -lb f g; echo rc=$?; ls', 'rc=0\nf\ng\ng~\n', '', 0],
  ['printf a > f; ln -s nope g; cp -ln f g; echo rc=$?', 'rc=0\n', '', 0],
  [
    'printf a > f; ln -s nope g; cp -l --remove-destination f g; echo rc=$?; cat g',
    'rc=0\na',
    '',
    0,
  ],
  [
    'printf a > f; ln -s nope g; cp -i f g < /dev/null; echo rc=$?',
    'rc=1\n',
    "cp: not writing through dangling symlink 'g'\n",
    0,
  ],
  [
    'printf a > f; ln -s nope g; cp -n f g; echo rc=$?',
    'rc=1\n',
    "cp: not writing through dangling symlink 'g'\n",
    0,
  ],
  ['printf a > f; ln -s nope g; cp -b f g; echo rc=$?; ls', 'rc=0\nf\ng\ng~\n', '', 0],
  [
    'printf a > f; cp -sv f nope/g; echo rc=$?',
    "'f' -> 'nope/g'\nrc=1\n",
    "cp: cannot create symbolic link 'nope/g' to 'f': No such file or directory\n",
    0,
  ],
  [
    'printf a > f; mkdir d; cp -sv f d; echo rc=$?',
    "'f' -> 'd/f'\nrc=1\n",
    'cp: d/f: can make relative symbolic links only in current directory\n',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -rlf d/. e; echo rc=$?; cat e/f',
    'rc=0\na',
    '',
    0,
  ],
  [
    'mkdir -p d e; printf a > d/f; printf b > e/f; cp -rlv d/. e; echo rc=$?',
    "'d/./f' -> 'e/./f'\nrc=1\n",
    "cp: cannot create hard link 'e/./f' to 'd/./f': File exists\n",
    0,
  ],
  [
    'mkdir -p d e; printf a > d/f; printf b > e/f; cp -rlb d/. e; echo rc=$?; ls e; cat e/f',
    'rc=0\nf\nf~\na',
    '',
    0,
  ],
  [
    'mkdir -p d e; printf a > d/f; printf b > e/f; cp -rln d/. e; echo rc=$?; cat e/f',
    'rc=0\nb',
    '',
    0,
  ],
  [
    'mkdir -p d e; printf a > d/f; printf b > e/f; cp -rl --remove-destination d/. e; echo rc=$?; cat e/f',
    'rc=0\na',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -rl d/. e; echo rc=$?',
    'rc=1\n',
    "cp: cannot create hard link 'e/./f' to 'd/./f': File exists\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -rv --remove-destination d/. e; echo rc=$?',
    "removed 'e/./f'\n'd/./f' -> 'e/./f'\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -rbv d/. e; echo rc=$?',
    "'d/./f' -> 'e/./f' (backup: 'e/./f~')\nrc=0\n",
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -ri d/. e < /dev/null; echo rc=$?',
    'rc=1\n',
    "cp: not writing through dangling symlink 'e/./f'\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s nope e/f; cp -r --backup=numbered d/. e; echo rc=$?; ls e',
    'rc=0\nf\nf.~1~\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s ../d/f e/f; cp -r d/. e; echo rc=$?',
    'rc=1\n',
    "cp: 'd/./f' and 'e/./f' are the same file\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > g; ln -s ../g e/f; cp -r d/. e; echo rc=$?; cat g',
    'rc=0\na',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > g; ln -s ../g e/f; cp -rl d/. e; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: cannot create hard link 'e/./f' to 'd/./f': File exists\n",
    0,
  ],
  [
    'printf a > f; printf b > g; ln -s g l; cp -l f l; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: cannot create hard link 'l' to 'f': File exists\n",
    0,
  ],
  [
    'printf a > f; printf b > g; ln -s g l; cp -lf f l; echo rc=$?; cat g; ls -l l | cut -c1',
    'rc=0\nb-\n',
    '',
    0,
  ],
  [
    "mkdir d; printf a > d/f; mkdir e; printf b > g; ln -s ../g e/f; cp -rb d/. e; echo rc=$?; ls -l e | cut -c1 | tr -d '\\n'; echo; cat g",
    'rc=0\nt-l\nb',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > g; ln -s ../g e/f; cp -r --remove-destination d/. e; echo rc=$?; cat g; ls -l e/f | cut -c1',
    'rc=0\nb-\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > g; ln -s ../g e/f; cp -rn d/. e; echo rc=$?; cat g',
    'rc=0\nb',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > g; ln -s ../g e/f; cp -rlf d/. e; echo rc=$?; cat g; ls -l e/f | cut -c1',
    'rc=0\nb-\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > g; ln -s ../g e/f; cp -rlb d/. e; echo rc=$?; cat g; ls e',
    'rc=0\nbf\nf~\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; printf b > g; ln -s ../g e/f; cp -rln d/. e; echo rc=$?; cat g',
    'rc=0\nb',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; ln -s g l; cp -lb f l; echo rc=$?; ls; cat g',
    'rc=0\nf\ng\nl\nl~\nb',
    '',
    0,
  ],
  ['printf a > f; printf b > g; ln -s g l; cp -ln f l; echo rc=$?; cat g', 'rc=0\nb', '', 0],
  [
    'printf a > f; printf b > g; ln -s g l; cp -l --remove-destination f l; echo rc=$?; cat g; ls -l l | cut -c1',
    'rc=0\nb-\n',
    '',
    0,
  ],
  [
    'printf a > f; ln -s nope g; cp -s f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create symbolic link 'g' to 'f': File exists\n",
    0,
  ],
  ['printf a > f; ln -s nope g; cp -sf f g; echo rc=$?; readlink g', 'rc=0\nf\n', '', 0],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s ../d/f e/f; cp -rv d/. e; echo rc=$?',
    'rc=1\n',
    "cp: 'd/./f' and 'e/./f' are the same file\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s ../d/f e/f; cp -rl d/. e; echo rc=$?',
    'rc=1\n',
    "cp: cannot create hard link 'e/./f' to 'd/./f': File exists\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; mkdir e; ln -s ../d/f e/f; cp -rb d/. e; echo rc=$?; ls e',
    'rc=0\nf\nf~\n',
    '',
    0,
  ],
  ['printf a > f; ln -s f g; cp -lb f g; echo rc=$?; ls', 'rc=0\nf\ng\ng~\n', '', 0],
  [
    'printf a > f; mkdir d; ln -s ../f d/f; cp -l f d; echo rc=$?',
    'rc=1\n',
    "cp: cannot create hard link 'd/f' to 'f': File exists\n",
    0,
  ],
  [
    'printf a > f; printf b > g; cp -li f g < /dev/null; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: overwrite 'g'? ",
    0,
  ],
  [
    'printf a > f; printf b > g; echo y | cp -li f g; echo rc=$?; cat g',
    'rc=0\na',
    "cp: overwrite 'g'? ",
    0,
  ],
  [
    'printf a > f; printf b > g; cp -t . -T f g; echo rc=$?',
    'rc=1\n',
    'cp: cannot combine --target-directory (-t) and --no-target-directory (-T)\n',
    0,
  ],
  [
    'mkdir d; printf a > f; cp -T -t d f; echo rc=$?',
    'rc=1\n',
    'cp: cannot combine --target-directory (-t) and --no-target-directory (-T)\n',
    0,
  ],
  ['printf a > f; printf b > g; cp -i f g; echo rc=$?; cat g', 'rc=1\nb', "cp: overwrite 'g'? ", 0],
  [
    'printf a > f; ln -s f l; mkdir d; cp -PT l d; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'd' with non-directory 'l'\n",
    0,
  ],
  ['printf a > f; printf b > g; ln -s f l; cp -P l g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  [
    'printf a > f; printf b > g; ln -s f l; cp -P --remove-destination l g; echo rc=$?; readlink g',
    'rc=0\nf\n',
    '',
    0,
  ],
  ['printf a > f; printf b > g; ln -s f l; cp -Pf l g; echo rc=$?; readlink g', 'rc=0\nf\n', '', 0],
  [
    'printf a > f; printf b > g; ln -s f l; cp -Pb l g; echo rc=$?; readlink g; cat g~',
    'rc=0\nf\nb',
    '',
    0,
  ],
  [
    'mkdir -p d x; printf a > d/f; cp --parents d/f x; echo rc=$?; find x | sort',
    'rc=0\nx\nx/d\nx/d/f\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e x; printf a > d/e/f; cp -r --parents d/e x; echo rc=$?; find x | sort',
    'rc=0\nx\nx/d\nx/d/e\nx/d/e/f\n',
    '',
    0,
  ],
  [
    'mkdir -p d x; printf a > d/f; printf z > x/d; cp --parents d/f x; echo rc=$?',
    'rc=1\n',
    "cp: 'x/d' exists but is not a directory\n",
    0,
  ],
  ['printf a > f; cp -n f f; echo rc=$?', 'rc=0\n', '', 0],
  ['printf a > f; cp --attributes-only f g; echo rc=$?; wc -c < g', 'rc=0\n0\n', '', 0],
  ['printf a > f; printf bb > g; cp --attributes-only f g; echo rc=$?; cat g', 'rc=0\nbb', '', 0],
  ['mkdir d; printf a > d/f; ln -s f d/l; cp -r d x; echo rc=$?; readlink x/l', 'rc=0\nf\n', '', 0],
  [
    'mkdir d; printf a > d/f; ln -s f d/l; mkdir -p x/d; ln -s nowhere x/d/l; cp -r d x; echo rc=$?; readlink x/d/l',
    'rc=0\nf\n',
    '',
    0,
  ],
  ['printf a > f; cp -i f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['mkdir d; printf a > f; cp -it d f; echo rc=$?; cat d/f', 'rc=0\na', '', 0],
  [
    "printf a > f; printf b > g; printf 'y\\n' > ans; cp -i f g < ans; echo rc=$?; cat g",
    'rc=0\na',
    "cp: overwrite 'g'? ",
    0,
  ],
  [
    "printf a > f; printf b > g; printf 'n\\n' > ans; cp -iv f g < ans; echo rc=$?; cat g",
    'rc=1\nb',
    "cp: overwrite 'g'? ",
    0,
  ],
  [
    "printf a > f; printf b > g; printf 'y\\n' > ans; cp -ib f g < ans; echo rc=$?; cat g g~",
    'rc=0\nab',
    "cp: overwrite 'g'? ",
    0,
  ],
  [
    "mkdir d e; printf a > d/f; printf b > e/f; printf 'n\\n' > ans; cp -ri d/. e < ans; echo rc=$?; cat e/f",
    'rc=1\nb',
    "cp: overwrite 'e/./f'? ",
    0,
  ],
  ['printf a > f; printf b > g; cp -u f g; echo rc=$?; cat g', 'rc=0\nb', '', 0],
  [
    'printf a > f; touch -d 2000-01-01 f; printf b > g; cp -u f g; echo rc=$?; cat g',
    'rc=0\nb',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; cp --update=none-fail f g; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: not replacing 'g'\n",
    0,
  ],
  ['printf a > f; printf b > g; cp --update=older f g; echo rc=$?; cat g', 'rc=0\nb', '', 0],
  [
    'printf a > f; mkdir d; cp -T f d; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'd' with non-directory 'f'\n",
    0,
  ],
  [
    'printf a > f; ln -s f l; mkdir d; cp -PT l d; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'd' with non-directory 'l'\n",
    0,
  ],
  [
    'printf a > f; ln -s f l; mkdir d; cp -PTb l d; echo rc=$?',
    'rc=1\n',
    "cp: cannot create symbolic link 'd': File exists\n",
    0,
  ],
  [
    'printf a > f; ln -s nowhere l; mkdir d; cp -PT l d; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'd' with non-directory 'l'\n",
    0,
  ],
  [
    'printf a > f; ln -s f l; mkdir -p x/l; cp -P l x; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'x/l' with non-directory 'l'\n",
    0,
  ],
  [
    'printf a > f; mkdir -p x/f; cp f x; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'x/f' with non-directory 'f'\n",
    0,
  ],
  [
    'mkdir -p d/e x; printf a > d/e/f; printf z > x/d; cp --parents d/e/f x; echo rc=$?',
    'rc=1\n',
    "cp: 'x/d' exists but is not a directory\n",
    0,
  ],
  [
    'mkdir -p d/e x/d; printf a > d/e/f; printf z > x/d/e; cp --parents d/e/f x; echo rc=$?',
    'rc=1\n',
    "cp: 'x/d/e' exists but is not a directory\n",
    0,
  ],
  [
    'printf a > f; mkdir -p d x/d/l; ln -s f d/l; cp -r d x; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'x/d/l' with non-directory 'd/l'\n",
    0,
  ],
  [
    'printf a > f; mkdir -p d x/d/l; ln -s f d/l; cp -a d x; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'x/d/l' with non-directory 'd/l'\n",
    0,
  ],
  [
    'printf a > f; mkdir -p d x/d/l; ln -s f d/l; cp -rb d x; echo rc=$?',
    'rc=1\n',
    "cp: cannot create symbolic link 'x/d/l': File exists\n",
    0,
  ],
  [
    'printf a > f; mkdir -p d x/d/l; ln -s f d/l; cp -rv d x; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'x/d/l' with non-directory 'd/l'\n",
    0,
  ],
  [
    'printf a > f; cp --debug f g; echo rc=$?',
    "'f' -> 'g'\ncopy offload: yes, reflink: unsupported, sparse detection: no\nrc=0\n",
    '',
    0,
  ],
  [
    'printf a > f; mkdir d; cp --debug f d; echo rc=$?',
    "'f' -> 'd/f'\ncopy offload: yes, reflink: unsupported, sparse detection: no\nrc=0\n",
    '',
    0,
  ],
  [
    'printf a > f; setfattr -n user.k -v v f; cp --preserve=xattr f g; echo rc=$?; getfattr -d --absolute-names g | tail -n +2',
    'rc=0\nuser.k="v"\n\n',
    '',
    0,
  ],
  [
    'printf a > f; setfattr -n user.k -v v f; cp -a f g; echo rc=$?; getfattr -d --absolute-names g | tail -n +2',
    'rc=0\nuser.k="v"\n\n',
    '',
    0,
  ],
  [
    'printf a > f; setfattr -n user.k -v v f; cp f g; echo rc=$?; getfattr -d --absolute-names g | wc -l',
    'rc=0\n0\n',
    '',
    0,
  ],
  [
    "printf a > f; touch -d 2001-02-03 f; cp --attributes-only -p f g; echo rc=$?; wc -c < g; ls -l --time-style=+%F g | cut -d' ' -f6",
    'rc=0\n0\n2001-02-03\n',
    '',
    0,
  ],
  [
    'mkdir -p d x; printf a > d/f; cp --parents ./d/f x; echo rc=$?; find x | sort',
    'rc=0\nx\nx/d\nx/d/f\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf a > d/e/f; mkdir x; cp -r d/. x; echo rc=$?; find x | sort',
    'rc=0\nx\nx/e\nx/e/f\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; printf a > d/e/f; cp -r d/ x; echo rc=$?; find x | sort',
    'rc=0\nx\nx/e\nx/e/f\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e x; printf a > d/e/f; cp -rT d x; echo rc=$?; find x | sort',
    'rc=0\nx\nx/e\nx/e/f\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > f; cp -s f d/l; echo rc=$?',
    'rc=1\n',
    'cp: d/l: can make relative symbolic links only in current directory\n',
    0,
  ],
  ['mkdir d; printf a > f; cp -s /data/f d/l; echo rc=$?; readlink d/l', 'rc=0\n/data/f\n', '', 0],
  ['printf a > f; ln -s f l; cp -L l g; echo rc=$?; ls -l g | cut -c1', 'rc=0\n-\n', '', 0],
  ['printf a > f; ln -s f l; cp -H l g; echo rc=$?; ls -l g | cut -c1', 'rc=0\n-\n', '', 0],
  ['printf a > f; ln -s f l; cp -P l g; echo rc=$?; readlink g', 'rc=0\nf\n', '', 0],
  [
    'mkdir d; printf a > d/f; ln -s d l; cp -r l x; echo rc=$?; readlink x; ls x',
    'rc=0\nd\nf\n',
    '',
    0,
  ],
  ['mkdir d; printf a > d/f; ln -s d l; cp -rL l x; echo rc=$?; ls x', 'rc=0\nf\n', '', 0],
  ['mkdir d; printf a > d/f; ln -s d l; cp -rH l x; echo rc=$?; ls x', 'rc=0\nf\n', '', 0],
  [
    'printf a > f; chmod 600 f; cp --no-preserve=mode f g; echo rc=$?; ls -l g | cut -c1-10',
    'rc=0\n-rw-r--r--\n',
    '',
    0,
  ],
  [
    'printf a > f; chmod 600 f; cp -p --no-preserve=mode f g; echo rc=$?; ls -l g | cut -c1-10',
    'rc=0\n-rw-r--r--\n',
    '',
    0,
  ],
  [
    'printf a > f; chmod 640 f; cp --preserve=mode f g; echo rc=$?; ls -l g | cut -c1-10',
    'rc=0\n-rw-r-----\n',
    '',
    0,
  ],
  ['printf a > f; cp --preserve=links f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  [
    'printf a > f; cp --preserve=bogus f g; echo rc=$?',
    'rc=1\n',
    "cp: invalid argument 'bogus' for '--preserve'\nValid arguments are:\n  - 'mode'\n  - 'timestamps'\n  - 'ownership'\n  - 'links'\n  - 'context'\n  - 'xattr'\n  - 'all'\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; cp --no-preserve=bogus f g; echo rc=$?',
    'rc=1\n',
    "cp: invalid argument 'bogus' for '--no-preserve'\nValid arguments are:\n  - 'mode'\n  - 'timestamps'\n  - 'ownership'\n  - 'links'\n  - 'context'\n  - 'xattr'\n  - 'all'\nTry 'cp --help' for more information.\n",
    0,
  ],
  ['printf a > f; mkdir d; cp -x f d; echo rc=$?; cat d/f', 'rc=0\na', '', 0],
  [
    'printf a > f; cp --strip-trailing-slashes f g/; echo rc=$?',
    'rc=1\n',
    "cp: cannot create regular file 'g/': Not a directory\n",
    0,
  ],
  [
    'mkdir d; printf a > f; cp --strip-trailing-slashes f d/; echo rc=$?; cat d/f',
    'rc=0\na',
    '',
    0,
  ],
  ['printf a > f; printf b > g; cp --update=all f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  [
    'printf a > f; printf b > g; cp --update=bogus f g; echo rc=$?',
    'rc=1\n',
    "cp: invalid argument 'bogus' for '--update'\nValid arguments are:\n  - 'all'\n  - 'none'\n  - 'none-fail'\n  - 'older'\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; cp --backup=bogus f g; echo rc=$?',
    'rc=1\n',
    "cp: invalid argument 'bogus' for 'backup type'\nValid arguments are:\n  - 'none', 'off'\n  - 'simple', 'never'\n  - 'existing', 'nil'\n  - 'numbered', 't'\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; printf b > g; cp --backup=numbered f g; cp --backup=numbered f g; echo rc=$?; ls',
    'rc=0\nf\ng\ng.~1~\ng.~2~\n',
    '',
    0,
  ],
  ['printf a > f; printf b > g; cp -S .bak -b f g; echo rc=$?; ls', 'rc=0\nf\ng\ng.bak\n', '', 0],
  [
    'printf a > f; printf b > g; cp --backup=existing f g; echo rc=$?; ls',
    'rc=0\nf\ng\ng~\n',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; printf c > g.~1~; cp --backup=existing f g; echo rc=$?; ls',
    'rc=0\nf\ng\ng.~1~\ng.~2~\n',
    '',
    0,
  ],
  [
    'printf a > f; cp -r; echo rc=$?',
    'rc=1\n',
    "cp: missing file operand\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; cp f; echo rc=$?',
    'rc=1\n',
    "cp: missing destination file operand after 'f'\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; cp -T f; echo rc=$?',
    'rc=1\n',
    "cp: missing destination file operand after 'f'\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; cp -t; echo rc=$?',
    'rc=1\n',
    "cp: option requires an argument -- 't'\nTry 'cp --help' for more information.\n",
    0,
  ],
  [
    'printf a > f; cp -t nope f; echo rc=$?',
    'rc=1\n',
    "cp: target directory 'nope': No such file or directory\n",
    0,
  ],
  [
    'printf a > f; printf b > g; cp -t g f; echo rc=$?',
    'rc=1\n',
    "cp: target directory 'g': Not a directory\n",
    0,
  ],
  ['printf a > f; mkdir d; cp -s /data/f d; echo rc=$?; readlink d/f', 'rc=0\n/data/f\n', '', 0],
  [
    'printf a > f; mkdir d; cp -s f d; echo rc=$?',
    'rc=1\n',
    'cp: d/f: can make relative symbolic links only in current directory\n',
    0,
  ],
  [
    'printf a > f; mkdir d; cp -sT /data/f d; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'd' with non-directory '/data/f'\n",
    0,
  ],
  [
    'printf a > f; printf b > g; cp -s /data/f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create symbolic link 'g' to '/data/f': File exists\n",
    0,
  ],
  [
    'printf a > f; printf b > g; cp -sf /data/f g; echo rc=$?; readlink g',
    'rc=0\n/data/f\n',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; cp -sb /data/f g; echo rc=$?; readlink g; cat g~',
    'rc=0\n/data/f\nb',
    '',
    0,
  ],
  [
    'printf a > f; printf b > g; cp -s --remove-destination /data/f g; echo rc=$?; readlink g',
    'rc=0\n/data/f\n',
    '',
    0,
  ],
  ['printf a > f; cp -sv /data/f g; echo rc=$?', "'/data/f' -> 'g'\nrc=0\n", '', 0],
  ['printf a > f; cp -s f g; echo rc=$?; readlink g', 'rc=0\nf\n', '', 0],
  [
    'printf a > f; mkdir d; cp f f d; echo rc=$?; ls d',
    'rc=0\nf\n',
    "cp: warning: source file 'f' specified more than once\n",
    0,
  ],
  [
    'mkdir d x; printf a > d/f; cp -r d d x; echo rc=$?; find x | sort',
    'rc=0\nx\nx/d\nx/d/f\n',
    "cp: warning: source directory 'd' specified more than once\n",
    0,
  ],
  [
    'printf a > f; printf b > f~; cp -b f~ f; echo rc=$?',
    'rc=1\n',
    "cp: backing up 'f' might destroy source;  'f~' not copied\n",
    0,
  ],
  [
    'printf a > f; printf b > f.bak; cp -b -S .bak f.bak f; echo rc=$?',
    'rc=1\n',
    "cp: backing up 'f' might destroy source;  'f.bak' not copied\n",
    0,
  ],
  [
    'printf a > f; mkdir d; printf b > d/f; cp -b --backup=numbered d/f f; cp -b --backup=numbered d/f f; echo rc=$?; ls',
    'rc=0\nd\nf\nf.~1~\nf.~2~\n',
    '',
    0,
  ],
  [
    'mkdir d; printf a > d/f; printf z > e; cp -rbT d e; echo rc=$?; ls; cat e~',
    'rc=0\nd\ne\ne~\nz',
    '',
    0,
  ],
  [
    'mkdir d e; printf a > d/f; printf b > e/g; cp -rbT d e; echo rc=$?; ls; find e | sort',
    'rc=0\nd\ne\ne\ne/f\ne/g\n',
    '',
    0,
  ],
  [
    'printf a > f; mkdir e; cp -bT f e; echo rc=$?; ls',
    'rc=1\ne\nf\n',
    "cp: cannot create regular file 'e': Is a directory\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; ln -s . d/self; cp -rL d x; echo rc=$?',
    'rc=1\n',
    "cp: cannot copy cyclic symbolic link 'd/self'\n",
    0,
  ],
  ['printf a > f; cp -l f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['printf a > f; mkdir d; cp -l f d; echo rc=$?; cat d/f', 'rc=0\na', '', 0],
  [
    'printf a > f; printf b > g; cp -l f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create hard link 'g' to 'f': File exists\n",
    0,
  ],
  ['printf a > f; printf b > g; cp -lf f g; echo rc=$?; cat g', 'rc=0\na', '', 0],
  ['printf a > f; printf b > g; cp -lb f g; echo rc=$?; cat g g~', 'rc=0\nab', '', 0],
  [
    'printf a > f; cp -l -s f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot make both hard and symbolic links\nTry 'cp --help' for more information.\n",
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
// directory holding a directory m, which mirage mounts on its own; the
// hard-link rows were pinned with a tmpfs mounted at m. Mirrors test_cp.py.
it.each([
  ['printf a > f; cp -v f m/g; cat m/g', "'f' -> 'm/g'\na", '', 0],
  ['printf a > f; cp f m; cat m/f', 'a', '', 0],
  ['printf a > m/f; cp m/f g; cat g', 'a', '', 0],
  ['printf a > f; printf b > m/g; cp -n f m/g; cat m/g', 'b', '', 0],
  [
    'printf a > f; printf b > m/g; cp -i f m/g < /dev/null; echo rc=$?; cat m/g',
    'rc=1\nb',
    "cp: overwrite 'm/g'? ",
    0,
  ],
  ['printf a > f; printf b > m/g; echo y | cp -i f m/g; cat m/g', 'a', "cp: overwrite 'm/g'? ", 0],
  ['printf a > f; printf b > m/g; cp --backup f m/g; cat m/g m/g~', 'ab', '', 0],
  [
    'printf a > f; printf b > m/g; cp --backup=numbered f m/g; cp --backup=numbered f m/g; ls m',
    'g\ng.~1~\ng.~2~\n',
    '',
    0,
  ],
  [
    'printf a > f; printf b > m/g; cp -bv f m/g; echo rc=$?',
    "'f' -> 'm/g' (backup: 'm/g~')\nrc=0\n",
    '',
    0,
  ],
  ['printf a > f; printf b > m/g; cp -u f m/g; cat m/g', 'b', '', 0],
  ['printf new > f; touch -d 2000-01-01 m/g; cp -u f m/g; cat m/g', 'new', '', 0],
  [
    'printf a > f; printf b > m/g; cp --remove-destination -v f m/g; cat m/g',
    "removed 'm/g'\n'f' -> 'm/g'\na",
    '',
    0,
  ],
  ['printf a > f; chmod 600 f; cp -p f m/g; ls -l m/g | cut -c1-10', '-rw-------\n', '', 0],
  ['printf a > f; chmod 640 f; cp f m/g; ls -l m/g | cut -c1-10', '-rw-r-----\n', '', 0],
  [
    "printf a > f; touch -d 2001-02-03 f; cp -p f m/g; ls -l --time-style=+%F m/g | awk '{print $6}'",
    '2001-02-03\n',
    '',
    0,
  ],
  ['mkdir -p d/e; printf a > d/e/f; cp -r d m; ls -R m/d', 'm/d:\ne\n\nm/d/e:\nf\n', '', 0],
  [
    'mkdir -p d/e; printf a > d/e/f; cp -rv d m/d2',
    "'d' -> 'm/d2'\n'd/e' -> 'm/d2/e'\n'd/e/f' -> 'm/d2/e/f'\n",
    '',
    0,
  ],
  ['mkdir -p d/e; printf a > d/e/f; cp -a d m/d2; ls -R m/d2', 'm/d2:\ne\n\nm/d2/e:\nf\n', '', 0],
  ['mkdir -p d/e; printf a > d/e/f; ln -s e/f d/l; cp -a d m/d2; readlink m/d2/l', 'e/f\n', '', 0],
  [
    'mkdir -p d/e; printf a > d/e/f; ln -s e/f d/l; cp -rL d m/d2; ls -l m/d2/l | cut -c1; cat m/d2/l',
    '-\na',
    '',
    0,
  ],
  ['mkdir -p d/e; printf a > d/e/f; ln -s e/f d/l; cp -r d m/d2; readlink m/d2/l', 'e/f\n', '', 0],
  ['mkdir -p d; printf a > d/f; mkdir -p m/d; printf b > m/d/f; cp -rn d m; cat m/d/f', 'b', '', 0],
  ['mkdir -p d; printf a > d/f; mkdir -p m/d; printf b > m/d/f; cp -r d m; cat m/d/f', 'a', '', 0],
  [
    'mkdir -p d; printf a > d/f; mkdir -p m/d; printf b > m/d/f; cp -rb d m; ls m/d; cat m/d/f',
    'f\nf~\na',
    '',
    0,
  ],
  [
    'mkdir -p d; printf a > d/f; mkdir -p m/d; printf b > m/d/f; cp -rv --backup=numbered d m; ls m/d',
    "'d/f' -> 'm/d/f' (backup: 'm/d/f.~1~')\nf\nf.~1~\n",
    '',
    0,
  ],
  ['mkdir -p d; printf a > d/f; mkdir -p m/d; printf b > m/d/f; cp -ru d m; cat m/d/f', 'b', '', 0],
  [
    'mkdir -p d; printf a > d/f; mkdir -p m/d/f; cp -r d m; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'm/d/f' with non-directory 'd/f'\n",
    0,
  ],
  [
    'mkdir -p d/f; mkdir -p m/d; printf b > m/d/f; cp -r d m; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite non-directory 'm/d/f' with directory 'd/f'\n",
    0,
  ],
  [
    'mkdir -p d; printf a > d/f; mkdir -p m/d; ln -s nope m/d/f; cp -r d m; echo rc=$?',
    'rc=1\n',
    "cp: not writing through dangling symlink 'm/d/f'\n",
    0,
  ],
  [
    'mkdir -p d; printf a > d/f; mkdir -p m/d; ln -s nope m/d/f; cp -rb d m; echo rc=$?; ls m/d',
    'rc=0\nf\nf~\n',
    '',
    0,
  ],
  [
    'mkdir -p d; printf a > d/f; mkdir -p m/d; ln -s nope m/d/f; cp -r --remove-destination d m; echo rc=$?; cat m/d/f',
    'rc=0\na',
    '',
    0,
  ],
  [
    'mkdir -p d; printf a > d/f; mkdir -p m/d; printf b > m/g; ln -s ../g m/d/f; cp -r d m; echo rc=$?; cat m/g',
    'rc=0\na',
    '',
    0,
  ],
  [
    'mkdir -p d; printf a > d/f; mkdir -p m/d; printf b > m/g; ln -s ../g m/d/f; cp -rb d m; echo rc=$?; cat m/g; ls m/d',
    'rc=0\nbf\nf~\n',
    '',
    0,
  ],
  [
    "mkdir -p d; printf a > d/f; mkdir -p m/d; printf b > m/d/f; printf 'n\\n' | cp -ri d m; echo rc=$?; cat m/d/f",
    'rc=1\nb',
    "cp: overwrite 'm/d/f'? ",
    0,
  ],
  [
    "mkdir -p d; printf a > d/f; mkdir -p m/d; printf b > m/d/f; printf 'y\\n' | cp -ri d m; echo rc=$?; cat m/d/f",
    'rc=0\na',
    "cp: overwrite 'm/d/f'? ",
    0,
  ],
  [
    'mkdir -p d; printf a > d/f; printf b > m/d; cp -r d m; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite non-directory 'm/d' with directory 'd'\n",
    0,
  ],
  [
    'mkdir -p d; printf a > d/f; printf b > m/d; cp -rb d m; echo rc=$?; ls m',
    'rc=0\nd\nd~\n',
    '',
    0,
  ],
  [
    'printf a > f; mkdir -p m/f; cp f m; echo rc=$?',
    'rc=1\n',
    "cp: cannot overwrite directory 'm/f' with non-directory 'f'\n",
    0,
  ],
  [
    'printf a > f; mkdir -p m/f; cp -b f m; echo rc=$?',
    'rc=1\n',
    "cp: cannot create regular file 'm/f': Is a directory\n",
    0,
  ],
  [
    'printf a > f; ln -s nope m/g; cp f m/g; echo rc=$?',
    'rc=1\n',
    "cp: not writing through dangling symlink 'm/g'\n",
    0,
  ],
  ['printf a > f; ln -s nope m/g; cp -b f m/g; echo rc=$?; ls m', 'rc=0\ng\ng~\n', '', 0],
  [
    'printf a > f; ln -s nope m/g; cp --remove-destination f m/g; echo rc=$?; cat m/g',
    'rc=0\na',
    '',
    0,
  ],
  ['printf a > f; printf b > g; ln -s ../g m/l; cp f m/l; echo rc=$?; cat g', 'rc=0\na', '', 0],
  [
    'printf a > f; printf b > g; ln -s ../g m/l; cp -b f m/l; echo rc=$?; cat g; ls m',
    'rc=0\nbl\nl~\n',
    '',
    0,
  ],
  ['printf a > f; cp -s /data/f m/s; readlink m/s; cat m/s', '/data/f\na', '', 0],
  [
    'mkdir -p a/b; printf a > a/b/f; cp --parents a/b/f m; ls -R m',
    'm:\na\n\nm/a:\nb\n\nm/a/b:\nf\n',
    '',
    0,
  ],
  [
    'mkdir -p a/b; printf a > a/b/f; cp -r --parents a/b m; ls -R m',
    'm:\na\n\nm/a:\nb\n\nm/a/b:\nf\n',
    '',
    0,
  ],
  ['printf a > f; cp --attributes-only f m/g; wc -c < m/g', '0\n', '', 0],
  ['printf a > f; printf bb > m/g; cp --attributes-only f m/g; cat m/g', 'bb', '', 0],
  ['mkdir -p d; printf a > d/f; cp -r --attributes-only d m; wc -c < m/d/f', '0\n', '', 0],
  [
    'printf a > f; cp f nope m; echo rc=$?; ls m',
    'rc=1\nf\n',
    "cp: cannot stat 'nope': No such file or directory\n",
    0,
  ],
  [
    'printf a > f; cp f m/nope/g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create regular file 'm/nope/g': No such file or directory\n",
    0,
  ],
  ['mkdir d; cp d m; echo rc=$?', 'rc=1\n', "cp: -r not specified; omitting directory 'd'\n", 0],
  [
    'mkdir -p d; cp -r d m/d/sub; echo rc=$?',
    'rc=1\n',
    "cp: cannot create directory 'm/d/sub': No such file or directory\n",
    0,
  ],
  [
    'printf a > f; cp f f m; echo rc=$?; ls m',
    'rc=0\nf\n',
    "cp: warning: source file 'f' specified more than once\n",
    0,
  ],
  [
    'mkdir -p a b; printf 1 > a/x; printf 2 > b/x; cp a/x b/x m; echo rc=$?; cat m/x',
    'rc=1\n1',
    "cp: will not overwrite just-created 'm/x' with 'b/x'\n",
    0,
  ],
  [
    'mkdir -p d/e; printf a > d/e/f; ln -s . d/e/self; cp -rL d m/x; echo rc=$?',
    'rc=1\n',
    "cp: cannot copy cyclic symbolic link 'd/e/self'\n",
    0,
  ],
  [
    'mkdir -p d; ln -s nope d/l; cp -rL d m/x; echo rc=$?',
    'rc=1\n',
    "cp: cannot stat 'd/l': No such file or directory\n",
    0,
  ],
  ['printf a > m/f; ln -s m/f l; cp l g; cat g', 'a', '', 0],
  ['printf a > m/f; ln -s m/f l; cp -P l g; readlink g', 'm/f\n', '', 0],
  ['mkdir -p m/d; printf a > m/d/f; ln -s m/d ld; cp -rH ld x; ls x', 'f\n', '', 0],
  ['mkdir -p m/d; printf a > m/d/f; ln -s m/d ld; cp -r ld x; ls -l x | cut -c1', 'l\n', '', 0],
  [
    'printf a > f; cp -l f m/g; echo rc=$?; ls m',
    'rc=1\n',
    "cp: cannot create hard link 'm/g' to 'f': Invalid cross-device link\n",
    0,
  ],
  [
    'printf a > f; cp -lv f m/g; echo rc=$?',
    "'f' -> 'm/g'\nrc=1\n",
    "cp: cannot create hard link 'm/g' to 'f': Invalid cross-device link\n",
    0,
  ],
  [
    'printf a > f; printf b > m/g; cp -l f m/g; echo rc=$?; cat m/g',
    'rc=1\nb',
    "cp: cannot create hard link 'm/g' to 'f': File exists\n",
    0,
  ],
  [
    'printf a > f; printf b > m/g; cp -lf f m/g; echo rc=$?; cat m/g',
    'rc=1\nb',
    "cp: cannot create hard link 'm/g' to 'f': Invalid cross-device link\n",
    0,
  ],
  [
    'printf a > f; printf b > m/g; cp -l --remove-destination f m/g; echo rc=$?; ls m',
    'rc=1\n',
    "cp: cannot create hard link 'm/g' to 'f': Invalid cross-device link\n",
    0,
  ],
  [
    'printf a > f; printf b > m/g; cp -lb f m/g; echo rc=$?; ls m',
    'rc=1\ng\n',
    "cp: cannot create hard link 'm/g' to 'f': Invalid cross-device link\n",
    0,
  ],
  ['printf a > f; printf b > m/g; cp -ln f m/g; echo rc=$?; cat m/g', 'rc=0\nb', '', 0],
  [
    'mkdir d; printf a > d/f; cp -rl d m; echo rc=$?; ls -R m',
    'rc=1\nm:\nd\n\nm/d:\n',
    "cp: cannot create hard link 'm/d/f' to 'd/f': Invalid cross-device link\n",
    0,
  ],
  [
    'mkdir d; printf a > d/f; cp -rlv d m; echo rc=$?',
    "'d' -> 'm/d'\n'd/f' -> 'm/d/f'\nrc=1\n",
    "cp: cannot create hard link 'm/d/f' to 'd/f': Invalid cross-device link\n",
    0,
  ],
  [
    'printf a > m/f; cp -l m/f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create hard link 'g' to 'm/f': Invalid cross-device link\n",
    0,
  ],
  ['mkdir d; printf a > d/f; cp -rx d m; echo rc=$?; ls -R m', 'rc=0\nm:\nd\n\nm/d:\nf\n', '', 0],
  [
    "printf a > f; chmod 640 f; touch -d '2000-01-02 03:04:05' f; cp -a f m/g; stat -c '%a %Y' m/g",
    '640 946782245\n',
    '',
    0,
  ],
  [
    "printf a > f; chmod 640 f; touch -d '2000-01-02 03:04:05' f; cp -p f m/g; stat -c '%a %Y' m/g",
    '640 946782245\n',
    '',
    0,
  ],
  [
    "printf a > f; chmod 640 f; touch -d '2000-01-02 03:04:05' f; cp --preserve=mode f m/g; stat -c '%a' m/g",
    '640\n',
    '',
    0,
  ],
  [
    "printf a > f; chmod 640 f; touch -d '2000-01-02 03:04:05' f; cp --preserve=timestamps f m/g; stat -c '%Y' m/g",
    '946782245\n',
    '',
    0,
  ],
  ["printf a > f; chmod 640 f; cp --preserve=all f m/g; stat -c '%a' m/g", '640\n', '', 0],
  [
    "mkdir -p d/e; printf a > d/e/f; chmod 750 d/e; touch -d '2000-01-02 03:04:05' d/e/f d/e d; cp -a d m; stat -c '%a %Y %n' m/d m/d/e m/d/e/f",
    '755 946782245 m/d\n750 946782245 m/d/e\n644 946782245 m/d/e/f\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf a > d/e/f; chmod 700 d/e; cp -r d m; stat -c '%a %n' m/d/e",
    '700 m/d/e\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; printf a > d/e/f; chmod 700 d/e; cp -rp d m; stat -c '%a %n' m/d/e",
    '700 m/d/e\n',
    '',
    0,
  ],
  ["printf a > f; cp --attributes-only -p f m/g; stat -c '%s' m/g", '0\n', '', 0],
  ['printf a > f; printf bb > m/g; cp -p --attributes-only f m/g; cat m/g', 'bb', '', 0],
  ['mkdir d; printf a > d/f; cp -a --attributes-only d m; wc -c < m/d/f', '0\n', '', 0],
  [
    'mkdir -p d/s; printf a > d/s/f; cp -r --parents d/s m; ls -R m',
    'm:\nd\n\nm/d:\ns\n\nm/d/s:\nf\n',
    '',
    0,
  ],
  [
    'printf a > f; cp -v --backup=simple f m/g; cp -v --backup=simple f m/g; ls m',
    "'f' -> 'm/g'\n'f' -> 'm/g' (backup: 'm/g~')\ng\ng~\n",
    '',
    0,
  ],
  ['mkdir d; printf a > d/f; printf b > m/d; cp -rb d m; ls m', 'd\nd~\n', '', 0],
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
// refusals; here the mount refuses the same calls instead. Mirrors test_cp.py.
it.each([
  [
    [
      ['read', '/f', 'EACCES'],
      ['copy', '/f', 'EACCES'],
    ],
    'printf a > f; cp f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [
      ['read', '/f', 'EACCES'],
      ['copy', '/f', 'EACCES'],
    ],
    'printf a > f; cp -v f g; echo rc=$?',
    "'f' -> 'g'\nrc=1\n",
    "cp: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [
      ['read', '/f', 'EACCES'],
      ['copy', '/f', 'EACCES'],
    ],
    'printf a > f; printf b > h; cp f h g 2>&1; mkdir g; cp f h g; echo rc=$?; cat g/h',
    "cp: target 'g': No such file or directory\nrc=1\nb",
    "cp: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [
      ['write', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
      ['copy_to', '/d/g', 'EACCES'],
    ],
    'mkdir d; printf a > f; cp f d/g; echo rc=$?',
    'rc=1\n',
    "cp: cannot create regular file 'd/g': Permission denied\n",
    0,
  ],
  [
    [
      ['write', '/g', 'EACCES'],
      ['copy_to', '/g', 'EACCES'],
      ['truncate', '/g', 'EACCES'],
    ],
    'printf a > f; printf b > h; mv h g; cp f g; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: cannot create regular file 'g': Permission denied\n",
    0,
  ],
  [
    [['readdir', '/d/e', 'EACCES']],
    'mkdir -p d/e; printf a > d/e/f; printf b > d/g; cp -r d x; echo rc=$?; cat x/g',
    'rc=1\nb',
    "cp: cannot access 'd/e': Permission denied\n",
    0,
  ],
  [
    [['mkdir', '/x/e', 'EACCES']],
    'mkdir -p d/e x; printf a > d/e/f; cp -r d/e x; echo rc=$?',
    'rc=1\n',
    "cp: cannot create directory 'x/e': Permission denied\n",
    0,
  ],
  [
    [
      ['read', '/d/f', 'EACCES'],
      ['copy', '/d/f', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; printf b > d/g; cp -r d x; echo rc=$?; ls x',
    'rc=1\ng\n',
    "cp: cannot open 'd/f' for reading: Permission denied\n",
    0,
  ],
  [
    [
      ['read', '/d/f', 'EACCES'],
      ['copy', '/d/f', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; printf b > d/g; cp -rv d x; echo rc=$?',
    "'d' -> 'x'\n'd/f' -> 'x/f'\n'd/g' -> 'x/g'\nrc=1\n",
    "cp: cannot open 'd/f' for reading: Permission denied\n",
    0,
  ],
  [
    [
      ['read', '/d/f', 'EACCES'],
      ['copy', '/d/f', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; cp -a d x; echo rc=$?; ls x',
    'rc=1\n',
    "cp: cannot open 'd/f' for reading: Permission denied\n",
    0,
  ],
  [
    [
      ['write', '/x/f', 'EACCES'],
      ['copy_to', '/x/f', 'EACCES'],
      ['create', '/x/f', 'EACCES'],
    ],
    'mkdir d x; printf a > d/f; cp d/f x/; echo rc=$?',
    'rc=1\n',
    "cp: cannot create regular file 'x/f': Permission denied\n",
    0,
  ],
  [
    [
      ['write', '/x/d/f', 'EACCES'],
      ['copy_to', '/x/d/f', 'EACCES'],
      ['create', '/x/d/f', 'EACCES'],
    ],
    'mkdir -p d x/d; printf a > d/f; cp -r d x; echo rc=$?',
    'rc=1\n',
    "cp: cannot create regular file 'x/d/f': Permission denied\n",
    0,
  ],
  [
    [
      ['write', '/g', 'EACCES'],
      ['copy_to', '/g', 'EACCES'],
      ['truncate', '/g', 'EACCES'],
    ],
    'printf a > f; printf b > h; mv h g; cp -f f g; echo rc=$?; cat g',
    'rc=0\na',
    '',
    0,
  ],
  [
    [
      ['write', '/g', 'EACCES'],
      ['copy_to', '/g', 'EACCES'],
      ['truncate', '/g', 'EACCES'],
    ],
    'printf a > f; printf b > h; mv h g; cp -u f g; echo rc=$?; cat g',
    'rc=0\nb',
    '',
    0,
  ],
  [
    [
      ['write', '/g', 'EACCES'],
      ['copy_to', '/g', 'EACCES'],
      ['truncate', '/g', 'EACCES'],
    ],
    'printf a > f; printf b > h; mv h g; cp -n f g; echo rc=$?; cat g',
    'rc=0\nb',
    '',
    0,
  ],
  [
    [
      ['write', '/g', 'EACCES'],
      ['copy_to', '/g', 'EACCES'],
      ['truncate', '/g', 'EACCES'],
    ],
    'printf a > f; printf b > h; mv h g; cp -b f g; echo rc=$?; cat g; ls',
    'rc=0\naf\ng\ng~\n',
    '',
    0,
  ],
  [
    [
      ['write', '/d/g', 'EACCES'],
      ['copy_to', '/d/g', 'EACCES'],
      ['truncate', '/d/g', 'EACCES'],
      ['unlink', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
    ],
    'mkdir d; printf a > f; printf b > h; mv h d/g; cp -f f d/g; echo rc=$?',
    'rc=1\n',
    "cp: cannot remove 'd/g': Permission denied\n",
    0,
  ],
  [
    [
      ['read', '/f', 'EACCES'],
      ['copy', '/f', 'EACCES'],
    ],
    'printf a > f; printf b > g; cp -v f g h 2>&1; mkdir x; cp -v f g x; echo rc=$?',
    "cp: target 'h': No such file or directory\n'f' -> 'x/f'\n'g' -> 'x/g'\nrc=1\n",
    "cp: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [
      ['read', '/f', 'EACCES'],
      ['copy', '/f', 'EACCES'],
    ],
    'printf a > f; cp -p f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [
      ['read', '/f', 'EACCES'],
      ['copy', '/f', 'EACCES'],
    ],
    'printf a > f; cp --preserve=all f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot open 'f' for reading: Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['copy', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > d/f; test -e .arm; cp d/f g; echo rc=$?',
    'rc=1\n',
    "cp: cannot stat 'd/f': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/g', 'EACCES'],
      ['write', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
      ['copy_to', '/d/g', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > f; test -e .arm; cp f d/g; echo rc=$?',
    'rc=1\n',
    "cp: cannot stat 'd/g': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/g', 'EACCES'],
      ['write', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
      ['copy_to', '/d/g', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > f; test -e .arm; cp -u f d/g; echo rc=$?',
    'rc=1\n',
    "cp: cannot stat 'd/g': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/g', 'EACCES'],
      ['write', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
      ['copy_to', '/d/g', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > f; test -e .arm; cp -n f d/g; echo rc=$?',
    'rc=1\n',
    "cp: cannot stat 'd/g': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > d/f; test -e .arm; cp -r d x; echo rc=$?',
    'rc=1\n',
    "cp: cannot access 'd': Permission denied\n",
    0,
  ],
  [
    [
      ['unlink', '/d/g', 'EACCES'],
      ['write', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
      ['copy_to', '/d/g', 'EACCES'],
      ['truncate', '/d/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > f; printf b >> d/g; test -e .arm; cp --remove-destination f d/g; echo rc=$?',
    'rc=1\n',
    "cp: cannot remove 'd/g': Permission denied\n",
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
      ['write', '/d/g', 'EACCES'],
      ['copy_to', '/d/g', 'EACCES'],
      ['truncate', '/d/g', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d; printf a > f; printf b >> d/g; test -e .arm; cp -b f d/g; echo rc=$?; ls d',
    'rc=1\ng\n',
    "cp: cannot backup 'd/g': Permission denied\n",
    0,
  ],
  [
    [['rename', '/g', 'ENOTSUP']],
    'printf a > f; printf b > g; cp -b f g; echo rc=$?; cat g g~',
    'rc=0\nab',
    '',
    0,
  ],
  [
    [['rename', '/g', 'ENOTSUP']],
    'printf a > f; printf b > g; cp -bv f g; echo rc=$?; cat g g~',
    "'f' -> 'g' (backup: 'g~')\nrc=0\nab",
    '',
    0,
  ],
  [
    [
      ['mkdir', '/x/d', 'EACCES'],
      ['create', '/x/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir -p d x; printf a > d/f; test -e .arm; cp --parents d/f x; echo rc=$?',
    'rc=1\n',
    "cp: cannot make directory 'x/d': Permission denied\n",
    0,
  ],
  [
    [
      ['write', '/g', 'EACCES'],
      ['copy_to', '/g', 'EACCES'],
      ['truncate', '/g', 'EACCES'],
    ],
    'printf b >> g; printf new | cp -f /dev/stdin g; echo rc=$?; cat g',
    'rc=0\nnew',
    '',
    0,
  ],
  [
    [
      ['write', '/g', 'EACCES'],
      ['copy_to', '/g', 'EACCES'],
      ['truncate', '/g', 'EACCES'],
    ],
    'printf b >> g; printf new | cp /dev/stdin g; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: cannot create regular file 'g': Permission denied\n",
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

// A copy from another mount goes through transferFile. GNU's -f does not
// depend on the device: these are the outputs coreutils 9.7 gives an
// unprivileged user on one device, each refusal made there by a chmod and here
// by the mount. Mirrors test_cp_f_across_mounts_removes_a_refused_destination.
it.each([
  [
    [
      ['write', '/g', 'EACCES'],
      ['copy_to', '/g', 'EACCES'],
      ['truncate', '/g', 'EACCES'],
    ],
    'printf a > m/f; printf b >> g; cp -f m/f g; echo rc=$?; cat g',
    'rc=0\na',
    '',
    0,
  ],
  [
    [
      ['write', '/g', 'EACCES'],
      ['copy_to', '/g', 'EACCES'],
      ['truncate', '/g', 'EACCES'],
    ],
    'printf a > m/f; printf b >> g; cp m/f g; echo rc=$?; cat g',
    'rc=1\nb',
    "cp: cannot create regular file 'g': Permission denied\n",
    0,
  ],
  [
    [
      ['write', '/d/g', 'EACCES'],
      ['copy_to', '/d/g', 'EACCES'],
      ['truncate', '/d/g', 'EACCES'],
      ['unlink', '/d/g', 'EACCES'],
      ['create', '/d/g', 'EACCES'],
    ],
    'mkdir d; printf a > m/f; printf b >> d/g; cp -f m/f d/g; echo rc=$?',
    'rc=1\n',
    "cp: cannot remove 'd/g': Permission denied\n",
    0,
  ],
  [
    [
      ['write', '/d/n', 'EACCES'],
      ['copy_to', '/d/n', 'EACCES'],
      ['create', '/d/n', 'EACCES'],
    ],
    'mkdir d; printf a > m/f; cp -f m/f d/n; echo rc=$?',
    'rc=1\n',
    "cp: cannot create regular file 'd/n': Permission denied\n",
    0,
  ],
] as const)(
  '-f across mounts answers %j for %s as GNU does',
  async (faults, line, stdout, stderr, status) => {
    const ws = new Workspace(
      { '/data': new FaultRAM(faults), '/data/m': new RAMVFS() },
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
  },
)

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory: /dev/stdin is root's link to /proc/self/fd/0, and /dev/fd/0 the
// owner's link to what the descriptor has open, gone with none open.
it.each([
  ['echo hi > f; cp -P /dev/fd/0 y < f; echo rc=$?; readlink y', 'rc=0\n/data/f\n', '', 0],
] as [string, string, string, number][])(
  'cp sees the stdin names in %s as Linux links',
  async (line, stdout, stderr, status) => {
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
  },
)
