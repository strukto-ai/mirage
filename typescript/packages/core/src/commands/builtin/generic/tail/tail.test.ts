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
import { CHUNK_SIZE } from '../../../../io/cooperative.ts'
import { MemoryExhausted } from '../../../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../../../io/memory.ts'
import { type ByteSource, IOResult, materialize } from '../../../../io/types.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../../types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { eacces, efbig, enoent, fsError, StaleReadError } from '../../../../errors/fs.ts'
import { mountKey } from '../../../../utils/key_prefix.ts'
import { parseFlags, tailGeneric as generic } from './tail.ts'
import type { FollowFlags } from './types.ts'
import type { FlagValue } from '../../../spec/types.ts'
import type { Handed } from '../../../../vfs/types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { stderrStr, stdoutStr } from '../../../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Growing } from '../../../../../tests/fixtures/growing.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

type Operands<T> = T extends [unknown, ...infer R] ? R : never

// tail as its builder runs it: the options read first, a refusal returned.
async function tailGeneric(
  ...args: Operands<Parameters<typeof generic>>
): Promise<CommandFnResult> {
  const parsed = parseFlags(args[2].flags)
  if (parsed instanceof IOResult) return [null, parsed]
  return generic(parsed, ...args)
}

function spec(path: string): PathSpec {
  return new PathSpec({
    virtual: path,
    directory: '/d',
    resolved: true,
    vfsPath: mountKey(path, ''),
  })
}

function ctx(flags: Record<string, string | boolean>, signal?: AbortSignal): Context {
  return {
    stdin: null,
    flags,
    cwd: PathSpec.fromStrPath('/'),
    signal,
  } as unknown as Context
}

describe('tail -n', () => {
  async function lastLines(parts: string[], lines: string, flag = 'lines'): Promise<string[]> {
    const encoder = new TextEncoder()
    async function* source(): AsyncIterable<Uint8Array> {
      for (const part of parts) {
        await Promise.resolve()
        yield encoder.encode(part)
      }
    }
    const ctx = { stdin: source(), flags: { [flag]: lines }, cwd: PathSpec.fromStrPath('/') }
    const result = await tailGeneric(
      [],
      [],
      ctx as Context,
      () => {
        throw new Error('stdin only')
      },
      () => Promise.reject(new Error('stdin only')),
    )
    const [stdout] = result as [AsyncIterable<Uint8Array>, IOResult]
    const pieces: string[] = []
    for await (const piece of stdout) pieces.push(new TextDecoder().decode(piece))
    return pieces
  }

  // A piece per line costs a pipe a turn of the loop per line.
  it('writes the last lines in one piece', async () => {
    expect(await lastLines(['1\n', '2\n', '3\n', '4\n', '5'], '2')).toEqual(['4\n5'])
  })

  // tail holds every byte it may still print, and nothing downstream sees
  // those bytes until the input ends, so only tail can count them. lastLines
  // collects the pieces and checks nothing: materialize checks the budget
  // itself, refuses the nine bytes below, and passes this test for a tail
  // that stopped counting.
  it('counts what it keeps against the memory budget', async () => {
    const memory = new MemoryBudget(8, () => 0)
    const parts = ['ab\n', 'cd\n', 'ef\n', 'gh']
    expect(await runWithMemory(memory, () => lastLines(parts, '1'))).toEqual(['gh'])
    await expect(
      runWithMemory(memory, () => lastLines(['abcd', 'efgh', 'i'], '1')),
    ).rejects.toThrow(MemoryExhausted)
  })

  // The same for the -c window, collected by lastLines for the same reason.
  it('counts a -c window against the memory budget', async () => {
    const memory = new MemoryBudget(8, () => 0)
    await expect(
      runWithMemory(memory, () => lastLines(['abcd', 'efgh', 'i'], '100', 'bytes')),
    ).rejects.toThrow(MemoryExhausted)
  })
})

// The flags tail follows by, or the stderr its refusal prints, which exits 1.
function said(flags: Record<string, FlagValue>): FollowFlags | string {
  const answer = parseFlags(flags)
  if (!(answer instanceof IOResult)) return answer.following
  expect(answer.exitCode).toBe(1)
  return DEC.decode(answer.stderr as Uint8Array)
}

// Both of tail's own flag refusals name the refused word through gnulib's
// quote(), so a byte outside 0x20-0x7e comes back escaped rather than
// interpolated raw. Every row measured against GNU coreutils 9.4 under
// `LC_ALL=C` with a raw `bytes` argv (`tail --follow=<w>`, `tail -s <w>`).
// Mirrors test_tail.py.
const QUOTED_WORDS: [string, string][] = [
  ['xé', 'x\\303\\251'],
  ['x\r', 'x\\r'],
]

describe('tail quotes the word it names', () => {
  it.each(QUOTED_WORDS)('escapes %j in the --follow clause', (value, escaped) => {
    expect(said({ follow: value })).toBe(
      `tail: invalid argument '${escaped}' for '--follow'\n` +
        "Valid arguments are:\n  - 'descriptor'\n  - 'name'\n" +
        "Try 'tail --help' for more information.\n",
    )
  })

  it.each(QUOTED_WORDS)('escapes %j in the -s clause', (value, escaped) => {
    expect(said({ sleep_interval: `1${value}` })).toBe(
      `tail: invalid number of seconds: '1${escaped}'\n`,
    )
  })
})

// `tail --follow=d` and `--follow=n` both exit 0 (measured, coreutils 9.4):
// the two candidates share no prefix, so one letter is enough. Mirrors
// test_tail.py.
// --pid is a decimal with an optional plus, after blanks, that fits a pid_t;
// --max-unchanged-stats the same count, unbounded, and only checked (pinned on
// debian:stable-slim). Mirrors test_tail.py.
describe('tail --pid and --max-unchanged-stats', () => {
  it('reads plain decimals', () => {
    const answer = said({ pid: ' +5' })
    expect(typeof answer === 'string' ? answer : answer.pid).toBe(5)
    expect(said({ pid: '-1' })).toBe("tail: invalid PID: '-1'\n")
    expect(said({ pid: '2147483648' })).toBe(
      "tail: invalid PID: '2147483648': Value too large for defined data type\n",
    )
    expect(said({ max_unchanged_stats: '3k' })).toBe(
      "tail: invalid maximum number of unchanged stats between opens: '3k'\n",
    )
  })
})

describe('tail --follow accepts an unambiguous prefix', () => {
  it.each([
    ['d', false],
    ['n', true],
  ])('resolves --follow=%s', (value, byName) => {
    const answer = said({ follow: value })
    expect(typeof answer === 'string' ? answer : answer.follow).toBe(true)
    expect(typeof answer === 'string' ? answer : answer.byName).toBe(byName)
  })

  it('still refuses an unmatched word', () => {
    const answer = said({ follow: 'nn' })
    expect(typeof answer === 'string' ? answer.split('\n')[0] : answer).toBe(
      "tail: invalid argument 'nn' for '--follow'",
    )
  })
})

// `-s` is `xstrtod` plus `0 <= s`, and the two halves answer separately.
// Every row measured on GNU coreutils 9.4 with a raw `bytes` argv
// (`tail -s <v> f`). Mirrors test_tail.py.
describe('tail -s reads exactly what strtod reads', () => {
  it.each(['\r1', '0x.8p1', 'infinity'])('accepts %j', (value) => {
    const answer = said({ sleep_interval: value })
    expect(typeof answer).not.toBe('string')
  })

  // TRAILING whitespace is not strtod's, and `0 <= nan` is false. Both
  // hosts accepted `tail -s $'1\r'` before this, because `Number()` and
  // python's `float()` strip trailing whitespace where `xstrtod` demands
  // the whole string be consumed.
  it.each(['1\r', '0xp1', 'nan'])('refuses %j', (value) => {
    const answer = said({ sleep_interval: value })
    expect(typeof answer).toBe('string')
  })
})

// mirage-rs reads -n and -c as magnitudes counted from one end, the last of
// the two typed wins, and -s past every double waits forever. Mirrors
// test_tail.py.
describe('tail parseFlags', () => {
  it.each([
    [
      { lines: '+3' },
      { lines: null, fromLine: 3, byteCount: null, fromByte: null, terminator: 10 },
    ],
    [
      { lines: '-3' },
      { lines: 3, fromLine: null, byteCount: null, fromByte: null, terminator: 10 },
    ],
    [
      { lines: '2', bytes: '1k' },
      { lines: null, fromLine: null, byteCount: 1024, fromByte: null, terminator: 10 },
    ],
    [
      { bytes: '+2', lines: '4' },
      { lines: 4, fromLine: null, byteCount: null, fromByte: null, terminator: 10 },
    ],
  ])('counts %j', (flags, counts) => {
    const parsed = parseFlags(flags)
    if (parsed instanceof IOResult) throw new Error('tail refused a count')
    expect(parsed.counts).toEqual(counts)
  })

  it.each([
    [{}, 1],
    [{ sleep_interval: '0.5' }, 0.5],
    [{ sleep_interval: 'inf' }, Number.POSITIVE_INFINITY],
  ])('waits %j as %s seconds', (flags, interval) => {
    const parsed = parseFlags(flags)
    if (parsed instanceof IOResult) throw new Error('tail refused -s')
    expect(parsed.following.interval).toBe(interval)
  })

  it('refuses a count in its own words', () => {
    expect(said({ lines: '2K' })).toBe("tail: invalid number of lines: '2K'\n")
    expect(said({ bytes: 'x' })).toBe("tail: invalid number of bytes: 'x'\n")
  })
})

// Mirrors the last_lines cases in test_tail.py.
describe('tail asks the mount for the last lines', () => {
  it.each([
    [{}, 10],
    [{ lines: '2' }, 2],
    [{ lines: '-2' }, 2],
    [{ lines: '+2' }, null],
    [{ bytes: '2' }, null],
  ] as const)('with %j asks for %s', async (flags, asked) => {
    const fs = new Growing(new Map())
    fs.set('/d/log', 'a\nb\nc\n')
    const calls: number[] = []
    const result = await tailGeneric(
      [spec('/d/log')],
      [],
      ctx(flags),
      fs.stream,
      fs.stat,
      null,
      (_p, n) => {
        calls.push(n)
        return Promise.resolve(ENC.encode('c\n'))
      },
    )
    const [out] = result as [ByteSource, IOResult]
    const data = DEC.decode(await materialize(out))
    expect(calls).toEqual(asked === null ? [] : [asked])
    if (asked !== null) expect(data).toBe('c\n')
  })

  it.each([false, true])('line mode stops only on a lost version (stale: %s)', async (stale) => {
    const fs = new Growing(new Map())
    for (const name of ['/bad', '/good']) fs.set(name, '')
    const asked: string[] = []
    const result = await tailGeneric(
      [spec('/bad'), spec('/good')],
      [],
      ctx({ lines: '1' }),
      fs.stream,
      fs.stat,
      null,
      (p) => {
        asked.push(p.virtual)
        if (p.virtual === '/bad') {
          return Promise.reject(stale ? new StaleReadError(p) : fsError(p, 'EIO'))
        }
        return Promise.resolve(ENC.encode('ok\n'))
      },
    )
    const [out, io] = result as [ByteSource, IOResult]
    const expected = stale ? '' : '==> /bad <==\n\n==> /good <==\nok\n'
    expect(DEC.decode(await materialize(out))).toBe(expected)
    expect(asked).toEqual(stale ? ['/bad'] : ['/bad', '/good'])
    expect(io.exitCode).toBe(1)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      "tail: error reading '/bad': Input/output error\n",
    )
  })

  // Mirrors test_tail_reports_a_failed_operand_and_prints_the_next.
  it.each([false, true])(
    'reports a failed operand and prints the next (stop at header: %s)',
    async (stop) => {
      const fs = new Growing(new Map())
      for (const name of ['/big', '/gone', '/small']) fs.set(name, '')
      const result = await tailGeneric(
        [spec('/big'), spec('/gone'), spec('/small')],
        [],
        ctx({ lines: '1' }),
        fs.stream,
        fs.stat,
        null,
        (p) =>
          p.virtual === '/big'
            ? Promise.reject(efbig(p))
            : p.virtual === '/gone'
              ? Promise.reject(enoent(p))
              : Promise.resolve(ENC.encode('ok\n')),
      )
      const [out, io] = result as [ByteSource, IOResult]
      if (stop) {
        const it = (out as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
        expect(DEC.decode((await it.next()).value as Uint8Array)).toBe('==> /big <==\n')
        await it.return?.()
        expect([io.exitCode, DEC.decode(io.stderr as Uint8Array)]).toEqual([
          1,
          "tail: error reading '/big': File too large\n",
        ])
        return
      }
      expect(DEC.decode(await materialize(out))).toBe('==> /big <==\n\n==> /small <==\nok\n')
      expect(io.exitCode).toBe(1)
      expect(DEC.decode(io.stderr as Uint8Array)).toBe(
        "tail: error reading '/big': File too large\n" +
          "tail: cannot open '/gone' for reading: No such file or directory\n",
      )
    },
  )
})

it.each([
  [{ lines: '+2' }, 0],
  [{ bytes: '+3' }, 0],
  [{ bytes: '4' }, 1],
] as const)('checks size only to seek: %j', async (flags, checks) => {
  const fs = new Growing(new Map([['/d/log', ENC.encode('x\nlast')]]))
  const sizes: string[] = []
  const result = await tailGeneric(
    [spec('/d/log')],
    [],
    ctx({ ...flags }),
    fs.stream,
    fs.stat,
    fs.readRange,
    undefined,
    undefined,
    (p) => {
      sizes.push(p.virtual)
      return Promise.resolve(6)
    },
  )
  if (result === null) throw new Error('missing command result')
  const [source, io] = result
  expect(sizes).toEqual([])
  expect(DEC.decode(await materialize(source))).toBe('last')
  expect(io.exitCode).toBe(0)
  expect(sizes).toEqual(checks ? ['/d/log'] : [])
  expect(fs.windows).toEqual(checks ? [4] : [])
})

it.each([
  [true, 4, [4], 0],
  [false, 4, [], 1],
  [true, 0, [1], 0],
  [true, (1 << 20) + 1, [1 << 16, 1 << 16, 1 << 18, (1 << 19) + (1 << 17) + 1], 0],
] as const)(
  'seeks past a large prefix (sized %s, %i remaining)',
  async (sized, remaining, windows, wholeReads) => {
    const skip = 1 << 20
    const data = ENC.encode('x'.repeat(skip) + 'y'.repeat(remaining))
    const fs = new Growing(new Map([['/d/log', data]]), sized)
    const result = await tailGeneric(
      [spec('/d/log')],
      [],
      ctx({ bytes: `+${String(skip + 1)}` }),
      fs.stream,
      fs.stat,
      fs.readRange,
    )
    if (result === null) throw new Error('missing command result')
    const [source, io] = result
    expect(DEC.decode(await materialize(source))).toBe('y'.repeat(remaining))
    expect(io.exitCode).toBe(0)
    expect(fs.windows).toEqual(windows)
    expect(fs.wholeReads).toBe(wholeReads)
  },
)

it.each([
  [3 * CHUNK_SIZE + 3, 1 << 20, 0],
  [3 * CHUNK_SIZE + 3, 2 * CHUNK_SIZE, 3 * CHUNK_SIZE],
  [1 << 20, 2 << 20, 0],
  [(1 << 20) + 1, 2 << 20, (1 << 20) - CHUNK_SIZE],
])('reuses only the windows that fit: %i bytes, %i free', async (size, room, reread) => {
  const line = 'a' + 'b'.repeat(size - CHUNK_SIZE - 3) + 'c'.repeat(CHUNK_SIZE)
  const fs = new Growing(new Map([['/d/log', ENC.encode('x\n' + line)]]))
  const result = await tailGeneric(
    [spec('/d/log')],
    [],
    ctx({ lines: '1' }),
    fs.stream,
    fs.stat,
    fs.readRange,
  )
  if (result === null) throw new Error('missing command result')
  const [source, io] = result
  let printed = ''
  await runWithMemory(new MemoryBudget(room, () => 0), async () => {
    for await (const chunk of source as AsyncIterable<Uint8Array>) printed += DEC.decode(chunk)
  })
  expect(printed).toBe(line)
  expect(io.exitCode).toBe(0)
  expect(fs.ranged).toBe(size + reread)
  expect(fs.wholeReads).toBe(0)
})

it('separates the next header after a failed reread', async () => {
  const fs = new Growing(new Map())
  fs.set('/bad', 'x\nshown' + 'a'.repeat(CHUNK_SIZE))
  fs.set('/good', 'ok\n')
  async function* ranged(p: PathSpec, offset: number, size: number | null) {
    if (offset && fs.windows.length) throw fsError(p, 'EIO')
    yield* fs.readRange(p, offset, size)
  }
  const result = await tailGeneric(
    [spec('/bad'), spec('/good')],
    [],
    ctx({ lines: '1' }),
    fs.stream,
    fs.stat,
    ranged,
  )
  if (result === null) throw new Error('missing command result')
  const [source, io] = result
  const out = await runWithMemory(new MemoryBudget(CHUNK_SIZE, () => 0), () => materialize(source))
  expect(DEC.decode(out)).toBe('==> /bad <==\nshown\n==> /good <==\nok\n')
  expect(io.exitCode).toBe(1)
  expect(DEC.decode(io.stderr as Uint8Array)).toBe(
    "tail: error reading '/bad': Input/output error\n",
  )
})

it('drops the suffix when a short window forces a restart', async () => {
  const fs = new Growing(new Map([['/d/log', ENC.encode('x\n' + 'a'.repeat(CHUNK_SIZE + 1))]]))
  async function* short(p: PathSpec, offset: number, size: number | null) {
    await Promise.resolve()
    if (offset === 0) {
      fs.set(p.virtual, 'x\nnew')
      yield ENC.encode('x')
    } else {
      yield ENC.encode('a'.repeat(size ?? 0))
    }
  }
  const result = await tailGeneric(
    [spec('/d/log')],
    [],
    ctx({ lines: '1' }),
    fs.stream,
    fs.stat,
    short,
  )
  if (result === null) throw new Error('missing command result')
  const [source, io] = result
  expect(DEC.decode(await materialize(source))).toBe('new')
  expect(io.exitCode).toBe(0)
  expect(fs.wholeReads).toBe(1)
})

it.each([
  [{ lines: '2' }, 16, 16384],
  [{ bytes: '1000' }, 1000, 1000],
  [{ lines: String(2 << 20) }, 16 << 20, 17 << 20],
] as const)('reads seekable tails through bounded ranges: %j', async (flags, expected, maximum) => {
  const size = 40 << 20
  let requested = 0
  const block = ENC.encode('1234567\n'.repeat(2049))
  const stat = (): Promise<FileStat> =>
    Promise.resolve(new FileStat({ name: 'log', type: FileType.FILE, size }))
  const read = (): AsyncIterable<Uint8Array> => {
    throw new Error('must use range reads')
  }
  async function* range(
    _path: PathSpec,
    offset: number,
    count: number | null,
  ): AsyncGenerator<Uint8Array> {
    if (count === null) throw new Error('an open-ended range')
    expect(count).toBeLessThanOrEqual(1 << 20)
    requested += count
    await Promise.resolve()
    for (let at = offset; at < offset + count; at += 16384) {
      yield block.subarray(at % 8, (at % 8) + Math.min(16384, offset + count - at))
    }
  }
  await runWithMemory(new MemoryBudget(32 << 20, () => 0), async () => {
    const result = await tailGeneric([spec('/d/log')], [], ctx({ ...flags }), read, stat, range)
    if (result === null) throw new Error('missing command result')
    const [source, io] = result
    let seen = 0
    for await (const part of source as AsyncIterable<Uint8Array>) {
      expect(part.length).toBeLessThanOrEqual(16384)
      seen += part.length
    }
    expect(seen).toBe(expected)
    expect(io.exitCode).toBe(0)
  })
  expect(requested).toBeLessThanOrEqual(maximum + expected)
})

it.each([{ lines: '1' }, { bytes: '4' }])(
  'reads streamed bytes when stat reports zero: %j',
  async (flags) => {
    const read = async function* (): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      yield ENC.encode('first\nlast')
    }
    const result = await tailGeneric(
      [spec('/pipe')],
      [],
      ctx(flags),
      read,
      () =>
        Promise.resolve(new FileStat({ name: 'pipe', type: FileType.FILE, size: 0, mode: 0o600 })),
      () => {
        throw new Error('a zero-size stat does not establish a seekable file')
      },
    )
    if (result === null) throw new Error('missing command result')
    expect(await materialize(result[0])).toEqual(ENC.encode('last'))
    expect(result[1].exitCode).toBe(0)
  },
)

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_tail.py.
it.each([
  ['seq 20 > f; tail f', '11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n', '', 0],
  ['seq 20 > f; tail -n 3 f', '18\n19\n20\n', '', 0],
  ['seq 20 > f; tail -n +18 f', '18\n19\n20\n', '', 0],
  ['seq 20 > f; tail -c 6 f', '19\n20\n', '', 0],
  ['seq 20 > f; tail -c +48 f', '\n20\n', '', 0],
  ['seq 20 > f; seq 3 > g; tail -n 2 f g', '==> f <==\n19\n20\n\n==> g <==\n2\n3\n', '', 0],
  ['seq 20 > f; seq 3 > g; tail -q -n 1 f g', '20\n3\n', '', 0],
  ['seq 20 > f; tail -v -n 1 f', '==> f <==\n20\n', '', 0],
  ['seq 5 > f; tail -n 0 f; echo rc=$?', 'rc=0\n', '', 0],
  [
    'tail nope; echo rc=$?',
    'rc=1\n',
    "tail: cannot open 'nope' for reading: No such file or directory\n",
    0,
  ],
  ['seq 20 > f; tail -n x f; echo rc=$?', 'rc=1\n', "tail: invalid number of lines: 'x'\n", 0],
  ['seq 20 > f; tail -3 f', '18\n19\n20\n', '', 0],
  ["printf 'a\\0b\\0c\\0' > f; tail -z -n 1 f | od -c | head -1", '0000000   c  \\0\n', '', 0],
  ['seq 20 > f; tail -n 3 < f', '18\n19\n20\n', '', 0],
  ['seq 5 > f; tail -c 0 f; echo rc=$?', 'rc=0\n', '', 0],
  ['seq 5 > f; tail -n -2 f', '4\n5\n', '', 0],
  ['seq 5 > f; tail --lines=2 f', '4\n5\n', '', 0],
  ['mkdir d; tail d; echo rc=$?', 'rc=1\n', "tail: error reading 'd': Is a directory\n", 0],
  ['seq 5 > f; tail -c 2K f | wc -c', '10\n', '', 0],
  ["printf 'abc' > f; tail -c 2 f; echo", 'bc\n', '', 0],
  [
    'seq 3 > f; tail -n 1 f nope; echo rc=$?',
    '==> f <==\n3\nrc=1\n',
    "tail: cannot open 'nope' for reading: No such file or directory\n",
    0,
  ],
  ['seq 3 > f; tail --bytes=+2 f', '\n2\n3\n', '', 0],
  ['seq 3 > f; tail -f --pid=999999 f; echo rc=$?', '1\n2\n3\nrc=0\n', '', 0],
  ['seq 3 > f; tail -F --pid=999999 -n 1 f; echo rc=$?', '3\nrc=0\n', '', 0],
  [
    'tail -f nope; echo rc=$?',
    'rc=1\n',
    "tail: cannot open 'nope' for reading: No such file or directory\ntail: no files remaining\n",
    0,
  ],
  [
    'mkdir d; tail -f d; echo rc=$?',
    'rc=1\n',
    "tail: error reading 'd': Is a directory\ntail: d: cannot follow end of this type of file; giving up on this name\ntail: no files remaining\n",
    0,
  ],
  ['seq 3 | tail -f -n 1; echo rc=$?', '3\nrc=0\n', '', 0],
  [
    'seq 3 > f; tail --retry -n 1 f; echo rc=$?',
    '3\nrc=0\n',
    'tail: warning: --retry ignored; --retry is useful only when following\n',
    0,
  ],
  [
    'seq 3 > f; tail --pid=1 -n 1 f; echo rc=$?',
    '3\nrc=0\n',
    'tail: warning: PID ignored; --pid=PID is useful only when following\n',
    0,
  ],
  ['seq 3 > f; tail -s 0.1 -n 1 f; echo rc=$?', '3\nrc=0\n', '', 0],
  ['seq 3 > f; tail -s x -f f; echo rc=$?', 'rc=1\n', "tail: invalid number of seconds: 'x'\n", 0],
  [
    'seq 3 > f; tail --max-unchanged-stats=x -f f; echo rc=$?',
    'rc=1\n',
    "tail: invalid maximum number of unchanged stats between opens: 'x'\n",
    0,
  ],
  ['seq 3 > f; tail --pid=x -f f; echo rc=$?', 'rc=1\n', "tail: invalid PID: 'x'\n", 0],
  ['seq 3 > f; tail -n 1 -c 2 f', '3\n', '', 0],
  ['seq 3 > f; tail -c 2 -n 1 f', '3\n', '', 0],
  ['seq 3 > f; tail -c +x f; echo rc=$?', 'rc=1\n', "tail: invalid number of bytes: '+x'\n", 0],
  ['seq 3 > f; tail -n 99999999999999999999 f', '1\n2\n3\n', '', 0],
  ['seq 3 > f; tail -c 99999999999999999999 f | wc -c', '6\n', '', 0],
  ['seq 3 > f; tail -n +0 f', '1\n2\n3\n', '', 0],
  ['seq 3 > f; tail -c +0 f', '1\n2\n3\n', '', 0],
  ['seq 3 > f; tail -n 1 f f', '==> f <==\n3\n\n==> f <==\n3\n', '', 0],
  ['seq 3 > f; tail -n 1 - < f', '3\n', '', 0],
  ['seq 3 > f; tail -n 1 -- - f < f', '==> standard input <==\n3\n\n==> f <==\n3\n', '', 0],
  ['seq 3 > f; tail -1 f', '3\n', '', 0],
  [
    'seq 3 > f; tail -n 2 --zero-terminated f | od -c | head -1',
    '0000000   1  \\n   2  \\n   3  \\n\n',
    '',
    0,
  ],
  ['seq 10 > f; tail -n 2 --quiet f', '9\n10\n', '', 0],
  ['seq 10 > f; tail -n 2 --silent f f', '9\n10\n9\n10\n', '', 0],
  ['seq 10 > f; tail -n 2 --verbose f', '==> f <==\n9\n10\n', '', 0],
  ['seq 10 > f; tail --follow=name --pid=999999 -n 1 f; echo rc=$?', '10\nrc=0\n', '', 0],
  ['seq 10 > f; tail --follow=descriptor --pid=999999 -n 1 f; echo rc=$?', '10\nrc=0\n', '', 0],
  [
    'seq 10 > f; tail --follow=bogus f; echo rc=$?',
    'rc=1\n',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    0,
  ],
  [
    'seq 10 > f; tail -n 1 nope f; echo rc=$?',
    '==> f <==\n10\nrc=1\n',
    "tail: cannot open 'nope' for reading: No such file or directory\n",
    0,
  ],
  ["printf 'a\\nb' > f; tail -n 1 f; echo", 'b\n', '', 0],
  ["printf 'a\\nb\\n' > f; tail -c 1 f | od -c | head -1", '0000000  \\n\n', '', 0],
  ["printf '' > f; tail -n 3 f; echo rc=$?", 'rc=0\n', '', 0],
  ['seq 100000 > f; tail -n 2 f', '99999\n100000\n', '', 0],
  ['seq 100000 > f; tail -c 7 f', '100000\n', '', 0],
  ['seq 100000 > f; tail -n +99999 f', '99999\n100000\n', '', 0],
  ['seq 100000 | tail -n 2', '99999\n100000\n', '', 0],
  ['seq 100000 | tail -c 7', '100000\n', '', 0],
  ['seq 100000 | tail -n +99999', '99999\n100000\n', '', 0],
  [
    'stat; echo rc=$?',
    'rc=1\n',
    "stat: missing operand\nTry 'stat --help' for more information.\n",
    0,
  ],
  [
    'mkdir d; tail -f < d; echo rc=$?',
    'rc=1\n',
    "tail: error reading 'standard input': Is a directory\ntail: 'standard input': cannot follow end of this type of file; giving up on this name\ntail: no files remaining\n",
    0,
  ],
  [
    'mkdir d; tail -c1 -f < d; echo rc=$?',
    'rc=1\n',
    "tail: error reading 'standard input': Is a directory\n",
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > f; tail -c1 f d nosuch; echo rc=$?",
    '==> f <==\n\n\n==> d <==\nrc=1\n',
    "tail: error reading 'd': Is a directory\n",
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > f; tail -c1 - f < d; echo rc=$?",
    '==> standard input <==\nrc=1\n',
    "tail: error reading 'standard input': Is a directory\n",
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > f; tail -n +2 - f < d; echo rc=$?",
    '==> standard input <==\n\n==> f <==\nrc=1\n',
    "tail: error reading 'standard input': Is a directory\n",
    0,
  ],
  [
    'mkdir d; tail -f - nosuch < d; echo rc=$?',
    '==> standard input <==\nrc=1\n',
    "tail: error reading 'standard input': Is a directory\ntail: 'standard input': cannot follow end of this type of file; giving up on this name\ntail: cannot open 'nosuch' for reading: No such file or directory\ntail: no files remaining\n",
    0,
  ],
  [
    'mkdir d; tail -f --retry < d; echo rc=$?',
    'rc=1\n',
    "tail: warning: --retry only effective for the initial open\ntail: error reading 'standard input': Is a directory\ntail: 'standard input': cannot follow end of this type of file\ntail: no files remaining\n",
    0,
  ],
  [
    "mkdir 'a b'; tail -f 'a b'; echo rc=$?",
    'rc=1\n',
    "tail: error reading 'a b': Is a directory\ntail: 'a b': cannot follow end of this type of file; giving up on this name\ntail: no files remaining\n",
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > f; timeout 0.5 tail -f f - < d; echo rc=$?",
    '==> f <==\nx\n\n==> standard input <==\nrc=124\n',
    "tail: error reading 'standard input': Is a directory\ntail: 'standard input': cannot follow end of this type of file; giving up on this name\n",
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > f; tail -c1 -f d nosuch f; echo rc=$?",
    '==> d <==\nrc=1\n',
    "tail: error reading 'd': Is a directory\n",
    0,
  ],
  [
    'mkdir d; tail -c0 -f < d; echo rc=$?',
    'rc=1\n',
    "tail: error reading 'standard input': Is a directory\n",
    0,
  ],
  [
    'mkdir d; tail -f nosuch - < d; echo rc=$?',
    '==> standard input <==\nrc=1\n',
    "tail: cannot open 'nosuch' for reading: No such file or directory\ntail: error reading 'standard input': Is a directory\ntail: 'standard input': cannot follow end of this type of file; giving up on this name\ntail: no files remaining\n",
    0,
  ],
  [
    "mkdir d e; printf 'x\\n' > f; timeout 0.5 tail -f d e f; echo rc=$?",
    '==> d <==\n\n==> e <==\n\n==> f <==\nx\nrc=124\n',
    "tail: error reading 'd': Is a directory\ntail: d: cannot follow end of this type of file; giving up on this name\ntail: error reading 'e': Is a directory\ntail: e: cannot follow end of this type of file; giving up on this name\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' | tail +2; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail +2 f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail +2l f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf 'abcdef' > f; tail +3c f; echo; echo rc=$?", 'cdef\nrc=0\n', '', 0],
  [
    "printf '%s\\n' 1 2 3 4 5 6 7 8 9 10 11 12 > f; tail + f; echo rc=$?",
    '10\n11\n12\nrc=0\n',
    '',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; printf 'a\\nb\\n' > g; tail +2 f g; echo rc=$?",
    '==> f <==\n1\n2\n3\n\n==> g <==\na\nb\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -n 1 +2 f; echo rc=$?",
    '==> f <==\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail +2 -q f; echo rc=$?",
    '1\n2\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -q +2 f; echo rc=$?",
    '1\n2\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; printf 'x\\n' > +2; tail +2 f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf 'x\\ny\\n' > +2; tail +2; echo rc=$?", 'rc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail +2b f; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail +2x f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '+2x' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail +0 f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail +1 f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail +9 f; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -- +2 f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail +2 -- f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' | tail +2 -; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail +99999999999999999999 f; echo rc=$?",
    'rc=1\n',
    "tail: invalid number: '+99999999999999999999': Numerical result out of range\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail +2 f f; echo rc=$?",
    '==> f <==\n1\n2\n3\n\n==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -2 f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 f f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail +2c f; echo rc=$?", '\n2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail +2 -n 1 f; echo rc=$?",
    '==> f <==\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail +2 -c 1 f; echo rc=$?",
    '==> f <==\n\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail + 2 f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '+' for reading: No such file or directory\ntail: cannot open '2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail +-2 f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '+-2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -2l f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf 'abcdef' > f; tail -3c f; echo; echo rc=$?", 'def\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail -2b f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2x f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 -q f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -q -2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 -n 1 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -n 1 -2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -2 -- f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -- -2 f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '-2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' | tail -2 -; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' | tail -2; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2q f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -q2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 f -q; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 -q -v f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -1 -2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 1\n',
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -12 f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -99999999999999999999 f; echo rc=$?",
    'rc=1\n',
    "tail: invalid number: '-99999999999999999999': Numerical result out of range\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -c f; echo rc=$?",
    'rc=1\n',
    "tail: invalid number of bytes: 'f'\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -l f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail -b f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 f g; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -v -2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 --verbose f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail --verbose -2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2c -q f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2c f f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -0 f; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 f --; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  ['seq 1 2000 > f; tail +c f | wc -c; echo rc=$?', '8884\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail +l f | wc -l; echo rc=$?', '1991\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail +b f | wc -c; echo rc=$?', '3774\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail -2 -- | wc -l; echo rc=$?', '0\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; tail -x2 f; echo rc=$?',
    'rc=1\n',
    "tail: invalid option -- 'x'\nTry 'tail --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; tail -x -2 f; echo rc=$?',
    'rc=1\n',
    "tail: invalid option -- 'x'\nTry 'tail --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; tail -2 -x f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail --bogus -2 f; echo rc=$?',
    'rc=1\n',
    "tail: unrecognized option '--bogus'\nTry 'tail --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; tail -2 --bogus f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail -2 --bogus; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail +2 --bogus; echo rc=$?',
    'rc=1\n',
    "tail: unrecognized option '--bogus'\nTry 'tail --help' for more information.\n",
    0,
  ],
  ['seq 1 2000 > f; tail -2c f | wc -c; echo rc=$?', '2\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail +1996l f; echo rc=$?', '1996\n1997\n1998\n1999\n2000\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; tail -2B f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail -2k f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail -2fl f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail -2ff f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail -2cl f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  ['seq 1 2000 > f; tail -02 f; echo rc=$?', '1999\n2000\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail +02 f | wc -l; echo rc=$?', '1999\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail -18446744073709551615 f | wc -l; echo rc=$?', '2000\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; tail -18446744073709551616 f | wc -l; echo rc=$?',
    '0\nrc=0\n',
    "tail: invalid number: '-18446744073709551616': Numerical result out of range\n",
    0,
  ],
  [
    'seq 1 2000 > f; tail -36028797018963968b f | wc -l; echo rc=$?',
    '0\nrc=0\n',
    "tail: invalid number: '-36028797018963968b'\n",
    0,
  ],
  ['seq 1 2000 > f; tail -n 99999999999999999999 f | wc -l; echo rc=$?', '2000\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail - f | wc -l; echo rc=$?', '13\nrc=0\n', '', 0],
  ['seq 1 2000 | tail - | wc -l; echo rc=$?', '10\nrc=0\n', '', 0],
  // GNU's option loop checks each value as it takes it and stops at the
  // first word getopt refuses, so a bad value typed before that word is
  // the one refused; typed after it, or valid, the word is.
  [
    'tail --follow= --nope',
    '',
    "tail: ambiguous argument '' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=bogus --follow=name',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=bogus --follow=name --nope',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=bogus --nope',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=bogus -n',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=bogus -n x',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=name --nope',
    '',
    "tail: unrecognized option '--nope'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --max-unchanged-stats=x --nope',
    '',
    "tail: invalid maximum number of unchanged stats between opens: 'x'\n",
    1,
  ],
  [
    'tail --nope --follow=bogus',
    '',
    "tail: unrecognized option '--nope'\nTry 'tail --help' for more information.\n",
    1,
  ],
  ['tail --pid=x --nope', '', "tail: invalid PID: 'x'\n", 1],
  ['tail -c x --nope', '', "tail: invalid number of bytes: 'x'\n", 1],
  ['tail -c y -n x', '', "tail: invalid number of bytes: 'y'\n", 1],
  [
    'tail -f --follow=bogus --nope',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  ['tail -f -n x --nope', '', "tail: invalid number of lines: 'x'\n", 1],
  ['tail -n 1 -n x', '', "tail: invalid number of lines: 'x'\n", 1],
  ['tail -n x --follow=bogus', '', "tail: invalid number of lines: 'x'\n", 1],
  ['tail -n x --nope', '', "tail: invalid number of lines: 'x'\n", 1],
  ['tail -n x -c y', '', "tail: invalid number of lines: 'x'\n", 1],
  ['tail -s x --nope', '', "tail: invalid number of seconds: 'x'\n", 1],
  ['tail -s x --pid=y', '', "tail: invalid number of seconds: 'x'\n", 1],
  ["printf 'a\\n' | tail --follow=name -f", 'a\n', '', 0],
  ["printf 'a\\n' | tail -f --follow=name", '', "tail: cannot follow '-' by name\n", 1],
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

// A caller's flags may hold a count as an integer, which tail's scan reads as
// the digits a line would have typed. Mirrors test_tail.py.
it('reads an integer count as its digits', () => {
  const parsed = parseFlags({ lines: 2 })
  if (parsed instanceof IOResult) throw new Error('tail refused its flags')
  expect(parsed.counts.lines).toBe(2)
})

// Twin of test_tail_on_a_redirected_file_reads_its_end_and_leaves_it_read.
it('reads a redirected file from its end and leaves it read', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('seq 30000 > /data/f; seq 10 > /data/t')
    const result = await ws.shell(
      "{ tail -n 2; echo cat:; cat; } < /data/f; { head -n 1 > /dev/null; tail -n 3; } < /data/t; { head -c 2 > /dev/null; tail -c 4; echo '|'; cat; } < /data/t; tail -n 1 /data/t - < /data/f",
    )
    expect(new TextDecoder().decode(result.stdout)).toBe(
      '29999\n30000\ncat:\n8\n9\n10\n\n10\n|\n==> /data/t <==\n10\n\n==> standard input <==\n30000\n',
    )
  } finally {
    await ws.close()
  }
})

/** A RAM mount whose `f` stats as a file but refuses its reads, as a host file
 * the process may not read does. */
class Unreadable extends RAMVFS {
  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (path.virtual.endsWith('/f')) return Promise.reject(eacces(path))
    return super.read(path, handed, offset, size, signal)
  }
}

// Twin of test_a_start_past_the_end_still_opens_the_file.
it('opens the file before a start past its end', async () => {
  const vfs = new Unreadable()
  await vfs.write(PathSpec.fromStrPath('/f'), new TextEncoder().encode('abc\n'))
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  try {
    const result = await ws.shell(
      'tail -c +100 /data/f; echo rc=$?; tail -c +2000000 /data/f; echo rc=$?; ' +
        'tail -c +2 /data/f; echo rc=$?; tail -c 0 /data/f; echo rc=$?',
    )
    expect(stdoutStr(result)).toBe('rc=1\nrc=1\nrc=1\nrc=0\n')
    expect(stderrStr(result)).toBe(
      "tail: cannot open '/data/f' for reading: Permission denied\n".repeat(3),
    )
  } finally {
    await ws.close()
  }
})

// Twin of test_tail_reads_on_through_a_redirect_whose_file_loses_its_name: a
// redirect's file the line removes, or renames another over, while tail reads
// it in windows: the rest comes from the descriptor, which still reads the
// file, so tail prints all it promised, as GNU's does.
it.each(['rm /data/big', 'mv /data/other /data/big'])(
  'reads on through a redirect whose file loses its name (%s)',
  async (lose) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const result = await ws.shell(
        'seq 1 600000 > /data/big; echo other > /data/other; ' +
          `tail -c +1 < /data/big | { read -N 1 x; ${lose}; cat; } ` +
          '| cksum; seq 1 600000 | tail -c +2 | cksum',
      )
      const [first, second] = stdoutStr(result).split('\n')
      expect(first).toBe(second)
    } finally {
      await ws.close()
    }
  },
)
