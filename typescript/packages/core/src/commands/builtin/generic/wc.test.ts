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

import { type ByteSource, materialize } from '../../../io/types.ts'
import * as rs from '../../../rs/stream.ts'
import { enoent } from '../../../errors/fs.ts'
import { type FileRead, FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { VFS } from '../../../vfs/base.ts'
import type { Handed } from '../../../vfs/types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../config.ts'
import { formatWcLines, numberWidth, parseFlags, wcGeneric } from './wc.ts'

// GNU's word-choice refusal names the refused word quoted, so a byte
// outside 0x20-0x7e comes back escaped rather than interpolated
// raw. Every row measured against GNU coreutils 9.4 under `LC_ALL=C` with a
// raw `bytes` argv (`wc --total=<w>`). Mirrors test_wc.py.
describe('wc quotes the word --total refuses', () => {
  it.each([
    ['xé', 'x\\303\\251'],
    ['x\r', 'x\\r'],
  ])('escapes %j in the --total clause', (value, escaped) => {
    const message = parseFlags({ total: value })
    expect(typeof message === 'string' ? message.split('\n')[0] : message).toBe(
      `wc: invalid argument '${escaped}' for '--total'`,
    )
  })
})

// Measured, coreutils 9.4: `--total=` is NOT the default -- GNU reads the
// empty word as a prefix of every candidate and answers `ambiguous argument
// ''`, which python used to take as `auto` and exit 0. Mirrors test_wc.py.
describe('wc --total refusal carries GNU candidate block', () => {
  it('words an empty value as ambiguous', () => {
    const message = parseFlags({ total: '' })
    expect(typeof message === 'string' ? message.split('\n')[0] : message).toBe(
      "wc: ambiguous argument '' for '--total'",
    )
  })

  // `wc --total=al` is `always` and `=au` is `auto` (measured, coreutils
  // 9.4), while the bare `a` they share spans two values. Mirrors
  // test_wc.py.
  it.each([
    ['al', 'always'],
    ['au', 'auto'],
  ])('resolves the unambiguous prefix %s', (value, total) => {
    const parsed = parseFlags({ total: value })
    expect(typeof parsed === 'string' ? parsed : parsed.total).toBe(total)
  })
})

describe('formatWcLines', () => {
  it('quotes only a name holding a newline', () => {
    // coreutils 9.7 wc.c: `strchr (file, '\n') ? quotef (file) : file`.
    expect(formatWcLines([{ values: [2], label: '/a/n\nq' }])).toEqual(["2 '/a/n'$'\\n''q'"])
    expect(formatWcLines([{ values: [2], label: '/a/b c' }])).toEqual(['2 /a/b c'])
  })
})

it('requests only lines, words and bytes by default', async () => {
  const run = vi.spyOn(rs, 'reduceStream')
  try {
    const stdin = new TextEncoder().encode('one two\n')
    const ctx: Context = { stdin, flags: { total: 'only' }, cwd: PathSpec.fromStrPath('/') }
    const [stdout] = await wcGeneric([], ctx, vi.fn())
    expect(new TextDecoder().decode(await materialize(stdout))).toBe('1 2 8\n')
    expect(run).toHaveBeenCalledWith(
      'wc',
      {
        lines: true,
        words: true,
        bytes: true,
        chars: false,
        max_line_length: false,
        utf8: true,
        posix: false,
      },
      expect.anything(),
      ctx.signal,
    )
  } finally {
    run.mockRestore()
  }
})

describe('numberWidth', () => {
  // coreutils 9.7: one operand with one count is unpadded; otherwise the
  // regular files' total size, at least 7 beside a stream or directory.
  it.each([
    [[null, 24], 2, 1, 7],
    [[123456789], 2, 1, 9],
  ] as const)('sizes %j over %i operands and %i counts as %i', (sizes, operands, counts, width) => {
    expect(numberWidth(sizes, operands, counts)).toBe(width)
  })
})

// Mirrors test_format_multi_asks_line_count_for_lines_alone in test_wc.py.
describe('wc asks the mount for a line count', () => {
  it('asks for lines alone and sizes the columns by the numbers', async () => {
    const reads: string[] = []
    const stream = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
      reads.push(p.virtual)
      await Promise.resolve()
      yield new TextEncoder().encode('x y\n'.repeat(12345))
    }
    const lineCount = (p: PathSpec): Promise<number | null> =>
      Promise.resolve(p.virtual === '/a' ? 5 : null)
    const paths = [PathSpec.fromStrPath('/a'), PathSpec.fromStrPath('/bb')]
    const run = async (flags: Record<string, boolean>): Promise<string> => {
      const ctx = { stdin: null, flags, cwd: PathSpec.fromStrPath('/') }
      const [stdout] = await wcGeneric(paths, ctx, stream, lineCount)
      return new TextDecoder().decode(await materialize(stdout))
    }
    expect(await run({ lines: true })).toBe('    5 /a\n12345 /bb\n12350 total\n')
    expect(reads).toEqual(['/bb'])
    await run({ lines: true, words: true })
    expect(reads).toEqual(['/bb', '/a', '/bb'])
  })

  // Mirrors test_lines_the_mount_counted_pad_by_the_files_sizes.
  it("pads lines the mount counted by the files' sizes", async () => {
    const asked: string[] = []
    // eslint-disable-next-line require-yield
    const stream = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      throw new Error(`read ${p.virtual}`)
    }
    const lineCount = (p: PathSpec): Promise<number | null> =>
      Promise.resolve(p.virtual === '/a' ? 2 : 1)
    const statSize = (p: PathSpec): Promise<number | null> => {
      asked.push(p.virtual)
      return Promise.resolve(p.virtual === '/a' ? 23 : 14)
    }
    const noSize = (): Promise<number | null> => Promise.resolve(null)
    const paths = [PathSpec.fromStrPath('/a'), PathSpec.fromStrPath('/bb')]
    const ctx = {
      stdin: null,
      flags: { lines: true },
      cwd: PathSpec.fromStrPath('/'),
    }
    const text = async (
      operands: PathSpec[],
      size: (p: PathSpec) => Promise<number | null>,
    ): Promise<string> => {
      const [stdout] = await wcGeneric(operands, ctx, stream, lineCount, undefined, size)
      return new TextDecoder().decode(await materialize(stdout))
    }
    // coreutils 9.7: the width is the digits of the files' total size.
    expect(await text(paths, statSize)).toBe(' 2 /a\n 1 /bb\n 3 total\n')
    expect(asked).toEqual(['/a', '/bb'])
    expect(await text(paths, noSize)).toBe('2 /a\n1 /bb\n3 total\n')
    asked.length = 0
    expect(await text(paths.slice(0, 1), statSize)).toBe('2 /a\n')
    expect(asked).toEqual([])
  })

  // Mirrors test_a_listed_file_is_read_whatever_the_mount_counts.
  it('reads a listed file whatever the mount counts', async () => {
    const files: Record<string, string> = { '/l': '/a\0', '/a': 'x\ny\n' }
    const stream = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield new TextEncoder().encode(files[p.virtual] ?? '')
    }
    const lineCount = (p: PathSpec): Promise<number | null> =>
      Promise.reject(new Error(`lineCount asked for ${p.virtual}`))
    const flags = { lines: true, files0_from: PathSpec.fromStrPath('/l') }
    const ctx = { stdin: null, flags, cwd: PathSpec.fromStrPath('/') }
    const [stdout] = await wcGeneric([], ctx, stream, lineCount)
    expect(new TextDecoder().decode(await materialize(stdout))).toBe('2 /a\n')
  })
})

describe('wc takes bytes alone from the size', () => {
  // Mirrors python's test_bytes_alone_come_from_the_size.
  it.each([
    [{ bytes: true }, true, false],
    [{ bytes: true, lines: true }, false, true],
    [{ chars: true }, false, true],
  ])('flags %j', async (flags, sized, read) => {
    const reads: string[] = []
    const asked: string[] = []
    const stream = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
      reads.push(p.virtual)
      await Promise.resolve()
      yield new TextEncoder().encode('abc\n')
    }
    const sizeOf = (p: PathSpec): Promise<number | null> => {
      asked.push(p.virtual)
      return Promise.resolve(4)
    }
    const ctx = { stdin: null, flags, cwd: PathSpec.fromStrPath('/') }
    await wcGeneric([PathSpec.fromStrPath('/f')], ctx, stream, undefined, sizeOf)
    expect([asked.length > 0, reads.length > 0]).toEqual([sized, read])
  })

  it('reads a file whose size is unknown', async () => {
    const stream = async function* (): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield new TextEncoder().encode('abcde')
    }
    const ctx = {
      stdin: null,
      flags: { bytes: true },
      cwd: PathSpec.fromStrPath('/'),
    }
    const [stdout] = await wcGeneric([PathSpec.fromStrPath('/f')], ctx, stream, undefined, () =>
      Promise.resolve(null),
    )
    expect(new TextDecoder().decode(await materialize(stdout))).toBe('5 /f\n')
  })
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_wc.py.
it.each([
  ["printf 'a b\\nc\\n' > f; wc f", '2 3 6 f\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc -l f", '2 f\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc -w f", '3 f\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc -c f", '6 f\n', '', 0],
  ["printf 'h\u00e9llo\\n' > f; LC_ALL=C.UTF-8 wc -m f", '6 f\n', '', 0],
  ["printf 'ab\\nabcd\\n' > f; wc -L f", '4 f\n', '', 0],
  ["printf 'a\\n' > f; printf 'b c\\n' > g; wc f g", '1 1 2 f\n1 2 4 g\n2 3 6 total\n', '', 0],
  ["printf 'a\\n' > f; wc -lwc f < /dev/null", '1 1 2 f\n', '', 0],
  ['wc nope; echo rc=$?', 'rc=1\n', 'wc: nope: No such file or directory\n', 0],
  [
    "printf 'a\\n' > f; wc f nope; echo rc=$?",
    '1 1 2 f\n1 1 2 total\nrc=1\n',
    'wc: nope: No such file or directory\n',
    0,
  ],
  ["printf 'a\\n' > f; printf 'f\\0' > list; wc --files0-from=list", '1 1 2 f\n', '', 0],
  ["printf 'a\\nb\\n' | wc -l", '2\n', '', 0],
  ['mkdir d; wc d; echo rc=$?', '      0       0       0 d\nrc=1\n', 'wc: d: Is a directory\n', 0],
  ["printf 'a\\n' > f; wc --total=always f", '1 1 2 f\n1 1 2 total\n', '', 0],
  ["printf 'a\\n' > f; wc --total=never f f", '1 1 2 f\n1 1 2 f\n', '', 0],
  ["printf 'a\\n' > f; wc --total=only f f", '2 2 4\n', '', 0],
  [
    "printf 'a\\n' > f; wc --total=bogus f; echo rc=$?",
    'rc=1\n',
    "wc: invalid argument 'bogus' for '--total'\nValid arguments are:\n  - 'auto'\n  - 'always'\n  - 'only'\n  - 'never'\nTry 'wc --help' for more information.\n",
    0,
  ],
  ["printf '\\xff\\xfe\\n' > f; LC_ALL=C.UTF-8 wc -m f", '1 f\n', '', 0],
  ["printf 'a\\tb\\n' > f; wc -L f", '9 f\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc -L f", '3 f\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc -lwc f", '2 3 6 f\n', '', 0],
  ["printf 'a b\\nc\\n' > f; printf 'x\\n' > g; wc f g", '2 3 6 f\n1 1 2 g\n3 4 8 total\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc --total=never f f", ' 2  3  6 f\n 2  3  6 f\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc --total=only f f", '4 6 12\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc --total=always f", '2 3 6 f\n2 3 6 total\n', '', 0],
  [
    "printf 'a b\\nc\\n' > f; wc --total=bogus f; echo rc=$?",
    'rc=1\n',
    "wc: invalid argument 'bogus' for '--total'\nValid arguments are:\n  - 'auto'\n  - 'always'\n  - 'only'\n  - 'never'\nTry 'wc --help' for more information.\n",
    0,
  ],
  [
    "printf 'a b\\nc\\n' > f; printf 'f\\0f\\0' > list; wc --files0-from=list",
    ' 2  3  6 f\n 2  3  6 f\n 4  6 12 total\n',
    '',
    0,
  ],
  [
    "printf 'a b\\nc\\n' > f; wc nope f; echo rc=$?",
    '2 3 6 f\n2 3 6 total\nrc=1\n',
    'wc: nope: No such file or directory\n',
    0,
  ],
  ["printf 'a b\\nc\\n' > f; wc -m f", '6 f\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc --bytes --lines f", '2 6 f\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc < f", '2 3 6\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc -c < f", '6\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc -l < f", '2\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc -lw < f", '2 3\n', '', 0],
  ["printf 'a b\\nc\\n' > f; cat f | wc", '      2       3       6\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc - < f", '2 3 6 -\n', '', 0],
  ["printf 'a b\\nc\\n' > f; wc f - < f", ' 2  3  6 f\n 2  3  6 -\n 4  6 12 total\n', '', 0],
  ['seq 100000 > f; wc < f', '100000 100000 588895\n', '', 0],
  // GNU's option loop checks each value as it takes it and stops at the
  // first word getopt refuses, so a bad value typed before that word is
  // the one refused; typed after it, or valid, the word is.
  [
    'wc --nope --total=bogus',
    '',
    "wc: unrecognized option '--nope'\nTry 'wc --help' for more information.\n",
    1,
  ],
  [
    'wc --total= --nope',
    '',
    "wc: ambiguous argument '' for '--total'\nValid arguments are:\n  - 'auto'\n  - 'always'\n  - 'only'\n  - 'never'\nTry 'wc --help' for more information.\n",
    1,
  ],
  [
    'wc --total=a --nope',
    '',
    "wc: ambiguous argument 'a' for '--total'\nValid arguments are:\n  - 'auto'\n  - 'always'\n  - 'only'\n  - 'never'\nTry 'wc --help' for more information.\n",
    1,
  ],
  [
    'wc --total=bogus --files0-from',
    '',
    "wc: invalid argument 'bogus' for '--total'\nValid arguments are:\n  - 'auto'\n  - 'always'\n  - 'only'\n  - 'never'\nTry 'wc --help' for more information.\n",
    1,
  ],
  [
    'wc --total=bogus --nope',
    '',
    "wc: invalid argument 'bogus' for '--total'\nValid arguments are:\n  - 'auto'\n  - 'always'\n  - 'only'\n  - 'never'\nTry 'wc --help' for more information.\n",
    1,
  ],
  [
    'wc --total=bogus --total=auto',
    '',
    "wc: invalid argument 'bogus' for '--total'\nValid arguments are:\n  - 'auto'\n  - 'always'\n  - 'only'\n  - 'never'\nTry 'wc --help' for more information.\n",
    1,
  ],
  [
    'wc --total=bogus --total=auto --nope',
    '',
    "wc: invalid argument 'bogus' for '--total'\nValid arguments are:\n  - 'auto'\n  - 'always'\n  - 'only'\n  - 'never'\nTry 'wc --help' for more information.\n",
    1,
  ],
  [
    'wc --total=bogus -y',
    '',
    "wc: invalid argument 'bogus' for '--total'\nValid arguments are:\n  - 'auto'\n  - 'always'\n  - 'only'\n  - 'never'\nTry 'wc --help' for more information.\n",
    1,
  ],
  [
    'wc --total=never --nope',
    '',
    "wc: unrecognized option '--nope'\nTry 'wc --help' for more information.\n",
    1,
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

// Twin of test_wc_c_on_a_redirected_file_counts_from_its_offset.
it('counts a redirected file from its offset', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('seq 30000 > /data/f; seq 10 > /data/t')
    const result = await ws.shell(
      'wc -c < /data/f; { wc -c; echo cat:; cat; } < /data/t; { head -c 5 > /dev/null; wc -c; } < /data/t; wc -c /data/t - < /data/f',
    )
    expect(new TextDecoder().decode(result.stdout)).toBe(
      '168894\n21\ncat:\n16\n    21 /data/t\n168894 -\n168915 total\n',
    )
  } finally {
    await ws.close()
  }
})

// A mount whose stat yields a turn first, counting how many run at once.
class TurnStatRAM extends RAMVFS {
  running = 0
  most = 0

  override async stat(path: PathSpec): Promise<FileStat> {
    this.running += 1
    this.most = Math.max(this.most, this.running)
    try {
      await new Promise((resolve) => setTimeout(resolve, 0))
      return await super.stat(path)
    } finally {
      this.running -= 1
    }
  }
}

it('asks the sizes of operands no batch read answered together', async () => {
  const vfs = new TurnStatRAM()
  const ws = new Workspace({ '/m': vfs })
  try {
    const result = await ws.shell('wc -c /m/x /m/y /m/z')
    expect(result.exitCode).toBe(1)
    expect(new TextDecoder().decode(result.stderr)).toBe(
      'wc: /m/x: No such file or directory\n' +
        'wc: /m/y: No such file or directory\n' +
        'wc: /m/z: No such file or directory\n',
    )
    expect(vfs.most).toBe(3)
  } finally {
    await ws.close()
  }
})

const UNSIZED = new Map([
  ['a', 'x'],
  ['b', 'xx'],
  ['c', 'xxx'],
])

// A mount whose stat knows no size and whose batch read answers stats alone,
// so `wc -c` reads each file; a read waits for the others to arrive, a bounded
// number of loop turns so reads made one at a time still finish, counting how
// many run at once.
class UnsizedVFS extends VFS {
  running = 0
  most = 0

  constructor() {
    super({ name: 'unsized' })
  }

  override stat(path: PathSpec): Promise<FileStat> {
    if (path.vfsPath === '') {
      return Promise.resolve(new FileStat({ name: '/', type: FileType.DIRECTORY }))
    }
    if (!UNSIZED.has(path.vfsPath)) return Promise.reject(enoent(path))
    return Promise.resolve(new FileStat({ name: path.vfsPath, type: FileType.FILE }))
  }

  override async read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    this.running += 1
    this.most = Math.max(this.most, this.running)
    try {
      for (let turn = 0; turn < 200 && this.running < UNSIZED.size; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      const data = new TextEncoder().encode(UNSIZED.get(path.vfsPath) ?? '')
      return data.slice(offset, size === null ? undefined : offset + size)
    } finally {
      this.running -= 1
    }
  }

  override readMany(
    paths: readonly PathSpec[],
    { firstLines }: { firstLines?: number; lastLines?: number },
  ): Promise<AsyncIterable<FileRead> | null> {
    if (firstLines !== 0) return Promise.resolve(null)
    return Promise.resolve(this.stats(paths))
  }

  private async *stats(paths: readonly PathSpec[]): AsyncIterable<FileRead> {
    for (const path of paths) {
      if (UNSIZED.has(path.vfsPath)) {
        yield { path, data: new Uint8Array(), stat: await this.stat(path) }
      }
    }
  }
}

it('reads the files a stat gives no size together', async () => {
  const vfs = new UnsizedVFS()
  const ws = new Workspace({ '/m': vfs })
  try {
    const result = await ws.shell('wc -c /m/a /m/b /m/c')
    expect(result.exitCode).toBe(0)
    expect(new TextDecoder().decode(result.stdout)).toBe('1 /m/a\n2 /m/b\n3 /m/c\n6 total\n')
    expect(vfs.most).toBe(3)
  } finally {
    await ws.close()
  }
})

class FailedBatch extends RAMVFS {
  override readonly boundedReadAhead = true
  readonly batches: string[][] = []

  override readMany(paths: readonly PathSpec[]): Promise<AsyncIterable<FileRead> | null> {
    this.batches.push(paths.map((path) => path.virtual))
    return Promise.reject(enoent(paths[0] ?? '/data'))
  }
}

it('retries files individually for listed line counts after a batch failure', async () => {
  const vfs = new FailedBatch()
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(
      "cd /data; echo a > f; printf 'b\\nc\\n' > g; printf 'f\\0g\\0' > list;" +
        ' wc -l --files0-from=list',
    )
    expect(vfs.batches).toContainEqual(['/data/f', '/data/g'])
    expect(io.exitCode).toBe(0)
    expect(io.stdoutText).toBe('1 f\n2 g\n3 total\n')
    expect(io.stderrText).toBe('')
  } finally {
    await ws.close()
  }
})

/** A mount that gives no sizes, and notes how many reads of one file it served
 * at once. */
class Unsized extends RAMVFS {
  override readonly concurrentReads: number = 8
  most = 0
  private readonly reading: string[] = []

  override async stat(path: PathSpec): Promise<FileStat> {
    const { name, type } = await super.stat(path)
    return new FileStat({ name, type })
  }

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    this.reading.push(path.virtual)
    this.most = Math.max(this.most, this.reading.filter((name) => name === path.virtual).length)
    await new Promise((resolve) => setImmediate(resolve))
    this.reading.splice(this.reading.indexOf(path.virtual), 1)
    return super.read(path, handed, offset, size)
  }
}

it('does not read a name listed twice twice at once', async () => {
  const vfs = new Unsized()
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  try {
    const io = await ws.shell(
      "cd /data; printf abc > f; printf de > g; printf 'f\\0g\\0f\\0' > list;" +
        ' wc -c --files0-from=list',
    )
    expect(io.stdoutText).toBe('3 f\n2 g\n3 f\n8 total\n')
    expect(vfs.most).toBe(1)
  } finally {
    await ws.close()
  }
})
