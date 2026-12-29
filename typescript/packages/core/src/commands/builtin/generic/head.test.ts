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
import { eacces, efbig } from '../../../errors/fs.ts'
import { MemoryExhausted } from '../../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { readers } from '../../../test-utils.ts'
import { FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Files } from '../../../workspace/files.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../config.ts'
import { resolveSource } from '../utils/stream.ts'
import { headGeneric as generic, parseFlags } from './head.ts'

type Operands<T> = T extends [unknown, ...infer R] ? R : never

// head as its builder runs it: the options read first, a refusal returned.
async function headGeneric(
  ...[paths, ctx, ...files]: Operands<Parameters<typeof generic>>
): ReturnType<typeof generic> {
  const parsed = parseFlags(ctx.flags)
  if (parsed instanceof IOResult) return [null, parsed]
  return generic(parsed, paths, ctx, ...files)
}

// A first pull that stalls for 2 s, then returns a line.
async function* stalled(): AsyncIterable<Uint8Array> {
  await new Promise((resolve) => setTimeout(resolve, 2000))
  yield new TextEncoder().encode('late\n')
}

describe('headGeneric line counts', () => {
  // Every pull is ready and no line ends, so only the scan's own checkpoint
  // lets the abort timer run.
  it.each([
    ['1', 'x'],
    ['1', ''],
    ['-1', 'x'],
    ['-1', ''],
  ])('-n %s lets an abort into a ready input of %j pulls', async (lines, piece) => {
    const bytes = new TextEncoder().encode(piece)
    async function* ready(): AsyncIterable<Uint8Array> {
      for (let i = 0; i < 2_000_000; i++) {
        await Promise.resolve()
        yield bytes
      }
    }
    const abort = new AbortController()
    const ctx = {
      stdin: ready(),
      flags: { lines },
      cwd: PathSpec.fromStrPath('/'),
      signal: abort.signal,
    }
    const [stdout] = await headGeneric(
      [],
      ctx,
      () => Promise.reject(new Error('stdin only')),
      () => resolveSource(null),
    )
    const timer = setTimeout(() => {
      abort.abort()
    }, 5)
    try {
      await expect(materialize(stdout)).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      clearTimeout(timer)
    }
  })

  // A backend head calls the scan without the factory's guard, so a pull that
  // stalls must still lose to the abort, and its late line must not print.
  it.each([{ lines: '1' }, { bytes: '1' }])(
    '%o ends a stalled pull at the abort',
    async (flags) => {
      const abort = new AbortController()
      const ctx = { stdin: stalled(), flags, cwd: PathSpec.fromStrPath('/'), signal: abort.signal }
      const [stdout] = await headGeneric(
        [],
        ctx,
        () => Promise.reject(new Error('stdin only')),
        () => resolveSource(null),
      )
      const start = performance.now()
      const timer = setTimeout(() => {
        abort.abort()
      }, 5)
      try {
        await expect(materialize(stdout)).rejects.toMatchObject({ name: 'AbortError' })
      } finally {
        clearTimeout(timer)
      }
      expect(performance.now() - start).toBeLessThan(1000)
    },
  )
})

const ENC = new TextEncoder()
const DEC = new TextDecoder()

function ctx(flags: Record<string, string | boolean>): Context {
  return { stdin: null, flags, cwd: PathSpec.fromStrPath('/') }
}

const fileStat = (p: PathSpec): Promise<FileStat> =>
  Promise.resolve(new FileStat({ name: p.virtual, type: FileType.FILE }))

const firstLinesOrFail = (p: PathSpec): Promise<Uint8Array> => {
  if (p.virtual === '/big') return Promise.reject(efbig(p))
  if (p.virtual === '/locked') return Promise.reject(eacces(p))
  return Promise.resolve(ENC.encode('ok\n'))
}

it.each([
  [{ lines: '1', bytes: '3' }, 6, 'a\nb', 3],
  [{ bytes: '3', lines: '1' }, 6, 'a\n', null],
  [{ bytes: '3' }, null, 'a\nb', 3],
  [{ bytes: '12' }, null, 'a\nb\nc\n', 12],
  [{ bytes: '6' }, 6, 'a\nb\nc\n', null],
  [{ bytes: '-2' }, 6, 'a\nb\n', null],
  [{ bytes: '10' }, 16, 'a\nb\nc\n', 10],
  [{ bytes: '2M' }, null, 'a\nb\nc\n', null],
  [{ bytes: '2M' }, 3 << 20, 'a\nb\nc\n', null],
] as const)(
  'uses a range for a bounded prefix with %j and size %s',
  async (flags, size, expected, window) => {
    const data = ENC.encode('a\nb\nc\n')
    const reads: string[] = []
    const windows: [string, number, number | null][] = []
    const stats: string[] = []
    const [stdout, io] = await headGeneric(
      [PathSpec.fromStrPath('/t')],
      ctx(flags),
      (p) => {
        stats.push(p.virtual)
        return Promise.resolve(new FileStat({ name: p.virtual, type: FileType.FILE, size }))
      },
      async function* (p) {
        reads.push(p.virtual)
        await Promise.resolve()
        yield data
      },
      undefined,
      async function* (p, offset, length) {
        windows.push([p.virtual, offset, length])
        await Promise.resolve()
        yield data.subarray(offset, offset + (length ?? data.length))
      },
    )
    expect(DEC.decode(await materialize(stdout))).toBe(expected)
    expect(io.exitCode).toBe(0)
    expect(stats).toEqual(['/t'])
    expect(windows).toEqual(window === null ? [] : [['/t', 0, window]])
    expect(reads).toEqual(window === null ? ['/t'] : [])
  },
)

it.each([2, 8])('resumes capped ranges within a %i-byte budget', async (room) => {
  const data = ENC.encode('abcdef')
  const windows: [number, number | null][] = []
  const vfs = new Files(
    () => Promise.reject(new Error('unexpected dispatch')),
    readers([
      {
        prefix: '/',
        kind: 's3',
        mode: MountMode.READ,
        calls: new Set(['read', 'read_range', 'read_versioned_range']),
      },
    ]),
  ).servedBy(['/', MountMode.READ])
  async function preview(): Promise<string> {
    const [stdout] = await headGeneric(
      [PathSpec.fromStrPath('/t')],
      { ...ctx({ bytes: '5' }), vfs },
      (p) =>
        Promise.resolve(
          new FileStat({
            name: p.virtual,
            type: FileType.FILE,
            size: data.length,
            fingerprint: 'v1',
          }),
        ),
      () => resolveSource(data),
      undefined,
      async function* (_p, offset, size) {
        windows.push([offset, size])
        await Promise.resolve()
        for (const byte of data.subarray(offset, offset + Math.min(size ?? data.length, 2)))
          yield Uint8Array.of(byte)
      },
    )
    let text = ''
    for await (const chunk of resolveSource(stdout)) text += DEC.decode(chunk)
    return text
  }
  await expect(runWithMemory(new MemoryBudget(4, () => 4), preview)).rejects.toThrow(
    MemoryExhausted,
  )
  expect(windows).toEqual([])
  expect(await runWithMemory(new MemoryBudget(room, () => 0), preview)).toBe('abcde')
  expect(windows).toEqual([
    [0, Math.min(5, room)],
    [2, Math.min(3, room)],
    [4, 1],
  ])
})

describe('headGeneric over chunks', () => {
  async function headOf(parts: string[], lines: string, flag = 'lines'): Promise<string[]> {
    async function* source(): AsyncIterable<Uint8Array> {
      for (const part of parts) {
        await Promise.resolve()
        yield ENC.encode(part)
      }
    }
    const ctx = { stdin: source(), flags: { [flag]: lines }, cwd: PathSpec.fromStrPath('/') }
    const [stdout] = await headGeneric(
      [],
      ctx,
      () => Promise.reject(new Error('stdin only')),
      () => resolveSource(null),
    )
    const pieces: string[] = []
    for await (const piece of resolveSource(stdout)) pieces.push(DEC.decode(piece))
    return pieces
  }

  // A piece per line costs a pipe a turn of the loop per line.
  it.each([
    ['3', ['1\n2\n', '3\n']],
    ['-2', ['1\n2\n3\n']],
  ] as const)('-n %s batches the lines released by each chunk', async (lines, expected) => {
    expect(await headOf(['1\n2\n', '3\n4\n5\n'], lines)).toEqual(expected)
  })

  // head -n -N and -c -N hold back a window that may never be printed, so
  // only head can count it. headOf collects the pieces and checks nothing,
  // where materialize checks the budget itself; the refusal must be head's.
  it.each(['lines', 'bytes'])(
    '--%s=-N counts its window against the memory budget',
    async (flag) => {
      const memory = new MemoryBudget(8, () => 0)
      await expect(
        runWithMemory(memory, () => headOf(['ab\n', 'cd\n', 'ef\n', 'gh\n'], '-100', flag)),
      ).rejects.toThrow(MemoryExhausted)
    },
  )

  it.each([
    [['a\nb\nc'], '-1', 'a\nb\n'],
    [['a\nb\n', 'c\n', 'd'], '-2', 'a\nb\n'],
    [['a\nb\n', 'c\n', 'd\n'], '-1', 'a\nb\nc\n'],
  ])('%j -n %s', async (parts, lines, expected) => {
    expect((await headOf(parts, lines)).join('')).toBe(expected)
  })
})

// Mirrors the head_generic cases in test_head.py.
describe('head asks the mount for the first lines', () => {
  it.each([
    [{}, 10],
    [{ lines: '2' }, 2],
    [{ lines: '0' }, null],
    [{ lines: '-1' }, null],
    [{ bytes: '3' }, null],
    [{ lines: '2', zero_terminated: true }, null],
  ] as const)('with %j asks for %s', async (flags, asked) => {
    const reads: string[] = []
    const calls: number[] = []
    const [stdout] = await headGeneric(
      [PathSpec.fromStrPath('/t')],
      ctx(flags),
      fileStat,
      (p) => {
        reads.push(p.virtual)
        return resolveSource(ENC.encode('x\ny\nz\n'))
      },
      (_p, n) => {
        calls.push(n)
        return Promise.resolve(ENC.encode('a\nb\n'))
      },
    )
    const data = DEC.decode(await materialize(stdout))
    expect(calls).toEqual(asked === null ? [] : [asked])
    if (asked !== null) expect([data, reads]).toEqual(['a\nb\n', []])
  })

  it('reads a file the mount leaves to the read', async () => {
    const reads: string[] = []
    const [stdout] = await headGeneric(
      [PathSpec.fromStrPath('/t')],
      ctx({ lines: '2' }),
      fileStat,
      async function* (p) {
        reads.push(p.virtual)
        await Promise.resolve()
        yield ENC.encode('x\ny\nz\n')
      },
      () => Promise.resolve(null),
    )
    expect(DEC.decode(await materialize(stdout))).toBe('x\ny\n')
    expect(reads).toEqual(['/t'])
  })

  it('reads standard input without asking the first lines', async () => {
    const [stdout, io] = await headGeneric(
      [PathSpec.fromStrPath('-')],
      { ...ctx({ lines: '1' }), stdin: ENC.encode('in\nmore\n') },
      fileStat,
      // eslint-disable-next-line require-yield
      async function* () {
        await Promise.resolve()
        throw new Error('read a file')
      },
      (p) => Promise.reject(new Error(`asked firstLines of ${p.virtual}`)),
    )
    expect(DEC.decode(await materialize(stdout))).toBe('in\n')
    expect(io.exitCode).toBe(0)
  })

  it('reports a failed operand and prints the next', async () => {
    const [stdout, io] = await headGeneric(
      [PathSpec.fromStrPath('/big'), PathSpec.fromStrPath('/small')],
      ctx({ lines: '1' }),
      fileStat,
      // eslint-disable-next-line require-yield
      async function* () {
        await Promise.resolve()
        throw new Error('read a file')
      },
      firstLinesOrFail,
    )
    expect(DEC.decode(await materialize(stdout))).toBe('==> /big <==\n\n==> /small <==\nok\n')
    expect(io.exitCode).toBe(1)
    expect(DEC.decode(await materialize(io.stderr))).toBe(
      "head: error reading '/big': File too large\n",
    )
  })

  it.each([
    [['/locked', '/small'], '==> /small <==\nok\n'],
    [['/small', '/locked', '/small'], '==> /small <==\nok\n\n==> /small <==\nok\n'],
  ])('prints no header for an operand it may not open: %j', async (names, expected) => {
    const [stdout, io] = await headGeneric(
      names.map((name) => PathSpec.fromStrPath(name)),
      ctx({ lines: '1' }),
      fileStat,
      // eslint-disable-next-line require-yield
      async function* () {
        await Promise.resolve()
        throw new Error('read a file')
      },
      firstLinesOrFail,
    )
    expect(DEC.decode(await materialize(stdout))).toBe(expected)
    expect(io.exitCode).toBe(1)
    expect(DEC.decode(await materialize(io.stderr))).toBe(
      "head: cannot open '/locked' for reading: Permission denied\n",
    )
  })

  it.each([
    ['/big', '==> /big <==\n', "head: error reading '/big': File too large\n"],
    ['/locked', '', "head: cannot open '/locked' for reading: Permission denied\n"],
  ])(
    '-v keeps one failure when the reader stops at the header: %s',
    async (name, header, stderr) => {
      const [stdout, io] = await headGeneric(
        [PathSpec.fromStrPath(name)],
        ctx({ lines: '1', verbose: true }),
        fileStat,
        // eslint-disable-next-line require-yield
        async function* () {
          await Promise.resolve()
          throw new Error('read a file')
        },
        firstLinesOrFail,
      )
      const out = resolveSource(stdout)[Symbol.asyncIterator]()
      const first = await out.next()
      await out.return?.()
      expect(first.done === true ? '' : DEC.decode(first.value)).toBe(header)
      expect(io.exitCode).toBe(1)
      expect(DEC.decode(await materialize(io.stderr))).toBe(stderr)
    },
  )
})

// Mirrors test_head.py: mirage-rs reads -n and -c before any operand, and a
// refusal is head's stderr and exit 1.
describe('head refuses a count before reading any operand', () => {
  it.each([
    [{ lines: 'x' }, "head: invalid number of lines: 'x'\n"],
    [{ lines: '2K' }, "head: invalid number of lines: '2K'\n"],
    [{ bytes: '1y' }, "head: invalid number of bytes: '1y'\n"],
  ])('%j', (flags, stderr) => {
    const parsed = parseFlags(flags)
    if (!(parsed instanceof IOResult)) throw new Error('head read a refused count')
    expect([parsed.exitCode, DEC.decode(parsed.stderr as Uint8Array)]).toEqual([1, stderr])
  })

  it('reads -c with its size suffix', () => {
    const parsed = parseFlags({ bytes: '-2k' })
    if (parsed instanceof IOResult) throw new Error('head refused a count')
    expect(parsed.bytesMode).toBe(-2048)
  })
})

// GNU coreutils 9.7 (debian:stable-slim): `-` on a file leaves what head did
// not take for the next reader, and on a directory the failed read is
// reported after the header. Mirrors test_head.py.
it.each([
  ["printf 'first\\nsecond\\n' > a; { head -n 1 -; cat; } < a", 'first\nsecond\n', '', 0],
  ["printf 'first\\nsecond\\n' > a; exec 3< a; head -n 1 - <&3; cat <&3", 'first\nsecond\n', '', 0],
  [
    'mkdir d; exec 3< d; head -n 1 - <&3; echo rc=$?',
    'rc=1\n',
    "head: error reading 'standard input': Is a directory\n",
    0,
  ],
  [
    'mkdir d; exec 3< d; head -n 1 - a <&3; echo rc=$?',
    '==> standard input <==\nrc=1\n',
    "head: error reading 'standard input': Is a directory\nhead: cannot open 'a' for reading: No such file or directory\n",
    0,
  ],
])('reads shared stdin for %s as GNU head does', async (line, stdout, stderr, status) => {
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
// directory.
it.each([
  ["printf '1\\n2\\n3\\n' > f; head -2 f; echo rc=$?", '1\n2\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; head -2 f f; echo rc=$?",
    '==> f <==\n1\n2\n\n==> f <==\n1\n2\nrc=0\n',
    '',
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; head -2 -q f f; echo rc=$?", '1\n2\n1\n2\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; head -q -2 f f; echo rc=$?",
    'rc=1\n',
    "head: invalid trailing option -- 2\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; head -n 1 -2 f; echo rc=$?",
    'rc=1\n',
    "head: invalid trailing option -- 2\nTry 'head --help' for more information.\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; head -2 -n 1 f; echo rc=$?", '1\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; head -2c f; echo; echo rc=$?", '1\n\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; head -2b f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; head -2l f; echo rc=$?", '1\n2\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; head -2k f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; head -2x f; echo rc=$?",
    'rc=1\n',
    "head: invalid trailing option -- x\nTry 'head --help' for more information.\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; head -2q f f; echo rc=$?", '1\n2\n1\n2\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; head -2v f; echo rc=$?", '==> f <==\n1\n2\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; head -1 -2 f; echo rc=$?",
    'rc=1\n',
    "head: invalid trailing option -- 2\nTry 'head --help' for more information.\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; head -2cq f f; echo; echo rc=$?", '1\n1\n\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; head -2z f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; head +2 f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "head: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; head -q2 f; echo rc=$?",
    'rc=1\n',
    "head: invalid trailing option -- 2\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; head -- -2 f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "head: cannot open '-2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; head -2m f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; head -99999999999999999999 f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2bc f | wc -c; echo rc=$?', '2\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2cb f | wc -c; echo rc=$?', '1024\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2kc f | wc -c; echo rc=$?', '2\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2k f | wc -c; echo rc=$?', '2048\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2b f | wc -c; echo rc=$?', '1024\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -1m f | wc -c; echo rc=$?', '8893\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2qc f | wc -c; echo rc=$?', '2\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2lc f | wc -c; echo rc=$?', '2\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2cl f | wc -c; echo rc=$?', '4\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2bk f | wc -c; echo rc=$?', '2048\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2kb f | wc -c; echo rc=$?', '1024\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2zz f | wc -c; echo rc=$?', '8893\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2vq f; echo rc=$?', '1\n2\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2qv f; echo rc=$?', '==> f <==\n1\n2\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2 -- f; echo rc=$?', '1\n2\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -2 f --; echo rc=$?', '1\n2\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; head -2n f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- n\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -2c3 f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- 3\nTry 'head --help' for more information.\n",
    0,
  ],
  ['seq 1 2000 > f; head -2 -c 3 f; echo; echo rc=$?', '1\n2\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; head -c 3 -2 f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- 2\nTry 'head --help' for more information.\n",
    0,
  ],
  ['seq 1 2000 > f; head -2 f -q f | wc -l; echo rc=$?', '4\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; head -2 f -3; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- 3\nTry 'head --help' for more information.\n",
    0,
  ],
  ['seq 1 2000 > f; head -0 f; echo rc=$?', 'rc=0\n', '', 0],
  ['seq 1 2000 > f; head -02 f; echo rc=$?', '1\n2\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; head -2K f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- K\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -2M f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- M\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -2g f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- g\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -2B f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- B\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -2L f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- L\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -2Q f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- Q\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -2- f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- -\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -2.5 f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- .\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -x2 f; echo rc=$?',
    'rc=1\n',
    "head: invalid option -- 'x'\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -2 --bogus f; echo rc=$?',
    'rc=1\n',
    "head: unrecognized option '--bogus'\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head --bogus -2 f; echo rc=$?',
    'rc=1\n',
    "head: unrecognized option '--bogus'\nTry 'head --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -2x --bogus f; echo rc=$?',
    'rc=1\n',
    "head: invalid trailing option -- x\nTry 'head --help' for more information.\n",
    0,
  ],
  ['seq 1 2000 > f; head -18446744073709551616 f | wc -l; echo rc=$?', '2000\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -18446744073709551616c f | wc -l; echo rc=$?', '2000\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -9999999999999999999b f | wc -l; echo rc=$?', '2000\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -99999999999999999999b f | wc -l; echo rc=$?', '2000\nrc=0\n', '', 0],
  ['seq 1 2000 > f; head -n -2 f | wc -l; echo rc=$?', '1998\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; head - 2 f; echo rc=$?',
    '==> standard input <==\n\n==> f <==\n1\n2\n3\n4\n5\n6\n7\n8\n9\n10\nrc=1\n',
    "head: cannot open '2' for reading: No such file or directory\n",
    0,
  ],
  [
    'seq 1 2000 > f; head -- -2; echo rc=$?',
    'rc=1\n',
    "head: cannot open '-2' for reading: No such file or directory\n",
    0,
  ],
  ['seq 1 2000 | head -3; echo rc=$?', '1\n2\n3\nrc=0\n', '', 0],
  ['seq 1 2000 | head -3 -; echo rc=$?', '1\n2\n3\nrc=0\n', '', 0],
  // GNU's option loop checks each value as it takes it and stops at the
  // first word getopt refuses, so a bad value typed before that word is
  // the one refused; typed after it, or valid, the word is.
  [
    'head --nope -n x',
    '',
    "head: unrecognized option '--nope'\nTry 'head --help' for more information.\n",
    1,
  ],
  ['head -c 1 -n x -y', '', "head: invalid number of lines: 'x'\n", 1],
  ['head -c x --nope', '', "head: invalid number of bytes: 'x'\n", 1],
  ['head -c x -n y', '', "head: invalid number of bytes: 'x'\n", 1],
  [
    'head -n 1 --nope',
    '',
    "head: unrecognized option '--nope'\nTry 'head --help' for more information.\n",
    1,
  ],
  ['head -n 1 -n x --nope', '', "head: invalid number of lines: 'x'\n", 1],
  ['head -n x --nope', '', "head: invalid number of lines: 'x'\n", 1],
  ['head -n x -c', '', "head: invalid number of lines: 'x'\n", 1],
  ['head -n x -n 1', '', "head: invalid number of lines: 'x'\n", 1],
  ['head -n x -n 1 --nope', '', "head: invalid number of lines: 'x'\n", 1],
  ['head -n x -y', '', "head: invalid number of lines: 'x'\n", 1],
  ['head -n y -c x', '', "head: invalid number of lines: 'y'\n", 1],
  ['head -n1 -cx --nope', '', "head: invalid number of bytes: 'x'\n", 1],
  ['head -nx --nope', '', "head: invalid number of lines: 'x'\n", 1],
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
