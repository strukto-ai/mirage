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

import {
  keyOf,
  specOf,
  makeBackend,
  runCp,
  runPrimitive,
} from '../../../../../tests/fixtures/copy_strategies.ts'
import { materialize, type ByteSource, IOResult } from '../../../../io/types.ts'
import { describe, expect, it } from 'vitest'
import {
  FileStat,
  FileType,
  LINK_TARGET_KEY,
  MountMode,
  type PathSpec,
  type PrimitiveCopy,
  type ReaddirFn,
} from '../../../../types.ts'
import { eacces, enoent, enotsup, walkDeclined } from '../../../../errors/fs.ts'
import { cpGeneric } from './cp.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { type TransferLinks, cpFlags } from './types.ts'

const DEC = new TextDecoder()

function rootReaddir(files: Map<string, Uint8Array>, dirs: Set<string>): ReaddirFn {
  return (p: PathSpec) => {
    const base = keyOf(p) !== '/' ? keyOf(p) + '/' : '/'
    const children = new Set<string>()
    for (const k of [...files.keys(), ...dirs]) {
      if (k.startsWith(base) && k !== keyOf(p)) {
        children.add(base + (k.slice(base.length).split('/')[0] ?? ''))
      }
    }
    return Promise.resolve([...children].sort())
  }
}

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
      await runCp(files, new Set(), ['/a.txt', '/b.txt'], {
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

// Backend whose find honors `type` and whose mkdir records directories.
function typedBackend(files: Map<string, Uint8Array>, dirs: Set<string>) {
  const { stat, copy } = makeBackend(files, dirs)
  const find = (p: PathSpec, options: { type: 'f' | 'd' }): Promise<string[]> => {
    const base = keyOf(p) + '/'
    const source = options.type === 'd' ? [...dirs] : [...files.keys()]
    return Promise.resolve(source.filter((k) => k.startsWith(base)).sort())
  }
  const mkdir = (p: PathSpec): Promise<void> => {
    dirs.add(keyOf(p))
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
      const base = keyOf(p) + '/'
      const source = options.type === 'd' ? [...dirs] : [...files.keys()]
      return Promise.resolve(
        source.filter((k) => k.startsWith(base) && !k.startsWith('/t/locked/')).sort(),
      )
    }
    const [, io] = await cpGeneric(
      ['/t', '/c'].map(specOf),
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
      ['/t', '/c'].map(specOf),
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
        dirs.add(keyOf(dst))
        return Promise.resolve()
      }
      const [, io] = await cpGeneric(
        ['/t', '/c'].map(specOf),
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
      dirs.add(keyOf(dst))
      return Promise.resolve()
    }
    const dispatch: DispatchFn = () => Promise.resolve([null, new IOResult()])
    const [, io] = await cpGeneric(
      ['/t', '/c'].map(specOf),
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
      dirs.add(keyOf(dst))
      return Promise.resolve()
    }
    const dispatch: DispatchFn = () => Promise.resolve([null, new IOResult()])
    const [, io] = await cpGeneric(
      ['/t', '/c'].map(specOf),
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
        ['/t', '/c'].map(specOf),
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
      if (keyOf(dst) === '/c/t') return Promise.reject(eacces(dst))
      dirs.add(keyOf(dst))
      return Promise.resolve()
    }
    const [, io] = await cpGeneric(
      ['/t', '/u', '/c'].map(specOf),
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
      keyOf(dst) === '/c/a.txt' ? Promise.reject(eacces(dst)) : copy(src, dst)
    const [, io] = await cpGeneric(
      ['/t', '/c'].map(specOf),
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
    const [, io] = await runCp(files, new Set(), ['/a.txt', '/b.txt'], {
      flags: cpFlags({ backup: 'numbered' }),
      readdir: () => Promise.reject(enotsup('ram', 'readdir', '/')),
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toContain("cp: cannot backup '/b.txt': Operation not supported")
    expect(files.get('/b.txt')).toEqual(new Uint8Array([79]))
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
            targetStat: (path) => stat(specOf(links.get(path) ?? path)),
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
          [specOf('/src'), specOf('/dst')],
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
