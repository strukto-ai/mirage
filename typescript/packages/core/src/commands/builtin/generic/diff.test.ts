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

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  diffGeneric,
  parseFlags,
  quoteHeaderName,
  readFlags,
  switchWords,
  type DiffFlags,
} from './diff.ts'
import { ApiError } from '../../../core/api/errors.ts'
import { specOf } from '../../spec/builtins.ts'
import { parseFlags as parseLineFlags } from '../../../workspace/executor/command/flags.ts'
import { ALL_COMMANDS } from '../../../policy/constants.ts'
import { FileStat, FileType, Limit, MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { Files } from '../../../workspace/files.ts'
import { UsageError } from '../../errors.ts'
import { MemoryExhausted, PipeClosed } from '../../../io/errors.ts'
import { OutputStream } from '../../../io/stream.ts'
import { enoent, enotdir } from '../../../errors/fs.ts'
import { CommandTimeoutError } from '../../../errors/types.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import type * as RsDiff from '../../../rs/diff.ts'
import { comparePair } from '../../../rs/diff.ts'
import type { DiffOptions, PairOutcome } from '../../../rs/diff_types.ts'
import { eacces } from '../../../errors/fs.ts'
import { FaultRAM } from '../../../test-utils.ts'

vi.mock('../../../rs/diff.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof RsDiff>()
  return { ...actual, comparePair: vi.fn(actual.comparePair) }
})

afterEach(() => {
  vi.mocked(comparePair).mockReset()
})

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

  it('stops a stalled read of the input both operands share once the line is cancelled', async () => {
    const unread = (p: PathSpec): AsyncIterable<Uint8Array> => {
      throw new Error(`read ${p.virtual}`)
    }
    const controller = new AbortController()
    let pulled = (): void => undefined
    const pending = new Promise<void>((resolve) => {
      pulled = resolve
    })
    async function* stalled(): AsyncGenerator<Uint8Array> {
      yield ENC.encode('a\n')
      pulled()
      await new Promise<never>(() => undefined)
    }
    const ctx = {
      flags: { side_by_side: true },
      stdin: stalled(),
      signal: controller.signal,
    } as unknown as Context
    const cancelled = expect(diffRun([DASH, DASH], ctx, unread, readdir, stat)).rejects.toThrow(
      /abort/i,
    )
    // The line is cancelled once the read waits on its second pull.
    await pending
    controller.abort()
    await cancelled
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
  const ctx: Context = { flags: {}, stdin: null, cwd: PathSpec.fromStrPath('/') }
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
      const status = outcome === 'equal' ? 0 : 1
      vi.mocked(comparePair).mockResolvedValue({ outcome, status, output, stderr: [] })
      const ctx: Context = {
        flags: { recursive: true },
        argv: ['-r', 'a', 'b'],
        stdin: null,
        cwd: PathSpec.fromStrPath('/'),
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
    vi.mocked(comparePair).mockResolvedValue({
      outcome: 'different',
      status: 2,
      output: [],
      stderr: output,
    })
    const ctx: Context = {
      flags: { recursive },
      stdin: null,
      cwd: PathSpec.fromStrPath('/'),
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
  it('keeps labels and headers local to each pair', async () => {
    const pairs: DiffOptions[] = []
    vi.mocked(comparePair).mockImplementation((options) => {
      pairs.push(options)
      return Promise.resolve({ outcome: 'equal', status: 0, output: [], stderr: [] })
    })
    const parsed = lineFlags(['--from-file=x', '-u', '-I', '^skip'])
    if (parsed instanceof IOResult) throw new Error('diff refused its flags')
    const [out, io] = await diffGeneric(
      parsed,
      [operand('y', '/d/y'), operand('z', '/d/z')],
      { flags: {}, stdin: null, cwd: PathSpec.fromStrPath('/') },
      oneEmptyChunk,
      readdir,
      stat,
    )
    expect(await materialize(out)).toEqual(new Uint8Array())
    expect(io.exitCode).toBe(0)
    expect(
      pairs.map((p) => [p.old_label, p.new_label, p.new_header.split('\t')[0], p.ignore_lines]),
    ).toEqual([
      ['x', 'y', 'y', ['^skip']],
      ['x', 'z', 'z', ['^skip']],
    ])
    expect(parsed.options.ignore_lines).toEqual(['^skip'])
  })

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
    vi.mocked(comparePair).mockImplementation(() => {
      calls += 1
      if (calls > 1) return Promise.reject(new PipeClosed())
      const kept = new OutputStream(oneEmptyChunk(), () => {
        closed += 1
        return Promise.resolve()
      })
      return Promise.resolve({ outcome: 'different', status: 1, output: [kept], stderr: [] })
    })
    await expect(
      diffRun(
        [operand('y', '/d/y'), operand('z', '/d/z')],
        {
          flags: { from_file: [operand('x', '/d/x')] },
          stdin: null,
          cwd: PathSpec.fromStrPath('/'),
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
    [
      "printf 'a\\nb\\n' | diff --from-file=- -y - x",
      'a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t\tb\n',
      'diff: -: Bad file descriptor\n',
      2,
    ],
    ["printf 'a\\nb\\n' | diff --from-file=- -y --suppress-common-lines - x", '', '', 0],
    [
      "printf 'a\\nb\\n' | diff --to-file=- -y - y",
      'a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t\tb\n',
      'diff: -: Bad file descriptor\n',
      2,
    ],
    [
      "printf 'a\\nb\\n' | diff --from-file=- --unchanged-line-format=%L - x",
      'a\nb\n',
      'diff: -: Bad file descriptor\n',
      2,
    ],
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
    const parsed = lineFlags(argv)
    if (parsed instanceof IOResult) throw new Error('diff refused its flags')
    expect([parsed.options.mode, parsed.options.context]).toEqual([mode, context])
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
    const flags = lineFlags([...argv])
    if (flags instanceof IOResult) throw new Error('diff refused its flags')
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
  vi.mocked(comparePair).mockImplementation(() => {
    calls += 1
    if (calls > 1) return Promise.reject(enoent(operand('b', '/d/b')))
    const kept = new OutputStream(oneChunk(), () => {
      closed += 1
      return Promise.resolve()
    })
    return Promise.resolve({ outcome: 'different', status: 1, output: [kept], stderr: [] })
  })
  const directories = new Set(['/d/a', '/d/b'])
  const [out, io] = await diffRun(
    [operand('a', '/d/a'), operand('b', '/d/b')],
    {
      flags: { recursive: true },
      argv: ['-r', 'a', 'b'],
      stdin: null,
      cwd: PathSpec.fromStrPath('/'),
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
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --ifdef=FOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nb\\nc\\n' > y; diff -D FOO x y; echo rc=$?",
    'a\nb\n#ifdef FOO\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#endif /* ! FOO */\nc\nrc=1\n',
    '',
    0,
  ],
  ["printf 'a\\n' > x; printf 'a\\n' > y; diff -D FOO x y; echo rc=$?", 'a\nrc=0\n', '', 0],
  [
    "printf 'a\\nb' > x; printf 'a\\nc' > y; diff -D FOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -DFOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D x y; echo rc=$?",
    'rc=2\n',
    "diff: missing operand after 'y'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -u x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -D BAR x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting -D option value '#ifndef BAR\n%<#endif /* ! BAR */\n'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D 'A B' x y; echo rc=$?",
    'a\n#ifndef A B\nb\n#else /* A B */\nc\n#endif /* A B */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%L' x y; echo rc=$?",
    'a\nb\nc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='[%l]%%\\n' x y; echo rc=$?",
    '[a]%\\n[b]%\\n[c]%\\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-line-format='-%L' --new-line-format='+%L' --unchanged-line-format=' %L' x y; echo rc=$?",
    ' a\n-b\n+c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-line-format='%dn:%L' --new-line-format='%dn>%L' x y; echo rc=$?",
    'a\n2:b\n2>c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --unchanged-line-format='' --old-line-format='%3dn %L' --new-line-format='%-3dn|%L' x y; echo rc=$?",
    '  2 b\n2  |c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%xn %on %Xn %L' x y; echo rc=$?",
    '1 1 1 a\n2 2 2 b\n2 2 2 c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%c'\"'\"'x'\"'\"'%L' x y; echo rc=$?",
    'xa\nxb\nxc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%c'\"'\"'\\101'\"'\"'%l\\n' x y; echo rc=$?",
    'Aa\\nAb\\nAc\\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%q' x y; echo rc=$?",
    '%q%q%qrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%' x y; echo rc=$?",
    '%%%rc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb' > x; printf 'a\\nc' > y; diff --line-format='<%l>\\n' x y; echo rc=$?",
    '<a>\\n<b>\\n<c>\\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb' > x; printf 'a\\nc' > y; diff --line-format='<%L>' x y; echo rc=$?",
    '<a\n><b><c>rc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format='<%<' --new-group-format='>%>' --unchanged-group-format='' x y; echo rc=$?",
    '<b\n>c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --changed-group-format='CHG %< TO %>' --unchanged-group-format='=%=' x y; echo rc=$?",
    '=a\nCHG b\n TO c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nc\\nd\\n' > y; diff --old-group-format='OLD %<' --new-group-format='NEW %>' --unchanged-group-format='SAME %=' --changed-group-format='CH %<%>' x y; echo rc=$?",
    'SAME a\nOLD b\nSAME c\nNEW d\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format='%de-%dl,%df-%dm %dn %dN:%<%>' --unchanged-group-format='' x y; echo rc=$?",
    '1-2,2-3 1 1:b\nX\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nY\\nc\\n' > y; diff --changed-group-format='%dE-%dL,%dF-%dM %dN:' --unchanged-group-format='' x y; rc=$?; echo; echo rc=$rc",
    '1-3,2-4 2:\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format='%(f=l?one:many) %(N=M?eq:ne)\\n' --unchanged-group-format='' x y; echo rc=$?",
    'one ne\\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format='%(f=2?two:not)\\n' --unchanged-group-format='' x y; echo rc=$?",
    'two\\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format='%q' x y; echo rc=$?",
    'a\n%qc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --changed-group-format='%<' -u x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%L' -c x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO --line-format='%L' x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%L' --old-line-format='-%L' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --old-line-format option value '-%L'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --changed-group-format='%<%>' --line-format='(%l)\\n' x y; echo rc=$?",
    '(a)\\n(b)\\n(c)\\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --unchanged-group-format='U:%=' x y; echo rc=$?",
    'U:a\nb\nc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --new-line-format='N:%L' x y; echo rc=$?",
    'a\nb\nN:c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-line-format='O:%L' x y; echo rc=$?",
    'a\nO:b\nc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --unchanged-line-format='U:%L' x y; echo rc=$?",
    'U:a\nb\nc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -d x y; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --minimal x y; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -du x y | tail -n +3; echo rc=$?",
    '@@ -1,2 +1,2 @@\n a\n-b\n+c\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=4 -t x y; echo rc=$?",
    '1c1\n< a   b\n---\n> a   c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=4 x y; echo rc=$?",
    '1c1\n< a\tb\n---\n> a\tc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=0 -t x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize '0'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=x -t x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize -t x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize '-t'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=3 -y -W 30 x y; echo rc=$?",
    'a\tb\t\t\t  |\ta\tc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=2 -T x y; echo rc=$?",
    '1c1\n<\ta\tb\n---\n>\ta\tc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a   b\\n' > y; diff --tabsize=4 -E x y; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a       b\\n' > y; diff --tabsize=4 -E x y; echo rc=$?",
    '1c1\n< a\tb\n---\n> a       b\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=4 -tu x y | tail -n +3; echo rc=$?",
    '@@ -1 +1 @@\n-a   b\n+a   c\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --ignore-file-name-case p q; echo rc=$?',
    'diff --ignore-file-name-case p/A q/a\n1c1\n< 1\n---\n> 2\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/a; diff p q; echo rc=$?',
    'Only in p: A\nOnly in q: a\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 1 > q/a; diff --ignore-file-name-case p q; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --ignore-file-name-case --no-ignore-file-name-case p q; echo rc=$?',
    'Only in p: A\nOnly in q: a\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/a; echo 3 > q/A; diff --ignore-file-name-case p q; echo rc=$?',
    'diff --ignore-file-name-case p/A q/A\n1c1\n< 1\n---\n> 3\nOnly in q: a\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 1 > p/b; echo 2 > q/a; echo 2 > q/B; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/A and q/a differ\nFiles p/b and q/B differ\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --ignore-file-name-case -r -u p q | grep -v '^[-+][-+][-+]'; echo rc=$?",
    'diff --ignore-file-name-case -r -u p/A q/a\n@@ -1 +1 @@\n-1\n+2\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir p; echo 1 > p/A; echo 2 > a; diff --ignore-file-name-case p a; echo rc=$?',
    '1c1\n< 1\n---\n> 2\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > p/b; echo 2 > q/b; diff -S b p q; echo rc=$?',
    'diff -S b p/b q/b\n1c1\n< 1\n---\n> 2\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > p/b; echo 2 > q/a; echo 2 > q/b; diff -S b p q; echo rc=$?',
    'diff -S b p/b q/b\n1c1\n< 1\n---\n> 2\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > p/b; echo 2 > q/a; echo 2 > q/b; diff --starting-file=b p q; echo rc=$?',
    "diff '--starting-file=b' p/b q/b\n1c1\n< 1\n---\n> 2\nrc=1\n",
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > p/c; echo 2 > q/a; echo 2 > q/c; diff -S b p q; echo rc=$?',
    'diff -S b p/c q/c\n1c1\n< 1\n---\n> 2\nrc=1\n',
    '',
    0,
  ],
  ['mkdir p q; echo 1 > p/a; echo 2 > q/a; diff -S z p q; echo rc=$?', 'rc=0\n', '', 0],
  [
    'mkdir p q; echo 1 > p/a; echo 2 > q/a; diff -S p q; echo rc=$?',
    'rc=2\n',
    "diff: missing operand after 'q'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    'mkdir -p p/d q/d; echo 1 > p/a; echo 2 > q/a; echo 1 > p/d/a; echo 2 > q/d/a; echo 1 > p/d/z; echo 2 > q/d/z; diff -r -S c p q; echo rc=$?',
    'diff -r -S c p/d/a q/d/a\n1c1\n< 1\n---\n> 2\ndiff -r -S c p/d/z q/d/z\n1c1\n< 1\n---\n> 2\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/a; echo 2 > q/a; diff -S b --ignore-file-name-case p q; echo rc=$?',
    'diff -S b --ignore-file-name-case p/B q/B\n1c1\n< 1\n---\n> 2\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x; printf 'b\\n' > y; diff -S b x y; echo rc=$?",
    '1c1\n< a\n---\n> b\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --ifdef=FOO --ifdef=BAR x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting -D option value '#ifndef BAR\n%<#endif /* ! BAR */\n'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -D FOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO --old-group-format='X' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --old-group-format option value 'X'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format='X' -D FOO x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting -D option value '#ifndef FOO\n%<#endif /* ! FOO */\n'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO --new-group-format='X' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --new-group-format option value 'X'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO --changed-group-format='X' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --changed-group-format option value 'X'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO --unchanged-group-format='X' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --unchanged-group-format option value 'X'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO --unchanged-group-format='%=' x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --new-group-format='X' -D FOO x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting -D option value '#ifdef FOO\n%>#endif /* FOO */\n'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-line-format='X' --old-line-format='X' x y; echo rc=$?",
    'a\nXc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-line-format='X' --old-line-format='Y' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --old-line-format option value 'Y'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --new-line-format='X' --new-line-format='Y' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --new-line-format option value 'Y'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --unchanged-line-format='X' --unchanged-line-format='Y' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --unchanged-line-format option value 'Y'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='A' --line-format='B' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --line-format option value 'B'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-line-format='-%L' --line-format='%L' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --line-format option value '%L'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --new-line-format='%L' --line-format='%L' x y; rc=$?; echo; echo rc=$rc",
    'a\nb\nc\n\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --unchanged-line-format='U' --line-format='%L' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --line-format option value '%L'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format='A' --old-group-format='B' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --old-group-format option value 'B'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --new-group-format='A' --new-group-format='B' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --new-group-format option value 'B'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --changed-group-format='A' --changed-group-format='B' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --changed-group-format option value 'B'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --unchanged-group-format='A' --unchanged-group-format='B' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --unchanged-group-format option value 'B'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-line-format='X' --old-line-format='Y' -u x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --old-line-format option value 'Y'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W x --old-line-format='X' --old-line-format='Y' x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-line-format='X' --old-line-format='Y' -W x x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --old-line-format option value 'Y'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -q x y; echo rc=$?",
    'Files x and y differ\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -y x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -e x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -n --line-format=%L x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --normal --line-format=%L x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -p x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -F a x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -U x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nb\\n' > y; diff -D FOO -s x y; echo rc=$?",
    'a\nb\nFiles x and y are identical\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nb\\n' > y; diff --line-format='[%l]' x y; rc=$?; echo; echo rc=$rc",
    '[a][b]\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; diff --line-format='[%l]' x x; rc=$?; echo; echo rc=$rc",
    '[a][b]\nrc=0\n',
    '',
    0,
  ],
  ["printf '' > x; printf '' > y; diff -D FOO x y; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf '' > x; printf 'a\\n' > y; diff -D FOO x y; echo rc=$?",
    '#ifdef FOO\na\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x; printf '' > y; diff -D FOO x y; echo rc=$?",
    '#ifndef FOO\na\n#endif /* ! FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > q/a; echo 1 > p/b; echo 2 > q/b; echo 3 > p/c; diff -D FOO p q; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    "mkdir p q; echo 1 > p/a; echo 1 > q/a; echo 1 > p/b; echo 2 > q/b; diff -r --line-format='%L' p q; echo rc=$?",
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > q/a; diff -s -D FOO p q; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 2 > q/b; diff -N -D FOO p q; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    "printf 'a\\n\\nb\\n' > x; printf 'a\\nb\\n' > y; diff -B -D FOO x y; echo rc=$?",
    'a\n\nb\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n\\nb\\n' > x; printf 'a\\nb\\n' > y; diff -B --old-group-format='OLD %<' --unchanged-group-format='SAME %=' x y; echo rc=$?",
    'SAME a\n\nb\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nzz\\nb\\n' > x; printf 'a\\nb\\nc\\n' > y; diff -I zz --old-group-format='OLD %<' --new-group-format='NEW %>' --unchanged-group-format='SAME %=' x y; echo rc=$?",
    'SAME a\nzz\nb\nNEW c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nzz\\nb\\n' > x; printf 'a\\nb\\n' > y; diff -I zz --line-format='%dn %L' x y; echo rc=$?",
    '1 a\n2 zz\n3 b\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nzz\\nb\\n' > x; printf 'a\\nzy\\nb\\n' > y; diff -I 'z.' --changed-group-format='CH %<%>' --unchanged-group-format='SAME %=' x y; echo rc=$?",
    'SAME a\nzz\nb\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'A\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -i --line-format='%L' x y; echo rc=$?",
    'A\nb\nc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'A\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -i --unchanged-group-format='%<|%>|%=' --changed-group-format='' x y; echo rc=$?",
    'A\n|a\n|A\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'A\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -i --old-line-format='O%L' --new-line-format='N%L' --unchanged-line-format='U%L' --unchanged-group-format='%<|%>|%=' --changed-group-format='%=|%<|%>' x y; echo rc=$?",
    'OA\n|Na\n|UA\nUb\n|Ob\n|Nc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nb\\nc\\n' > y; diff --old-line-format='O%L' --new-line-format='N%L' --unchanged-line-format='U%L' --new-group-format='[%<|%>|%=]' x y; echo rc=$?",
    'Ua\nUb\n[|Nc\n|]rc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nb\\n' > y; diff --old-line-format='O%L' --new-line-format='N%L' --unchanged-line-format='U%L' --old-group-format='[%<|%>|%=]' x y; echo rc=$?",
    'Ua\nUb\n[Oc\n||Uc\n]rc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -t --line-format='%L' x y; echo rc=$?",
    'a       b\na       c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -t --tabsize=3 --line-format='<%l>' x y; rc=$?; echo; echo rc=$rc",
    '<a  b><a  c>\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -T --line-format='%L' x y; echo rc=$?",
    'a\tb\na\tc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -t -D FOO x y; echo rc=$?",
    '#ifndef FOO\na       b\n#else /* FOO */\na       c\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\r\\nb\\r\\n' > x; printf 'a\\nc\\n' > y; diff --strip-trailing-cr --line-format='<%l>' x y | od -c | head -5; echo rc=$?",
    '0000000   <   a   >   <   b   >   <   c   >\n0000011\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'x\\na\\n' > x; printf 'a\\ny\\n' > y; diff --line-format='%dn %L' x y; echo rc=$?",
    '1 x\n2 a\n2 y\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'x\\na\\n' > x; printf 'a\\ny\\n' > y; diff --unchanged-line-format='%dn %L' --old-line-format='%dn< %L' --new-line-format='%dn> %L' x y; echo rc=$?",
    '1< x\n2 a\n2> y\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%5.3dn|%-5dn|%05dn|%.0dn|%L' x y; echo rc=$?",
    '  001|1    |00001|1|a\n  002|2    |00002|2|b\n  002|2    |00002|2|c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format=\"%'dn|%-'5dn|%0-5dn|%-05dn|%L\" x y; echo rc=$?",
    '1|1    |1    |1    |a\n2|2    |2    |2    |b\n2|2    |2    |2    |c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%+dn|% dn|%#xn|%5n|%dq|%L' x y; echo rc=$?",
    '%+dn|% dn|%#xn|%5n|%dq|a\n%+dn|% dn|%#xn|%5n|%dq|b\n%+dn|% dn|%#xn|%5n|%dq|c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%5.dn|%.dn|%.5xn|%10.5Xn|%5on|%L' x y; echo rc=$?",
    '    1|1|00001|     00001|    1|a\n    2|2|00002|     00002|    2|b\n    2|2|00002|     00002|    2|c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%d|%dN|%in|%un|%5|%L' x y; echo rc=$?",
    '%d|%dN|%in|%un|%5|a\n%d|%dN|%in|%un|%5|b\n%d|%dN|%in|%un|%5|c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%--5dn|%00dn|%1234567dn' x y | wc -c; echo rc=$?",
    '3703725\nrc=0\n',
    '',
    0,
  ],
  [
    "seq 1 300 > x; seq 1 300 > y; echo z >> y; diff --unchanged-line-format='' --new-line-format='%xn %Xn %on %dn%L' x y; echo rc=$?",
    '12d 12D 455 301z\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format=\"%c'ab'|%c''|%c'\\\\'|%c'''|%c'\\\\8'|%L\" x y; echo rc=$?",
    "%c'ab'|%c''|%c'\\'|%c'''|%c'\\8'|a\n%c'ab'|%c''|%c'\\'|%c'''|%c'\\8'|b\n%c'ab'|%c''|%c'\\'|%c'''|%c'\\8'|c\nrc=1\n",
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format=\"%c'\\\\1234'|%c'\\\\400'|%c'\\\\0'|%c'\\\\12'|%c'\\\\7'|%L\" x y | od -c | head; echo rc=$?",
    "0000000   %   c   '   \\   1   2   3   4   '   |  \\0   |  \\0   |  \\n   |\n0000020  \\a   |   a  \\n   %   c   '   \\   1   2   3   4   '   |  \\0   |\n0000040  \\0   |  \\n   |  \\a   |   b  \\n   %   c   '   \\   1   2   3   4\n0000060   '   |  \\0   |  \\0   |  \\n   |  \\a   |   c  \\n\n0000074\nrc=0\n",
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format=\"%c'\\\\377'|%c'x|%c|%cx|%L\" x y | od -c | head; echo rc=$?",
    "0000000 377   |   %   c   '   x   |   %   c   |   %   c   x   |   a  \\n\n0000020 377   |   %   c   '   x   |   %   c   |   %   c   x   |   b  \\n\n0000040 377   |   %   c   '   x   |   %   c   |   %   c   x   |   c  \\n\n0000060\nrc=0\n",
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format=\"%c':'%c'?'%c')'%L\" x y; echo rc=$?",
    ':?)a\n:?)b\n:?)c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%<%>%=%L' x y; echo rc=$?",
    '%<%>%=a\n%<%>%=b\n%<%>%=c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format='%(n=1?y:n)%L' x y; echo rc=$?",
    '%(n=1?y:n)a\n%(n=1?y:n)b\n%(n=1?y:n)c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --changed-group-format='%l|%L|%dn|%%|%<' --unchanged-group-format='' x y; echo rc=$?",
    '%l|%L|1|%|b\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format=$'%de %df %dl %dm %dn | %dE %dF %dL %dM %dN\\n' --unchanged-group-format='' x y; echo rc=$?",
    '1 2 2 3 1 | 1 2 1 2 0\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nc\\n' > x; printf 'a\\nb\\nc\\n' > y; diff --new-group-format=$'%de %df %dl %dm %dn | %dE %dF %dL %dM %dN\\n' --unchanged-group-format='' x y; echo rc=$?",
    '1 2 1 2 0 | 1 2 2 3 1\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\nd\\n' > x; printf 'a\\nX\\nY\\nZ\\nd\\n' > y; diff --changed-group-format=$'%de %df %dl %dm %dn | %dE %dF %dL %dM %dN\\n' --unchanged-group-format=$'= %de %df %dl %dm %dn | %dE %dF %dL %dM %dN\\n' x y; echo rc=$?",
    '= 0 1 1 2 1 | 0 1 1 2 1\n1 2 3 4 2 | 1 2 4 5 3\n= 3 4 4 5 1 | 4 5 5 6 1\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'b\\n' > x; printf 'c\\n' > y; diff --changed-group-format=$'%de %df %dl %dm %dn | %dE %dF %dL %dM %dN\\n' x y; echo rc=$?",
    '0 1 1 2 1 | 0 1 1 2 1\nrc=1\n',
    '',
    0,
  ],
  [
    "printf '' > x; printf 'c\\n' > y; diff --new-group-format=$'%de %df %dl %dm %dn | %dE %dF %dL %dM %dN\\n' x y; echo rc=$?",
    '0 1 0 1 0 | 0 1 1 2 1\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'c\\n' > x; printf '' > y; diff --old-group-format=$'%de %df %dl %dm %dn | %dE %dF %dL %dM %dN\\n' x y; echo rc=$?",
    '0 1 1 2 1 | 0 1 0 1 0\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format=$'%(e=1?first:)%(n=1?one:many)%(1=1?y:n)%(1=2?y:n)%(N=n?same:diff)\\n' --unchanged-group-format='' x y; echo rc=$?",
    'firstoneynsame\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format=$'%(e=1?%(n=1?in:out):no)|%(e=2?a:%(n=1?nested:b))\\n' --unchanged-group-format='' x y; echo rc=$?",
    'in|nested\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format=$'%(e=1?%<:%>)|%(e=2?%<:%>)|%(n=1?%dn%%%c\\'!\\':)\\n' --unchanged-group-format='' x y; echo rc=$?",
    'b\n|X\n|1%!\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format=$'%(a=b?x:y)|%(n=1?T|%(n=1?T:E|%(n=1)|%(n?a:b)|%(=1?a:b)\\n' --unchanged-group-format='' x y; echo rc=$?",
    '%(a=b?x:y)|T|T|%(n?a|%(=1?a:b)\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format=$'%(n=01?a:b)|%(n=1 ?a:b)|%( n=1?a:b)|%(n =1?a:b)|%(n=+1?a:b)|%(12345678901234567890123=n?a:b)\\n' --unchanged-group-format='' x y; echo rc=$?",
    'a|%(n=1 ?a:b)|%( n=1?a:b)|%(n =1?a:b)|%(n=+1?a:b)|%(12345678901234567890123=n?a:b)\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format=$'%(n=1?a:b:c)|%(n=1?a)|%(n=2?a?b:c)|%(n=1?(x):[y])|%(n=2?(x):(y))\\n' --unchanged-group-format='' x y; echo rc=$?",
    'a|a)|c|(x)|(y)\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format=$'%(n=1?a%(n=2?p:q):z)|%(n=2?a:%(n=1?p:q)z)|%(n=2?%q:%z)\\n' --unchanged-group-format='' x y; echo rc=$?",
    'aq|pz|%z\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format=$'%5dn|%-5dN|%05de|%.3df|%xl|%om|%XM|%q|%d|%dq|%5\\n' --unchanged-group-format='' x y; echo rc=$?",
    '    1|1    |00001|002|2|3|3|%q|%d|%dq|%5\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format=\"%c'x'%c'\\\\101'%c'ab'%%%\" --unchanged-group-format='' x y; rc=$?; echo; echo rc=$rc",
    "xA%c'ab'%%\nrc=1\n",
    '',
    0,
  ],
  [
    "printf 'a\\nb' > x; printf 'a\\nc' > y; diff --changed-group-format='<%<><%>>' --unchanged-group-format='=%==' x y; rc=$?; echo; echo rc=$rc",
    '=a\n=<b\n><c\n>\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb' > x; printf 'a\\nb\\n' > y; diff -D FOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nb\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb' > x; printf 'a\\nb\\n' > y; diff --line-format='<%L>' x y; rc=$?; echo; echo rc=$rc",
    '<a\n><b><b\n>\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb' > x; printf 'a\\nb\\n' > y; diff --line-format='<%l>' x y; rc=$?; echo; echo rc=$rc",
    '<a><b><b>\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nb' > y; diff --old-line-format='O<%L>' --new-line-format='N<%L>' --unchanged-line-format='U<%L>' x y; rc=$?; echo; echo rc=$rc",
    'U<a\n>O<b\n>N<b>\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb' > x; printf 'a\\nb' > y; diff --line-format='<%L>' x y; rc=$?; echo; echo rc=$rc",
    '<a\n><b>\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb' > x; printf 'a\\nb' > y; diff --unchanged-group-format='G%=' x y; rc=$?; echo; echo rc=$rc",
    'Ga\nb\n\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\0b\\n' > x; printf 'a\\0c\\n' > y; diff -D FOO x y; echo rc=$?",
    'Binary files x and y differ\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\0b\\n' > x; printf 'a\\0c\\n' > y; diff -a -D FOO x y | od -c | head; echo rc=$?",
    '0000000   #   i   f   n   d   e   f       F   O   O  \\n   a  \\0   b  \\n\n0000020   #   e   l   s   e       /   *       F   O   O       *   /  \\n\n0000040   a  \\0   c  \\n   #   e   n   d   i   f       /   *       F   O\n0000060   O       *   /  \\n\n0000065\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO --label L1 --label L2 x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D '' x y; echo rc=$?",
    'a\n#ifndef \nb\n#else /*  */\nc\n#endif /*  */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D '%<' x y; echo rc=$?",
    'a\n#ifndef b\n\nb\n#else /* b\n */\nc\n#endif /* b\n */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D 'a%%b' x y; echo rc=$?",
    'a\n#ifndef a%b\nb\n#else /* a%b */\nc\n#endif /* a%b */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D 'N%dn' x y; echo rc=$?",
    'a\n#ifndef N1\nb\n#else /* N1 */\nc\n#endif /* N1 */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --ifdef x y; echo rc=$?",
    'rc=2\n',
    "diff: missing operand after 'y'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format x y; echo rc=$?",
    'rc=2\n',
    "diff: missing operand after 'y'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format= x y; echo rc=$?",
    'rc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format= --new-group-format= x y; echo rc=$?",
    'a\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-form='%L' --old-group='<%<' --new-line='N%L' x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --new-line-format option value 'N%L'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old='<%<' x y; echo rc=$?",
    'rc=2\n',
    "diff: option '--old=<%<' is ambiguous; possibilities: '--old-group-format' '--old-line-format'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --unchanged='<%<' x y; echo rc=$?",
    'rc=2\n',
    "diff: option '--unchanged=<%<' is ambiguous; possibilities: '--unchanged-group-format' '--unchanged-line-format'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --minimal --speed-large-files -d x y; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --from-file=x -D FOO y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=1 -t x y; echo rc=$?",
    '1c1\n< a b\n---\n> a c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=+4 -t x y; echo rc=$?",
    '1c1\n< a   b\n---\n> a   c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=' 4' -t x y; echo rc=$?",
    '1c1\n< a   b\n---\n> a   c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=4x -t x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize '4x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=-4 -t x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize '-4'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize= -t x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize ''\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=04 -t x y; echo rc=$?",
    '1c1\n< a   b\n---\n> a   c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=4 --tabsize=8 -t x y; echo rc=$?",
    'rc=2\n',
    'diff: conflicting tabsize options\n',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=4 --tabsize=4 -t x y; echo rc=$?",
    '1c1\n< a   b\n---\n> a   c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=4 --tabsize=x -t x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=99999999999999999999 x y; echo rc=$?",
    '1c1\n< a\tb\n---\n> a\tc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=9223372036854775807 x y; echo rc=$?",
    '1c1\n< a\tb\n---\n> a\tc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=20 -t x y; echo rc=$?",
    '1c1\n< a                   b\n---\n> a                   c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabs=4 -t x y; echo rc=$?",
    '1c1\n< a   b\n---\n> a   c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -W x --tabsize=x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=x -W x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=x -U x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -U x --tabsize=x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=x -u -c x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=3 -t -y -W 30 x y; echo rc=$?",
    'a  b          |  a  c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=3 -y -W 31 x y; echo rc=$?",
    'a\tb\t\t\t\t|\ta\tc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=5 -y -W 40 x y; echo rc=$?",
    'a\tb\t\t   |\ta\tc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tb\\n' > y; diff --tabsize=5 -y -W 40 --left-column x y; echo rc=$?",
    'a\tb\t\t   (\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\tcdefghijkl\\n' > x; printf 'a\\tb\\tcdefghijkl\\nz\\n' > y; diff --tabsize=4 -y -W 24 x y; echo rc=$?",
    'a\tb\tc\ta\tb\tc\n\t\t  >\tz\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\tcdefghijkl\\n' > x; printf 'a\\tb\\tcdefghijkl\\nz\\n' > y; diff --tabsize=4 -t -y -W 24 x y; echo rc=$?",
    'a   b   cd    a   b   cd\n           >  z\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=4 -tc x y | tail -n +3; echo rc=$?",
    '***************\n*** 1 ****\n! a   b\n--- 1 ----\n! a   c\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'ab\\tc\\rd\\tx\\n' > x; printf 'q\\n' > y; diff --tabsize=4 -t x y | od -c | head; echo rc=$?",
    '0000000   1   c   1  \\n   <       a   b           c  \\r   <       d    \n0000020           x  \\n   -   -   -  \\n   >       q  \\n\n0000034\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a  b\\n' > y; diff --tabsize=3 -E x y; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "printf 'ab\\tc\\n' > x; printf 'ab  c\\n' > y; diff --tabsize=4 -E x y; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=4 -t -e x y; echo rc=$?",
    '1c\na   c\n.\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --tabsize=4 -t -n x y; echo rc=$?",
    'd1 1\na1 1\na   c\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > p/A; echo 2 > q/A; echo 2 > q/a; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/A and q/A differ\nFiles p/a and q/a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > p/B; echo 2 > q/A; echo 2 > q/b; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/a and q/A differ\nFiles p/B and q/b differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 2 > q/A; echo 2 > q/a; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/a and q/a differ\nOnly in q: A\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 1 > p/a; echo 2 > q/a; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/a and q/a differ\nOnly in p: A\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 1 > p/a; echo 2 > q/A; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/A and q/A differ\nOnly in p: a\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > p/A; echo 1 > p/b; echo 2 > q/B; echo 2 > q/a; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/a and q/a differ\nOnly in p: A\nFiles p/b and q/B differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/Ab; echo 1 > p/aB; echo 2 > q/AB; echo 2 > q/ab; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/Ab and q/AB differ\nFiles p/aB and q/ab differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/Ab; echo 1 > p/aB; echo 2 > q/AB; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/Ab and q/AB differ\nOnly in p: aB\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/AB; echo 2 > q/Ab; echo 2 > q/aB; echo 2 > q/ab; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/AB and q/Ab differ\nOnly in q: aB\nOnly in q: ab\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/Ab; echo 1 > p/aB; echo 1 > p/ab; echo 2 > q/AB; echo 2 > q/aB; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/Ab and q/AB differ\nFiles p/aB and q/aB differ\nOnly in p: ab\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/Ab; echo 1 > p/aB; echo 1 > p/ab; echo 2 > q/AB; echo 2 > q/ab; echo 2 > q/aB; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/Ab and q/AB differ\nFiles p/aB and q/aB differ\nFiles p/ab and q/ab differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; for n in a B _x Z; do echo 1 > p/$n; echo 2 > q/$n; done; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/_x and q/_x differ\nFiles p/a and q/a differ\nFiles p/B and q/B differ\nFiles p/Z and q/Z differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; for n in a B _x Z; do echo 1 > p/$n; echo 2 > q/$n; done; diff -q p q; echo rc=$?',
    'Files p/B and q/B differ\nFiles p/Z and q/Z differ\nFiles p/_x and q/_x differ\nFiles p/a and q/a differ\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir p q; for n in a B _x Z '[' '`'; do echo 1 > p/$n; done; for n in A b _X z; do echo 2 > q/$n; done; diff --ignore-file-name-case -q p q; echo rc=$?",
    'Only in p: [\nFiles p/_x and q/_X differ\nOnly in p: `\nFiles p/a and q/A differ\nFiles p/B and q/b differ\nFiles p/Z and q/z differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/é; echo 2 > q/É; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Only in q: É\nOnly in p: é\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --no-ignore-file-name-case --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/A and q/a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --ignore-file-name-c -q p q; echo rc=$?',
    'Files p/A and q/a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --ignore-file -q p q; echo rc=$?',
    'Files p/A and q/a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/A; diff --ignore-file-name-case -x a p q; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/A; diff -x a --ignore-file-name-case p q; echo rc=$?',
    'diff -x a --ignore-file-name-case p/A q/A\n1c1\n< 1\n---\n> 2\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir p q; echo 1 > p/A; echo 2 > q/A; diff --ignore-file-name-case -x 'a*' -q p q; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    "mkdir p q; echo 1 > p/A; echo 2 > q/A; printf 'a\\n' > pats; diff --ignore-file-name-case -X pats -q p q; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir p; echo 1 > p/A; echo 2 > a; diff --ignore-file-name-case -q p a; echo rc=$?',
    'Files p/A and a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo 1 > p/A; echo 2 > a; diff --ignore-file-name-case -q a p; echo rc=$?',
    'Files a and p/A differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo 1 > p/A; echo 3 > p/a; echo 2 > a; diff --ignore-file-name-case -q p a; echo rc=$?',
    'Files p/a and a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo 1 > p/A; echo 3 > p/a; echo 2 > A; diff --ignore-file-name-case -q p A; echo rc=$?',
    'Files p/A and A differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo 1 > p/A; echo 3 > p/a; echo 2 > Aa; diff --ignore-file-name-case -q p Aa; echo rc=$?',
    'rc=2\n',
    'diff: p/Aa: No such file or directory\n',
    0,
  ],
  [
    'mkdir p; echo 1 > p/A; echo 2 > a; diff -q p a; echo rc=$?',
    'rc=2\n',
    'diff: p/a: No such file or directory\n',
    0,
  ],
  [
    'mkdir -p p/D q/d; echo 1 > p/D/f; echo 2 > q/d/F; diff --ignore-file-name-case -rq p q; echo rc=$?',
    'Files p/D/f and q/d/F differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p p/D q/d; echo 1 > p/D/f; echo 2 > q/d/F; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Common subdirectories: p/D and q/d\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p p/D q; echo 1 > p/D/f; echo 2 > q/d; diff --ignore-file-name-case -q p q; echo rc=$?',
    'File p/D is a directory while file q/d is a regular file\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --ignore-file-name-case -N -q p q; echo rc=$?',
    'Files p/A and q/a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/A; echo 2 > q/b; diff --ignore-file-name-case -N -q p q; echo rc=$?',
    'Files p/A and q/A differ\nFiles p/b and q/b differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/a; echo 2 > q/a; diff -S b -q p q; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/a; echo 2 > q/a; diff -S B -q p q; echo rc=$?',
    'Files p/B and q/B differ\nFiles p/a and q/a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/a; echo 2 > q/a; diff -S A --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/a and q/a differ\nFiles p/B and q/B differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/a; echo 2 > q/a; diff -S a -S c -q p q; echo rc=$?',
    'rc=2\n',
    "diff: conflicting -S option value 'c'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    'mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/a; echo 2 > q/a; diff -S c -S a -q p q; echo rc=$?',
    'rc=2\n',
    "diff: conflicting -S option value 'a'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/a; echo 2 > q/a; diff -S '' -q p q; echo rc=$?",
    'Files p/B and q/B differ\nFiles p/a and q/a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > p/c; echo 2 > q/b; echo 2 > q/d; diff -S b p q; echo rc=$?',
    'Only in q: b\nOnly in p: c\nOnly in q: d\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 1 > p/c; echo 2 > q/b; echo 2 > q/d; diff -S c -N -q p q; echo rc=$?',
    'Files p/c and q/c differ\nFiles p/d and q/d differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/ab; echo 2 > q/ab; echo 1 > p/abc; echo 2 > q/abc; diff -S abc -q p q; echo rc=$?',
    'Files p/abc and q/abc differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/ab; echo 2 > q/ab; echo 1 > p/abc; echo 2 > q/abc; diff --starting-file abb -q p q; echo rc=$?',
    'Files p/abc and q/abc differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/ab; echo 2 > q/ab; diff --starting -q p q; echo rc=$?',
    'diff --starting -q p/ab q/ab\n1c1\n< 1\n---\n> 2\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo 1 > p/a; echo 2 > a; diff -S z -q p a; echo rc=$?',
    'Files p/a and a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p p/d q/d; echo 1 > p/d/a; echo 2 > q/d/a; diff -S e -r p q; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir -p p/d q/d; echo 1 > p/d/a; echo 2 > q/d/a; diff -S d p q; echo rc=$?',
    'Common subdirectories: p/d and q/d\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -c --tabsize=x x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -c -W x x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W x -u -c x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -c -U x x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -y -U x x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u --horizon-lines=x -W x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid horizon length 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W x --horizon-lines=x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --color=bad -W x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid color 'bad'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W x --color=bad x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -L a -L b -L c -W x x y; echo rc=$?",
    'rc=2\n',
    'diff: too many file label options\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W x -L a -L b -L c x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -I '\\(' -W x x y; echo rc=$?",
    'rc=2\n',
    'diff: \\(: Unmatched ( or \\(\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W x -I '\\(' x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -F '\\(' -W x x y; echo rc=$?",
    'rc=2\n',
    'diff: \\(: Unmatched ( or \\(\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W x -F '\\(' x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    'mkdir p q; diff -S a -S c -W x p q; echo rc=$?',
    'rc=2\n',
    "diff: conflicting -S option value 'c'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    'mkdir p q; diff -W x -S a -S c p q; echo rc=$?',
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    'mkdir p q; diff --starting-file=a --starting-file=c p q; echo rc=$?',
    'rc=2\n',
    "diff: conflicting -S option value 'c'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    'mkdir p q; diff -S a --starting-file=c p q; echo rc=$?',
    'rc=2\n',
    "diff: conflicting -S option value 'c'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    'mkdir p q; echo 1 > p/a; echo 2 > q/a; diff -S a -S a -q p q; echo rc=$?',
    'Files p/a and q/a differ\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --from-file=x --from-file=y -W x x; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --from-file option value 'y'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W x --from-file=x --from-file=y x; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --from-file=x --to-file=y -W x x; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --changed-group-format=X --unchanged-group-format=Y -D FOO x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting -D option value '%='\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --unchanged-group-format=Y -D FOO x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting -D option value '%='\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --changed-group-format=X -D FOO x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting -D option value '#ifndef FOO\n%<#else /* FOO */\n%>#endif /* FOO */\n'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --unchanged-line-format=U --new-line-format=N --line-format=L x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting --line-format option value 'L'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u --normal x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -u -U 2 --unified=1 x y | tail -n +3; echo rc=$?",
    '@@ -1,2 +1,2 @@\n a\n-b\n+c\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -u -W x x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -W x -u x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -W x -D FOO x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --tabsize=4 --tabsize=8 -W x x y; echo rc=$?",
    'rc=2\n',
    'diff: conflicting tabsize options\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W x --tabsize=4 --tabsize=8 x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W 10 -W 20 --tabsize=x x y; echo rc=$?",
    'rc=2\n',
    'diff: conflicting width options\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --tabsize=x -W 10 -W 20 x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid tabsize 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W 10 -W 20 -u -c x y; echo rc=$?",
    'rc=2\n',
    'diff: conflicting width options\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -c -W 10 -W 20 x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -c x; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -c x y z; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --tabsize=4 --tabsize=8 x; echo rc=$?",
    'rc=2\n',
    'diff: conflicting tabsize options\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W 10 -W 20 x; echo rc=$?",
    'rc=2\n',
    'diff: conflicting width options\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -D BAR x; echo rc=$?",
    'rc=2\n',
    "diff: conflicting -D option value '#ifndef BAR\n%<#endif /* ! BAR */\n'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -c nonexist y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format='%(9223372036854775807=n?a:b)|%(9223372036854775808=n?a:b)|%(4294967296=n?a:b)|%(2147483648=n?a:b)|%(18446744073709551615=n?a:b)|%(18446744073709551616=n?a:b)|%(000000000000000000000000001=n?a:b)|%(n=0000000000000000000000000000000001?a:b)' --unchanged-group-format='' x y; rc=$?; echo; echo rc=$rc",
    'b|%(9223372036854775808=n?a:b)|b|b|%(18446744073709551615=n?a:b)|%(18446744073709551616=n?a:b)|a|a\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format='%(1=1?a:b)|%(0=n?a:b)|%(n=n?a:b)|%(e=E?a:b)|%(F=f?a:b)|%(l=L?a:b)|%(m=M?a:b)|%(1=l?a:b)|%(2=l?a:b)' --unchanged-group-format='' x y; rc=$?; echo; echo rc=$rc",
    'a|b|a|a|a|a|a|b|a\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format='%(n=1?%(n=1?%(n=1?deep:):):)|%(n=2?:%(n=2?:%(n=2?:else)))' --unchanged-group-format='' x y; rc=$?; echo; echo rc=$rc",
    'deep|else\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-format='%.0dn|%.0dN|%5.0dn|%-3dn|' --old-group-format='[%.0dN|%0dN|%.dN|%3.0dN|%xN|%.0xN]' --unchanged-group-format='' x y; rc=$?; echo; echo rc=$rc",
    '1|1|    1|1  |\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format='[%.0dN|%0dN|%.dN|%3.0dN|%xN|%.0xN|%05.2dn|%-05dn|%5.3xn]' --unchanged-group-format='' x y; rc=$?; echo; echo rc=$rc",
    '[|0||   |0||   01|1    |  001]\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb' > x; printf 'a\\nb\\n' > y; diff -w --line-format='<%L>' x y; rc=$?; echo; echo rc=$rc",
    '<a\n><b>\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nb' > y; diff -w --line-format='<%L>' x y; rc=$?; echo; echo rc=$rc",
    '<a\n><b\n>\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n b\\n' > x; printf 'a\\nb \\n' > y; diff -w --old-line-format='O%L' --new-line-format='N%L' --unchanged-line-format='U%L' x y; echo rc=$?",
    'Ua\nU b\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -y --line-format=%L x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line-format=%L --suppress-common-lines --left-column x y; echo rc=$?",
    'a\nb\nc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO --color=always x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\nc\\nd\\ne\\nf\\ng\\n' > x; printf 'a\\nb\\nc\\nX\\ne\\nf\\ng\\n' > y; diff -U 1 -D FOO x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -U 1 --line-format=%L x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -C 1 --old-group-format=%L x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --context --line-format=%L x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    'mkdir p q; for n in AB Ab aB; do echo 1 > p/$n; done; for n in Ab ab; do echo 2 > q/$n; done; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/Ab and q/Ab differ\nFiles p/AB and q/ab differ\nOnly in p: aB\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; for n in Ab aB ab; do echo 1 > p/$n; done; for n in AB ab; do echo 2 > q/$n; done; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/Ab and q/AB differ\nFiles p/ab and q/ab differ\nOnly in p: aB\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; for n in ab aB; do echo 1 > p/$n; done; for n in AB Ab aB; do echo 2 > q/$n; done; diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/aB and q/aB differ\nFiles p/ab and q/AB differ\nOnly in q: Ab\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/É; echo 2 > q/é; LC_ALL=C.UTF-8 diff --ignore-file-name-case -q p q; echo rc=$?',
    'Only in p: É\nOnly in q: é\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/Éa; echo 2 > q/ÉA; LC_ALL=C.UTF-8 diff --ignore-file-name-case -q p q; echo rc=$?',
    'Files p/Éa and q/ÉA differ\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir p q; for n in a B _x Z '[' é É; do echo 1 > p/$n; echo 2 > q/$n; done; LC_ALL=C.UTF-8 diff --ignore-file-name-case -q p q; echo rc=$?",
    'Files p/[ and q/[ differ\nFiles p/_x and q/_x differ\nFiles p/a and q/a differ\nFiles p/B and q/B differ\nFiles p/Z and q/Z differ\nFiles p/É and q/É differ\nFiles p/é and q/é differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo 1 > p/a; echo 2 > a; diff -D FOO p a; echo rc=$?',
    '#ifndef FOO\n1\n#else /* FOO */\n2\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo 1 > p/a; echo 2 > a; diff --line-format=%L a p; echo rc=$?',
    '2\n1\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; diff -D FOO p q; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p q; diff -D FOO -q p q; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p; diff -D FOO p nonexist; echo rc=$?',
    'rc=2\n',
    'diff: nonexist: No such file or directory\n',
    0,
  ],
  [
    'diff -D FOO nonexist1 nonexist2; echo rc=$?',
    'rc=2\n',
    'diff: nonexist1: No such file or directory\ndiff: nonexist2: No such file or directory\n',
    0,
  ],
  [
    'mkdir p; echo 1 > p/a; diff -D FOO p p; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p q; echo 1 > x; diff --from-file=x -D FOO p q; echo rc=$?',
    'rc=2\n',
    'diff: p/x: No such file or directory\ndiff: q/x: No such file or directory\n',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/x; echo 2 > q/x; echo 1 > x; diff --from-file=p -D FOO q x; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p q; for n in A B; do echo 1 > p/$n; echo 2 > q/$n; done; diff --ignore-file-name-case -x a --no-ignore-file-name-case -x b -q p q; echo rc=$?',
    'Files p/B and q/B differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; for n in A B; do echo 1 > p/$n; echo 2 > q/$n; done; diff -x a --ignore-file-name-case -x b --no-ignore-file-name-case -q p q; echo rc=$?',
    'Files p/A and q/A differ\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir p q; for n in A B; do echo 1 > p/$n; echo 2 > q/$n; done; printf 'a\\nb\\n' > pats; diff -X pats --ignore-file-name-case -q p q; echo rc=$?",
    'Files p/A and q/A differ\nFiles p/B and q/B differ\nrc=1\n',
    '',
    0,
  ],
  [
    "mkdir p q; for n in A B; do echo 1 > p/$n; echo 2 > q/$n; done; printf 'a\\n' > pats; printf 'b\\n' > pats2; diff -X pats --ignore-file-name-case -X pats2 -q p q; echo rc=$?",
    'Files p/A and q/A differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/a; echo 2 > q/a; diff --ignore-file-name-case -S A --no-ignore-file-name-case -q p q; echo rc=$?',
    'Files p/B and q/B differ\nFiles p/a and q/a differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p p/B q/B; echo 1 > p/B/x; echo 2 > q/B/x; echo 1 > p/a; echo 2 > q/a; diff -r -S b -q p q; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  ['mkdir p q; echo 1 > p/b; echo 2 > q/b; diff -S b -x b p q; echo rc=$?', 'rc=0\n', '', 0],
  [
    'mkdir p q; echo 1 > p/a; echo 2 > q/c; diff -S b -N -q p q; echo rc=$?',
    'Files p/c and q/c differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/b; echo 2 > q/b; diff -Sb -q p q; echo rc=$?',
    'Files p/b and q/b differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/b; echo 2 > q/b; diff -qSb p q; echo rc=$?',
    'Files p/b and q/b differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/b; echo 2 > q/b; diff -S b -S b -S c -q p q; echo rc=$?',
    'rc=2\n',
    "diff: conflicting -S option value 'c'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -dD FOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -DFOO -DFOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --ifdef FOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --ifd=FOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --line=%L x y; echo rc=$?",
    'a\nb\nc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --changed=%L x y; echo rc=$?",
    'a\n%Lrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --new=%L x y; echo rc=$?",
    'rc=2\n',
    "diff: option '--new=%L' is ambiguous; possibilities: '--new-file' '--new-group-format' '--new-line-format'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --tab=4 -t x y; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --min x y; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --no-ignore x y; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --ignore-f x y; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --ignore x y; echo rc=$?",
    'rc=2\n',
    "diff: option '--ignore' is ambiguous; possibilities: '--ignore-all-space' '--ignore-blank-lines' '--ignore-case' '--ignore-file-name-case' '--ignore-matching-lines' '--ignore-space-change' '--ignore-tab-expansion' '--ignore-trailing-space'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --tabsize 4 -t x y; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --minimal=1 x y; echo rc=$?",
    'rc=2\n',
    "diff: option '--minimal' doesn't allow an argument\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --ignore-file-name-case=1 x y; echo rc=$?",
    'rc=2\n',
    "diff: option '--ignore-file-name-case' doesn't allow an argument\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -c -U x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -y -C x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO -C x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -c --unified=x x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u -c -L a -L b -L c x y; echo rc=$?",
    'rc=2\n',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -L a -L b -L c -u -c x y; echo rc=$?",
    'rc=2\n',
    'diff: too many file label options\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -p -y x y; echo rc=$?",
    'a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t      |\tc\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -p -D FOO x y; echo rc=$?",
    'a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -p x y | tail -n +3; echo rc=$?",
    '***************\n*** 1,2 ****\n  a\n! b\n--- 1,2 ----\n  a\n! c\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -F a x y; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -p --normal x y; echo rc=$?",
    '2c2\n< b\n---\n> c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --horizon-lines=x -u -c x y; echo rc=$?",
    'rc=2\n',
    "diff: invalid horizon length 'x'\ndiff: Try 'diff --help' for more information.\n",
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D FOO --from-file=x --to-file=y x; echo rc=$?",
    'rc=2\n',
    'diff: --from-file and --to-file both specified\n',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a       b\\n' > y; diff --tabsize=100000 -E x y; echo rc=$?",
    '1c1\n< a\tb\n---\n> a       b\nrc=1\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > x; diff -D FOO x x; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'a\\nb\\n' > x; diff -D FOO x ./x; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'a\\nb\\n' > x; diff -s -D FOO x x; echo rc=$?",
    'a\nb\nFiles x and x are identical\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; diff -y x x; echo rc=$?",
    'a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t\tb\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; diff -y -s x x; echo rc=$?",
    'a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t\tb\nFiles x and x are identical\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; ln x h; diff --line-format='%dn:%L' x h; echo rc=$?",
    '1:a\n2:b\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; ln -s x l; diff --line-format='%dn:%L' x l; echo rc=$?",
    '1:a\n2:b\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > x; diff -q -D FOO x x; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'a\\0b\\n' > x; diff -D FOO x x; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'a\\nb\\n' > x; diff --unchanged-group-format='' x x; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'a\\nb\\n' > x; diff -D FOO - - < x; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'a\\nb\\n' > x; diff -D FOO nonexist nonexist; echo rc=$?",
    'rc=2\n',
    'diff: nonexist: No such file or directory\ndiff: nonexist: No such file or directory\n',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; diff -N -D FOO nonexist nonexist; echo rc=$?",
    'rc=2\n',
    'diff: nonexist: No such file or directory\ndiff: nonexist: No such file or directory\n',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/x; echo 2 > q/x; echo 2 > x; diff --from-file=p -D FOO x q; echo rc=$?',
    '#ifndef FOO\n1\n#else /* FOO */\n2\n#endif /* FOO */\nrc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/x; echo 2 > q/x; echo 2 > x; diff --from-file=p -D FOO q x; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/x; echo 2 > q/x; echo 2 > x; diff --to-file=p -D FOO x q x; echo rc=$?',
    '#ifndef FOO\n2\n#else /* FOO */\n1\n#endif /* FOO */\nrc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p q; echo 1 > p/x; echo 2 > q/x; echo 2 > x; diff --from-file=p -D FOO nonexist q x; echo rc=$?',
    'rc=2\n',
    'diff: nonexist: No such file or directory\ndiff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p; echo 1 > p/x; diff --from-file=p -D FOO p; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir d; echo 1 > d/f; diff -y -W 20 d d; echo rc=$?',
    'diff -y -W 20 d/f d/f\n1\t1\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo 1 > d/f; diff -y -W 20 -s d d; echo rc=$?',
    'diff -y -W 20 -s d/f d/f\n1\t1\nFiles d/f and d/f are identical\nrc=0\n',
    '',
    0,
  ],
  [
    'mkdir d; echo 1 > d/f; diff -y -W 20 -r d ./d; echo rc=$?',
    'diff -y -W 20 -r d/f ./d/f\n1\t1\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > x; diff -y -W 20 - - < x; echo rc=$?", 'a\ta\nb\tb\nrc=0\n', '', 0],
  ["printf 'a\\nb\\n' > x; diff -y -W 20 --suppress-common-lines x x; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf 'a\\nb\\n' > x; diff -y -W 20 --left-column x x; echo rc=$?",
    'a     (\nb     (\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; diff -y -W 20 -s - - < x; echo rc=$?",
    'a\ta\nb\tb\nFiles - and - are identical\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; diff -s -D FOO - - < x; echo rc=$?",
    'a\nb\nFiles - and - are identical\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > x; diff -D FOO - x < x; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'a\\nb\\n' > x; diff -D FOO /dev/stdin - < x; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'a\\nb\\n' > x; diff --from-file=x -D FOO x; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'a\\nb\\n' > x; diff -y -W 20 --from-file=x x x; echo rc=$?",
    'a\ta\nb\tb\na\ta\nb\tb\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a\\nb\\n' > x; diff -y -W 20 x ./x; echo rc=$?", 'a\ta\nb\tb\nrc=0\n', '', 0],
  ["printf 'a\\nb\\n' > x; diff -q -y x x; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'a\\nb\\n' > x; diff --line-format=%L -q - - < x; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'a\\nb\\n' > x; diff -y -W 20 x - < x; echo rc=$?", 'a\ta\nb\tb\nrc=0\n', '', 0],
  [
    "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --changed-group-format=ADDED x y; rc=$?; echo; echo rc=$rc",
    'a\nADDED\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\n' > y; diff --changed-group-format=GONE x y; rc=$?; echo; echo rc=$rc",
    'a\nGONE\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --changed-group-format=CH x y; rc=$?; echo; echo rc=$rc",
    'a\nCH\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --changed-group-format=ADDED --new-group-format=NEW x y; rc=$?; echo; echo rc=$rc",
    'a\nNEW\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --changed-group-format=ADDED --old-group-format=OLD x y; rc=$?; echo; echo rc=$rc",
    'a\nADDED\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --changed-group-format=ADDED --new-group-format= x y; rc=$?; echo; echo rc=$rc",
    'a\n\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --new-group-format=NEW --changed-group-format=ADDED x y; rc=$?; echo; echo rc=$rc",
    'a\nNEW\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format=OLD --new-group-format=NEW x y; rc=$?; echo; echo rc=$rc",
    'a\nOLDNEW\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format=OLD x y; rc=$?; echo; echo rc=$rc",
    'a\nOLDc\n\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --new-group-format=NEW x y; rc=$?; echo; echo rc=$rc",
    'a\nb\nNEW\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --unchanged-group-format=U --changed-group-format='<%<|%>>' x y; rc=$?; echo; echo rc=$rc",
    'U<|b\n>\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --line-format=L --changed-group-format='C[%<|%>]' x y; rc=$?; echo; echo rc=$rc",
    'LC[|L]\nrc=1\n',
    '',
    0,
  ],
  [
    'yes r | head -65536 > x; echo A >> x; (echo A; yes r | head -65536) > y; diff -d x y; echo rc=$?',
    '0a1\n> A\n65537d65537\n< A\nrc=1\n',
    '',
    0,
  ],
  [
    'yes r | head -65536 > x; echo A >> x; (echo A; yes r | head -65536) > y; diff --minimal -u x y | head -4 | tail -2; echo rc=$?',
    '@@ -1,3 +1,4 @@\n+A\nrc=0\n',
    '',
    0,
  ],
  [
    'yes r | head -70000 > x; echo A >> x; (echo A; yes r | head -70000) > y; diff -d x y | wc -l; echo rc=$?',
    '4\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -t --tabsize=65536 x y | wc -c; echo rc=$?",
    '131088\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a%65535sb\\n' '' > y; diff --tabsize=70000 -E x y > /dev/null; echo rc=$?",
    'rc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a%69999sb\\n' '' > y; diff --tabsize=70000 -E x y > /dev/null; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir p; echo a > p/x; diff -N p missing; echo rc=$?',
    'diff -N p/x missing/x\n1d0\n< a\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo a > p/x; diff -N missing p; echo rc=$?',
    'diff -N missing/x p/x\n0a1\n> a\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo a > p/x; diff -N -D FOO p missing; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  [
    'mkdir p; echo a > x; diff -N -D FOO --from-file=p missing x; echo rc=$?',
    'rc=2\n',
    'diff: -D option not supported with directories\n',
    0,
  ],
  ['mkdir d; diff --line-format= d d; echo rc=$?', 'rc=0\n', '', 0],
  [
    'mkdir -p p/s; echo a > p/x; echo b > p/s/y; diff -r -N p missing; echo rc=$?',
    'diff -r -N p/s/y missing/s/y\n1d0\n< b\ndiff -r -N p/x missing/x\n1d0\n< a\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p p/s; echo a > p/x; echo b > p/s/y; diff -r -N missing p; echo rc=$?',
    'diff -r -N missing/s/y p/s/y\n0a1\n> b\ndiff -r -N missing/x p/x\n0a1\n> a\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir -p p/s; echo a > p/x; diff -N -q p missing; echo rc=$?',
    'Common subdirectories: p/s and missing/s\nFiles p/x and missing/x differ\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo y > p/a; echo y > a; diff --ignore-file-name-case -x a p a; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir p; echo x > p/a; echo y > a; diff -x a p a; echo rc=$?',
    '1c1\n< x\n---\n> y\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo y > p/A; echo x > p/B; echo y > a; diff --ignore-file-name-case -x b p a; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir p; echo y > p/A; echo y > p/AA; echo y > a; diff --ignore-file-name-case a p; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir p; echo a > p/x; diff -N p missing -y; echo rc=$?',
    'diff -N -y p/x missing/x\na\t\t\t\t\t\t\t      <\nrc=1\n',
    '',
    0,
  ],
  [
    'mkdir p; echo x > p/a; echo y > p/A; echo y > a; diff -x a --ignore-file-name-case p a; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir p; echo y > p/A; echo y > a; diff --ignore-file-name-case -x a p a; echo rc=$?',
    'rc=2\n',
    'diff: p/a: No such file or directory\n',
    0,
  ],
  [
    'mkdir p; echo y > p/A; echo y > a; diff --ignore-file-name-case p a; echo rc=$?',
    'rc=0\n',
    '',
    0,
  ],
  [
    'mkdir p; ln -s nope p/a; echo y > p/A; echo y > a; diff --ignore-file-name-case p a; echo rc=$?',
    'rc=2\n',
    'diff: p/a: No such file or directory\n',
    0,
  ],
  [
    "printf 'a\\tb\\tc\\n' > x; printf 'a\\tb\\td\\n' > y; diff -t --tabsize=5000 --line-format='%L' x y | wc -c; echo rc=$?",
    '20004\nrc=0\n',
    '',
    0,
  ],
  [
    "printf '\\t\\t\\tb\\n' > x; printf '\\t\\t\\tc\\n' > y; diff -t --tabsize=40 x y; echo rc=$?",
    '1c1\n<                                                                                                                         b\n---\n>                                                                                                                         c\nrc=1\n',
    '',
    0,
  ],
  [
    "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -t --tabsize=33 --old-line-format='-%l|' --new-line-format='+%l|' x y; rc=$?; echo; echo rc=$rc",
    '-a                                b|+a                                c|\nrc=1\n',
    '',
    0,
  ],
  // GNU's option loop checks each value as it takes it and stops at the
  // first word getopt refuses, so a bad value typed before that word is
  // the one refused; typed after it, or valid, the word is.
  [
    'diff --color=auto --nope a b',
    '',
    "diff: unrecognized option '--nope'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff --color=bogus --nope a b',
    '',
    "diff: invalid color 'bogus'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff --color=bogus -U a b',
    '',
    "diff: invalid color 'bogus'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff --color=bogus -U x a b',
    '',
    "diff: invalid color 'bogus'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff --horizon-lines=x --nope a b',
    '',
    "diff: invalid horizon length 'x'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  ['diff --label=a --label=b --label=c --nope a b', '', 'diff: too many file label options\n', 2],
  [
    "diff --line-format='%q' --nope a b",
    '',
    "diff: unrecognized option '--nope'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff --nope --color=bogus a b',
    '',
    "diff: unrecognized option '--nope'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff --nope --nope2 a b',
    '',
    "diff: unrecognized option '--nope'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    "diff --old-group-format='%q' --nope a b",
    '',
    "diff: unrecognized option '--nope'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff --tabsize=0 --nope a b',
    '',
    "diff: invalid tabsize '0'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff --tabsize=x --nope a b',
    '',
    "diff: invalid tabsize 'x'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff --width=x --nope a b',
    '',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff -C x --nope a b',
    '',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff -D x -u --nope a b',
    '',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  ["diff -F '\\(' --nope a b", '', 'diff: \\(: Unmatched ( or \\(\n', 2],
  ["diff -I '\\(' --nope a b", '', 'diff: \\(: Unmatched ( or \\(\n', 2],
  [
    'diff -S a -S b --nope a b',
    '',
    "diff: conflicting -S option value 'b'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff -U x --color=bogus a b',
    '',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff -U x --nope a b',
    '',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff -U x -y a b',
    '',
    "diff: invalid context length 'x'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff -W 0 --nope a b',
    '',
    "diff: invalid width '0'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff -W x --nope a b',
    '',
    "diff: invalid width 'x'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    'diff -u -c --nope a b',
    '',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; diff -X missing --nope a b",
    '',
    'diff: missing: No such file or directory\n',
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; diff --nope -X missing a b",
    '',
    "diff: unrecognized option '--nope'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; printf 'x\\n' > p; diff -X p --nope a b",
    '',
    "diff: unrecognized option '--nope'\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; diff --exclude-from=missing --nope a b",
    '',
    'diff: missing: No such file or directory\n',
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; diff -I '[' -X missing --nope a b",
    '',
    'diff: [: Invalid regular expression\n',
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; diff -X missing -I '[' --nope a b",
    '',
    'diff: missing: No such file or directory\n',
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; diff -X missing --color=bogus a b",
    '',
    'diff: missing: No such file or directory\n',
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; diff -X missing -u -c a b",
    '',
    'diff: missing: No such file or directory\n',
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; diff -u -c -X missing a b",
    '',
    "diff: conflicting output style options\ndiff: Try 'diff --help' for more information.\n",
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; mkdir dx; diff -X dx --color=bogus a b",
    '',
    'diff: dx: Is a directory\n',
    2,
  ],
  [
    "mkdir d1 d2; echo x > d1/x; echo y > d2/x; echo z > d1/k; echo w > d2/k; printf 'x\\n' > xp; diff -r -X xp d1 d2",
    'diff -r -X xp d1/k d2/k\n1c1\n< z\n---\n> w\n',
    '',
    1,
  ],
  [
    "mkdir d1 d2; echo x > d1/x; echo y > d2/x; echo z > d1/k; echo w > d2/k; printf 'X\\n' > up; diff -r --ignore-file-name-case -X up d1 d2",
    'diff -r --ignore-file-name-case -X up d1/k d2/k\n1c1\n< z\n---\n> w\n',
    '',
    1,
  ],
  [
    "mkdir d1 d2; echo x > d1/x; echo y > d2/x; echo z > d1/k; echo w > d2/k; printf 'x\\n' | diff -r -X - d1 d2",
    'diff -r -X - d1/k d2/k\n1c1\n< z\n---\n> w\n',
    '',
    1,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; mkdir dd; diff -X - -X missing a b < dd",
    '',
    'diff: -: Is a directory\n',
    2,
  ],
  [
    "printf 'a\\n' > a; printf 'b\\n' > b; mkdir dd; diff -X missing -X - a b < dd",
    '',
    'diff: missing: No such file or directory\n',
    2,
  ],
  ["printf 'b\\n' > b; printf 'x\\n' | diff -X - - b", '0a1\n> b\n', '', 1],
  [
    "printf 'x\\ny' > a; printf 'x\\nz\\n' > b; diff -q -e a b; echo $?; diff -q -e -i a b; echo $?; diff -q -e -b a a; echo $?",
    'Files a and b differ\n1\nFiles a and b differ\n2\n0\n',
    'diff: a: No newline at end of file\n\n',
    0,
  ],
  [
    "printf 'one\\n\\ntwo\\nthree\\n' > a; printf 'one\\ntwo\\nx\\nthree\\n\\n' > b; diff -y -W 20 -B a b; diff -y -W 20 -B --left-column a b; diff -y -W 20 -B --suppress-common-lines a b",
    'one\tone\n\ttwo\ntwo   (\n      >\tx\nthree\tthree\n      )\none   (\n      (\ntwo   (\n      >\tx\nthree (\n      >\tx\n',
    '',
    1,
  ],
  [
    'seq 9 > a; seq 9 | sed s/5/five/ > b; diff -U 1 -u --label a --label b a b; diff -C 1 -c --label a --label b a b',
    '--- a\n+++ b\n@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8\n*** a\n--- b\n***************\n*** 2,8 ****\n  2\n  3\n  4\n! 5\n  6\n  7\n  8\n--- 2,8 ----\n  2\n  3\n  4\n! five\n  6\n  7\n  8\n',
    '',
    1,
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
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -y --suppress-common-lines f f; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -q -y --suppress-common-lines f f; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -s -y --suppress-common-lines f f; echo rc=$?",
    'Files f and f are identical\nrc=0\n',
    '',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff --line-format= f f; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff --unchanged-group-format= f f; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff --unchanged-line-format= f f; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -q --unchanged-group-format= f f; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -q --unchanged-line-format= f f; echo rc=$?",
    'rc=0\n',
    '',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -s --unchanged-line-format= f f; echo rc=$?",
    'Files f and f are identical\nrc=0\n',
    '',
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    "mkdir d; printf 'a\\n' > d/f; diff -y --suppress-common-lines d d; echo rc=$?",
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
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -y f f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -q -y f f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -y --left-column f f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -D FOO f f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -q -D FOO f f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff -s -D FOO f f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff --unchanged-group-format=X f f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff --old-line-format= --new-line-format= f f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff --unchanged-group-format='%<' --unchanged-line-format= f f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/f', 'EACCES']],
    "printf 'a\\n' > f; diff --unchanged-line-format= --unchanged-group-format='X%=' f f; echo rc=$?",
    'rc=2\n',
    'diff: f: Permission denied\n',
    0,
  ],
  [
    [['read', '/d/f', 'EACCES']],
    "mkdir d; printf 'a\\n' > d/f; diff -q -y d d; echo rc=$?",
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

// diff's option loop compiles a -I pattern where it was typed, in the session's
// locale, so a line refused for a word after it reports what the line's own run
// says of the pattern: `[ê-é]` is a range of bytes in C and a reversed range of
// two characters under UTF-8, which GNU refuses too (diffutils 3.10, exit 2).
// Mirrors test_diff.py.
it.each([
  ['C', 1],
  ['C.UTF-8', 2],
])('reads a pattern before a refused word in the %s locale', async (locale, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell("cd /data; printf 'a\\n' > a; printf 'b\\n' > b")
    const run = await ws.shell(`LC_ALL=${locale} diff -I '[ê-é]' a b`)
    const refused = await ws.shell(`LC_ALL=${locale} diff -I '[ê-é]' --nope a b`)
    const dec = new TextDecoder()
    expect(run.exitCode).toBe(status)
    const expected =
      status === 2
        ? dec.decode(run.stderr)
        : "diff: unrecognized option '--nope'\ndiff: Try 'diff --help' for more information.\n"
    expect([dec.decode(refused.stderr), refused.exitCode]).toEqual([expected, 2])
  } finally {
    await ws.close()
  }
})

// Compares two folders of `one` and `two`, the second `two` failing its stat
// as it is asked ahead and the first `one` its header's time.
function askedAhead(failure: Error): ReturnType<typeof diffGeneric> {
  const flags = parseLineFlags(['-ru', 'sub', 'sub2'], specOf('diff'), 'diff', '/').flagKwargs
  const dispatch: DispatchFn = (op) =>
    op === 'stat'
      ? Promise.reject(new Error('no time of one'))
      : Promise.resolve([null, new IOResult()])
  const ctx = {
    flags,
    stdin: null,
    vfs: new Files(dispatch, null, null, { logOps: false }),
  } as unknown as Context
  return diffRun(
    [operand('sub', '/d/sub'), operand('sub2', '/d/sub2')],
    ctx,
    (p) => {
      throw new Error(`read ${p.virtual}`)
    },
    () => Promise.resolve(['one', 'two']),
    (p) => (p.virtual === '/d/sub2/two' ? Promise.reject(failure) : stat(p)),
    null,
    () => undefined,
  )
}

// Mirrors test_diff.py.
it('fails a stat asked ahead when its entry is compared', async () => {
  const [, io] = await askedAhead(new Error('no stat of two'))
  expect([await io.stderrStr(), io.exitCode]).toEqual(['diff: no time of one\n', 2])
})

// Mirrors test_diff.py.
it.each([
  new CommandTimeoutError('diff', 1),
  new MemoryExhausted(),
  new PipeClosed(),
  new DOMException('execute aborted', 'AbortError'),
])('ends the command at once for a stat asked ahead, %s', async (failure) => {
  await expect(askedAhead(failure)).rejects.toBe(failure)
})

// A switched-off -X in a keyword flag bag is no file at all. Mirrors
// test_diff.py.
it('takes a switched-off exclude file as absent', async () => {
  const parsed = await readFlags({ exclude_from: false }, false, (path) => {
    throw new Error(`read ${path.rawPath}`)
  })
  if (parsed instanceof IOResult) throw new Error('diff refused its flags')
  expect(parsed.excludeFrom).toEqual([])
})

// GNU diff keeps exit 1 for files that differ: a -X file a backend cannot read
// is trouble, exit 2, as an operand it cannot read is. Mirrors test_diff.py.
it('takes a backend failing an exclude file as trouble', async () => {
  const flags = parseLineFlags(['-X', 'p', 'a', 'b'], specOf('diff'), 'diff', '/').flagKwargs
  const refused = await readFlags(flags, false, () => {
    throw new ApiError('service unavailable', 503)
  })
  if (!(refused instanceof IOResult)) throw new Error('diff read past a failing backend')
  expect([new TextDecoder().decode(refused.stderr as Uint8Array), refused.exitCode]).toEqual([
    'diff: service unavailable\n',
    2,
  ])
})

describe('a name that is not UTF-8', () => {
  it.each([
    ["diff -q f $'g\\xff'", 1, 'Files f and g\xff differ\n', ''],
    ["diff --label $'l\\xff' --label m -u f $'g\\xff' | head -n 2", 0, '--- l\xff\n+++ m\n', ''],
    ["diff f $'no\\xff'", 2, '', 'diff: no\xff: No such file or directory\n'],
  ])('heads a diff: %s', async (line, code, out, err) => {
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
