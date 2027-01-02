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

import { describe, expect, it, vi } from 'vitest'
import { ScriptedMachine } from '../../../../tests/fixtures/machine.ts'
import { FakeFiles, run } from '../../../../tests/fixtures/machine_files.ts'
import { setMountGate } from '../../../context/session_context.ts'
import { CommandTimeoutError } from '../../../errors/types.ts'
import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import { SessionProfile } from '../../../policy/profile.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { FaultRAM, readers } from '../../../test-utils.ts'
import type { LsIndicator, LsLinkMode } from '../../../types.ts'
import { type FileEntry, FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { mountedPath, mountKey } from '../../../utils/key_prefix.ts'
import { rstripSlash } from '../../../stdlib/str.ts'
import { concat } from '../../../stdlib/bytes.ts'
import { MachineVFS } from '../../../vfs/machine/machine.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Files } from '../../../workspace/files.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../types.ts'
import { UsageError } from '../../errors.ts'
import { specOf } from '../../spec/builtins.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { type FlagValue } from '../../spec/types.ts'
import {
  exitStatusFor,
  ignored,
  laidOut,
  linkMode,
  LS_FAILURE,
  LS_MINOR_PROBLEM,
  LS_OK,
  lsGeneric,
  nameWidths,
  parseFlags,
  sortByVersion,
  typeIndicator,
  type ShortRow,
} from './ls.ts'

const DEC = new TextDecoder()

it.each(['ls /', 'ls / /workspace', 'ls -l /'])('lists a machine mount with %s', async (line) => {
  const machine = new ScriptedMachine('box', new FakeFiles().answer)
  const ws = new Workspace(
    {
      '/': new RAMVFS(),
      '/workspace': new RAMVFS(),
      '/tmp': new MachineVFS({ root: '/tmp' }),
      '/.dotmount': new MachineVFS({ root: '/dev' }),
    },
    { machines: { box: machine }, env: { PATH: '/usr/bin' } },
  )
  try {
    const [code, out, err] = await run(ws, line)
    expect([code, err]).toEqual([0, ''])
    expect(out).toMatch(/(?:^|\s)tmp\n/)
    expect(out).not.toContain('.dotmount')
    if (line === 'ls -l /') {
      expect(machine.execCalls).toBeGreaterThan(0)
      expect(machine.lines.join('\n')).not.toContain('/dev')
    } else {
      expect(machine.execCalls, machine.lines.join('\n')).toBe(0)
    }
  } finally {
    await ws.close()
  }
})

it('reads a hidden-only directory once', async () => {
  const machine = new ScriptedMachine('box', new FakeFiles({ '/hidden/.x': '' }).answer)
  const ws = new Workspace(
    { '/': new MachineVFS({ root: '/' }) },
    { machines: { box: machine }, env: { PATH: '/usr/bin' } },
  )
  try {
    expect(await run(ws, 'ls /hidden')).toEqual([0, '', ''])
    expect(machine.execCalls, machine.lines.join('\n')).toBe(1)
  } finally {
    await ws.close()
  }
})

it.each([false, true])(
  'lists while a concurrent indexed search expires its refill (metadata=%s)',
  async (metadata) => {
    let entered!: () => void
    let release!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const encoder = new TextEncoder()
    const content = encoder.encode('needle\n')

    class SearchableRAM extends RAMVFS {
      override readonly indexTtl = 60
      override readonly soleWriter = false
      override readonly searchCoversTree = true
      listings = 0

      override async readdir(path: PathSpec): Promise<FileStat[]> {
        this.listings++
        const rows = await super.readdir(path)
        if (this.listings === 1) {
          entered()
          await held
        }
        return rows
      }

      override searchFiles(scope: PathSpec): Promise<AsyncIterable<FileEntry>> {
        return Promise.resolve(this.candidate(mountedPath(scope, '/new')))
      }

      private async *candidate(path: PathSpec): AsyncIterable<FileEntry> {
        yield { path, stat: await this.stat(path), content }
      }
    }

    const mount = new SearchableRAM()
    mount.store.files.set('/listed', encoder.encode('old'))
    const ws = new Workspace({ '/db': mount })
    ws.createSession('search')
    const listing = run(ws, metadata ? 'ls -F /db' : 'ls /db')
    try {
      await started
      mount.store.files.set('/new', content)
      const search = await ws.shell('rg -i needle /db', { sessionId: 'search' })
      expect(search.exitCode).toBe(0)
      expect(DEC.decode(search.stdout)).toBe('/db/new:needle\n')
      expect(DEC.decode(search.stderr)).toBe('')
      release()
      expect(await listing).toEqual([0, metadata ? 'listed\nnew\n' : 'listed\n', ''])
      expect(mount.listings).toBe(metadata ? 2 : 1)
      expect(await ws.vfs.readdir('/db')).toEqual(['/db/listed', '/db/new'])
      expect(mount.listings).toBe(2)
    } finally {
      release()
      await Promise.allSettled([listing])
      await ws.close()
    }
  },
)

const MODIFIED: Record<string, string> = {
  'apple.txt': '2026-01-03T00:00:00Z',
  'Banana.txt': '2026-01-01T00:00:00Z',
  'CHERRY.txt': '2026-01-02T00:00:00Z',
}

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
  } as unknown as Context
}

const stat = (p: PathSpec): Promise<FileStat> => {
  const name = key(p).split('/').pop() ?? ''
  return Promise.resolve(
    new FileStat({
      name,
      type: key(p) === '/' ? FileType.DIRECTORY : FileType.FILE,
      modified: MODIFIED[name] ?? null,
    }),
  )
}

const readdir = (p: PathSpec): Promise<string[]> => {
  if (key(p) === '/') return Promise.resolve(['/apple.txt', '/Banana.txt', '/CHERRY.txt'])
  return Promise.resolve([])
}

describe('lsGeneric', () => {
  it('sorts a folder by the width of its names', async () => {
    const [out, io] = await drained(
      lsGeneric([spec('/')], ctx({ all: true, args_1: true, sort: 'width' }), readdir, stat),
    )
    expect(DEC.decode(out)).toBe('.\n..\napple.txt\nBanana.txt\nCHERRY.txt\n')
    expect([io.exitCode, DEC.decode(await materialize(io.stderr))]).toEqual([LS_OK, ''])
  })

  it.each([
    [{ U: true }, [0, 1, 2], false],
    [{ v: true }, [2, 1, 0], false],
    [{ X: true }, [0, 2, 1], false],
    [{ sort: 'width' }, [2, 0, 1], false],
    [{ t: true }, [1, 0, 2], true],
    [{ S: true }, [2, 0, 1], true],
  ] as const)(
    'stats directory operands only for metadata sorts under %o',
    async (flags, order, needsStat) => {
      const paths: [string, string, string] = ['/pkg10.a', '/pkg2.zz', '/a.y']
      const seen: string[] = []
      const tracked = (p: PathSpec): Promise<FileStat> => {
        seen.push(p.virtual)
        const i = paths.indexOf(p.virtual)
        return Promise.resolve(
          new FileStat({
            name: p.virtual.split('/').pop() ?? '',
            type: i < 0 ? FileType.FILE : FileType.DIRECTORY,
            size: [3, 1, 2][i] ?? 1,
            modified: `2026-01-0${String([2, 3, 1][i] ?? 1)}T00:00:00Z`,
          }),
        )
      }
      const [out, io] = await drained(
        lsGeneric(
          paths.map(spec),
          ctx(flags),
          (p) => Promise.resolve([`${p.virtual}/item`]),
          tracked,
        ),
      )
      expect(DEC.decode(out)).toBe(order.map((i) => `${paths[i]}:\nitem\n`).join('\n'))
      expect([io.exitCode, DEC.decode(await materialize(io.stderr))]).toEqual([LS_OK, ''])
      expect(seen.sort()).toEqual(needsStat ? paths.flatMap((p) => [p, `${p}/item`]).sort() : [])
    },
  )

  // The first operand's answer comes last; what ls prints still follows the
  // operands.
  it.each([
    ['listing', { U: true }, 'readdir', '/a:\nitem\n\n/b:\nitem\n\n/c:\nitem\n'],
    ['list_dir', { U: true, directory: true }, 'stat', '/a\n/b\n/c\n'],
    ['time_sort', { t: true }, 'stat', '/c:\nitem\n\n/b:\nitem\n\n/a:\nitem\n'],
  ] as const)('asks for its operands together (%s)', async (_case, flags, asked, out) => {
    const paths = ['/a', '/b', '/c']
    const flight = { now: 0, peak: 0 }
    const tracked = async <T>(name: string, p: PathSpec, answer: T): Promise<T> => {
      const at = paths.indexOf(key(p))
      if (name === asked && at >= 0) {
        flight.now += 1
        flight.peak = Math.max(flight.peak, flight.now)
        for (let turn = at; turn < paths.length; turn++) {
          await new Promise((resolve) => setTimeout(resolve, 0))
        }
        flight.now -= 1
      }
      return answer
    }
    const [body, io] = await drained(
      lsGeneric(
        paths.map(spec),
        ctx(flags),
        (p) => tracked('readdir', p, paths.includes(key(p)) ? [`${key(p)}/item`] : []),
        (p) =>
          tracked(
            'stat',
            p,
            new FileStat({
              name: key(p).split('/').pop() ?? '',
              type: paths.includes(key(p)) ? FileType.DIRECTORY : FileType.FILE,
              modified: `2026-01-0${String(paths.indexOf(key(p)) + 2)}T00:00:00Z`,
            }),
          ),
      ),
    )
    expect([io.exitCode, DEC.decode(body)]).toEqual([LS_OK, out])
    expect(flight.peak).toBe(paths.length)
  })

  // Under -R a probe may read its operand's whole subtree into the walk's
  // cache, which keeps only the subtree a depth-first walk is in.
  it('lists recursive operands one at a time', async () => {
    const paths = ['/a', '/b', '/c']
    const flight = { now: 0, peak: 0 }
    const listing = async (p: PathSpec): Promise<string[]> => {
      flight.now += 1
      flight.peak = Math.max(flight.peak, flight.now)
      for (let turn = 0; turn < 3; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      flight.now -= 1
      return paths.includes(key(p)) ? [`${key(p)}/item`] : []
    }
    const named = (p: PathSpec): Promise<FileStat> =>
      Promise.resolve(
        new FileStat({
          name: key(p).split('/').pop() ?? '',
          type: paths.includes(key(p)) ? FileType.DIRECTORY : FileType.FILE,
        }),
      )
    const [body, io] = await drained(
      lsGeneric(paths.map(spec), ctx({ recursive: true }), listing, named),
    )
    expect([io.exitCode, DEC.decode(body)]).toEqual([
      LS_OK,
      '/a:\nitem\n\n/b:\nitem\n\n/c:\nitem\n',
    ])
    expect(flight.peak).toBe(1)
  })

  // An operand failing with an error ls does not report per operand fails the
  // command. After that, /b's listing lands but none of its entries is stat'ed,
  // and /c's batch stat lands but its listing is never asked.
  it('asks nothing more about the other operands once one fails', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const listed: string[] = []
    const asked: string[] = []
    const failing = async (p: PathSpec): Promise<string[]> => {
      listed.push(key(p))
      if (key(p) === '/a') {
        await new Promise((resolve) => setTimeout(resolve, 0))
        throw new Error('backend down')
      }
      await held
      return [`${key(p)}/x`, `${key(p)}/y`]
    }
    const counted = (p: PathSpec): Promise<FileStat> => {
      asked.push(key(p))
      return Promise.resolve(
        new FileStat({ name: key(p).split('/').pop() ?? '', type: FileType.FILE }),
      )
    }
    const batchStat = async (p: PathSpec): Promise<FileStat | null> => {
      if (key(p) === '/c') await held
      return null
    }
    await expect(
      lsGeneric(['/a', '/b', '/c'].map(spec), ctx({ classify: true }), failing, counted, {
        statPath: null,
        batchStat,
      }),
    ).rejects.toThrow('backend down')
    release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect([listed, asked]).toEqual([['/a', '/b'], []])
  })

  // On a mount that keeps no listing index each entry's stat is a
  // backend request; a whole directory's worth at once is a burst.
  it('stats one entry at a time', async () => {
    const names = Array.from({ length: 40 }, (_, i) => `/${String(i)}.json`)
    let inFlight = 0
    let peak = 0
    const slowStat = async (p: PathSpec): Promise<FileStat> => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight -= 1
      return new FileStat({ name: key(p).split('/').pop() ?? '', type: FileType.FILE })
    }
    const result = await lsGeneric(
      [spec('/')],
      ctx({ classify: true }),
      () => Promise.resolve(names),
      slowStat,
    )
    expect(DEC.decode(await materialize(result[0])).split('\n')).toHaveLength(41)
    expect(peak).toBe(1)
  })
})

// GNU coreutils 9.7 exit codes: 0 ok, 1 minor problem (trouble met below an
// operand), 2 serious trouble (a command-line operand could not be accessed).
// Pinned with `docker run --rm debian:stable-slim`.
const enoent = (): Promise<never> =>
  Promise.reject(Object.assign(new Error('nope'), { code: 'ENOENT' }))

const eacces = (): Promise<never> =>
  Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' }))

// `/good` lists two entries; `/bad` does not exist; `/half` lists one entry
// whose stat is denied.
const codeReaddir = (p: PathSpec): Promise<string[]> => {
  const k = key(p)
  if (k === '/good') return Promise.resolve(['/good/a.txt', '/good/b.txt'])
  if (k === '/half') return Promise.resolve(['/half/locked.txt'])
  if (k === '/deep') return Promise.resolve(['/deep/sub'])
  if (k === '/deep/sub') return eacces()
  return enoent()
}

const codeStat = (p: PathSpec): Promise<FileStat> => {
  const k = key(p)
  if (k === '/half/locked.txt') return eacces()
  if (k === '/bad' || k.startsWith('/bad/')) return enoent()
  const dir = k === '/good' || k === '/half' || k === '/deep' || k === '/deep/sub'
  return Promise.resolve(
    new FileStat({
      name: k.split('/').pop() ?? '',
      type: dir ? FileType.DIRECTORY : FileType.FILE,
    }),
  )
}

async function drained(pending: Promise<[ByteSource, IOResult]>): Promise<[Uint8Array, IOResult]> {
  const [out, io] = await pending
  return [await materialize(out), io]
}

// What a terminal shows: each stderr line said on `io` before the chunk it
// precedes. Mirrors test_ls.py's _merged.
async function merged(result: [ByteSource, IOResult]): Promise<string> {
  const [out, io] = result
  let text = ''
  let said = 0
  for await (const chunk of out instanceof Uint8Array ? [out] : out) {
    const err = await materialize(io.stderr)
    text += DEC.decode(err.subarray(said)) + DEC.decode(chunk)
    said = err.byteLength
  }
  return text + DEC.decode((await materialize(io.stderr)).subarray(said))
}

async function status(
  paths: string[],
  flags: Record<string, string | boolean | number | string[]> = {},
): Promise<[number, string]> {
  const [out, io] = await drained(lsGeneric(paths.map(spec), ctx(flags), codeReaddir, codeStat))
  return [io.exitCode, DEC.decode(out)]
}

describe('lsGeneric exit codes', () => {
  it('exits 1 when an entry below the operand cannot be stat', async () => {
    const [code, out] = await status(['/half'], { args_l: true })
    expect(code).toBe(LS_MINOR_PROBLEM)
    // Not fatal, and not dropped: the entry keeps GNU's row of `?`.
    expect(out).toContain('? locked.txt')
  })

  it('lets a serious problem outrank a minor one', async () => {
    expect((await status(['/half', '/bad']))[0]).toBe(LS_FAILURE)
  })

  it('ratchets the status like GNU set_exit_status', () => {
    const minor = { message: "ls: cannot access 'x': Permission denied", serious: false }
    const serious = { message: "ls: cannot access '/nope': No such file", serious: true }
    expect(exitStatusFor([])).toBe(LS_OK)
    expect(exitStatusFor([minor])).toBe(LS_MINOR_PROBLEM)
    expect(exitStatusFor([serious])).toBe(LS_FAILURE)
    expect(exitStatusFor([minor, serious])).toBe(LS_FAILURE)
    expect(exitStatusFor([serious, minor])).toBe(LS_FAILURE)
  })
})

// /dir holds the folder a, which holds the file x.
const nestedReaddir = (p: PathSpec): Promise<string[]> =>
  Promise.resolve({ '/dir': ['/dir/a'], '/dir/a': ['/dir/a/x'] }[key(p)] ?? [])
const nestedStat = (p: PathSpec): Promise<FileStat> =>
  Promise.resolve(
    new FileStat({
      name: key(p).split('/').pop() ?? '',
      type: key(p) === '/dir/a/x' ? FileType.FILE : FileType.DIRECTORY,
    }),
  )

describe('lsGeneric -R', () => {
  it('asks the batch for its operands alone', async () => {
    // Each ask goes through the dispatcher, and a folder the walk opens is
    // known to be one.
    const asked: string[] = []
    const [out] = await drained(
      lsGeneric([spec('/dir')], ctx({ recursive: true }), nestedReaddir, nestedStat, {
        statPath: null,
        batchStat: (p) => {
          asked.push(key(p))
          return Promise.resolve(null)
        },
      }),
    )
    expect(DEC.decode(out)).toBe('/dir:\na\n\n/dir/a:\nx\n')
    expect(asked).toEqual(['/dir'])
  })

  // As ls does, an operand is checked before any is listed, so its failure is
  // named before what the walk meets below another, and each directory below
  // prints as the walk reaches it. Mirrors test_ls.py.
  it('lists each directory as the walk reaches it', async () => {
    const listed: string[] = []
    const tracked = (p: PathSpec): Promise<string[]> => {
      listed.push(key(p))
      return codeReaddir(p)
    }
    const result = await lsGeneric(
      [spec('/deep'), spec('/good'), spec('/bad')],
      ctx({ recursive: true }),
      tracked,
      codeStat,
    )
    const [out, io] = result
    if (out instanceof Uint8Array) throw new Error('expected a streaming listing')
    const pulled = out[Symbol.asyncIterator]()
    expect(DEC.decode((await pulled.next()).value as Uint8Array)).toBe('/deep:\nsub\n')
    expect(listed).toEqual(['/deep', '/good', '/bad'])
    const rest: Uint8Array[] = []
    for (let next = await pulled.next(); next.done !== true; next = await pulled.next())
      rest.push(next.value)
    expect(DEC.decode(concat(rest))).toBe('\n/good:\na.txt\nb.txt\n')
    expect(listed).toEqual(['/deep', '/good', '/bad', '/deep/sub'])
    expect(io.exitCode).toBe(LS_FAILURE)
    const lines = DEC.decode(io.stderr as Uint8Array)
      .trimEnd()
      .split('\n')
    expect(lines.map((line) => line.split("'")[1])).toEqual(['/bad', '/deep/sub'])
  })

  it('reports an operand it never reached when its reader stops early', async () => {
    // -r puts /good first, so the refused /deep/sub is never reached.
    const result = await lsGeneric(
      [spec('/good'), spec('/deep/sub')],
      ctx({ recursive: true, reverse: true }),
      codeReaddir,
      codeStat,
    )
    const [out, io] = result
    if (out instanceof Uint8Array) throw new Error('expected a streaming listing')
    const pulled = out[Symbol.asyncIterator]()
    expect(DEC.decode((await pulled.next()).value as Uint8Array)).toBe('/good:\nb.txt\na.txt\n')
    await pulled.return?.()
    expect(DEC.decode(io.stderr as Uint8Array)).toMatch(
      /^ls: cannot open directory '\/deep\/sub': /,
    )
    expect(io.exitCode).toBe(LS_FAILURE)
  })
})

describe('structure-only directories', () => {
  const missing = (p: PathSpec): Promise<never> => {
    const err = new Error(p.virtual) as Error & { code: string }
    err.code = 'ENOENT'
    return Promise.reject(err)
  }
  // Files whose mount table holds the given mounts: a nested mount's root
  // (whose listing belongs to another backend) stops -R, while a directory
  // the namespace merely owes children is still descended. Each run is a
  // mount's own, through its table (`io`), so those roots are boundaries.
  const nothing: DispatchFn = () => Promise.resolve([null, new IOResult()])
  const owing = (...prefixes: string[]): Files => new Files(nothing, readers(prefixes))

  it.each([
    [true, ['/dir']],
    [false, ['/dir', '/dir/a']],
  ])(
    'asks for dot rows beside a listing unless the walk has them (kept %s)',
    async (keepsListings, beside) => {
      const events: string[] = []
      const slow = async (p: PathSpec): Promise<string[]> => {
        await new Promise((resolve) => setImmediate(resolve))
        events.push(`listed ${key(p)}`)
        return nestedReaddir(p)
      }
      const row = {
        prefix: '/',
        kind: 'ram',
        mode: MountMode.WRITE,
        concurrentReads: 8,
        keepsListings,
      }
      const [out, io] = await setMountGate('/', MountMode.WRITE, () =>
        drained(
          lsGeneric(
            [spec('/dir')],
            {
              flags: { recursive: true, all: true, args_l: true },
              cwd: PathSpec.fromStrPath('/'),
              vfs: new Files(nothing, readers([row])),
            } as never,
            slow,
            nestedStat,
            {
              statPath: (path) => {
                const target = typeof path === 'string' ? spec(path) : path
                events.push(`stat ${key(target)}`)
                return nestedStat(target)
              },
            },
          ),
        ),
      )
      const rows = DEC.decode(out).split('\n')
      expect(
        rows.filter((line) => line.startsWith('d')).map((line) => line.split(' ').pop()),
      ).toEqual(['.', '..', 'a', '.', '..'])
      expect(io.exitCode).toBe(LS_OK)
      expect(
        ['/dir', '/dir/a'].filter(
          (directory) =>
            events.indexOf(`stat ${directory}`) < events.indexOf(`listed ${directory}`),
        ),
      ).toEqual(beside)
    },
  )

  it('asks for no dot rows of an operand once another fails', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const asked: string[] = []
    const failing = async (): Promise<string[]> => {
      await new Promise((resolve) => setImmediate(resolve))
      throw new Error('backend down')
    }
    const row = { prefix: '/', kind: 'ram', mode: MountMode.WRITE, concurrentReads: 8 }
    const listing = setMountGate('/', MountMode.WRITE, () =>
      lsGeneric(
        ['/a', '/b'].map(spec),
        {
          flags: { all: true, args_l: true },
          cwd: PathSpec.fromStrPath('/'),
          vfs: new Files(nothing, readers([row])),
        } as never,
        failing,
        nestedStat,
        {
          batchStat: async (p) => {
            if (key(p) === '/b') await held
            return null
          },
          statPath: (path) => {
            const target = typeof path === 'string' ? spec(path) : path
            asked.push(key(target))
            return nestedStat(target)
          },
        },
      ),
    )
    await expect(listing).rejects.toThrow('backend down')
    release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(asked).toEqual(['/a', '/'])
  })

  // A structure chain (a link's ancestors) continues below the first
  // level, so -R descends it: only a mount root stops the walk.
  it('-R descends structure that continues below', async () => {
    const [out, io] = await setMountGate('/', MountMode.WRITE, () =>
      drained(
        lsGeneric(
          [PathSpec.fromStrPath('/ghost')],
          {
            flags: { recursive: true },
            cwd: PathSpec.fromStrPath('/'),
            vfs: owing('/ghost/deep/lnk/'),
          } as never,
          missing,
          missing,
        ),
      ),
    )
    expect(io.exitCode).toBe(LS_OK)
    expect(DEC.decode(out)).toBe('/ghost:\ndeep\n\n/ghost/deep:\nlnk\n')
  })

  // A directory whose listing is refused is refused whole: a name the
  // namespace owes it (here a mount below it) is as much its listing as the
  // backend's, so -R reports it as GNU reports an unreadable directory below
  // an operand (exit 1) and lists none of it. Mirrors test_ls.py.
  it('-R lists nothing owed to a directory it may not open', async () => {
    const guardedReaddir = (p: PathSpec): Promise<string[]> =>
      p.virtual === '/base' ? Promise.resolve(['/base/sealed', '/base/x']) : eacces()
    const guardedStat = (p: PathSpec): Promise<FileStat> =>
      Promise.resolve(
        new FileStat({
          name: p.virtual.split('/').pop() ?? '',
          type: p.virtual === '/base/x' ? FileType.FILE : FileType.DIRECTORY,
        }),
      )
    const [out, io] = await setMountGate('/', MountMode.WRITE, () =>
      drained(
        lsGeneric(
          [PathSpec.fromStrPath('/base')],
          {
            flags: { recursive: true },
            cwd: PathSpec.fromStrPath('/'),
            vfs: owing('/base/sealed/il/'),
          } as never,
          guardedReaddir,
          guardedStat,
        ),
      ),
    )
    expect(io.exitCode).toBe(LS_MINOR_PROBLEM)
    expect(DEC.decode(out)).toBe('/base:\nsealed\nx\n')
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      "ls: cannot open directory '/base/sealed': Permission denied\n",
    )
  })

  it.each([false, true])(
    'lists no child mounts when a directory has an I/O error (directory=%s)',
    async (directory) => {
      const eio = () =>
        Promise.reject(Object.assign(new Error('Input/output error'), { code: 'EIO' }))
      const [out, io] = await setMountGate('/', MountMode.WRITE, () =>
        drained(
          lsGeneric(
            [PathSpec.fromStrPath('/dir')],
            {
              flags: directory ? { directory: true } : {},
              cwd: PathSpec.fromStrPath('/'),
              vfs: owing('/dir/child/'),
            } as never,
            directory ? () => Promise.reject(new Error('ls -d must not call readdir')) : eio,
            directory
              ? eio
              : () => Promise.resolve(new FileStat({ name: 'dir', type: FileType.DIRECTORY })),
          ),
        ),
      )
      expect(DEC.decode(out)).toBe('')
      expect(io.exitCode).toBe(LS_FAILURE)
      expect(DEC.decode(await materialize(io.stderr))).toBe(
        "ls: cannot access '/dir': Input/output error\n",
      )
    },
  )

  // GNU 9.7 (ls -1 z missing m a, then ls -1R, m mode 000): a missing operand
  // is reported first, a directory that will not open where its listing would
  // have printed, with no blank line before it. Mirrors test_ls.py.
  it('reports a directory it cannot open in its place', async () => {
    const tree: Record<string, string[]> = {
      '/t': ['/t/a', '/t/m', '/t/z'],
      '/t/a': ['/t/a/f1'],
      '/t/z': ['/t/z/f2'],
    }
    const placeReaddir = (p: PathSpec): Promise<string[]> => {
      if (key(p) === '/t/m') return eacces()
      const names = tree[key(p)]
      return names === undefined ? enoent() : Promise.resolve(names)
    }
    const placeStat = (p: PathSpec): Promise<FileStat> =>
      key(p) === '/t/missing'
        ? enoent()
        : Promise.resolve(
            new FileStat({
              name: key(p).split('/').pop() ?? '',
              type: key(p) in tree || key(p) === '/t/m' ? FileType.DIRECTORY : FileType.FILE,
            }),
          )
    const plain = await lsGeneric(
      ['/t/z', '/t/missing', '/t/m', '/t/a'].map(spec),
      ctx({}),
      placeReaddir,
      placeStat,
    )
    expect(await merged(plain)).toBe(
      "ls: cannot access '/t/missing': No such file or directory\n" +
        '/t/a:\nf1\n' +
        "ls: cannot open directory '/t/m': Permission denied\n" +
        '\n/t/z:\nf2\n',
    )
    expect(plain[1].exitCode).toBe(LS_FAILURE)
    const walked = await lsGeneric([spec('/t')], ctx({ recursive: true }), placeReaddir, placeStat)
    expect(await merged(walked)).toBe(
      '/t:\na\nm\nz\n\n/t/a:\nf1\n' +
        "ls: cannot open directory '/t/m': Permission denied\n" +
        '\n/t/z:\nf2\n',
    )
    expect(walked[1].exitCode).toBe(LS_MINOR_PROBLEM)
  })

  // Absence of the dispatcher can only mean "nobody can answer", so the row keeps
  // the shape every caller outside a workspace already saw.
  it('falls back to a directory row with no dispatcher', async () => {
    const result = await setMountGate('/', MountMode.WRITE, () =>
      lsGeneric(
        [PathSpec.fromStrPath('/ghost')],
        {
          flags: { classify: true },
          cwd: PathSpec.fromStrPath('/'),
          vfs: owing('/ghost/deep/'),
        } as never,
        missing,
        missing,
        { statPath: null },
      ),
    )
    expect(result[1].exitCode).toBe(LS_OK)
    expect(DEC.decode(await materialize(result[0]))).toBe('deep/\n')
  })
})

describe('honest per-entry errors', () => {
  function stamped(p: string, code: string): Error {
    const e = new Error(p) as Error & { code: string }
    e.code = code
    return e
  }

  function statFailingEntries(err: Error) {
    return (p: PathSpec): Promise<FileStat> =>
      key(p) === '/apple.txt' ? Promise.reject(err) : stat(p)
  }

  async function run(flags: Record<string, boolean>, err: Error) {
    const result = await lsGeneric([spec('/')], ctx(flags), readdir, statFailingEntries(err))
    return {
      code: result[1].exitCode,
      stdout: DEC.decode(await materialize(result[0])),
      stderr: DEC.decode(await materialize(result[1].stderr)),
    }
  }

  // GNU (coreutils 9.7, EIO injected on one entry with strace) lists every
  // name, and only a listing that stats the entry (-l, -F, -t, -i ...)
  // reports it, whatever the errno, and exits 1.
  it.each([
    [
      stamped('/apple.txt', 'ENOENT'),
      { args_l: true },
      '?????????? ? ?    ?    ?            ? apple.txt',
      "ls: cannot access '/apple.txt': No such file or directory\n",
    ],
    [
      new Error('S3 GET apple.txt failed: 403 Forbidden'),
      { classify: true },
      'apple.txt',
      "ls: cannot access '/apple.txt': S3 GET apple.txt failed: 403 Forbidden\n",
    ],
    [
      stamped('/apple.txt', 'EIO'),
      { args_l: true },
      '?????????? ? ?    ?    ?            ? apple.txt',
      "ls: cannot access '/apple.txt': Input/output error\n",
    ],
  ])('lists an entry whose stat failed with %s under %o', async (err, flags, row, expected) => {
    const host = (['debug', 'log', 'info', 'warn', 'error'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    )
    try {
      const { code, stdout, stderr } = await run(flags, err)
      expect(stdout.trimEnd().split('\n').slice(-2)).toEqual([
        expect.stringMatching(/CHERRY\.txt$/),
        row,
      ])
      expect(stderr).toBe(expected)
      expect(code).toBe(expected === '' ? LS_OK : LS_MINOR_PROBLEM)
      for (const spy of host) expect(spy).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
    }
  })

  // GNU (coreutils 9.7, both entries' stat denied) zeroes a failed stat, so
  // -S sorts the rows as size 0 even where readdir marked a directory.
  it('-S counts an unstattable directory as size 0', async () => {
    const marking = (p: PathSpec): Promise<string[]> =>
      Promise.resolve(key(p) === '/' ? ['/afile', '/zdir/'] : [])
    const denying = (p: PathSpec): Promise<FileStat> =>
      key(p) === '/' ? stat(p) : Promise.reject(stamped(key(p), 'EACCES'))
    const result = await lsGeneric([spec('/')], ctx({ S: true }), marking, denying)
    expect(result[1].exitCode).toBe(LS_MINOR_PROBLEM)
    expect(DEC.decode(await materialize(result[0]))).toBe('afile\nzdir\n')
  })

  it('still ends the command on a timeout or an abort', async () => {
    await expect(run({ args_l: true }, new CommandTimeoutError('stat', 5))).rejects.toThrow(
      'timed out',
    )
    await expect(
      run({ args_l: true }, new DOMException('execute aborted', 'AbortError')),
    ).rejects.toThrow('execute aborted')
  })

  it("still propagates the operand's own unstamped failure", async () => {
    const failing = (): Promise<string[]> => Promise.reject(new Error('socket hang up'))
    await expect(lsGeneric([spec('/')], ctx({}), failing, stat)).rejects.toThrow('socket hang up')
  })

  it('-d propagates an unstamped stat error', async () => {
    const raw = new Error('rate limited')
    const failing = (): Promise<FileStat> => Promise.reject(raw)
    await expect(
      lsGeneric([spec('/x')], ctx({ directory: true }), readdir, failing),
    ).rejects.toThrow('rate limited')
  })
})

describe('lsGeneric sort orders', () => {
  const byVersion = async (...names: string[]): Promise<(string | undefined)[]> =>
    (await sortByVersion(names)).map((i) => names[i])

  it.each([
    ['file2.txt', 'file10.txt'],
    ['a.tar.gz', 'a.txt'],
    ['', 'a'],
    ['.', '..'],
    ['.hidden', 'a'],
    ['1.0~rc1', '1.0'],
  ])('sortByVersion pins GNU corner cases: %s before %s', async (first, second) => {
    expect(await byVersion(second, first)).toEqual([first, second])
    expect(await byVersion(first, second)).toEqual([first, second])
  })

  it('sortByVersion keeps equal names in input order', async () => {
    expect(await sortByVersion(['abc', 'abc'])).toEqual([0, 1])
    expect(await sortByVersion([])).toEqual([])
  })

  it('sortByVersion breaks ties by bytes', async () => {
    // GNU 9.7 `ls -v`: names a version reading cannot tell apart list in
    // byte order, `a001 a01 a1`, as `sort -V` prints them.
    expect(await byVersion('a1', 'a01', 'a001')).toEqual(['a001', 'a01', 'a1'])
  })

  it('sortByVersion orders bytes past the letters', async () => {
    // Pinned on coreutils 9.7 under LC_ALL=C: `_ { é ÿ Ā €` and
    // `a- a{ aé`, since the order classifies bytes, not code points.
    expect(await byVersion('€', 'Ā', 'ÿ', 'é', '{', '_')).toEqual(['_', '{', 'é', 'ÿ', 'Ā', '€'])
    expect(await byVersion('aé', 'a{', 'a-')).toEqual(['a-', 'a{', 'aé'])
    expect(await byVersion('\u{1d11e}', '\uffff')).toEqual(['\uffff', '\u{1d11e}'])
  })

  it('sortByVersion keeps a leading U+FEFF', async () => {
    // GNU 9.7 `ls -v` over a, b, U+FEFF, aU+FEFF and U+FEFFa: the mark's
    // bytes sort past the letters wherever they sit, and every name lists once.
    expect(await byVersion('a', '\ufeffa', 'b', '\ufeff', 'a\ufeff')).toEqual([
      'a',
      'a\ufeff',
      'b',
      '\ufeff',
      '\ufeffa',
    ])
    expect(await sortByVersion(['\ufeffa', 'a'])).toEqual([1, 0])
  })
})

describe('lsGeneric parseFlags', () => {
  it.each([
    [{ t: true, S: true }, 'size', 'mtime'],
    [{ S: true, sort: 'version' }, 'version', 'mtime'],
    [{ u: true }, 'time', 'atime'],
    [{ u: true, args_l: true }, 'name', 'atime'],
    [{ c: true, u: true, time: 'status' }, 'time', 'ctime'],
    [{ X: true, U: true }, 'none', 'mtime'],
  ])('parseFlags: the last sort and time spelling win (%o)', (flags, sortBy, timeKind) => {
    const parsed = parseFlags(new FlagView(flags as Record<string, FlagValue>, specOf('ls')))
    expect(parsed.sortBy).toBe(sortBy)
    expect(parsed.timeKind).toBe(timeKind)
  })

  // A choice word may be any unambiguous prefix, and it answers the
  // canonical word of the value it matched. Every row measured on coreutils
  // 9.7 (`ls --sort=non`, `-l --time=acc`, `--hyperlink=n`,
  // `-l --time-style=full`). Mirrors test_ls.py. A posix- prefix
  // short-circuits the option before the matcher: GNU jumps to the locale
  // style without reading what follows, `posix-l` included, which is
  // ambiguous only if the remainder is matched (it must not be).
  it.each<[Record<string, string>, string, string | boolean]>([
    [{ sort: 'non' }, 'sortBy', 'none'],
    [{ sort: 'si' }, 'sortBy', 'size'],
    [{ time: 'a' }, 'timeKind', 'atime'],
    [{ time: 'acc' }, 'timeKind', 'atime'],
    [{ time: 'u' }, 'timeKind', 'atime'],
    [{ time: 'm' }, 'timeKind', 'mtime'],
    [{ time: 's' }, 'timeKind', 'ctime'],
    [{ time: 'b' }, 'timeKind', 'birth'],
    [{ hyperlink: 'al' }, 'hyperlink', true],
    [{ hyperlink: 'y' }, 'hyperlink', true],
    [{ hyperlink: 'f' }, 'hyperlink', true],
    [{ hyperlink: 'n' }, 'hyperlink', false],
    [{ hyperlink: 'au' }, 'hyperlink', false],
    [{ hyperlink: 'i' }, 'hyperlink', false],
    [{ time_style: 'full' }, 'columns.timeStyle', 'full-iso'],
    [{ time_style: 'long' }, 'columns.timeStyle', 'long-iso'],
    [{ time_style: 'i' }, 'columns.timeStyle', 'iso'],
    [{ time_style: 'loc' }, 'columns.timeStyle', 'locale'],
    ...[
      'posix-full-iso',
      'posix-long-iso',
      'posix-iso',
      'posix-locale',
      'posix-l',
      'posix-zzz',
      'posix-',
      'posix-+%H:%M',
      'posix-posix-full-iso',
    ].map((value): [Record<string, string>, string, string] => [
      { time_style: value },
      'columns.timeStyle',
      'locale',
    ]),
  ])('parseFlags reads %o into %s as %s', (flags, attr, expected) => {
    const parsed = parseFlags(new FlagView(flags, specOf('ls')))
    const value = attr
      .split('.')
      .reduce<unknown>((at, name) => (at as Record<string, unknown>)[name], parsed)
    expect(value).toBe(expected)
  })
})

describe('lsGeneric option values', () => {
  const view = (flags: Record<string, FlagValue>): FlagView => new FlagView(flags, specOf('ls'))

  it.each<[Record<string, FlagValue>, LsIndicator]>([
    [{ classify: true }, 'classify'],
    [{ classify: 'never' }, 'none'],
    [{ classify: 'always', p: true }, 'slash'],
    [{ p: true, indicator_style: 'c' }, 'classify'],
    [{ file_type: true, classify: 'no' }, 'file-type'],
    [{ p: true, classify: 'auto' }, 'slash'],
  ])('the last indicator spelling wins (%o)', (flags, indicator) => {
    expect(parseFlags(view(flags)).indicator).toBe(indicator)
  })

  it.each<[Record<string, FlagValue>, boolean]>([
    [{ hyperlink: true }, true],
    [{ hyperlink: 'never' }, false],
    [{ color: true }, false],
    [{ color: 'never' }, false],
  ])('a bare WHEN option reads as always (%o)', (flags, hyperlink) => {
    expect(parseFlags(view(flags)).hyperlink).toBe(hyperlink)
  })

  it.each<[Record<string, FlagValue>, unknown]>([
    [{ block_size: 'K' }, { divisor: 1024n, suffix: 'K', humanBase: null }],
    [{ block_size: 'KB' }, { divisor: 1000n, suffix: 'kB', humanBase: null }],
    [{ block_size: '2K' }, { divisor: 2048n, suffix: '', humanBase: null }],
    [{ block_size: 'human-readable' }, { divisor: 1024n, suffix: '', humanBase: 1024 }],
    [{ block_size: 'si' }, { divisor: 1000n, suffix: '', humanBase: 1000 }],
    [
      { block_size: '18446744073709551615' },
      { divisor: 18446744073709551615n, suffix: '', humanBase: null },
    ],
    [{ block_size: 'K', human_readable: true }, null],
    [
      { human_readable: true, block_size: 'K' },
      { divisor: 1024n, suffix: 'K', humanBase: null },
    ],
  ])('the later of -h and --block-size wins (%o)', (flags, block) => {
    expect(parseFlags(view(flags)).columns.blockSize).toEqual(block)
  })

  it.each<[Record<string, FlagValue>, string, number]>([
    [{ block_size: 'x' }, "ls: invalid --block-size argument 'x'", 2],
    [{ block_size: '1x' }, "ls: invalid suffix in --block-size argument '1x'", 2],
    [{ block_size: '16E' }, "ls: --block-size argument '16E' too large", 2],
    [{ block_size: 'x', human_readable: true }, "ls: invalid --block-size argument 'x'", 2],
    [
      { sort: 'n' },
      "ls: ambiguous argument 'n' for '--sort'\nValid arguments are:\n" +
        "  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n" +
        "  - 'extension'\n  - 'name'\n  - 'width'\n" +
        "Try 'ls --help' for more information.",
      1,
    ],
    [{ time: 'x', sort: 'y' }, "ls: invalid argument 'x' for '--time'", 1],
    [{ color: 'x' }, "ls: invalid argument 'x' for '--color'", 1],
    [{ classify: '' }, "ls: ambiguous argument '' for '--classify'", 1],
    [{ time_style: 'x' }, "ls: invalid argument 'x' for 'time style'", 2],
  ])('refuses what GNU refuses (%o)', (flags, message, status) => {
    let refusal: unknown
    try {
      parseFlags(view(flags))
    } catch (err) {
      refusal = err
    }
    expect(refusal).toBeInstanceOf(UsageError)
    expect((refusal as UsageError).message.startsWith(message)).toBe(true)
    expect((refusal as UsageError).exitCode).toBe(status)
  })

  it('keeps a time style format byte for byte', () => {
    const style = '+%Y\u00e9\u00ff'
    expect(parseFlags(view({ time_style: style })).columns.timeStyle).toBe(style)
  })

  it.each<[Record<string, FlagValue>, LsLinkMode]>([
    [{ classify: true }, 'none'],
    [{ classify: 'x' }, 'directory'],
    [{ sort: 'x', classify: true }, 'none'],
    [{ indicator_style: 'classify' }, 'none'],
    [{ classify: true, dereference: true }, 'all'],
  ])('linkMode leaves a refused indicator unclassified (%o)', (flags, mode) => {
    expect(linkMode(view(flags))).toBe(mode)
  })
})

describe('dot entries respect mount boundaries', () => {
  for (const prefix of ['', '/data', '/nested/data']) {
    for (const subdir of [false, true]) {
      it.each([false, true])(
        `prefix=${prefix} subdir=${String(subdir)} namespace=%s`,
        async (namespace) => {
          const root = prefix || '/'
          const directory = subdir ? `${prefix}/sub` : root
          const tree = new Map([
            [root, new FileStat({ name: 'root', type: FileType.DIRECTORY, mode: 0o751 })],
            [`${prefix}/sub`, new FileStat({ name: 'sub', type: FileType.DIRECTORY, mode: 0o750 })],
          ])
          const backendStat = vi.fn((path: PathSpec): Promise<FileStat> => {
            const row = tree.get(path.virtual)
            if (row === undefined) throw new Error(`out-of-mount stat: ${path.virtual}`)
            expect(path.vfsPath).toBe(mountKey(path.virtual, prefix))
            return Promise.resolve(row)
          })
          const read = (path: PathSpec): Promise<string[]> =>
            Promise.resolve(path.virtual === root ? [`${prefix}/sub`] : [])
          const statPath = vi.fn((path: string | PathSpec): Promise<FileStat> =>
            Promise.resolve(
              tree.get(typeof path === 'string' ? path : path.virtual) ??
                new FileStat({
                  name: 'parent',
                  type: FileType.DIRECTORY,
                  mode: 0o700,
                }),
            ),
          )
          const result = await lsGeneric(
            [new PathSpec({ virtual: directory, directory, vfsPath: subdir ? 'sub' : '' })],
            ctx({ all: true, args_l: true }),
            read,
            backendStat,
            { statPath: namespace ? statPath : null },
          )
          expect(result[1].exitCode).toBe(0)
          expect(result[1].stderr).toBeNull()
          const output = DEC.decode(await materialize(result[0]))
          const dotMode = subdir ? 'drwxr-x---' : 'drwxr-x--x'
          const parentMode =
            subdir || !prefix ? 'drwxr-x--x' : namespace ? 'drwx------' : 'drwxr-xr-x'
          expect(output).toContain(`${dotMode} 1 root root 4096 - .\n`)
          expect(output).toContain(`${parentMode} 1 root root 4096 - ..\n`)
          if (namespace) {
            const parent = subdir ? root : root.slice(0, root.lastIndexOf('/')) || '/'
            expect(statPath.mock.calls.slice(-2)).toEqual([[directory], [parent]])
          } else {
            expect(backendStat).toHaveBeenCalled()
          }
        },
      )
    }
  }
})

describe('typeIndicator', () => {
  // GNU 9.7's ls: slash marks only directories, and only classify marks an
  // executable. Mirrors test_ls.py.
  it.each([
    [FileType.DIRECTORY, null, ['', '/', '/', '/']],
    [FileType.SYMLINK, null, ['', '', '@', '@']],
    [FileType.FIFO, null, ['', '', '|', '|']],
    [FileType.FILE, 0o755, ['', '', '', '*']],
    [FileType.FILE, 0o644, ['', '', '', '']],
  ] as const)('marks %s (mode %s) by style', (type, mode, marks) => {
    const entry = new FileStat({ name: 'x', type, mode })
    const styles = ['none', 'slash', 'file-type', 'classify'] as const
    expect(styles.map((s) => typeIndicator(entry, s))).toEqual(marks)
  })

  it('marks nothing it could not stat', () => {
    expect(typeIndicator(null, 'classify')).toBe('')
  })
})

describe('a directory a rule refuses to list', () => {
  const SEALED_DOC = SessionProfile({
    commands: {
      '*': { decision: 'deny', reason: 'sealed', paths: ['/s/d/hdir', '/s/d/hdir/*', '/v/ax/hl'] },
    },
  })
  const SEALED_SEED =
    'mkdir -p /s/d/hdir /v/ax/empty && echo i > /s/d/hdir/inner && ' +
    'echo o > /s/d/ok && echo k > /v/ax/empty/k && echo p > /v/ax/p && ' +
    'echo h > /v/ax/hl && ln -s /s/d/ok /s/d/hdir/il && ' +
    'ln -s /s/d/hdir /v/ax/dl'

  // The rule refuses to list /s/d/hdir, which holds a link (il) only the
  // namespace knows: the refusal wins over that name, and the directory is
  // reported after its parent's group, GNU's unreadable subdirectory, with
  // the exit 1 of a problem below an operand. Two operands on two mounts
  // are listed by the relay, the same way; -L opens what the link leads to,
  // which the rule refuses. Mirrors test_ls.py.
  it.each([
    [
      'ls -R /s/d',
      '/s/d:\nhdir\nok\n',
      "ls: cannot open directory '/s/d/hdir': Permission denied\n",
    ],
    [
      'ls -R /s/d /v/ax',
      '/s/d:\nhdir\nok\n\n/v/ax:\ndl\nempty\nhl\np\n\n/v/ax/empty:\nk\n',
      "ls: cannot open directory '/s/d/hdir': Permission denied\n",
    ],
    [
      'ls -RL /v/ax',
      '/v/ax:\ndl\nempty\nhl\np\n\n/v/ax/empty:\nk\n',
      "ls: cannot open directory '/v/ax/dl': Permission denied\n",
    ],
  ])('%s reports it and lists none of it', async (line, out, err) => {
    const ws = new Workspace(
      { '/s': new RAMVFS(), '/v': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        profiles: { sealed: SEALED_DOC },
      },
    )
    try {
      ws.createSession('g', { profile: 'sealed' })
      await ws.shell(SEALED_SEED)
      const r = await ws.shell(line, { sessionId: 'g' })
      expect([r.exitCode, DEC.decode(r.stdout), DEC.decode(r.stderr)]).toEqual([1, out, err])
    } finally {
      await ws.close()
    }
  })
})

// Mirrors the Python tests of the format, quoting, width and ignore options;
// each expectation measured on coreutils 9.7.
describe('ls formats, quoting and ignore patterns', () => {
  const view = (flags: Record<string, FlagValue>): FlagView => new FlagView(flags, specOf('ls'))
  const read = (
    flags: Record<string, FlagValue>,
    env?: Record<string, string>,
  ): ReturnType<typeof parseFlags> => parseFlags(view(flags), env)

  it('reads the last format, quoting and width', () => {
    expect(read({ C: true }).layout).toBe('vertical')
    expect(read({ args_l: true, args_1: true }).layout).toBe('verbose')
    expect(read({ args_l: true, m: true }).layout).toBe('commas')
    expect(read({ full_time: true }).layout).toBe('verbose')
    expect(read({ format: 'across' }).layout).toBe('horizontal')
    expect(read({ f: true }).sortBy).toBe('none')
    expect(read({ f: true }).showDotEntries).toBe(true)
    expect(read({ no_group: true }).columns.group).toBe(false)
    expect(read({ size: true }).columns.blocks).toBe(true)
    expect(read({ quote_name: true }).quoting).toBe('c')
    expect(read({ quote_name: true, literal: true }).quoting).toBe('literal')
    expect(read({}, { QUOTING_STYLE: 'shell-a' }).quoting).toBe('shell-always')
    expect(read({ escape: true }, { QUOTING_STYLE: 'c' }).quoting).toBe('escape')
    expect(read({ hide_control_chars: true }).hideControl).toBe(true)
    expect(read({ width: '0x10' }).width).toBe(16)
    expect(read({ width: '0' }).width).toBe(null)
    expect(read({ C: true }, { COLUMNS: '30' }).width).toBe(30)
    expect(read({}, { COLUMNS: '30' }).width).toBe(80)
    expect(read({ tabsize: '0' }).tabsize).toBe(0)
  })

  it('lets the last of -a, -A and -f say which dot entries show', () => {
    expect(read({ all: true, f: true }).showDotEntries).toBe(true)
    const almost = view({ f: true, almost_all: true })
    expect(parseFlags(almost).showDotEntries).toBe(false)
    expect(parseFlags(almost).all).toBe(true)
  })

  it('gathers -I, -B and a --hide that -a overrides', () => {
    const flags = { ignore: ['v'], ignore_backups: true, hide: ['d'] }
    expect(read(flags).ignore).toEqual(['v', '*~', '.*~', 'd'])
    expect(read({ ...flags, all: true }).ignore).toEqual(['v', '*~', '.*~'])
  })

  it('makes a bad environment value a notice, not a refusal', () => {
    expect(read({ C: true }, { QUOTING_STYLE: 'x', COLUMNS: '-5' }).notices).toEqual([
      "ls: ignoring invalid value of environment variable QUOTING_STYLE: 'x'",
      "ls: ignoring invalid width in environment variable COLUMNS: '-5'",
    ])
  })

  it('skips a leading dot only where a pattern spells one', () => {
    expect(ignored(['*'], 'v')).toBe(true)
    expect(ignored(['*'], '.h')).toBe(false)
    expect(ignored(['.*'], '.')).toBe(true)
    expect(ignored(['.*~'], '.y~')).toBe(true)
    expect(ignored(['*~'], '.y~')).toBe(false)
  })

  it('lays rows out in columns, across or with commas', async () => {
    const rows = ['aaaa', 'bbbb', 'cccc', 'dddd'].map((name): ShortRow => ['', name, ''])
    expect(await laidOut(rows, 'vertical', 22, 8)).toEqual(['aaaa  cccc', 'bbbb  dddd'])
    expect(await laidOut(rows, 'horizontal', 22, 8)).toEqual(['aaaa  bbbb  cccc', 'dddd'])
    expect(await laidOut(rows, 'commas', 17, 8)).toEqual(['aaaa, bbbb, cccc,', 'dddd'])
    const marked: ShortRow[] = [
      ['4 ', 'a', '/'],
      ['8 ', 'b', ''],
    ]
    expect(await laidOut(marked, 'single-column', 22, 8)).toEqual(['4 a/', '8 b'])
    expect(await laidOut([['', 'a\udcffb', '']], 'vertical', null, 8)).toEqual(['a\udcffb'])
  })

  it('counts a name the locale cannot print as ls counts it', async () => {
    // coreutils 9.7: -1 in UTF-8, its printable ASCII elsewhere.
    const names = ['größe λ', 'tab\tname', 'a\udcffb']
    expect(await nameWidths(names)).toEqual([7, -1, -1])
    expect(await nameWidths(names, null, false)).toEqual([4, 7, 2])
    expect(await nameWidths(['a b', 'c'], (name) => `'${name}'`)).toEqual([5, 3])
    const wide = ['x'.repeat(20), 'sub', 'tab\tname', 'with space']
    const rows = wide.map((name): ShortRow => ['', name, ''])
    // The second column is too wide before the name that counts as -1.
    expect(await laidOut(rows, 'vertical', 24, 8)).toEqual(wide)
  })

  const listing = (
    names: string[],
    sizes: Record<string, number> = {},
  ): [typeof readdir, typeof stat] => [
    (p: PathSpec) => Promise.resolve(key(p) === '/q' ? names.map((n) => `/q/${n}`) : []),
    (p: PathSpec) => {
      const name = key(p).split('/').pop() ?? ''
      return Promise.resolve(
        new FileStat({
          name,
          type: key(p) === '/q' ? FileType.DIRECTORY : FileType.FILE,
          modified: '2025-01-15T10:30:00Z',
          size: sizes[name] ?? null,
        }),
      )
    },
  ]
  const lines = async (
    names: string[],
    flags: Record<string, FlagValue>,
    env?: Record<string, string>,
    sizes: Record<string, number> = {},
  ): Promise<string> => {
    const [dir, entry] = listing(names, sizes)
    const context = { ...ctx({}), ...(env !== undefined ? { env } : {}) }
    const result = await lsGeneric([spec('/q')], context, dir, entry, {
      statPath: null,
      flags: read(flags, env),
    })
    expect(result[1].exitCode).toBe(0)
    return DEC.decode(await materialize(result[0]))
  }

  it('lines a bare name up with quoted ones in columns and long rows', async () => {
    const names = ['a b', 'c', "it's", 'x~']
    expect(await lines(names, { C: true, quoting_style: 'shell' })).toBe(
      "'a b'   c  \"it's\"   x~\n",
    )
    expect(await lines(names, { args_1: true, quoting_style: 'shell' })).toBe(
      "'a b'\nc\n\"it's\"\nx~\n",
    )
    expect(await lines(names, { m: true, quoting_style: 'shell' })).toBe("'a b', c, \"it's\", x~\n")
    const long = await lines(names, {
      args_l: true,
      g: true,
      o: true,
      time_style: '+T',
      quoting_style: 'shell',
    })
    expect(
      long
        .split('\n')
        .slice(1, -1)
        .map((row) => row.split(' T ')[1]),
    ).toEqual(["'a b'", ' c', '"it\'s"', ' x~'])
    expect(await lines(names, { C: true, quoting_style: 'c-maybe' })).toBe("a b  c\tit's  x~\n")
  })

  it('leaves ignored names and dot entries out', async () => {
    const names = ['.h', '.y~', 'v', 'w~']
    expect(await lines(names, { almost_all: true, ignore_backups: true })).toBe('.h\nv\n')
    expect(await lines(names, { all: true, ignore: ['.*'] })).toBe('v\nw~\n')
    expect(await lines(names, { hide: ['v'] })).toBe('w~\n')
    expect(await lines(names, { all: true, hide: ['v'] })).toBe('.\n..\n.h\n.y~\nv\nw~\n')
  })

  it('leads each row of -s with its blocks and a total', async () => {
    const sizes = { a: 5, b: 5000 }
    const of = (flags: Record<string, FlagValue>): Promise<string> =>
      lines(['a', 'b'], flags, undefined, sizes)
    expect(await of({ size: true })).toBe('total 12\n4 a\n8 b\n')
    expect(await of({ size: true, inode: true })).toBe('total 12\n? 4 a\n? 8 b\n')
    expect(await of({ size: true, human_readable: true })).toBe('total 12K\n4.0K a\n8.0K b\n')
    expect(await of({ size: true, block_size: '512' })).toBe('total 24\n 8 a\n16 b\n')
    const long = await of({ size: true, args_l: true, g: true, o: true })
    expect(long.split('\n')[1]?.startsWith('4 -rw-r--r-- 1    5 ')).toBe(true)
    expect(await lines(['a', 'b'], { size: true }, undefined, { a: 5 })).toBe('total ?\n4 a\n? b\n')
  })

  it('takes COLUMNS from the environment and leads stderr with its notices', async () => {
    expect(await lines(['aaaa', 'bbbb', 'cccc', 'dddd'], { C: true }, { COLUMNS: '22' })).toBe(
      'aaaa  cccc\nbbbb  dddd\n',
    )
    const [dir, entry] = listing(['a'])
    const env = { QUOTING_STYLE: 'bogus' }
    const result = await lsGeneric(
      [spec('/q'), spec('/nope')],
      { ...ctx({}), env },
      (p: PathSpec) => (key(p) === '/nope' ? enoent() : dir(p)),
      (p: PathSpec) => (key(p) === '/nope' ? enoent() : entry(p)),
      { statPath: null, flags: read({}, env) },
    )
    expect(result[1].exitCode).toBe(LS_FAILURE)
    // What ls reports goes before what it lists, said as the listing is read.
    expect(DEC.decode(await materialize(result[0]))).toBe('/q:\na\n')
    expect(DEC.decode(await materialize(result[1].stderr))).toBe(
      "ls: ignoring invalid value of environment variable QUOTING_STYLE: 'bogus'\n" +
        "ls: cannot access '/nope': No such file or directory\n",
    )
  })
})

it.each([
  [
    "touch -d '2024-03-05 06:07:08' /d/a; ls -lD /d/a",
    '  -rw-r--r-- 1 root root 0 Mar  5  2024 /d/a\n//DIRED// 40 44\n//DIRED-OPTIONS// --quoting-style=literal\n',
  ],
  ['mkdir /d/e; ls --dired -l /d/e', '  total 0\n//DIRED-OPTIONS// --quoting-style=literal\n'],
  [
    'mkdir /d/e /d/f; ls -lD /d/e /d/f',
    '  /d/e:\n  total 0\n\n  /d/f:\n  total 0\n//SUBDIRED// 2 6 21 25\n//DIRED-OPTIONS// --quoting-style=literal\n',
  ],
  [
    "touch -d '2024-03-05 06:07:08' '/d/b c'; ls -lDQ '/d/b c'",
    '  -rw-r--r-- 1 root root 0 Mar  5  2024 "/d/b c"\n//DIRED// 40 48\n//DIRED-OPTIONS// --quoting-style=c\n',
  ],
  [
    "touch -d '2024-03-05 06:07:08' /d/a; ls -l --author /d/a",
    '-rw-r--r-- 1 root root root 0 Mar  5  2024 /d/a\n',
  ],
  [
    "touch -d '2024-03-05 06:07:08' /d/a; ls -lg --author /d/a",
    '-rw-r--r-- 1 root root 0 Mar  5  2024 /d/a\n',
  ],
  ['touch /d/a; ls -D -C /d/a', '/d/a\n'],
])('%s', async (line, stdout) => {
  const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
  const io = await ws.shell(line)
  await ws.close()
  expect([io.stdoutText, io.stderrText]).toEqual([stdout, ''])
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_ls.py.
it.each([
  ['mkdir d; touch b a .h; ls', 'a\nb\nd\n', '', 0],
  ['mkdir d; touch b a .h; ls -a', '.\n..\n.h\na\nb\nd\n', '', 0],
  ['mkdir d; touch b a .h; ls -A', '.h\na\nb\nd\n', '', 0],
  ['mkdir d; touch b a .h; ls -F', 'a\nb\nd/\n', '', 0],
  ['mkdir d; touch b a .h; ls -p', 'a\nb\nd/\n', '', 0],
  ['mkdir d; touch b a .h; ls -r', 'd\nb\na\n', '', 0],
  ['mkdir d; touch b a .h; ls -1', 'a\nb\nd\n', '', 0],
  ['mkdir d; touch b a .h; ls -m', 'a, b, d\n', '', 0],
  ['mkdir d; touch b a .h; ls -Q', '"a"\n"b"\n"d"\n', '', 0],
  ['mkdir d; touch b a .h; ls -d d', 'd\n', '', 0],
  ['mkdir -p d/e; touch d/f; ls -R d', 'd:\ne\nf\n\nd/e:\n', '', 0],
  ['printf 123 > b; printf 1 > a; ls -S', 'b\na\n', '', 0],
  ['touch a.z b.y c.x; ls -X', 'c.x\nb.y\na.z\n', '', 0],
  ['touch f10 f9 f1; ls -v', 'f1\nf9\nf10\n', '', 0],
  ['touch a b~ c; ls -B', 'a\nc\n', '', 0],
  ['touch a b c; ls -I b', 'a\nc\n', '', 0],
  ['touch a b c; ls --hide=b', 'a\nc\n', '', 0],
  ['mkdir d; touch a; ls --group-directories-first', 'd\na\n', '', 0],
  ['ls nope; echo rc=$?', 'rc=2\n', "ls: cannot access 'nope': No such file or directory\n", 0],
  [
    'touch a; ls a nope; echo rc=$?',
    'a\nrc=2\n',
    "ls: cannot access 'nope': No such file or directory\n",
    0,
  ],
  [
    "printf 12 > f; touch -d '2000-01-02 03:04' f; ls -l --time-style=long-iso f",
    '-rw-r--r-- 1 root root 2 2000-01-02 03:04 f\n',
    '',
    0,
  ],
  [
    "printf 12 > f; touch -d '2000-01-02 03:04' f; ls -lgo --time-style=long-iso f",
    '-rw-r--r-- 1 2 2000-01-02 03:04 f\n',
    '',
    0,
  ],
  [
    "printf 12 > f; touch -d '2000-01-02 03:04' f; ls -ln --time-style=long-iso f",
    '-rw-r--r-- 1 0 0 2 2000-01-02 03:04 f\n',
    '',
    0,
  ],
  [
    "printf 12 > f; touch -d '2000-01-02 03:04' f; ls -l --time-style=+%Y f",
    '-rw-r--r-- 1 root root 2 2000 f\n',
    '',
    0,
  ],
  ['mkdir d; touch d/a d/b; ls -x d', 'a  b\n', '', 0],
  ['touch a; ln -s a l; ls -F l', 'l@\n', '', 0],
  ["touch a; ln -s a l; ls -l --time-style=+X l | cut -d' ' -f1,8-", 'lrwxrwxrwx -> a\n', '', 0],
  [
    'touch a; ln -s gone l; ls -L l; echo rc=$?',
    'rc=2\n',
    "ls: cannot access 'l': No such file or directory\n",
    0,
  ],
  ["touch 'a b'; ls --quoting-style=shell", "'a b'\n", '', 0],
  ["touch 'a b'; ls -b", 'a\\ b\n', '', 0],
  ['touch a; ls --format=commas', 'a\n', '', 0],
  ['touch a b; ls -w 1', 'a\nb\n', '', 0],
  [
    'touch a; ls --bogus; echo rc=$?',
    'rc=2\n',
    "ls: unrecognized option '--bogus'\nTry 'ls --help' for more information.\n",
    0,
  ],
  [
    "mkdir -p d/sub; touch d/f; printf x > d/x; chmod +x d/x; ln -s sub d/ld; ln -s nowhere d/dang; ln -s f d/lf; ls -lF --time-style=+X d | sed -E '1d; s/^(\\S+)\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+X /\\1 /'",
    'lrwxrwxrwx dang -> nowhere\n-rw-r--r-- f\nlrwxrwxrwx ld -> sub/\nlrwxrwxrwx lf -> f\ndrwxr-xr-x sub/\n-rwxr-xr-x x*\n',
    '',
    0,
  ],
  [
    "mkdir -p d/sub; touch d/f; printf x > d/x; chmod +x d/x; ln -s sub d/ld; ln -s nowhere d/dang; ln -s f d/lf; ls -l --indicator-style=file-type --time-style=+X d | sed -E '1d; s/^(\\S+)\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+X /\\1 /'",
    'lrwxrwxrwx dang -> nowhere\n-rw-r--r-- f\nlrwxrwxrwx ld -> sub/\nlrwxrwxrwx lf -> f\ndrwxr-xr-x sub/\n-rwxr-xr-x x\n',
    '',
    0,
  ],
  [
    "mkdir -p d/sub; touch d/f; printf x > d/x; chmod +x d/x; ln -s sub d/ld; ln -s nowhere d/dang; ln -s f d/lf; ls -lp --time-style=+X d | sed -E '1d; s/^(\\S+)\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+X /\\1 /'",
    'lrwxrwxrwx dang -> nowhere\n-rw-r--r-- f\nlrwxrwxrwx ld -> sub\nlrwxrwxrwx lf -> f\ndrwxr-xr-x sub/\n-rwxr-xr-x x\n',
    '',
    0,
  ],
  [
    'mkdir -p d/sub; touch d/f; printf x > d/x; chmod +x d/x; ln -s sub d/ld; ln -s nowhere d/dang; ln -s f d/lf; ls -F d',
    'dang@\nf\nld@\nlf@\nsub/\nx*\n',
    '',
    0,
  ],
  [
    'mkdir -p d/sub; touch d/f; printf x > d/x; chmod +x d/x; ln -s sub d/ld; ln -s nowhere d/dang; ln -s f d/lf; ls --indicator-style=classify -1 d',
    'dang@\nf\nld@\nlf@\nsub/\nx*\n',
    '',
    0,
  ],
  [
    'mkdir -p d/sub; touch d/f; printf x > d/x; chmod +x d/x; ln -s sub d/ld; ln -s nowhere d/dang; ln -s f d/lf; ls -1 --file-type d',
    'dang@\nf\nld@\nlf@\nsub/\nx\n',
    '',
    0,
  ],
  ['mkdir -p d/sub; touch d/f; ln -s sub d/ld; ls -dF d/ld d/ld/', 'd/ld@\nd/ld//\n', '', 0],
  ['mkdir -p d/sub; touch d/f; ln -s sub d/ld; ls -LF d', 'f\nld/\nsub/\n', '', 0],
  ['mkdir -p d/sub; touch d/f; ln -s sub d/ld; ls -H d/ld', '', '', 0],
  ['mkdir -p d/sub; touch d/f; ln -s sub d/ld; ls d/ld', '', '', 0],
  [
    'mkdir -p d/sub; touch d/f d/sub/z; ls -R --indicator-style=slash d',
    'd:\nf\nsub/\n\nd/sub:\nz\n',
    '',
    0,
  ],
  ['mkdir -p a b; touch a/1 b/2; ls a b', 'a:\n1\n\nb:\n2\n', '', 0],
  ['mkdir -p a; touch f a/1; ls f a', 'f\n\na:\n1\n', '', 0],
  [
    "touch f; ls -l --time-style=+X f nope 2>&1 | sed -E 's/^(\\S+)\\s+\\S+\\s+\\S+\\s+\\S+\\s+\\S+\\s+X /\\1 /'",
    "ls: cannot access 'nope': No such file or directory\n-rw-r--r-- f\n",
    '',
    0,
  ],
  ['touch b a c; ls -U | sort', 'a\nb\nc\n', '', 0],
  ['touch b a c; ls --sort=none | sort', 'a\nb\nc\n', '', 0],
  ['touch bb a ccc; ls --sort=width', 'a\nbb\nccc\n', '', 0],
  ['touch bb a ccc; ls --sort=width -r', 'ccc\nbb\na\n', '', 0],
  [
    'touch b a; ls --sort=bogus; echo rc=$?',
    'rc=1\n',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    0,
  ],
  ['touch a.z b.a c; ls -X', 'c\nb.a\na.z\n', '', 0],
  ['touch a.z b.a c; ls --sort=extension -r', 'a.z\nb.a\nc\n', '', 0],
  ['printf 333 > b; printf 1 > a; printf 22 > c; ls -S', 'b\nc\na\n', '', 0],
  ['printf 333 > b; printf 1 > a; printf 22 > c; ls -Sr', 'a\nc\nb\n', '', 0],
  [
    'touch -d 2000-01-01 b; touch -d 2001-01-01 a; touch -d 1999-01-01 c; ls -t',
    'a\nb\nc\n',
    '',
    0,
  ],
  [
    'touch -d 2000-01-01 b; touch -d 2001-01-01 a; touch -d 1999-01-01 c; ls -tr',
    'c\nb\na\n',
    '',
    0,
  ],
  ['touch f10 f9 f1; ls --sort=version -r', 'f10\nf9\nf1\n', '', 0],
  ['touch a b; ls --zero | od -c | head -1', '0000000   a  \\0   b  \\0\n', '', 0],
  [
    'touch a b; ls --dired --zero; echo rc=$?',
    'rc=2\n',
    'ls: --dired and --zero are incompatible\n',
    0,
  ],
  [
    'touch a b; ls -l --dired | tail -2',
    '//DIRED// 50 51 92 93\n//DIRED-OPTIONS// --quoting-style=literal\n',
    '',
    0,
  ],
  ['touch a b~ .h; ls -B', 'a\n', '', 0],
  ['touch a b~ .h; ls -A', '.h\na\nb~\n', '', 0],
  ['touch a b .h; ls -a', '.\n..\n.h\na\nb\n', '', 0],
  ['touch a b c; ls -a --hide=b', '.\n..\na\nb\nc\n', '', 0],
  ['touch a b c; ls -m', 'a, b, c\n', '', 0],
  ['touch aaaa bbbb cccc dddd; ls -C -w 12', 'aaaa  cccc\nbbbb  dddd\n', '', 0],
  ['touch aaaa bbbb cccc dddd; ls -C -w 12 -T 1', 'aaaa\t cccc\nbbbb\t dddd\n', '', 0],
  ["touch 'a b' 'c\"d'; ls -Q", '"a b"\n"c\\"d"\n', '', 0],
  ["touch 'a b' 'c\"d'; ls --quoting-style=shell", "'a b'\n'c\"d'\n", '', 0],
  ["touch 'a b' 'c\"d'; ls --quoting-style=shell-always", "'a b'\n'c\"d'\n", '', 0],
  ["touch 'a b' 'c\"d'; ls --quoting-style=c", '"a b"\n"c\\"d"\n', '', 0],
  ["touch 'a b' 'c\"d'; ls --quoting-style=escape", 'a\\ b\nc"d\n', '', 0],
  ["touch 'a b' 'c\"d'; ls --quoting-style=literal", 'a b\nc"d\n', '', 0],
  [
    "touch 'a b' 'c\"d'; ls --quoting-style=bogus; echo rc=$?",
    'rc=1\n',
    "ls: invalid argument 'bogus' for '--quoting-style'\nValid arguments are:\n  - 'literal'\n  - 'shell'\n  - 'shell-always'\n  - 'shell-escape'\n  - 'shell-escape-always'\n  - 'c'\n  - 'c-maybe'\n  - 'escape'\n  - 'locale'\n  - 'clocale'\nTry 'ls --help' for more information.\n",
    0,
  ],
  ['touch "$(printf \'a\\tb\')"; ls -b', 'a\\tb\n', '', 0],
  ['touch "$(printf \'a\\tb\')"; ls -N | od -c | head -1', '0000000   a  \\t   b  \\n\n', '', 0],
  ['touch "$(printf \'a\\tb\')"; ls -q', 'a?b\n', '', 0],
  ['mkdir d; touch f; chmod +x f; ln -s f l; ls -F', 'd/\nf*\nl@\n', '', 0],
  ['mkdir d; touch f; chmod +x f; ln -s f l; ls --indicator-style=slash', 'd/\nf\nl\n', '', 0],
  ['mkdir d; touch f; chmod +x f; ln -s f l; ls --indicator-style=file-type', 'd/\nf\nl@\n', '', 0],
  ['mkdir d; touch f; chmod +x f; ln -s f l; ls --indicator-style=classify', 'd/\nf*\nl@\n', '', 0],
  [
    'mkdir d; touch f; ls --indicator-style=bogus; echo rc=$?',
    'rc=1\n',
    "ls: invalid argument 'bogus' for '--indicator-style'\nValid arguments are:\n  - 'none'\n  - 'slash'\n  - 'file-type'\n  - 'classify'\nTry 'ls --help' for more information.\n",
    0,
  ],
  ['mkdir d; touch f; ls -p', 'd/\nf\n', '', 0],
  ['mkdir d; touch f; ls --classify=always', 'd/\nf\n', '', 0],
  ['mkdir d; touch f; ls --classify=never', 'd\nf\n', '', 0],
  ['mkdir d; touch f; ls --file-type', 'd/\nf\n', '', 0],
  ['mkdir d; touch f; ls --group-directories-first', 'd\nf\n', '', 0],
  ['mkdir d e; touch a f; ls --group-directories-first -r', 'e\nd\nf\na\n', '', 0],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -n f",
    '-rw-r--r-- 1 0 0 5 Jan  2  2000 f\n',
    '',
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -g f",
    '-rw-r--r-- 1 root 5 Jan  2  2000 f\n',
    '',
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -o f",
    '-rw-r--r-- 1 root 5 Jan  2  2000 f\n',
    '',
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04:05' f; TZ=UTC ls --full-time f",
    '-rw-r--r-- 1 root root 5 2000-01-02 03:04:05.000000000 +0000 f\n',
    '',
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -l --time-style=+%Y f",
    '-rw-r--r-- 1 root root 5 2000 f\n',
    '',
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -l --time-style=iso f",
    '-rw-r--r-- 1 root root 5 2000-01-02  f\n',
    '',
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -l --time-style=long-iso f",
    '-rw-r--r-- 1 root root 5 2000-01-02 03:04 f\n',
    '',
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -l --time-style=locale f",
    '-rw-r--r-- 1 root root 5 Jan  2  2000 f\n',
    '',
    0,
  ],
  [
    'printf 12345 > f; ls -l --time-style=bogus f; echo rc=$?',
    'rc=2\n',
    "ls: invalid argument 'bogus' for 'time style'\nValid arguments are:\n  - [posix-]full-iso\n  - [posix-]long-iso\n  - [posix-]iso\n  - [posix-]locale\n  - +FORMAT (e.g., +%H:%M) for a 'date'-style format\nTry 'ls --help' for more information.\n",
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -lh f",
    '-rw-r--r-- 1 root root 5 Jan  2  2000 f\n',
    '',
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -l --si f",
    '-rw-r--r-- 1 root root 5 Jan  2  2000 f\n',
    '',
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -l --block-size=K f",
    '-rw-r--r-- 1 root root 1K Jan  2  2000 f\n',
    '',
    0,
  ],
  [
    'printf 12345 > f; ls -s --block-size=1 --apparent-size f; echo rc=$?',
    'rc=2\n',
    "ls: unrecognized option '--apparent-size'\nTry 'ls --help' for more information.\n",
    0,
  ],
  [
    'printf 12345 > f; ls -l --block-size=x f; echo rc=$?',
    'rc=2\n',
    "ls: invalid --block-size argument 'x'\n",
    0,
  ],
  [
    "printf 12345 > f; touch -d '2000-01-02 03:04' f; ls -l --author f",
    '-rw-r--r-- 1 root root root 5 Jan  2  2000 f\n',
    '',
    0,
  ],
  ['mkdir -p d/e; touch d/f d/e/g; ls -R d', 'd:\ne\nf\n\nd/e:\ng\n', '', 0],
  ['mkdir -p d/e; touch d/f d/e/g; ls -R1 d', 'd:\ne\nf\n\nd/e:\ng\n', '', 0],
  ['mkdir -p d/e; touch d/f d/e/g; ls -d d d/e', 'd\nd/e\n', '', 0],
  ['mkdir -p d/e; touch d/f d/e/g; ls -d */', 'd/\n', '', 0],
  ['mkdir -p d/e; touch d/f; ln -s d l; ls -L l', 'e\nf\n', '', 0],
  ['mkdir -p d/e; touch d/f; ln -s d l; ls -H l', 'e\nf\n', '', 0],
  ['mkdir -p d/e; touch d/f; ln -s d l; ls l', 'e\nf\n', '', 0],
  ['mkdir -p d/e; touch d/f; ln -s d l; ls -l l | cut -c1,45-', 'l\n', '', 0],
  [
    'mkdir d; touch d/f; ls nope d; echo rc=$?',
    'd:\nf\nrc=2\n',
    "ls: cannot access 'nope': No such file or directory\n",
    0,
  ],
  [
    'touch f; ls f nope; echo rc=$?',
    'f\nrc=2\n',
    "ls: cannot access 'nope': No such file or directory\n",
    0,
  ],
  ['mkdir d; touch d/f; ls --format=commas d', 'f\n', '', 0],
  ['mkdir d; touch d/f; ls --format=single-column d', 'f\n', '', 0],
  ['mkdir d; touch d/f; ls --format=across d', 'f\n', '', 0],
  [
    'mkdir d; touch d/f; ls --format=bogus d; echo rc=$?',
    'rc=1\n',
    "ls: invalid argument 'bogus' for '--format'\nValid arguments are:\n  - 'verbose', 'long'\n  - 'commas'\n  - 'horizontal', 'across'\n  - 'vertical'\n  - 'single-column'\nTry 'ls --help' for more information.\n",
    0,
  ],
  ['mkdir d; touch d/f; ls --color=never d', 'f\n', '', 0],
  [
    'mkdir d; touch d/f; ls --color=bogus d; echo rc=$?',
    'rc=1\n',
    "ls: invalid argument 'bogus' for '--color'\nValid arguments are:\n  - 'always', 'yes', 'force'\n  - 'never', 'no', 'none'\n  - 'auto', 'tty', 'if-tty'\nTry 'ls --help' for more information.\n",
    0,
  ],
  ['mkdir d; touch d/f; ls -Z d', '? f\n', '', 0],
  ['mkdir d; touch d/f; ls -k -s d | head -1', 'total 0\n', '', 0],
  ['mkdir d; touch d/f; ls --width=x d; echo rc=$?', 'rc=2\n', "ls: invalid line width: 'x'\n", 0],
  ['mkdir d; touch d/f; ls --tabsize=x d; echo rc=$?', 'rc=2\n', "ls: invalid tab size: 'x'\n", 0],
  ['mkdir d; touch d/f; ls -w 0 d', 'f\n', '', 0],
  ['touch a b; ls -1 a b', 'a\nb\n', '', 0],
  ['touch a b; ls --literal', 'a\nb\n', '', 0],
  ['touch a b; ls --escape', 'a\nb\n', '', 0],
  ['touch a b; ls --directory .', '.\n', '', 0],
  ['touch a b; ls --ignore-backups', 'a\nb\n', '', 0],
  ['touch a b; ls --reverse', 'b\na\n', '', 0],
  ['touch a b; ls --almost-all', 'a\nb\n', '', 0],
  ['touch a b; ls --dereference-command-line-symlink-to-dir', 'a\nb\n', '', 0],
  ['touch a b; ls --time=atime --sort=time | sort', 'a\nb\n', '', 0],
  [
    'touch a b; ls --time=bogus; echo rc=$?',
    'rc=1\n',
    "ls: invalid argument 'bogus' for '--time'\nValid arguments are:\n  - 'atime', 'access', 'use'\n  - 'ctime', 'status'\n  - 'mtime', 'modification'\n  - 'birth', 'creation'\nTry 'ls --help' for more information.\n",
    0,
  ],
  ['touch a b; ls -c | sort', 'a\nb\n', '', 0],
  ['touch a b; ls -u | sort', 'a\nb\n', '', 0],
  [
    "printf a > f; ls --hyperlink=always f | sed 's|file://[^/]*/|file:///|'",
    '\u001b]8;;file:///data/f\u0007f\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "printf a > f; ls -1 --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
    '\u001b]8;;file:///data/f\u0007f\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "mkdir d; printf a > d/f; ls --hyperlink=always d | sed 's|file://[^/]*/|file:///|'",
    '\u001b]8;;file:///data/d/f\u0007f\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "printf a > 'a b'; ls --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
    '\u001b]8;;file:///data/a%20b\u0007a b\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "printf a > 'a b'; ls -Q --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
    '\u001b]8;;file:///data/a%20b\u0007"a b"\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "printf a > 'a b'; ls --quoting-style=shell --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
    "\u001b]8;;file:///data/a%20b\u0007'a b'\u001b]8;;\u0007\n",
    '',
    0,
  ],
  [
    "printf a > '\u00e9#%'; ls --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
    '\u001b]8;;file:///data/%c3%a9%23%25\u0007\u00e9#%\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "mkdir d; printf a > d/f; ls -R --hyperlink=always | sed 's|file://[^/]*/|file:///|g'",
    '\u001b]8;;file:///data\u0007.\u001b]8;;\u0007:\n\u001b]8;;file:///data/d\u0007d\u001b]8;;\u0007\n\n\u001b]8;;file:///data/d\u0007./d\u001b]8;;\u0007:\n\u001b]8;;file:///data/d/f\u0007f\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "printf a > f; ls -F --hyperlink=always | sed 's|file://[^/]*/|file:///|'",
    '\u001b]8;;file:///data/f\u0007f\u001b]8;;\u0007\n',
    '',
    0,
  ],
  ['touch aaa b cc; ls --sort=width', 'b\ncc\naaa\n', '', 0],
  ['touch aaa b cc; ls --sort=width -r', 'aaa\ncc\nb\n', '', 0],
  ['touch aaa b cc dd; ls --sort=width -1', 'b\ncc\ndd\naaa\n', '', 0],
  ['touch a.x b.x c.y a b.y; ls -X', 'a\na.x\nb.x\nb.y\nc.y\n', '', 0],
  ['touch a.x b.x c.y a b.y; ls -X -r', 'c.y\nb.y\nb.x\na.x\na\n', '', 0],
  [
    'ln -s l l; ls -L l; echo rc=$?',
    'rc=2\n',
    "ls: cannot access 'l': Too many levels of symbolic links\n",
    0,
  ],
  [
    'ln -s l l; ls -lL l; echo rc=$?',
    'rc=2\n',
    "ls: cannot access 'l': Too many levels of symbolic links\n",
    0,
  ],
  [
    'mkdir d; ln -s .. d/up; ls -LR d 2>&1 | head -5; echo rc=$?',
    'd:\nup\n\nd/up:\nd\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p d/e; ln -s .. d/e/up; ls -LR d; echo rc=$?',
    'd:\ne\n\nd/e:\nup\nrc=2\n',
    'ls: d/e/up: not listing already-listed directory\n',
    0,
  ],
  ['touch b a; ls -U | sort', 'a\nb\n', '', 0],
  ['touch b a; ls -f | sort', '.\n..\na\nb\n', '', 0],
  ['touch b a .h; ls -A', '.h\na\nb\n', '', 0],
  ['touch b a .h; ls -a', '.\n..\n.h\na\nb\n', '', 0],
  ['touch b a .h; ls -aA', '.h\na\nb\n', '', 0],
  ['touch b a .h; ls -Aa', '.\n..\n.h\na\nb\n', '', 0],
  [
    "ln -s nowhere l; ls -l --hyperlink=always l | sed 's|file://[^/]*/|file:///|g; s/^.*[0-9]:[0-9][0-9] //'",
    '\u001b]8;;file:///data/nowhere\u0007l\u001b]8;;\u0007 -> \u001b]8;;file:///data/nowhere\u0007nowhere\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "mkdir d; ln -s d l; ls -l --hyperlink=always l | sed 's|file://[^/]*/|file:///|g; s/^.*[0-9]:[0-9][0-9] //'",
    '\u001b]8;;file:///data/d\u0007l\u001b]8;;\u0007 -> \u001b]8;;file:///data/d\u0007d\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "printf a > f; ln -s f l; ls --hyperlink=always l | sed 's|file://[^/]*/|file:///|g'",
    '\u001b]8;;file:///data/f\u0007l\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "printf a > f; ln -s f l; ls -L --hyperlink=always l | sed 's|file://[^/]*/|file:///|g'",
    '\u001b]8;;file:///data/f\u0007l\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "mkdir d e; printf a > d/f; ls --hyperlink=always d e | sed 's|file://[^/]*/|file:///|g'",
    '\u001b]8;;file:///data/d\u0007d\u001b]8;;\u0007:\n\u001b]8;;file:///data/d/f\u0007f\u001b]8;;\u0007\n\n\u001b]8;;file:///data/e\u0007e\u001b]8;;\u0007:\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; ls -R --hyperlink=always d | sed 's|file://[^/]*/|file:///|g'",
    '\u001b]8;;file:///data/d\u0007d\u001b]8;;\u0007:\n\u001b]8;;file:///data/d/e\u0007e\u001b]8;;\u0007\n\n\u001b]8;;file:///data/d/e\u0007d/e\u001b]8;;\u0007:\n',
    '',
    0,
  ],
  [
    "mkdir -p d/e; ln -s d l; ls --hyperlink=always l/ | sed 's|file://[^/]*/|file:///|g'",
    '\u001b]8;;file:///data/d/e\u0007e\u001b]8;;\u0007\n',
    '',
    0,
  ],
  [
    "printf a > f; ln -s ../data/f l; ls -l --hyperlink=always l | sed 's|file://[^/]*/|file:///|g; s/^.*[0-9]:[0-9][0-9] //'",
    '\u001b]8;;file:///data/f\u0007l\u001b]8;;\u0007 -> \u001b]8;;file:///data/f\u0007../data/f\u001b]8;;\u0007\n',
    '',
    0,
  ],
  ['touch a b c dd ee; ls -C -w 3', 'a\nb\nc\ndd\nee\n', '', 0],
  ['touch a b c dd ee; ls -x -w 3', 'a\nb\nc\ndd\nee\n', '', 0],
  ['touch a b c dd ee; ls -C -w 4', 'a  dd\nb  ee\nc\n', '', 0],
  ['touch a b c dd ee; ls -x -w 4', 'a\nb\nc\ndd\nee\n', '', 0],
  ['touch a b c dd ee; ls -C -w 6', 'a  dd\nb  ee\nc\n', '', 0],
  ['touch a b c dd ee; ls -x -w 6', 'a\nb\nc\ndd\nee\n', '', 0],
  ['touch a b c dd ee; ls -C -w 7', 'a  dd\nb  ee\nc\n', '', 0],
  ['touch a b c dd ee; ls -x -w 7', 'a\nb\nc\ndd\nee\n', '', 0],
  ['touch a b c dd ee; ls -C -w 8', 'a  dd\nb  ee\nc\n', '', 0],
  ['touch a b c dd ee; ls -x -w 8', 'a   b\nc   dd\nee\n', '', 0],
  ['touch a b c dd ee; ls -C -w 10', 'a  dd\nb  ee\nc\n', '', 0],
  ['touch a b c dd ee; ls -x -w 10', 'a   b\nc   dd\nee\n', '', 0],
  ['touch a b c dd ee; ls -C -w 11', 'a  c   ee\nb  dd\n', '', 0],
  ['touch a b c dd ee; ls -x -w 11', 'a   b\nc   dd\nee\n', '', 0],
  ['touch a b c d e f g h i j; ls -C -w 3', 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n', '', 0],
  ['touch a b c d e f g h i j; ls -x -w 3', 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n', '', 0],
  ['touch a b c d e f g h i j; ls -C -w 4', 'a  f\nb  g\nc  h\nd  i\ne  j\n', '', 0],
  ['touch a b c d e f g h i j; ls -x -w 4', 'a  b\nc  d\ne  f\ng  h\ni  j\n', '', 0],
  ['touch a b c d e f g h i j; ls -C -w 6', 'a  f\nb  g\nc  h\nd  i\ne  j\n', '', 0],
  ['touch a b c d e f g h i j; ls -x -w 6', 'a  b\nc  d\ne  f\ng  h\ni  j\n', '', 0],
  ['touch a b c d e f g h i j; ls -C -w 7', 'a  e  i\nb  f  j\nc  g\nd  h\n', '', 0],
  ['touch a b c d e f g h i j; ls -x -w 7', 'a  b  c\nd  e  f\ng  h  i\nj\n', '', 0],
  ['touch a b c d e f g h i j; ls -C -w 8', 'a  e  i\nb  f  j\nc  g\nd  h\n', '', 0],
  ['touch a b c d e f g h i j; ls -x -w 8', 'a  b  c\nd  e  f\ng  h  i\nj\n', '', 0],
  ['touch a b c d e f g h i j; ls -C -w 10', 'a  d  g  j\nb  e  h\nc  f  i\n', '', 0],
  ['touch a b c d e f g h i j; ls -x -w 10', 'a  b  c  d\ne  f  g  h\ni  j\n', '', 0],
  ['touch a b c d e f g h i j; ls -C -w 11', 'a  d  g  j\nb  e  h\nc  f  i\n', '', 0],
  ['touch a b c d e f g h i j; ls -x -w 11', 'a  b  c  d\ne  f  g  h\ni  j\n', '', 0],
  ['touch a bb c; ls -C -w 3', 'a\nbb\nc\n', '', 0],
  ['touch a bb c; ls -x -w 3', 'a\nbb\nc\n', '', 0],
  ['touch a bb c; ls -C -w 4', 'a\nbb\nc\n', '', 0],
  ['touch a bb c; ls -x -w 4', 'a  bb\nc\n', '', 0],
  ['touch a bb c; ls -C -w 6', 'a\nbb\nc\n', '', 0],
  ['touch a bb c; ls -x -w 6', 'a  bb\nc\n', '', 0],
  ['touch a bb c; ls -C -w 7', 'a\nbb\nc\n', '', 0],
  ['touch a bb c; ls -x -w 7', 'a  bb\nc\n', '', 0],
  ['touch a bb c; ls -C -w 8', 'a   c\nbb\n', '', 0],
  ['touch a bb c; ls -x -w 8', 'a  bb\nc\n', '', 0],
  ['touch a bb c; ls -C -w 10', 'a   c\nbb\n', '', 0],
  ['touch a bb c; ls -x -w 10', 'a  bb\nc\n', '', 0],
  ['touch a bb c; ls -C -w 11', 'a  bb  c\n', '', 0],
  ['touch a bb c; ls -x -w 11', 'a  bb  c\n', '', 0],
  // GNU's option loop checks each value as it takes it and stops at the
  // first word getopt refuses, so a bad value typed before that word is
  // the one refused; typed after it, or valid, the word is.
  ['ls --block-size=x --nope', '', "ls: invalid --block-size argument 'x'\n", 2],
  [
    'ls --color=bogus --color',
    '',
    "ls: invalid argument 'bogus' for '--color'\nValid arguments are:\n  - 'always', 'yes', 'force'\n  - 'never', 'no', 'none'\n  - 'auto', 'tty', 'if-tty'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --color=bogus --nope',
    '',
    "ls: invalid argument 'bogus' for '--color'\nValid arguments are:\n  - 'always', 'yes', 'force'\n  - 'never', 'no', 'none'\n  - 'auto', 'tty', 'if-tty'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --format=bogus --nope',
    '',
    "ls: invalid argument 'bogus' for '--format'\nValid arguments are:\n  - 'verbose', 'long'\n  - 'commas'\n  - 'horizontal', 'across'\n  - 'vertical'\n  - 'single-column'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --hyperlink=bogus --nope',
    '',
    "ls: invalid argument 'bogus' for '--hyperlink'\nValid arguments are:\n  - 'always', 'yes', 'force'\n  - 'never', 'no', 'none'\n  - 'auto', 'tty', 'if-tty'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --indicator-style=bogus --nope',
    '',
    "ls: invalid argument 'bogus' for '--indicator-style'\nValid arguments are:\n  - 'none'\n  - 'slash'\n  - 'file-type'\n  - 'classify'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --nope --sort=bogus',
    '',
    "ls: unrecognized option '--nope'\nTry 'ls --help' for more information.\n",
    2,
  ],
  [
    'ls --quoting-style=bogus --nope',
    '',
    "ls: invalid argument 'bogus' for '--quoting-style'\nValid arguments are:\n  - 'literal'\n  - 'shell'\n  - 'shell-always'\n  - 'shell-escape'\n  - 'shell-escape-always'\n  - 'c'\n  - 'c-maybe'\n  - 'escape'\n  - 'locale'\n  - 'clocale'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --sort=bogus --all=x',
    '',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --sort=bogus --nope',
    '',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --sort=bogus --sort',
    '',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --sort=bogus --sort=size --nope',
    '',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --sort=bogus -I',
    '',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --sort=bogus -w x',
    '',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --sort=bogus -y',
    '',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --sort=s --nope',
    '',
    "ls: unrecognized option '--nope'\nTry 'ls --help' for more information.\n",
    2,
  ],
  [
    'ls --sort=size --nope',
    '',
    "ls: unrecognized option '--nope'\nTry 'ls --help' for more information.\n",
    2,
  ],
  [
    'ls --sort=size --sort=bogus --nope',
    '',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --time-style=bogus --nope',
    '',
    "ls: unrecognized option '--nope'\nTry 'ls --help' for more information.\n",
    2,
  ],
  [
    'ls --time-style=bogus --sort=bogus',
    '',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls --time=bogus --nope',
    '',
    "ls: invalid argument 'bogus' for '--time'\nValid arguments are:\n  - 'atime', 'access', 'use'\n  - 'ctime', 'status'\n  - 'mtime', 'modification'\n  - 'birth', 'creation'\nTry 'ls --help' for more information.\n",
    1,
  ],
  [
    'ls -I',
    '',
    "ls: option requires an argument -- 'I'\nTry 'ls --help' for more information.\n",
    2,
  ],
  [
    'ls -I x --sort=bogus --nope',
    '',
    "ls: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'none'\n  - 'size'\n  - 'time'\n  - 'version'\n  - 'extension'\n  - 'name'\n  - 'width'\nTry 'ls --help' for more information.\n",
    1,
  ],
  ['ls -T x --nope', '', "ls: invalid tab size: 'x'\n", 2],
  ['ls -T x -w y --nope', '', "ls: invalid tab size: 'x'\n", 2],
  ['ls -w x --nope', '', "ls: invalid line width: 'x'\n", 2],
  ['ls -w x --sort=bogus', '', "ls: invalid line width: 'x'\n", 2],
  [
    "touch 'a b' c; ls -C --zero | tr '\\0' @; echo; ls --zero -C | tr '\\0' @; ls -Q --zero | tr '\\0' @; echo; ls --zero -Q | tr '\\0' @",
    'a b@c@\na b  c@a b@c@\n"a b"@"c"@',
    '',
    0,
  ],
  ["touch a b; ls -q --zero -m | tr '\\0' @; ls -l --zero | wc -l", 'a, b@0\n', '', 0],
  [
    'mkdir d; touch f; ls -p --classify=never; ls --file-type --classify=auto; ls -p -F',
    'd/\nf\nd/\nf\nd/\nf\n',
    '',
    0,
  ],
  [
    "touch $'t\\tb' c x~; LC_ALL=C.UTF-8 ls -C -w 40; LC_ALL=C ls -C -w 40; ls -C -w 40",
    'c  t\tb    x~\nc  t\tb  x~\nc  t\tb  x~\n',
    '',
    0,
  ],
  [
    "touch $'t\\tab' a größe; LC_ALL=C.UTF-8 ls --sort=width; LC_ALL=C ls --sort=width",
    't\tab\na\ngröße\na\ngröße\nt\tab\n',
    '',
    0,
  ],
  [
    'touch aaaa bb cccc d; ls -s -m | tail -n 1 | tr -d 0-9; ls -C -w 12 -F; ls -x -w 12',
    ' aaaa,  bb,  cccc,  d\naaaa  cccc\nbb    d\naaaa  bb\ncccc  d\n',
    '',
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

it('keeps a cross-mount parent listing on its mount', async () => {
  const machine = new ScriptedMachine('box', new FakeFiles().answer)
  const ws = new Workspace(
    { '/': new MachineVFS({ root: '/' }), '/workspace': new RAMVFS() },
    { mode: MountMode.WRITE, machines: { box: machine }, env: { PATH: '/usr/bin' } },
  )
  try {
    const result = await ws.shell('ls -la', { cwd: '/workspace' })
    expect([result.exitCode, result.stderrText]).toEqual([0, ''])
    expect(machine.execCalls, machine.lines.join('\n')).toBe(0)
    expect(result.stdoutText.split('\n')).toContain('drwxr-xr-x 1 root root 4096 - ..')

    expect(await run(ws, 'mkdir /workspace/sub')).toEqual([0, '', ''])
    const [code, out, err] = await run(ws, 'ls -la --time-style=+STAMP /workspace/sub')
    expect([code, err]).toEqual([0, ''])
    expect(out.split('\n')).toContain('drwxr-xr-x 3 root root 4096 STAMP ..')
  } finally {
    await ws.close()
  }
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_ls.py.
it.each([
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; ls d; echo rc=$?',
    'rc=2\n',
    "ls: cannot open directory 'd': Permission denied\n",
    0,
  ],
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; ls -R; echo rc=$?',
    '.:\nd\nrc=1\n',
    "ls: cannot open directory './d': Permission denied\n",
    0,
  ],
  [
    [['readdir', '/d/e', 'EACCES']],
    'mkdir -p d/e; printf a > d/e/f; ls -R d; echo rc=$?',
    'd:\ne\nrc=1\n',
    "ls: cannot open directory 'd/e': Permission denied\n",
    0,
  ],
  [
    [['readdir', '/d/e', 'EACCES']],
    'mkdir -p d/e; printf a > d/e/f; ls -R /data/d; echo rc=$?',
    '/data/d:\ne\nrc=1\n',
    "ls: cannot open directory '/data/d/e': Permission denied\n",
    0,
  ],
  [
    [['readdir', '/d/e', 'EACCES']],
    'mkdir -p d/e; printf a > d/e/f; ls -R ./d/; echo rc=$?',
    './d/:\ne\nrc=1\n',
    "ls: cannot open directory './d/e': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; ls d/f; echo rc=$?',
    'rc=2\n',
    "ls: cannot access 'd/f': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/f', 'EACCES'],
      ['read', '/d/f', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; ls -l d; echo rc=$?',
    'rc=2\n',
    "ls: cannot open directory 'd': Permission denied\n",
    0,
  ],
  [
    [
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
    ],
    'mkdir d; printf a > d/f; ls -a d; echo rc=$?',
    'rc=2\n',
    "ls: cannot open directory 'd': Permission denied\n",
    0,
  ],
  [
    [
      ['readdir', '/d/e', 'EACCES'],
      ['read_tree', '/d/e', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir -p d/e; printf a > d/f; test -e .arm; ls -R1 d; echo rc=$?',
    'd:\ne\nf\nrc=1\n',
    "ls: cannot open directory 'd/e': Permission denied\n",
    0,
  ],
  [
    [
      ['stat', '/d/e', 'EACCES'],
      ['readdir', '/d', 'EACCES'],
      ['read_tree', '/d', 'EACCES'],
      ['arm', '/.arm', 'ENOENT'],
    ],
    'mkdir d d/e; test -e .arm; ls -d d/e; echo rc=$?',
    'rc=2\n',
    "ls: cannot access 'd/e': Permission denied\n",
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

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory: /dev/stdin is root's link to /proc/self/fd/0, and /dev/fd/0 the
// owner's link to what the descriptor has open, gone with none open.
it.each([
  [
    "ls -l /dev/stdin | cut -c1-10; ls -l /dev/stdin | sed 's/.* \\/dev/\\/dev/'",
    'lrwxrwxrwx\n/dev/stdin -> /proc/self/fd/0\n',
    '',
    0,
  ],
  [
    "ls -l /dev/fd/0 < /dev/null | cut -c1-10; ls -l /dev/fd/0 < /dev/null | sed 's/.* \\/dev/\\/dev/'",
    'lr-x------\n/dev/null\n',
    '',
    0,
  ],
  ["echo hi > f; ls -l /dev/fd/0 < f | sed 's/.* \\/dev/\\/dev/'", '/dev/fd/0 -> /data/f\n', '', 0],
  ['ls -lL /dev/fd/0 < /dev/null | cut -c1-10', 'crw-rw-rw-\n', '', 0],
  [
    'ls /dev/fd/0 <&-; echo rc=$?',
    'rc=2\n',
    "ls: cannot access '/dev/fd/0': No such file or directory\n",
    0,
  ],
  [
    'ls -l /dev/fd/0 <&-; echo rc=$?',
    'rc=2\n',
    "ls: cannot access '/dev/fd/0': No such file or directory\n",
    0,
  ],
] as [string, string, string, number][])(
  'ls sees the stdin names in %s as Linux links',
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
