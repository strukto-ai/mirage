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

import { readFileSync } from 'node:fs'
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
  walk,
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
import type { RAMState } from '../../../core/ram/client.ts'
import { VFS } from '../../../vfs/base.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { stderrStr, stdoutStr } from '../../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { subtreeWalk } from '../../../workspace/planner/walk.ts'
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
  const find = (p: PathSpec, options: { type: 'f' | 'd' }): Promise<string[]> => {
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

  it('copies a tree wanted cloned entry by entry', async () => {
    // No store clones a file, so a tree --reflink=always copies is never the
    // store's one-call copy: its directories are made and each file is
    // refused.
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
      cpFlags({ recursive: true, reflink: 'always' }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      dispatch,
    )
    expect([used, io.exitCode]).toEqual([false, 1])
    expect(new TextDecoder().decode(io.stderr as Uint8Array)).toBe(
      "cp: failed to clone '/c/f.txt' from '/t/f.txt': Operation not supported\n",
    )
    expect([dirs.has('/c'), files.has('/c/f.txt')]).toEqual([true, false])
  })

  it.each([walkDeclined, enotsup])(
    'copies entry by entry when the dirCopy is declined (%o)',
    async (refuse) => {
      // The dispatcher may turn a one-call tree copy down (a link below the
      // destination), and a backend may be unable to make it in one call; the
      // copy then goes per entry, directories included.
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
class CopyOnly extends VFS<RAMState> {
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
    super({ name: 'copyonly', client: ram.client })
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

type CopyCase = [line: string, stdout: string, stderr: string, status: number]
type RefusalCase = [faults: ConstructorParameters<typeof FaultRAM>[0], ...CopyCase]

const copyCases = JSON.parse(
  readFileSync(
    new URL('../../../../../../../integ/fixtures/commands/cp.json', import.meta.url),
    'utf8',
  ),
) as {
  single_mount: CopyCase[]
  cross_mount: CopyCase[]
  refusals: RefusalCase[]
  cross_mount_refusals: RefusalCase[]
  stdin_links: CopyCase[]
}

async function checkCopyCase(
  ws: Workspace,
  [line, stdout, stderr, status]: CopyCase,
): Promise<void> {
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
}

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_cp.py.
it.each(copyCases.single_mount)('answers %s as GNU coreutils does', async (...row) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  await checkCopyCase(ws, row)
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory holding a directory m, which mirage mounts on its own; the
// hard-link rows were pinned with a tmpfs mounted at m. Mirrors test_cp.py.
it.each(copyCases.cross_mount)('answers %s across mounts as GNU coreutils does', async (...row) => {
  const ws = new Workspace(
    { '/data': new RAMVFS(), '/data/m': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  await checkCopyCase(ws, row)
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_cp.py.
it.each(copyCases.refusals)('refuses %j for %s as GNU does', async (faults, ...row) => {
  const ws = new Workspace({ '/data': new FaultRAM(faults) }, { mode: MountMode.WRITE })
  await checkCopyCase(ws, row)
})

// A copy from another mount goes through transferFile. GNU's -f does not
// depend on the device: these are the outputs coreutils 9.7 gives an
// unprivileged user on one device, each refusal made there by a chmod and here
// by the mount. Mirrors test_cp_f_across_mounts_removes_a_refused_destination.
it.each(copyCases.cross_mount_refusals)(
  '-f across mounts answers %j for %s as GNU does',
  async (faults, ...row) => {
    const ws = new Workspace(
      { '/data': new FaultRAM(faults), '/data/m': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    await checkCopyCase(ws, row)
  },
)

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory: /dev/stdin is root's link to /proc/self/fd/0, and /dev/fd/0 the
// owner's link to what the descriptor has open, gone with none open.
it.each(copyCases.stdin_links)('cp sees the stdin names in %s as Linux links', async (...row) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  await checkCopyCase(ws, row)
})

it('lists no more folders together than the mount of each reads', async () => {
  // /t/n is a mount below /t whose store reads one folder at a time.
  const folders: Record<string, string[]> = {
    '/t': ['/t/a/', '/t/b/', '/t/c/', '/t/n/'],
    '/t/n': ['/t/n/x/', '/t/n/y/', '/t/n/z/'],
  }
  const rounds: string[][] = [[]]
  const entries = await walk(
    async (path) => {
      rounds.at(-1)?.push(path.virtual)
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (rounds.at(-1)?.length !== 0) rounds.push([])
      return folders[path.virtual] ?? []
    },
    (path) =>
      Promise.resolve(
        new FileStat({
          name: path.virtual.slice(path.virtual.lastIndexOf('/') + 1),
          type: FileType.DIRECTORY,
        }),
      ),
    PathSpec.fromStrPath('/t'),
    'cp',
    undefined,
    undefined,
    (path) => (path.startsWith('/t/n') ? 1 : 8),
  )
  expect(entries).toHaveLength(8)
  expect(rounds.slice(0, -1)).toEqual([
    ['/t'],
    ['/t/a', '/t/b', '/t/c'],
    ['/t/n'],
    ['/t/n/x'],
    ['/t/n/y'],
    ['/t/n/z'],
  ])
})

it.each([false, true])(
  'stops before a child stat when a listing finishes after cancellation (subtree: %s)',
  async (subtree) => {
    const { stat, strategy } = makePrimitive(new Map(), new Set(['/a', '/b', '/dst']), {})
    const failure = new Error('first walk failed')
    let started!: () => void
    const listing = new Promise<void>((resolve) => {
      started = resolve
    })
    let finish!: (names: string[]) => void
    const pending = new Promise<string[]>((resolve) => {
      finish = resolve
    })
    const readdir: ReaddirFn = async (path) => {
      if (path.virtual === '/a') {
        await listing
        throw failure
      }
      started()
      return pending
    }
    const children: string[] = []
    const look: StatFn = (path) => {
      if (path.virtual.startsWith('/b/')) children.push(path.virtual)
      return stat(path)
    }
    const copy = cpGeneric(
      [spec('/a'), spec('/b'), spec('/dst')],
      look,
      { ...strategy, readdir },
      cpFlags({ recursive: true }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => 2,
      undefined,
      subtree
        ? () => subtreeWalk(() => Promise.resolve(null), readdir, look, undefined)
        : undefined,
    )
    await expect(copy).rejects.toBe(failure)
    finish(['/b/late'])
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(children).toEqual([])
  },
)

it('reports a failed folder without waiting for later ones', async () => {
  const walked = walk(
    (path) => {
      if (path.virtual === '/t') return Promise.resolve(['/t/a/', '/t/b/', '/t/c/'])
      if (path.virtual === '/t/a') return Promise.reject(new Error('Input/output error'))
      if (path.virtual === '/t/b') return Promise.reject(new Error("a later folder's error"))
      return new Promise<string[]>(() => undefined)
    },
    (path) =>
      Promise.resolve(
        new FileStat({
          name: path.virtual.slice(path.virtual.lastIndexOf('/') + 1),
          type: FileType.DIRECTORY,
        }),
      ),
    PathSpec.fromStrPath('/t'),
    'cp',
    undefined,
    undefined,
    () => 8,
  )
  await expect(walked).rejects.toThrow('Input/output error')
})

it('goes on past a refused folder in order', async () => {
  const errors: string[] = []
  const entries = await walk(
    (path) => {
      if (path.virtual === '/t') return Promise.resolve(['/t/a/', '/t/b/', '/t/c/'])
      if (path.virtual === '/t/b') return Promise.reject(eacces(path.virtual))
      return Promise.resolve([`${path.virtual}/f`])
    },
    (path) =>
      Promise.resolve(
        new FileStat({
          name: path.virtual.slice(path.virtual.lastIndexOf('/') + 1),
          type: path.virtual.endsWith('f') ? FileType.FILE : FileType.DIRECTORY,
        }),
      ),
    PathSpec.fromStrPath('/t'),
    'cp',
    errors,
    undefined,
    () => 8,
  )
  expect(entries.map(({ path }) => path)).toEqual([
    '/t',
    '/t/a',
    '/t/b',
    '/t/c',
    '/t/a/f',
    '/t/c/f',
  ])
  expect(errors).toEqual(["cp: cannot access '/t/b': Permission denied"])
})
