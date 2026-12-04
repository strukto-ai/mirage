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

import { stripSlash } from '../../../utils/slash.ts'
import { describe, expect, it } from 'vitest'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { PathSpec } from '../../../types.ts'
import type { Context } from '../../config.ts'

import { awkGeneric } from './awk.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

function spec(path: string): PathSpec {
  return new PathSpec({
    vfsPath: stripSlash(path),
    virtual: path,
    directory: path,
    resolved: true,
  })
}

function ctx(flags: Context['flags'] = {}, stdin: Uint8Array | null = null): Context {
  return { stdin, flags, cwd: PathSpec.fromStrPath('/') } as Context
}

function makeStream(files: Record<string, string>) {
  return function stream(p: PathSpec): AsyncIterable<Uint8Array> {
    const content = files[p.virtual]
    async function* gen(): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      if (content === undefined) {
        // Stamped like a real backend's ENOENT; awk rethrows anything else.
        const err = new Error(p.virtual) as Error & { code: string }
        err.code = 'ENOENT'
        throw err
      }
      yield ENC.encode(content)
    }
    return gen()
  }
}

async function run(
  paths: PathSpec[],
  texts: string[],
  o: Context,
  files: Record<string, string> = {},
): Promise<[string, IOResult]> {
  const result = await awkGeneric(paths, texts, o, makeStream(files))
  const [stdout, io] = result ?? [null, new IOResult()]
  return [DEC.decode(await materialize(stdout)), io]
}

describe('awkGeneric', () => {
  it('splits into characters with an empty FS', async () => {
    const [out] = await run([], ['{print $2}'], ctx({ F: '' }, ENC.encode('abc\n')))
    expect(out).toBe('b\n')
  })

  it('processes all files with continuous NR', async () => {
    const files = { '/a.txt': 'one\ntwo\n', '/b.txt': 'three\n' }
    const [out] = await run([spec('/a.txt'), spec('/b.txt')], ['{print NR, $1}'], ctx(), files)
    expect(out).toBe('1 one\n2 two\n3 three\n')
  })

  it.each<[string | string[], Record<string, string>, string[], string]>([
    [
      '/prog.awk',
      { '/prog.awk': '{print $1}\n', '/data.txt': 'alpha beta\n' },
      ['/data.txt'],
      'alpha\n',
    ],
    [
      '/prog.awk',
      { '/prog.awk': '{print NR, $1}\n', '/a.txt': 'one\n', '/b.txt': 'two\n' },
      ['/a.txt', '/b.txt'],
      '1 one\n2 two\n',
    ],
    [
      ['/p1.awk', '/p2.awk'],
      { '/p1.awk': '{sum += $1}\n', '/p2.awk': 'END {print sum}\n', '/nums.txt': '1\n2\n3\n' },
      ['/nums.txt'],
      '6\n',
    ],
  ])('runs the -f program %j over the data paths', async (f, files, data, expected) => {
    const [out] = await run(
      data.map(spec),
      [],
      ctx({ f: (Array.isArray(f) ? f : [f]).map(spec) }),
      files,
    )
    expect(out).toBe(expected)
  })

  it('returns exit 2 when the -f program file is unreadable', async () => {
    const result = await awkGeneric(
      [spec('/data.txt')],
      [],
      ctx({ f: spec('/missing.awk') }),
      makeStream({ '/data.txt': 'x\n' }),
    )
    const [stdout, io] = result ?? [null, new IOResult()]
    expect(stdout).toBeNull()
    expect(io.exitCode).toBe(2)
    expect(DEC.decode(await materialize(io.stderr))).toBe(
      'awk: /missing.awk: No such file or directory\n',
    )
  })

  it('propagates a -f read failure that is not absence', async () => {
    const raw = new Error('S3 GET prog.awk failed: 403 Forbidden')
    function stream(): AsyncIterable<Uint8Array> {
      throw raw
    }
    await expect(
      awkGeneric([spec('/data.txt')], [], ctx({ f: spec('/prog.awk') }), stream),
    ).rejects.toThrow('403 Forbidden')
  })

  it('resolves a relative -f program file against the cwd', async () => {
    const files = { '/data/prog.awk': '{print $1}\n', '/data/in.txt': 'hey there\n' }
    const o = {
      ...ctx({ f: PathSpec.fromStrPath('prog.awk', undefined, '/data') }),
      cwd: PathSpec.fromStrPath('/data'),
    } as Context
    const result = await awkGeneric([spec('/data/in.txt')], [], o, makeStream(files))
    const [stdout] = result ?? [null, new IOResult()]
    expect(DEC.decode(await materialize(stdout))).toBe('hey\n')
  })
})

async function runIo(program: string, stdin: string): Promise<[string, number, string]> {
  const [out, io] = await run([], [program], ctx({}, ENC.encode(stdin)))
  return [out, io.exitCode, DEC.decode(await materialize(io.stderr))]
}

describe('awk fatal paths', () => {
  it.each([
    ['{print > "out.txt"}', 'awk: file output requires a workspace\n'],
    ['{system("ls")}', 'awk: running a command requires a workspace\n'],
    ['{"ls" | getline}', 'awk: running a command requires a workspace\n'],
    ['{print | "cat"}', 'awk: running a command requires a workspace\n'],
  ])('refuses %j', async (program, message) => {
    expect(await runIo(program, 'a\n')).toEqual(['', 2, message])
  })
})

describe('awk under the memory room', () => {
  const budget = new MemoryBudget(1 << 20, () => 0)

  it('refuses an array past the room', async () => {
    const ran = await runWithMemory(budget, () =>
      runIo('BEGIN { for (i = 0; i < 100000; i++) a[i] = i; print length(a) }', ''),
    )
    expect(ran).toEqual(['', 2, 'awk: out of memory\n'])
  })

  it('runs an ordinary program', async () => {
    const stdin = Array.from({ length: 20000 }, (_, i) => `${String(i % 50)} x\n`).join('')
    const ran = await runWithMemory(budget, () =>
      runIo('{ c[$1]++ } END { print length(c), c[7] }', stdin),
    )
    expect(ran).toEqual(['50 400\n', 0, ''])
  })
})

async function runStdin(
  program: string,
  stdin: string,
  flags: Context['flags'] = {},
): Promise<string> {
  const [out] = await run([], [program], ctx(flags, ENC.encode(stdin)))
  return out
}

describe('awk runs a program on stdin', () => {
  it.each([
    ['{print $2}', 'a   b\n\tx\t \ty\n', 'b\ny\n'],
    ['$1 ~ /a{2}/ {print $2}', 'aa 1\na 2\n', '1\n'],
  ])('runs %j', async (program, stdin, expected) => {
    expect(await runStdin(program, stdin)).toBe(expected)
  })
})

async function* chunked(parts: readonly (string | Uint8Array)[]): AsyncIterable<Uint8Array> {
  for (const part of parts) {
    await Promise.resolve()
    yield typeof part === 'string' ? ENC.encode(part) : part
  }
}

describe('awk RS', () => {
  it.each<[(string | Uint8Array)[], string, string]>([
    [['a\n', '\nb\n'], '', 'a|b|'],
    [['a1', '2b'], '[0-9]+', 'a|b|'],
    [['a:', 'b'], ':', 'a|b|'],
    [[Uint8Array.of(0x68, 0xc3), Uint8Array.of(0xa9, 0x3a, 0x78)], ':', 'h\u00e9|x|'],
  ])('holds a record across the chunks %j', async (parts, rs, expected) => {
    const o = { ...ctx({ v: [`RS=${rs}`] }), stdin: chunked(parts) }
    const [out] = await run([], ['{printf "%s|", $0}'], o)
    expect(out).toBe(expected)
  })

  it('takes the whole newline run as the paragraph separator', async () => {
    const o = { ...ctx({ v: ['RS='] }), stdin: chunked(['a\n\n', '\nb\n']) }
    const [out] = await run([], ['{printf "%s|", $0; RS="\\n"}'], o)
    expect(out).toBe('a|b|')
  })
})

it.each([0, 131074])(
  'keeps detected errors when stdout closes early with %i trailing bytes',
  async (length) => {
    const fmt = '%s' + 'x'.repeat(length)
    const result = await awkGeneric(
      [],
      ['BEGIN { print "before"; printf fmt; print "after" }'],
      ctx({ v: [`fmt=${fmt}`] }),
      makeStream({}),
    )
    const [stdout, io] = result ?? [null, new IOResult()]
    if (stdout === null || stdout instanceof Uint8Array) throw new Error('expected streamed output')
    const iterator = stdout[Symbol.asyncIterator]()
    const first = await iterator.next()
    if (first.done) throw new Error('expected output before the diagnostic')
    expect(DEC.decode(first.value)).toBe('before\n')
    await iterator.return?.()
    expect(DEC.decode(await materialize(io.stderr))).toBe(
      `awk: not enough arguments to satisfy format string '${fmt}'\n`,
    )
  },
)

it('increments a missing field', async () => {
  const [out] = await run([], ['BEGIN { print $1++; print NF,$1 }'], ctx())
  expect(out).toBe('0\n1 1\n')
})
