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
// diff's stdin operands and as-typed names, pinned on GNU diffutils 3.10.
// Mirrors python/tests/commands/builtin/generic/test_diff.py.

import { describe, expect, it } from 'vitest'
import { diffGeneric, parseFlags, quoteHeaderName, switchWords, type DiffFlags } from './diff.ts'
import { specOf } from '../../spec/builtins.ts'
import { parseFlags as parseLineFlags } from '../../../workspace/executor/command/flags.ts'
import { ALL_COMMANDS } from '../../../policy/builtin/output_cap.ts'
import { FileStat, FileType, Limit, MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../config.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { Files } from '../../../workspace/files.ts'
import { UsageError } from '../../errors.ts'
import { PipeClosed } from '../../../io/errors.ts'
import { OutputStream } from '../../../io/stream.ts'
import { enoent, enotdir } from '../../../errors/fs.ts'
import { CommandTimeoutError } from '../../../errors/types.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import type { DiffComputer, PairOutcome } from '../../../rs/diff_types.ts'
import { DiffPool } from '../../../rs/diff_pool.ts'
import { eacces } from '../../../errors/fs.ts'
import { FaultRAM } from '../../../test-utils.ts'

type Rest = Parameters<typeof diffGeneric> extends [unknown, ...infer R] ? R : never

// What diff's builder does: read the flags, then compare.
async function diffRun(...[paths, ctx, ...rest]: Rest): ReturnType<typeof diffGeneric> {
  const parsed = parseFlags(ctx.flags)
  if (parsed instanceof IOResult) return [null, parsed]
  return diffGeneric(parsed, paths, ctx, ...rest)
}

const ENC = new TextEncoder()

function operand(raw: string, virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: virtual.slice(3), rawPath: raw })
}

const DASH = operand('-', '/d/-')
const DEV_STDIN = new PathSpec({ virtual: '/dev/stdin', directory: '/dev', vfsPath: 'stdin' })
const DIRS: Record<string, string[]> = { '/d/sub': ['x'], '/d/sub2': ['x', 'y'] }

it('compares inputs larger than the default budget in brief mode', async () => {
  let readBytes = 0
  async function* read(): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    const chunk = new Uint8Array(16384).fill(120)
    for (let i = 0; i < 2176; i++) {
      readBytes += chunk.byteLength
      yield chunk
    }
  }
  await runWithMemory(new MemoryBudget(32 << 20, () => 0), async () => {
    const [out, io] = await diffRun(
      [operand('a', '/d/a'), operand('b', '/d/b')],
      { flags: { brief: true }, stdin: null, cwd: operand('/', '/') },
      read,
      readdir,
      stat,
    )
    expect(await materialize(out)).toEqual(new Uint8Array())
    expect(io.exitCode).toBe(0)
  })
  expect(readBytes).toBe(68 << 20)
})

it('answers brief from sizes and stops at the first difference', async () => {
  const files: Record<string, Uint8Array> = {
    '/d/a': new Uint8Array(5000).fill(120),
    '/d/b': new Uint8Array(5001).fill(120),
    '/d/c': new Uint8Array(5000).fill(121),
  }
  let readBytes = 0
  async function* read(p: PathSpec): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    const data = files[p.virtual] ?? new Uint8Array()
    for (let at = 0; at < data.byteLength; at += 1000) {
      readBytes += 1000
      yield data.subarray(at, at + 1000)
    }
  }
  function sizeOf(p: PathSpec): Promise<number | null> {
    return Promise.resolve(files[p.virtual]?.byteLength ?? null)
  }
  for (const [other, readTotal, sizes] of [
    ['b', 0, sizeOf],
    ['c', 2000, null],
  ] as const) {
    readBytes = 0
    const [out, io] = await diffRun(
      [operand('a', '/d/a'), operand(other, `/d/${other}`)],
      { flags: { brief: true }, stdin: null, cwd: operand('/', '/') },
      read,
      readdir,
      stat,
      sizes,
    )
    expect(await materialize(out)).toEqual(ENC.encode(`Files a and ${other} differ\n`))
    expect([io.exitCode, readBytes]).toEqual([1, readTotal])
  }
})

function statFiles(modified: string): Files {
  const dispatch: DispatchFn = (op, path) => {
    if (op !== 'stat') return Promise.reject(new Error(`unexpected ${op}`))
    const stat = new FileStat({ name: path.virtual, type: FileType.FILE, modified })
    return Promise.resolve([stat, new IOResult()])
  }
  return new Files(dispatch, null, null, { logOps: false })
}

function readdir(p: PathSpec): Promise<string[]> {
  return Promise.resolve(DIRS[p.virtual] ?? [])
}

function stat(p: PathSpec): Promise<FileStat> {
  const type = p.virtual in DIRS ? FileType.DIRECTORY : FileType.FILE
  return Promise.resolve(new FileStat({ name: p.virtual.split('/').pop() ?? '', type }))
}

describe('diffGeneric with stdin', () => {
  it('takes two stdin operands as one file', async () => {
    const unread = (p: PathSpec): AsyncIterable<Uint8Array> => {
      throw new Error(`read ${p.virtual}`)
    }
    const ctx = { flags: {}, stdin: ENC.encode('abc') } as unknown as Context
    const [out, io] = await diffRun([DASH, DEV_STDIN], ctx, unread, readdir, stat)
    expect([out, io.exitCode]).toEqual([null, 0])
  })

  it('names a missing operand before either is read', async () => {
    const unread = (p: PathSpec): AsyncIterable<Uint8Array> => {
      throw new Error(`read ${p.virtual}`)
    }
    const statGone = (p: PathSpec): Promise<FileStat> =>
      p.virtual === '/d/gone' ? Promise.reject(enoent(p.virtual)) : stat(p)
    const ctx = { flags: {} } as unknown as Context
    const [out, io] = await diffRun(
      [operand('slow', '/d/slow'), operand('gone', '/d/gone')],
      ctx,
      unread,
      readdir,
      statGone,
    )
    expect([out, io.exitCode, new TextDecoder().decode(io.stderr as Uint8Array)]).toEqual([
      null,
      2,
      'diff: gone: No such file or directory\n',
    ])
  })

  it('names each operand that fails its stat', async () => {
    const unread = (p: PathSpec): AsyncIterable<Uint8Array> => {
      throw new Error(`read ${p.virtual}`)
    }
    const statBad = (p: PathSpec): Promise<FileStat> =>
      Promise.reject(p.virtual === '/d/gone' ? enoent(p.virtual) : enotdir(p.virtual))
    const ctx = { flags: { new_file: true } } as unknown as Context
    const [out, io] = await diffRun(
      [operand('gone', '/d/gone'), operand('f/child', '/d/f/child')],
      ctx,
      unread,
      readdir,
      statBad,
    )
    expect([out, io.exitCode, new TextDecoder().decode(io.stderr as Uint8Array)]).toEqual([
      null,
      2,
      'diff: gone: No such file or directory\ndiff: f/child: Not a directory\n',
    ])
  })

  it('keeps the option words as typed for the header', () => {
    expect(switchWords(['-ru', '--exclude', '.git', 'a', 'b', '-x*.log'])).toEqual([
      '-ru',
      '--exclude',
      '.git',
      '-x*.log',
    ])
    expect(switchWords(['--exclude=.git', '-r', 'a', '--', '-b'])).toEqual([
      '--exclude=.git',
      '-r',
      '--',
    ])
    expect(switchWords(['-rx', 'pat', '-U', '1', 'a', 'b'])).toEqual(['-rx', 'pat', '-U', '1'])
  })
})

describe('diff headers', () => {
  it('C-quotes a header name the way GNU diff does', () => {
    expect(quoteHeaderName('plain/é\x7f')).toBe('plain/é\x7f')
    expect(quoteHeaderName('sp ace')).toBe('"sp ace"')
    expect(quoteHeaderName('t\tq"b\\')).toBe('"t\\tq\\"b\\\\"')
    expect(quoteHeaderName('c\x01')).toBe('"c\\001"')
  })

  it('reads the time the namespace keeps', async () => {
    const read = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield ENC.encode(p.virtual === '/d/a' ? 'x\n' : 'y\n')
    }
    const backend = (p: PathSpec): Promise<FileStat> =>
      Promise.resolve(
        new FileStat({ name: p.virtual, type: FileType.FILE, modified: '2026-10-05T00:00:00Z' }),
      )
    const vfs = statFiles('2021-06-15T12:00:00Z')
    const ctx = { flags: { u: true }, stdin: new Uint8Array(), vfs } as unknown as Context
    const [out] = await diffRun(
      [operand('a', '/d/a'), operand('b', '/d/b')],
      ctx,
      read,
      readdir,
      backend,
    )
    expect(new TextDecoder().decode(await materialize(out)).split('\n')[0]).toBe(
      '--- a\t2021-06-15 12:00:00.000000000 +0000',
    )
  })

  it('reads in the TZ zone with every digit of the stamp', async () => {
    const read = async function* (): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield ENC.encode('x\n')
    }
    const backend = (p: PathSpec): Promise<FileStat> =>
      p.virtual === '/d/gone'
        ? Promise.reject(Object.assign(new Error(p.virtual), { code: 'ENOENT' }))
        : Promise.resolve(new FileStat({ name: p.virtual, type: FileType.FILE }))
    const ctx = {
      flags: { u: true, new_file: true },
      stdin: new Uint8Array(),
      vfs: statFiles('2026-03-04T05:06:07.123456789Z'),
      env: { TZ: 'Asia/Hong_Kong' },
    } as unknown as Context
    const [out] = await diffRun(
      [operand('a', '/d/a'), operand('gone', '/d/gone')],
      ctx,
      read,
      readdir,
      backend,
    )
    expect(
      new TextDecoder()
        .decode(await materialize(out))
        .split('\n')
        .slice(0, 2),
    ).toEqual([
      '--- a\t2026-03-04 13:06:07.123456789 +0800',
      '+++ gone\t1970-01-01 08:00:00.000000000 +0800',
    ])
  })

  it('carries each side mtime in a unified header', async () => {
    const files: Record<string, string> = { '/d/a b': 'x\ny\n', '/d/c': 'x\nz\n' }
    const read = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield ENC.encode(files[p.virtual] ?? '')
    }
    const statOf = (p: PathSpec): Promise<FileStat> => {
      if (!(p.virtual in files))
        return Promise.reject(Object.assign(new Error(p.virtual), { code: 'ENOENT' }))
      return Promise.resolve(
        new FileStat({ name: p.virtual, type: FileType.FILE, modified: '2026-01-02T03:04:05Z' }),
      )
    }
    const pair = [operand('a b', '/d/a b'), operand('c', '/d/c')]
    const ctx = { flags: { u: true }, stdin: new Uint8Array() } as unknown as Context
    const [out, io] = await diffRun(pair, ctx, read, readdir, statOf)
    expect(io.exitCode).toBe(1)
    expect(
      new TextDecoder()
        .decode(await materialize(out))
        .split('\n')
        .slice(0, 2),
    ).toEqual([
      '--- "a b"\t2026-01-02 03:04:05.000000000 +0000',
      '+++ c\t2026-01-02 03:04:05.000000000 +0000',
    ])
    const gone = {
      flags: { u: true, new_file: true },
      stdin: new Uint8Array(),
    } as unknown as Context
    const [absent] = await diffRun(
      [operand('c', '/d/c'), operand('gone', '/d/gone')],
      gone,
      read,
      readdir,
      statOf,
    )
    expect(new TextDecoder().decode(await materialize(absent)).split('\n')[1]).toBe(
      '+++ gone\t1970-01-01 00:00:00.000000000 +0000',
    )
  })
})

it('reports a read failing mid-stream as trouble and closes its input', async () => {
  const closed: string[] = []
  async function* read(p: PathSpec): AsyncIterable<Uint8Array> {
    try {
      yield ENC.encode('x\n')
      await Promise.resolve()
      if (p.virtual === '/d/a') throw eacces(p)
      yield ENC.encode('y\n')
    } finally {
      closed.push(p.virtual)
    }
  }
  const pool = new DiffPool()
  const ctx: Context = { flags: {}, stdin: null, cwd: PathSpec.fromStrPath('/'), diff: pool }
  try {
    const failed = [operand('a', '/d/a'), operand('b', '/d/b')]
    const [out, io] = await diffRun(failed, ctx, read, readdir, stat)
    expect([out, io.exitCode]).toEqual([null, 2])
    expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(
      'diff: a: Permission denied\n',
    )
    expect(closed).toEqual(['/d/a'])
    const same = [operand('b', '/d/b'), operand('c', '/d/c')]
    const [, again] = await diffRun(same, ctx, read, readdir, stat)
    expect(again.exitCode).toBe(0)
    expect(closed).toEqual(['/d/a', '/d/b', '/d/c'])
  } finally {
    await pool.close()
  }
})

it.each([
  new CommandTimeoutError('diff', 1),
  new PipeClosed(),
  new UsageError('diff: scope refused', 1),
  new DOMException('execute aborted', 'AbortError'),
])('preserves host control failures raised by filesystem work, %s', async (failure) => {
  const unread = (_path: PathSpec): AsyncIterable<Uint8Array> => {
    throw new Error('unexpected input read')
  }
  const ctx: Context = { flags: { recursive: true }, stdin: null, cwd: PathSpec.fromStrPath('/') }
  await expect(
    diffRun([operand('a', '/d/a'), operand('b', '/d/b')], ctx, unread, readdir, () =>
      Promise.reject(failure),
    ),
  ).rejects.toBe(failure)
})

describe('diff with many output chunks', () => {
  const output = Array.from({ length: 200_000 }, (_, i) => ENC.encode(i < 100_000 ? '<' : '>'))
  const expected = '<'.repeat(100_000) + '>'.repeat(100_000)
  const unread = (_path: PathSpec): AsyncIterable<Uint8Array> => {
    throw new Error('unexpected input read')
  }
  const directories = new Set(['/d/a', '/d/b', '/d/a/sub', '/d/b/sub'])
  const directoryStat = (path: PathSpec): Promise<FileStat> =>
    Promise.resolve(
      new FileStat({
        name: path.virtual,
        type: directories.has(path.virtual) ? FileType.DIRECTORY : FileType.FILE,
      }),
    )
  const children = (path: PathSpec): Promise<string[]> =>
    Promise.resolve(path.virtual.endsWith('/sub') ? ['x'] : ['sub'])

  it.each<PairOutcome>(['equal', 'different'])(
    'preserves %s output through nested directories',
    async (outcome) => {
      const computer: DiffComputer = {
        compare: () =>
          Promise.resolve({ outcome, status: outcome === 'equal' ? 0 : 1, output, stderr: [] }),
      }
      const ctx: Context = {
        flags: { recursive: true },
        argv: ['-r', 'a', 'b'],
        stdin: null,
        cwd: PathSpec.fromStrPath('/'),
        diff: computer,
      }
      const [out, io] = await diffRun(
        [operand('a', '/d/a'), operand('b', '/d/b')],
        ctx,
        unread,
        children,
        directoryStat,
      )
      expect(io.exitCode).toBe(outcome === 'equal' ? 0 : 1)
      expect(new TextDecoder().decode(await materialize(io.stderr))).toBe('')
      const header = outcome === 'different' ? 'diff -r a/sub/x b/sub/x\n' : ''
      expect(new TextDecoder().decode(await materialize(out))).toBe(header + expected)
    },
  )

  it.each([false, true])('preserves diagnostics with recursive=%s', async (recursive) => {
    const computer: DiffComputer = {
      compare: () =>
        Promise.resolve({ outcome: 'different', status: 2, output: [], stderr: output }),
    }
    const ctx: Context = {
      flags: { recursive },
      stdin: null,
      cwd: PathSpec.fromStrPath('/'),
      diff: computer,
    }
    const [out, io] = await diffRun(
      [operand('a', '/d/a'), operand('b', '/d/b')],
      ctx,
      unread,
      children,
      recursive ? directoryStat : stat,
    )
    expect(io.exitCode).toBe(2)
    expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(expected)
    expect(new TextDecoder().decode(await materialize(out))).toBe(
      recursive ? 'diff a/sub/x b/sub/x\n' : '',
    )
  })
})

const HINT = "diff: Try 'diff --help' for more information.\n"

function lineFlags(argv: string[]): DiffFlags | IOResult {
  return parseFlags(parseLineFlags(argv, specOf('diff'), 'diff', '/').flagKwargs)
}

// Pinned against GNU diffutils 3.10: one comparison per operand, in order,
// with no separator, and the worst status of them.
async function* oneEmptyChunk(): AsyncGenerator<Uint8Array> {
  await Promise.resolve()
  yield new Uint8Array()
}

async function* aAndB(): AsyncGenerator<Uint8Array> {
  await Promise.resolve()
  yield ENC.encode('a\nb\n')
}

describe('--from-file and --to-file', () => {
  // Stdin handed in as bytes is read once: -X drains it, so the comparison
  // reads `-` as empty (diffutils 3.10: `0a1,2`, exit 1).
  it('shares one stdin cursor between exclusions and comparisons', async () => {
    const [out, io] = await diffRun(
      [operand('x', '/d/x')],
      {
        flags: { from_file: [DASH], exclude_from: [DASH] },
        stdin: ENC.encode('a\n'),
        cwd: PathSpec.fromStrPath('/'),
      },
      () => aAndB(),
      readdir,
      (p: PathSpec) => Promise.resolve(new FileStat({ name: p.virtual, type: FileType.FILE })),
    )
    expect([
      new TextDecoder().decode(await materialize(out ?? new Uint8Array())),
      io.exitCode,
    ]).toEqual(['0a1,2\n> a\n> b\n', 1])
  })

  it('closes the comparisons before one that fails', async () => {
    let closed = 0
    let calls = 0
    const computer: DiffComputer = {
      compare: () => {
        calls += 1
        if (calls > 1) return Promise.reject(new PipeClosed())
        const kept = new OutputStream(oneEmptyChunk(), () => {
          closed += 1
          return Promise.resolve()
        })
        return Promise.resolve({ outcome: 'different', status: 1, output: [kept], stderr: [] })
      },
    }
    await expect(
      diffRun(
        [operand('y', '/d/y'), operand('z', '/d/z')],
        {
          flags: { from_file: [operand('x', '/d/x')] },
          stdin: null,
          cwd: PathSpec.fromStrPath('/'),
          diff: computer,
        },
        () => oneEmptyChunk(),
        readdir,
        (p: PathSpec) => Promise.resolve(new FileStat({ name: p.virtual, type: FileType.FILE })),
      ),
    ).rejects.toBeInstanceOf(PipeClosed)
    expect(closed).toBe(1)
  })

  it.each([
    ['diff --from-file=x y z', '2c2\n< b\n---\n> c\n', '', 1],
    ['diff --to-file=x y z', '2c2\n< c\n---\n> b\n', '', 1],
    ['diff --from-file x y', '2c2\n< b\n---\n> c\n', '', 1],
    ['diff --from=x y', '2c2\n< b\n---\n> c\n', '', 1],
    ['diff --from-file=x', '', '', 0],
    ['diff --from-file=x x z', '', '', 0],
    ['diff -q --from-file=x y z', 'Files x and y differ\n', '', 1],
    [
      'diff --from-file=x nope y',
      '2c2\n< b\n---\n> c\n',
      'diff: nope: No such file or directory\n',
      2,
    ],
    [
      'diff --from-file=x y nope',
      '2c2\n< b\n---\n> c\n',
      'diff: nope: No such file or directory\n',
      2,
    ],
    ['diff --from-file=nope y', '', 'diff: nope: No such file or directory\n', 2],
    ['diff --from-file=x --from-file=x y', '2c2\n< b\n---\n> c\n', '', 1],
    [
      "printf 'a\\nz\\n' | diff --from-file=- x y",
      '2c2\n< z\n---\n> b\n',
      'diff: -: Bad file descriptor\n',
      2,
    ],
    [
      "printf 'a\\nz\\n' | diff --from-file=x - -",
      '2c2\n< b\n---\n> z\n',
      'diff: -: Bad file descriptor\n',
      2,
    ],
    ["printf 'a\\nb\\n' | diff --from-file=- - x", '', '', 0],
    [
      "printf 'z\\n' | diff --to-file=- x -",
      '1,2c1\n< a\n< b\n---\n> z\n',
      'diff: -: Bad file descriptor\ndiff: -: Bad file descriptor\n',
      2,
    ],
    ["printf 'skip\\n' | diff -r -X - --from-file=d e f", '', '', 0],
    ["printf 'a\\n' | diff -X - --from-file=- x", '0a1,2\n> a\n> b\n', '', 1],
    ['diff -X nope --from-file=x y z', '', 'diff: nope: No such file or directory\n', 2],
  ])('compares one file with each operand: %s', async (line, stdout, stderr, code) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell(
        "cd /data && printf 'a\\nb\\n' > x && printf 'a\\nc\\n' > y && printf 'a\\nb\\n' > z" +
          ' && mkdir d e f && printf 1 > d/skip && printf 2 > e/skip && printf 3 > f/skip',
      )
      const r = await ws.shell(`cd /data && ${line}`)
      const dec = new TextDecoder()
      expect([dec.decode(r.stdout), dec.decode(r.stderr), r.exitCode]).toEqual([
        stdout,
        stderr,
        code,
      ])
    } finally {
      await ws.close()
    }
  })
})

describe('parseFlags', () => {
  it.each([
    [['-c', '-u'], `diff: conflicting output style options\n${HINT}`],
    [['-y', '-e'], `diff: conflicting output style options\n${HINT}`],
    [['--label=a', '--label=b', '--label=c'], 'diff: too many file label options\n'],
    [['--color=bogus'], `diff: invalid color 'bogus'\n${HINT}`],
    [['-W', '0'], `diff: invalid width '0'\n${HINT}`],
    [['-W', '40', '-W', '20'], 'diff: conflicting width options\n'],
    [['-C', 'x'], `diff: invalid context length 'x'\n${HINT}`],
    [['-I', '\\('], 'diff: \\(: Unmatched ( or \\(\n'],
    [['--from-file=x', '--to-file=y'], 'diff: --from-file and --to-file both specified\n'],
    [['--from-file=x', '--from-file=y'], `diff: conflicting --from-file option value 'y'\n${HINT}`],
  ])('refuses %j as diffutils does', (argv, stderr) => {
    const parsed = lineFlags(argv)
    expect(parsed).toBeInstanceOf(IOResult)
    const io = parsed as IOResult
    expect([io.exitCode, new TextDecoder().decode(io.stderr as Uint8Array)]).toEqual([2, stderr])
  })

  it.each([
    [[], 'normal', 3],
    [['-p'], 'context', 3],
    [['-F', '^a'], 'normal', 3],
    [['-C', '1'], 'context', 1],
    [['-n'], 'rcs', 3],
    [['-y', '--color=always'], 'sides', 3],
    [['--color=always', '--color'], 'normal', 3],
    [['-U', '5', '--unified=2'], 'unified', 5],
  ])('reads %j as one style and its context', (argv, mode, context) => {
    const parsed = lineFlags(argv) as DiffFlags
    expect([parsed.mode, parsed.context]).toEqual([mode, context])
  })
})

it('heads every pair a recursive side by side shows', async () => {
  const files: Record<string, string> = {
    '/d/x/f': 'x\n',
    '/d/y/f': 'y\n',
    '/d/x/g': 'same\n',
    '/d/y/g': 'same\n',
  }
  const dirs: Record<string, string[]> = { '/d/x': ['f', 'g'], '/d/y': ['f', 'g'] }
  async function* read(p: PathSpec): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    yield ENC.encode(files[p.virtual] ?? '')
  }
  const readdirOf = (p: PathSpec): Promise<string[]> => Promise.resolve(dirs[p.virtual] ?? [])
  const statOf = (p: PathSpec): Promise<FileStat> =>
    Promise.resolve(
      new FileStat({
        name: p.virtual,
        type: p.virtual in dirs ? FileType.DIRECTORY : FileType.FILE,
      }),
    )
  const pair = [operand('x', '/d/x'), operand('y', '/d/y')]
  for (const [argv, expected] of [
    [['-r', '-y', '-W', '20'], 'diff x/f y/f\nx     |\ty\ndiff x/g y/g\nsame\tsame\n'],
    [['-r', '-y', '-W', '20', '--suppress-common-lines'], 'diff x/f y/f\nx     |\ty\n'],
    [
      ['-r', '-u', '-s', '--label=A', '--label=B'],
      'diff A B\n--- A\n+++ B\n@@ -1 +1 @@\n-x\n+y\nFiles A and B are identical\n',
    ],
  ] as const) {
    const flags = lineFlags([...argv]) as DiffFlags
    const [out, io] = await diffGeneric(
      flags,
      pair,
      { flags: {}, stdin: null, cwd: operand('/', '/') },
      read,
      readdirOf,
      statOf,
    )
    expect([new TextDecoder().decode(await materialize(out)), io.exitCode]).toEqual([expected, 1])
  }
})

// Mirrors test_a_walk_that_fails_closes_the_output_it_kept.
it('closes the output a failed walk kept', async () => {
  let closed = 0
  let calls = 0
  async function* oneChunk(): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    yield new Uint8Array()
  }
  const computer: DiffComputer = {
    compare: () => {
      calls += 1
      if (calls > 1) return Promise.reject(enoent(operand('b', '/d/b')))
      const kept = new OutputStream(oneChunk(), () => {
        closed += 1
        return Promise.resolve()
      })
      return Promise.resolve({ outcome: 'different', status: 1, output: [kept], stderr: [] })
    },
  }
  const directories = new Set(['/d/a', '/d/b'])
  const [out, io] = await diffRun(
    [operand('a', '/d/a'), operand('b', '/d/b')],
    {
      flags: { recursive: true },
      argv: ['-r', 'a', 'b'],
      stdin: null,
      cwd: PathSpec.fromStrPath('/'),
      diff: computer,
    },
    () => oneChunk(),
    (p: PathSpec) => Promise.resolve([`${p.virtual}/1`, `${p.virtual}/2`]),
    (p: PathSpec) =>
      Promise.resolve(
        new FileStat({
          name: p.virtual,
          type: directories.has(p.virtual) ? FileType.DIRECTORY : FileType.FILE,
        }),
      ),
  )
  expect([out, io.exitCode]).toEqual([null, 2])
  expect(closed).toBe(1)
})

// Outputs from GNU diffutils 3.10 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_diff.py.
it.each([
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff f g; echo rc=$?",
    '2c2\n< b\n---\n> x\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -u f g | tail -n +3",
    '@@ -1,3 +1,3 @@\n a\n-b\n+x\n c\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > f; printf 'a\\nx\\nc\\n' > g; diff -c f g | tail -n +3",
    '***************\n*** 1,3 ****\n  a\n! b\n  c\n--- 1,3 ----\n  a\n! x\n  c\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > f; printf 'a\\nb\\n' > g; diff f g; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'a\\nb\\n' > f; printf 'A\\nb\\n' > g; diff -i f g; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'a b\\n' > f; printf 'a  b\\n' > g; diff -b f g; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'a b\\n' > f; printf 'ab\\n' > g; diff -w f g; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'a\\n\\nb\\n' > f; printf 'a\\nb\\n' > g; diff -B f g; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -q f g; echo rc=$?",
    'Files f and g differ\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nb\\n' > g; diff -s f g",
    'Files f and g are identical\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -y -W 20 f g", 'a\ta\nb     |\tc\n', '', 1],
  ["printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -e f g", '2c\nc\n.\n', '', 1],
  ["printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -n f g", 'd2 1\na2 1\nc\n', '', 1],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --normal f g",
    '2c2\n< b\n---\n> c\n',
    '',
    1,
  ],
  [
    "printf 'a\\n' > f; printf 'a' > g; diff f g; echo rc=$?",
    '1c1\n< a\n---\n> a\n\\ No newline at end of file\nrc=1\n',
    '',
    0,
  ],
  [
    'diff nope f; echo rc=$?',
    'rc=2\n',
    'diff: nope: No such file or directory\ndiff: f: No such file or directory\n',
    0,
  ],
  [
    'mkdir d e; printf 1 > d/x; printf 2 > e/x; diff -r d e | head -5',
    'diff -r d/x e/x\n1c1\n< 1\n\\ No newline at end of file\n---\n',
    '',
    0,
  ],
  ['mkdir -p d/s e; printf 1 > d/s/x; diff -rq d e; echo rc=$?', 'Only in d: s\nrc=1\n', '', 0],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -U0 f g | tail -n +3",
    '@@ -2 +2 @@\n-b\n+c\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --label L1 --label L2 -u f g",
    '--- L1\n+++ L2\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n',
    '',
    1,
  ],
  [
    "printf 'a\\0b\\n' > f; printf 'a\\0c\\n' > g; diff f g; echo rc=$?",
    'Binary files f and g differ\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\0b\\n' > f; printf 'a\\0c\\n' > g; diff -a f g; echo rc=$?",
    '1c1\n< a\u0000b\n---\n> a\u0000c\nrc=1\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > f; diff f -; echo rc=$?", '1,2d0\n< a\n< b\nrc=1\n', '', 0],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --suppress-common-lines -y -W 20 f g",
    'b     |\tc\n',
    '',
    1,
  ],
  ["printf 'x\\n' > f; diff -I x f /dev/null; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --strip-trailing-cr f g | head -2",
    '2c2\n< b\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -t -T f g", '2c2\n<\tb\n---\n>\tc\n', '', 1],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --bogus f g; echo rc=$?",
    'rc=2\n',
    "diff: unrecognized option '--bogus'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\n' > f; printf 'b\\n' > g; printf 'a\\n' > h; diff --from-file=f g h; echo rc=$?",
    '1c1\n< a\n---\n> b\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; printf 'b\\n' > g; printf 'a\\n' > h; diff --to-file=f g h; echo rc=$?",
    '1c1\n< b\n---\n> a\nrc=1\n',
    '',
    0,
  ],
  ["printf 'a\\n' > f; diff -N f nope; echo rc=$?", '1d0\n< a\nrc=1\n', '', 0],
  ["printf 'a\\n' > f; diff -N nope f; echo rc=$?", '0a1\n> a\nrc=1\n', '', 0],
  [
    "printf 'a\\n' > f; diff --unidirectional-new-file nope f; echo rc=$?",
    '0a1\n> a\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; diff --unidirectional-new-file f nope; echo rc=$?",
    'rc=2\n',
    'diff: nope: No such file or directory\n',
    0,
  ],
  [
    "mkdir d e; printf 'a\\n' > d/x; diff -rN d e; echo rc=$?",
    'diff -rN d/x e/x\n1d0\n< a\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d e; printf 'a\\n' > e/x; diff -r --unidirectional-new-file d e; echo rc=$?",
    'diff -r --unidirectional-new-file d/x e/x\n0a1\n> a\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; ln -s f l1; ln -s g l2; diff --no-dereference l1 l2; echo rc=$?",
    'Symbolic links l1 and l2 differ\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; ln -s f l1; ln -s f l2; diff --no-dereference l1 l2; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; ln -s f l1; ln -s f l2; diff -s --no-dereference l1 l2; echo rc=$?",
    'Files l1 and l2 are identical\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; ln -s f l1; diff --no-dereference l1 f; echo rc=$?",
    'File l1 is a symbolic link while file f is a regular file\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d e; printf 'a\\n' > f; ln -s ../f d/l; ln -s ../g e/l; diff -r --no-dereference d e; echo rc=$?",
    'Symbolic links d/l and e/l differ\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d e; printf 'a\\n' > f; ln -s ../f d/l; printf 'a\\n' > e/l; diff -r --no-dereference d e; echo rc=$?",
    'File d/l is a symbolic link while file e/l is a regular file\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d e; ln -s ../f d/l; diff -r --no-dereference d e; echo rc=$?',
    'Only in d: l\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir -p d/x e; printf 'a\\n' > e/x; diff -r d e; echo rc=$?",
    'File d/x is a directory while file e/x is a regular file\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir -p d e/x; printf 'a\\n' > d/x; diff -r d e; echo rc=$?",
    'File d/x is a regular file while file e/x is a directory\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'a\\n' > d/f; printf 'b\\n' > f; diff d f; echo rc=$?",
    '1c1\n< a\n---\n> b\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'a\\n' > d/f; printf 'b\\n' > f; diff f d; echo rc=$?",
    '1c1\n< b\n---\n> a\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'a\\n' > f; diff f d; echo rc=$?",
    'rc=2\n',
    'diff: d/f: No such file or directory\n',
    0,
  ],
  [
    "mkdir -p d/f; printf 'a\\n' > f; diff f d; echo rc=$?",
    'File f is a regular file while file d/f is a directory\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'a\\n' > d/f; diff - d < /dev/null; echo rc=$?",
    'rc=2\n',
    "diff: cannot compare '-' to a directory\n",
    0,
  ],
  [
    "printf 'a\\n' > f; diff f; echo rc=$?",
    'rc=2\n',
    "diff: missing operand after 'f'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\n' > f; diff f f f; echo rc=$?",
    'rc=2\n',
    "diff: extra operand 'f'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\n' > f; diff; echo rc=$?",
    'rc=2\n',
    "diff: missing operand after 'diff'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -U x f g; echo rc=$?",
    'rc=2\n',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -C 1 f g | tail -n +3",
    '***************\n*** 1,2 ****\n  a\n! b\n--- 1,2 ----\n  a\n! c\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -y f g",
    'a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t      |\tc\n',
    '',
    1,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --left-column -y -W 20 f g",
    'a     (\nb     |\tc\n',
    '',
    1,
  ],
  [
    "printf 'a\\tb\\n' > f; printf 'a\\tc\\n' > g; diff -E f g; echo rc=$?",
    '1c1\n< a\tb\n---\n> a\tc\nrc=1\n',
    '',
    0,
  ],
  ["printf 'a \\n' > f; printf 'a\\n' > g; diff -Z f g; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'a\\r\\n' > f; printf 'a\\n' > g; diff --strip-trailing-cr f g; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --speed-large-files f g",
    '2c2\n< b\n---\n> c\n',
    '',
    1,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --horizon-lines=1 f g",
    '2c2\n< b\n---\n> c\n',
    '',
    1,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --color=never f g",
    '2c2\n< b\n---\n> c\n',
    '',
    1,
  ],
  [
    "printf 'int f()\\n{\\na\\n}\\n' > f; printf 'int f()\\n{\\nb\\n}\\n' > g; diff -p -u f g | tail -n +3",
    '@@ -1,4 +1,4 @@\n int f()\n {\n-a\n+b\n }\n',
    '',
    0,
  ],
  [
    "printf 'int f()\\n{\\na\\n}\\n' > f; printf 'int f()\\n{\\nb\\n}\\n' > g; diff -F '^int' -u f g | tail -n +3",
    '@@ -1,4 +1,4 @@\n int f()\n {\n-a\n+b\n }\n',
    '',
    0,
  ],
  [
    "mkdir d e; printf 'a\\n' > d/x; printf 'b\\n' > e/x; printf 'a\\n' > d/y; printf 'b\\n' > e/y; diff -r -x y d e; echo rc=$?",
    'diff -r -x y d/x e/x\n1c1\n< a\n---\n> b\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d e; printf 'a\\n' > d/x; printf 'b\\n' > e/x; printf 'a\\n' > d/y; printf 'b\\n' > e/y; printf 'y\\n' > ex; diff -r -X ex d e; echo rc=$?",
    'diff -r -X ex d/x e/x\n1c1\n< a\n---\n> b\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d e; printf 'a\\n' > d/x; printf 'a\\n' > e/x; diff -rs d e; echo rc=$?",
    'Files d/x and e/x are identical\nrc=0\n',
    '',
    0,
  ],
  [
    "mkdir -p d/s e/s; printf 'a\\n' > d/s/x; printf 'b\\n' > e/s/x; diff -ru d e | sed -n '1p;4,$p'",
    'diff -ru d/s/x e/s/x\n@@ -1 +1 @@\n-a\n+b\n',
    '',
    0,
  ],
  [
    'mkdir d e; ln -s .. d/up; mkdir e/up; diff -r d e; echo rc=$?',
    'Only in d/up: d\nOnly in d/up: e\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir d; ln -s . d/self; mkdir e; ln -s . e/self; diff -r d e; echo rc=$?',
    'rc=2\n',
    'diff: d/self: recursive directory loop\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -q --brief f g; echo rc=$?",
    'Files f and g differ\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --report-identical-files f f; echo rc=$?",
    'Files f and f are identical\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --initial-tab f g",
    '2c2\n<\tb\n---\n>\tc\n',
    '',
    1,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --expand-tabs f g",
    '2c2\n< b\n---\n> c\n',
    '',
    1,
  ],
  [
    "printf 'a\\nb\\nc\\nd\\ne\\nf\\ng\\n' > f; printf 'a\\nb\\nc\\nX\\ne\\nf\\ng\\n' > g; diff -U1 f g | tail -n +3",
    '@@ -3,3 +3,3 @@\n c\n-d\n+X\n e\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; diff -u f /dev/null | tail -n +3; echo rc=$?",
    '@@ -1,2 +0,0 @@\n-a\n-b\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a\\n' > f; diff -u /dev/null f | tail -n +3", '@@ -0,0 +1 @@\n+a\n', '', 0],
  ["printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --text f g", '2c2\n< b\n---\n> c\n', '', 1],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --ignore-tab-expansion f g; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --ignore-matching-lines=b --ignore-matching-lines=c f g; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --side-by-side --width=30 f g",
    'a\t\ta\nb\t      |\tc\n',
    '',
    1,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --context=0 f g | tail -n +3",
    '***************\n*** 2 ****\n! b\n--- 2 ----\n! c\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --unified=1 f g | tail -n +3",
    '@@ -1,2 +1,2 @@\n a\n-b\n+c\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --ed f g", '2c\nc\n.\n', '', 1],
  ["printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --rcs f g", 'd2 1\na2 1\nc\n', '', 1],
  [
    "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -W x -y f g; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  ['mkdir d; diff - d < d; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir d; diff /dev/stdin d < d; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir d; ln -s d l; diff - l < d; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir d; ln -s d l; diff - d < l; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir d; exec < d; diff - d; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir d; ln -s d l; exec < l; diff - d; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir d; exec 3< d; diff - d <&3; echo rc=$?', 'rc=0\n', '', 0],
  ['mkdir d e; diff - e < d; echo rc=$?', 'rc=2\n', 'diff: -: No such file or directory\n', 0],
  [
    "mkdir a b; printf 'y\\n' > a/f; printf 'x\\n' > b/f; touch b/g; diff /dev/stdin b < a; echo rc=$?",
    'diff /dev/stdin/f b/f\n1c1\n< y\n---\n> x\nOnly in b: g\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > d.f; diff /dev/stdin d.f < d; echo rc=$?",
    'rc=2\n',
    'diff: /dev/stdin/d.f: No such file or directory\n',
    0,
  ],
  [
    "mkdir -p a/s b/s; printf 'x\\n' > a/f; printf 'y\\n' > b/f; touch b/o; diff a b; echo rc=$?",
    'diff a/f b/f\n1c1\n< x\n---\n> y\nOnly in b: o\nCommon subdirectories: a/s and b/s\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p a/s b; touch a/s/f; diff -N a b; echo rc=$?',
    'Common subdirectories: a/s and b/s\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p a b/s; diff --unidirectional-new-file a b; echo rc=$?',
    'Common subdirectories: a/s and b/s\nrc=0\n',
    '',
    0,
  ],
  ['mkdir -p a/s b; diff --unidirectional-new-file a b; echo rc=$?', 'Only in a: s\nrc=1\n', '', 0],
  [
    'mkdir -p a/s b; touch b/s; diff a b; echo rc=$?',
    'File a/s is a directory while file b/s is a regular empty file\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p a/s b/s; diff -q a b; echo rc=$?',
    'Common subdirectories: a/s and b/s\nrc=0\n',
    '',
    0,
  ],
])('answers %s as GNU diffutils does', async (line, stdout, stderr, status) => {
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

// Outputs from GNU diffutils 3.10 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_diff.py.
it.each([
  [[['read', '/f', 'EACCES']], "printf 'a\\n' > f; diff -r f f; echo rc=$?", 'rc=0\n', '', 0],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -s f f; echo rc=$?",
    'Files f and f are identical\nrc=0\n',
    '',
    0,
  ],
  [[['read', '/f', 'EACCES']], "printf 'a\\n' > f; diff -u f f; echo rc=$?", 'rc=0\n', '', 0],
  [[['read', '/f', 'EACCES']], "printf 'a\\n' > f; diff f ./f; echo rc=$?", 'rc=0\n', '', 0],
  [[['read', '/f', 'EACCES']], "printf 'a\\n' > f; diff -q f f; echo rc=$?", 'rc=0\n', '', 0],
  [
    [['read', '/d/f', 'EACCES']],
    "mkdir d; printf 'a\\n' > d/f; diff -rs d d; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    [
      ['read', '/d/e/f', 'EACCES'],
      ['readdir', '/d/e', 'EACCES'],
    ],
    "mkdir -p d/e; printf 'a\\n' > d/e/f; diff -r d ./d/; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
] as const)(
  'never reads the one file %j names twice in %s, as GNU does',
  async (faults, line, stdout, stderr, status) => {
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
  },
)

// Outputs from GNU diffutils 3.10 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_diff.py.
it.each([
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d; printf a > d/f; printf b > d/g; diff -r d d2; echo rc=$?',
    'rc=2\n',
    'diff: d2: No such file or directory\n',
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    'mkdir d e; printf a > d/f; printf a > e/f; diff -r d e; echo rc=$?',
    'rc=2\n',
    'diff: d/f: Permission denied\n',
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

// Without -r diff lists the two top levels and reads nothing below, so a
// mount that refuses a walk past one file still compares them; -r walks every
// file under both and is refused as trouble, status 2, since 1 would say the
// trees differ. Mirrors test_diff.py.
it('asks to walk the whole tree only for a recursive diff', async () => {
  const limits = { [ALL_COMMANDS]: new Limit({ walkLimit: 1 }) }
  const ws = new Workspace({ '/data': [new RAMVFS(), MountMode.WRITE, limits] })
  try {
    await ws.shell('cd /data')
    await ws.shell('mkdir -p a/s b/s; echo x > a/f; echo y > b/f')
    await ws.shell('echo z > a/s/g; echo z > b/s/g')
    const dec = new TextDecoder()
    const flat = await ws.shell('diff a b')
    expect([dec.decode(flat.stdout), dec.decode(flat.stderr), flat.exitCode]).toEqual([
      'diff a/f b/f\n1c1\n< x\n---\n> y\nCommon subdirectories: a/s and b/s\n',
      '',
      1,
    ])
    const deep = await ws.shell('diff -r a b')
    expect([dec.decode(deep.stdout), dec.decode(deep.stderr), deep.exitCode]).toEqual([
      '',
      'diff: more than 1 files in scope (walk_limit); narrow the path\n',
      2,
    ])
  } finally {
    await ws.close()
  }
})
