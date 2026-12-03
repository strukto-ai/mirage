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

import { ByteSpool } from '../../../io/spool.ts'
import { OutputStream } from '../../../io/stream.ts'
import { IOResult, materialize, UnreadableInput } from '../../../io/types.ts'
import { StreamRefusal } from '../../../rs/errors.ts'
import { OpenStream } from '../../../rs/stream.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { enoent } from '../../../errors/fs.ts'
import type { Context } from '../../config.ts'
import { parseFlags, SORT_RUN_BYTES, sortGeneric, type SortFlags } from './sort.ts'
import { FaultRAM } from '../../../test-utils.ts'

const DEC = new TextDecoder()

async function* mergeInput(): AsyncGenerator<Uint8Array> {
  yield await Promise.resolve(bytes('a\n'))
}

/** What sort's options decide, which these flags must not refuse. */
function parsed(flags: Context['flags']): SortFlags {
  const result = parseFlags(flags, [])
  if (result instanceof IOResult) throw new Error(DEC.decode(result.stderr as Uint8Array))
  return result
}

async function stderrOf(flags: Context['flags']): Promise<[string, number]> {
  const ctx = {
    stdin: new TextEncoder().encode('b\na\n'),
    flags,
    cwd: PathSpec.fromStrPath('/'),
    vfs: { kind: 'ram' } as never,
  } as Context
  const result = await sortGeneric([], ctx, () => {
    throw new Error('paths are empty; the source is stdin')
  })
  if (result === null) throw new Error('sort returned no result')
  const io = result[1]
  // stderr is null on a run that was not refused, which the prefix cases
  // below are.
  return [DEC.decode((io.stderr ?? new Uint8Array()) as Uint8Array), io.exitCode]
}

// GNU's word-choice refusal names the refused word quoted, so a byte
// outside 0x20-0x7e comes back escaped rather than interpolated
// raw. Every row measured against GNU coreutils 9.7 under `LC_ALL=C` with a
// raw `bytes` argv (`sort --check=<w>`). Mirrors test_sort.py.
describe('sort quotes the word --check refuses', () => {
  it.each([
    ['xé', 'x\\303\\251'],
    ['x\r', 'x\\r'],
    ['qu1et', 'qu1et'],
  ])('escapes %j in the --check clause', async (value, escaped) => {
    const [stderr] = await stderrOf({ check: value })
    expect(stderr.split('\n')[0]).toBe(`sort: invalid argument '${escaped}' for '--check'`)
  })
})

describe('sort --check out of memory', () => {
  // The engine refuses a line past its cap as sort does out of memory, which
  // -C does not silence (pinned, coreutils 9.7). Mirrors test_sort.py.
  it.each([{ c: true }, { C: true }])("is sort's own line under %j", async (flags) => {
    // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the tested stream
    const feed = OpenStream.prototype.feed
    const spy = vi.spyOn(OpenStream.prototype, 'feed').mockImplementation(function (
      this: OpenStream,
      chunk: Uint8Array,
    ) {
      if (DEC.decode(chunk).endsWith('long')) {
        throw new StreamRefusal('sort: memory exhausted', new Uint8Array(), 2)
      }
      return feed.call(this, chunk)
    })
    try {
      const ctx = {
        stdin: new TextEncoder().encode('a\nlong'),
        flags,
        cwd: PathSpec.fromStrPath('/'),
        vfs: { kind: 'ram' } as never,
      } as Context
      const result = await sortGeneric([], ctx, () => {
        throw new Error('paths are empty; the source is stdin')
      })
      const io = result?.[1]
      expect(DEC.decode(await materialize(io?.stderr ?? null))).toBe('sort: memory exhausted\n')
      expect(io?.exitCode).toBe(2)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('sort --check resolves an unambiguous prefix', () => {
  // `sort --check=q`, `=s` and `=d` all exit 0 on sorted input (measured,
  // coreutils 9.7). The stdin here is NOT sorted, so the canonical word is
  // observable: the ('quiet', 'silent') value stays silent while
  // diagnose-first names the first disorder. Mirrors test_sort.py.
  it.each(['q'])('resolves --check=%s to the quiet value', async (value) => {
    const [stderr, code] = await stderrOf({ check: value })
    expect(stderr).toBe('')
    expect(code).toBe(1)
  })

  it.each(['d'])('resolves --check=%s to diagnose-first', async (value) => {
    const [stderr, code] = await stderrOf({ check: value })
    expect(stderr).toContain('disorder')
    expect(code).toBe(1)
  })
})

type Source = Uint8Array | Error

function spec(virtual: string, rawPath?: string): PathSpec {
  return new PathSpec({
    virtual,
    directory: virtual.slice(0, virtual.lastIndexOf('/') + 1),
    vfsPath: virtual,
    ...(rawPath === undefined ? {} : { rawPath }),
  })
}

function bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

interface Run {
  paths?: PathSpec[]
  files?: Record<string, Source>
  flags?: Context['flags']
  stdin?: Context['stdin']
}

async function run(r: Run): Promise<[string, string, number]> {
  const ctx = {
    stdin: r.stdin ?? null,
    flags: r.flags ?? {},
    cwd: PathSpec.fromStrPath('/'),
    vfs: { kind: 'ram' } as never,
  } as Context
  const files = r.files ?? {}
  async function* stream(path: PathSpec): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    const source = files[path.virtual]
    if (source === undefined) throw new Error(`unexpected read of ${path.virtual}`)
    if (source instanceof Error) throw source
    yield source
  }
  const result = await sortGeneric(r.paths ?? [], ctx, stream)
  if (result === null) throw new Error('sort returned no result')
  const [out, io] = result
  const stdout = out === null ? '' : DEC.decode(await materialize(out))
  const stderr = io.stderr === null ? '' : DEC.decode(await materialize(io.stderr))
  return [stdout, stderr, io.exitCode]
}

// Every expectation below was measured against GNU coreutils 9.7 on
// debian:stable-slim under LC_ALL=C. Mirrors test_sort.py.
describe('sort names the step an input failed at', () => {
  it('names the input as typed, quoted when it needs it', async () => {
    const [, stderr] = await run({
      paths: [spec('/data/no such.txt', 'no such.txt')],
      files: { '/data/no such.txt': enoent('/data/no such.txt') },
    })
    expect(stderr).toBe("sort: cannot read: 'no such.txt': No such file or directory\n")
  })

  it('stops at the first input that fails its access check', async () => {
    const [, stderr] = await run({
      paths: [spec('/data/m1'), spec('/data/m2')],
      files: { '/data/m1': enoent('/data/m1') },
    })
    expect(stderr).toBe('sort: cannot read: /data/m1: No such file or directory\n')
  })

  it.each([
    [{}, 'stat failed'],
    [{ merge: true }, 'read failed'],
  ])('fails a closed stdin where GNU first touches it (%j)', async (flags, verb) => {
    const [, stderr, code] = await run({ flags, stdin: new UnreadableInput(true) })
    expect(stderr).toBe(`sort: ${verb}: -: Bad file descriptor\n`)
    expect(code).toBe(2)
  })
})

describe('sort -c and -C', () => {
  it.each([
    [{ c: true }, 'c'],
    [{ check: 'quiet' }, 'C'],
  ])('refuses an output by the mode letter (%j)', async (flags, mode) => {
    const [, stderr, code] = await run({
      stdin: bytes('b\na\n'),
      flags: { ...flags, output: [PathSpec.fromStrPath('/data/out.txt')] },
    })
    expect(stderr).toBe(`sort: options '-${mode}o' are incompatible\n`)
    expect(code).toBe(2)
  })

  it('lets a second operand outrank the output and names the mode', async () => {
    const [, stderr, code] = await run({
      paths: [spec('/data/a'), spec('/data/b')],
      flags: { C: true, output: [PathSpec.fromStrPath('/data/out.txt')] },
    })
    expect(stderr).toBe("sort: extra operand '/data/b' not allowed with -C\n")
    expect(code).toBe(2)
  })

  it.each([
    { c: true, C: true },
    { check: 'silent', c: true },
  ])('refuses to mix the two modes (%j)', async (flags) => {
    const [, stderr, code] = await run({ stdin: bytes('a\n'), flags })
    expect(stderr).toBe("sort: options '-cC' are incompatible\n")
    expect(code).toBe(2)
  })

  it('accepts one mode asked for twice', () => {
    expect(parsed({ C: true, check: 'quiet' }).checkQuiet).toBe(true)
    expect(parsed({ c: true, check: 'diagnose-first' }).check).toBe(true)
  })

  // A bare --check is -c, and --check= names the empty word, which is a
  // prefix of both modes (coreutils 9.7: ambiguous, exit 1). Mirrors
  // test_sort.py.
  it('reads a bare --check as -c and --check= as an ambiguous word', async () => {
    const bare = parsed({ check: true })
    expect([bare.check, bare.checkQuiet]).toEqual([true, false])
    const [, stderr, code] = await run({ stdin: bytes('a\n'), flags: { check: '' } })
    expect(stderr.split('\n')[0]).toBe("sort: ambiguous argument '' for '--check'")
    expect(code).toBe(1)
  })
})

describe('sort -o', () => {
  it('refuses two outputs unless they name one file', async () => {
    const [, stderr, code] = await run({
      stdin: bytes('a\n'),
      flags: { output: [PathSpec.fromStrPath('/data/p1'), PathSpec.fromStrPath('/data/p2')] },
    })
    expect(stderr).toBe('sort: multiple output files specified\n')
    expect(code).toBe(2)
    expect(
      parsed({ output: [PathSpec.fromStrPath('/data/p1'), PathSpec.fromStrPath('/data/p1')] })
        .output?.virtual,
    ).toBe('/data/p1')
    const [, typed] = await run({
      stdin: bytes('a\n'),
      flags: { output: [spec('/data/o', './o'), spec('/data/o', 'o')] },
    })
    expect(typed).toBe('sort: multiple output files specified\n')
  })

  it('refuses the first bad option on the line', async () => {
    const [, first] = await run({
      stdin: bytes('a\n'),
      flags: { output: [PathSpec.fromStrPath('/p1'), PathSpec.fromStrPath('/p2')], key: ['0'] },
    })
    expect(first).toBe('sort: multiple output files specified\n')
    const [, key] = await run({
      stdin: bytes('a\n'),
      flags: { key: ['0'], output: [PathSpec.fromStrPath('/p1'), PathSpec.fromStrPath('/p2')] },
    })
    expect(key).toContain('invalid field specification')
    const [, modes] = await run({
      stdin: bytes('a\n'),
      flags: {
        c: true,
        C: true,
        output: [PathSpec.fromStrPath('/p1'), PathSpec.fromStrPath('/p2')],
      },
    })
    expect(modes).toBe("sort: options '-cC' are incompatible\n")
  })
})

// GNU checks the orderings after its option loop and before -c's operand
// checks and any input. Measured against GNU coreutils 9.7 under LC_ALL=C.
// Mirrors test_sort.py.
describe('sort refuses incompatible orderings where GNU does', () => {
  const MIXED = { numeric_sort: true, general_numeric_sort: true }

  it.each([
    [{ key: ['0'] }, "sort: field number is zero: invalid field specification '0'\n"],
    [{ c: true, C: true }, "sort: options '-cC' are incompatible\n"],
  ])('lets the option loop outrank them (%j)', async (flags, refusal) => {
    const [, stderr, code] = await run({ stdin: bytes('a\n'), flags: { ...MIXED, ...flags } })
    expect(stderr).toBe(refusal)
    expect(code).toBe(2)
  })

  it.each([
    [['/data/a', '/data/b'], { c: true }],
    [['/data/missing'], {}],
  ])('outranks the operands %j', async (paths, flags) => {
    const [, stderr, code] = await run({
      paths: paths.map((path) => spec(path)),
      files: { '/data/missing': enoent('/data/missing') },
      flags: { ...MIXED, ...flags },
    })
    expect(stderr).toBe("sort: options '-gn' are incompatible\n")
    expect(code).toBe(2)
  })
})

describe('sort inputs', () => {
  it('merges without reordering a run under -m', async () => {
    const [single] = await run({
      paths: [spec('/data/in.txt')],
      files: { '/data/in.txt': bytes('b\na\n') },
      flags: { merge: true },
    })
    expect(single).toBe('b\na\n')
    const [two] = await run({
      paths: [spec('/data/s1'), spec('/data/s2')],
      files: { '/data/s1': bytes('c\na\n'), '/data/s2': bytes('b\n') },
      flags: { merge: true },
    })
    expect(two).toBe('b\nc\na\n')
  })
})

describe('sort past one run', () => {
  it('spills sorted runs and merges them in order', async () => {
    // Each record counts its length plus 64 against a run, so this is two.
    const count = Math.ceil(SORT_RUN_BYTES / 64) + 1000
    const values = Array.from({ length: count }, (_, i) => (i * 7919) % count)
    const [out, , code] = await run({
      paths: [spec('/data/in.txt')],
      files: { '/data/in.txt': bytes(values.join('\n')) },
      flags: { numeric_sort: true },
    })
    expect(code).toBe(0)
    expect(out).toBe(Array.from({ length: count }, (_, i) => `${String(i)}\n`).join(''))
  })
})

describe('sort records', () => {
  it('ends each input at its last record', async () => {
    expect(
      await run({
        paths: [spec('/data/a'), spec('/data/b')],
        files: { '/data/a': bytes('c'), '/data/b': bytes('b\na') },
      }),
    ).toEqual(['a\nb\nc\n', '', 0])
    expect(
      await run({
        paths: [spec('/data/a')],
        files: { '/data/a': bytes('b\na') },
        flags: { merge: true },
      }),
    ).toEqual(['b\na\n', '', 0])
  })

  it('hands back bytes that are not UTF-8 unchanged', async () => {
    const ctx = {
      stdin: Uint8Array.of(0xff, 10, 98, 10, 0xc3, 0xa9, 10),
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: { kind: 'ram' } as never,
    } as Context
    const result = await sortGeneric([], ctx, () => {
      throw new Error('paths are empty; the source is stdin')
    })
    if (result === null) throw new Error('sort returned no result')
    expect(await materialize(result[0] ?? new Uint8Array())).toEqual(
      Uint8Array.of(98, 10, 0xc3, 0xa9, 10, 0xff, 10),
    )
  })

  it('names the disordered record under -c', async () => {
    expect(
      await run({
        paths: [spec('/data/a')],
        files: { '/data/a': bytes('a\nc\nb\n') },
        flags: { c: true },
      }),
    ).toEqual(['', 'sort: /data/a:3: disorder: b\n', 1])
  })
})

it('preserves input order for equal keys across multiple merge levels', async () => {
  const paths = Array.from({ length: 40 }, (_, i) => PathSpec.fromStrPath(`/input${String(i)}`))
  const files = Object.fromEntries(
    paths.map((p, i) => [p.virtual, new TextEncoder().encode(`a ${String(i)}\nb ${String(i)}\n`)]),
  )
  const expected = ['a', 'b']
    .flatMap((key) => paths.map((_, i) => `${key} ${String(i)}\n`))
    .join('')
  expect(await run({ paths, files, flags: { merge: true, stable: true, key: ['1,1'] } })).toEqual([
    expected,
    '',
    0,
  ])
})

it('merge retires groups before reading all operands', async () => {
  const live = new Set<ByteSpool>()
  let peak = 0
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the tested spool
  const append = ByteSpool.prototype.append
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the tested spool
  const close = ByteSpool.prototype.close
  const appendSpy = vi.spyOn(ByteSpool.prototype, 'append').mockImplementation(async function (
    this: ByteSpool,
    data,
  ) {
    live.add(this)
    peak = Math.max(peak, live.size)
    await append.call(this, data)
  })
  const closeSpy = vi.spyOn(ByteSpool.prototype, 'close').mockImplementation(async function (
    this: ByteSpool,
  ) {
    await close.call(this)
    live.delete(this)
  })
  const enc = new TextEncoder()
  const lines = Array.from({ length: 1024 }, (_, i) => `x ${String(i).padStart(4, '0')}\n`)
  const paths = lines.map((_, i) => spec(`/f${String(i)}`))
  async function* read(path: PathSpec): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    yield enc.encode(lines[Number(path.virtual.slice(2))])
  }
  try {
    const context = {
      stdin: null,
      flags: { merge: true, stable: true, key: ['1,1'] },
      cwd: PathSpec.fromStrPath('/'),
    } as Context
    const result = await sortGeneric(paths, context, read)
    if (result === null) throw new Error('sort declined')
    expect(DEC.decode(await materialize(result[0]))).toBe(lines.join(''))
    expect(result[1].exitCode).toBe(0)
    expect(peak).toBeLessThan(32)
    expect(live.size).toBe(0)
  } finally {
    appendSpy.mockRestore()
    closeSpy.mockRestore()
  }
})

it.each(['unstarted', 'cancel'])(
  'final merge owns its runs until the consumer closes: %s',
  async (stop) => {
    const stores = new Set<ByteSpool>()
    // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with each tracked spool
    const append = ByteSpool.prototype.append
    // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with each tracked spool
    const read = ByteSpool.prototype.read
    const appendSpy = vi.spyOn(ByteSpool.prototype, 'append').mockImplementation(async function (
      this: ByteSpool,
      data,
    ) {
      stores.add(this)
      await append.call(this, data)
    })
    let restoreRead: (() => void) | undefined
    const controller = new AbortController()
    try {
      const context = {
        stdin: null,
        flags: { merge: true },
        cwd: PathSpec.fromStrPath('/'),
        signal: controller.signal,
      } as Context
      const paths = Array.from({ length: 17 }, (_, i) => spec(`/input${String(i)}`))
      const result = await sortGeneric(paths, context, mergeInput)
      if (result === null || !(result[0] instanceof OutputStream))
        throw new Error('expected merged output')
      const output = result[0]
      expect(result[1].exitCode).toBe(0)
      expect(stores.size).toBe(2)
      expect([...stores].every((s) => !s.closed)).toBe(true)
      if (stop === 'cancel') {
        let entered!: () => void
        let release!: () => void
        const ready = new Promise<void>((r) => {
          entered = r
        })
        const pending = new Promise<void>((r) => {
          release = r
        })
        const readSpy = vi.spyOn(ByteSpool.prototype, 'read').mockImplementation(async function (
          this: ByteSpool,
          at,
          size,
        ) {
          entered()
          await pending
          return read.call(this, at, size)
        })
        restoreRead = () => {
          readSpy.mockRestore()
        }
        const pulling = output.next()
        await ready
        controller.abort()
        release()
        await expect(pulling).rejects.toThrow()
      }
      await output.return()
      expect([...stores].every((s) => s.closed)).toBe(true)
    } finally {
      restoreRead?.()
      appendSpy.mockRestore()
    }
  },
)

it('waits for final merge read errors before writing the output file', async () => {
  const readSpy = vi
    .spyOn(ByteSpool.prototype, 'read')
    .mockRejectedValue(new Error('scratch read failed'))
  const write = vi.fn(() => Promise.resolve())
  try {
    const context = {
      stdin: null,
      flags: { merge: true, output: [spec('/out')] },
      cwd: PathSpec.fromStrPath('/'),
    } as Context
    const paths = Array.from({ length: 17 }, (_, i) => spec(`/input${String(i)}`))
    await expect(sortGeneric(paths, context, mergeInput, write)).rejects.toThrow(
      'scratch read failed',
    )
    expect(write).not.toHaveBeenCalled()
  } finally {
    readSpy.mockRestore()
  }
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_sort.py.
it.each([
  ["printf 'b\\na\\nc\\na\\n' > f; sort f", 'a\na\nb\nc\n', '', 0],
  ["printf 'b\\na\\nc\\na\\n' > f; sort -u f", 'a\nb\nc\n', '', 0],
  ["printf 'b\\na\\nc\\na\\n' > f; sort -r f", 'c\nb\na\na\n', '', 0],
  ["printf '10\\n9\\n100\\n' > f; sort -n f", '9\n10\n100\n', '', 0],
  ["printf '1K\\n2M\\n3\\n' > f; sort -h f", '3\n1K\n2M\n', '', 0],
  ["printf 'b 2\\na 1\\nc 3\\n' > f; sort -k2 f", 'a 1\nb 2\nc 3\n', '', 0],
  ["printf 'b,2\\na,1\\nc,3\\n' > f; sort -t, -k2,2n f", 'a,1\nb,2\nc,3\n', '', 0],
  ["printf 'B\\na\\nC\\n' > f; sort -f f", 'a\nB\nC\n', '', 0],
  ["printf 'b\\na\\n' > f; sort -c f; echo rc=$?", 'rc=1\n', 'sort: f:2: disorder: a\n', 0],
  ["printf 'a\\nb\\n' > f; sort -c f; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'b\\na\\n' > f; sort -C f; echo rc=$?", 'rc=1\n', '', 0],
  ["printf 'b\\na\\n' > f; printf 'c\\nd\\n' > g; sort -m f g", 'b\na\nc\nd\n', '', 0],
  ["printf 'b\\na\\n' > f; sort -o out f; cat out", 'a\nb\n', '', 0],
  ["printf 'v1.10\\nv1.2\\n' > f; sort -V f", 'v1.2\nv1.10\n', '', 0],
  ["printf 'Feb\\nJan\\nMar\\n' > f; sort -M f", 'Jan\nFeb\nMar\n', '', 0],
  ["printf '3\\n1\\n2\\n' > f; sort -s -k1,1 f", '1\n2\n3\n', '', 0],
  ["printf 'b\\0a\\0' > f; sort -z f | od -c | head -1", '0000000   a  \\0   b  \\0\n', '', 0],
  ["printf ' b\\na\\n' > f; sort -b f", 'a\n b\n', '', 0],
  ["printf 'a1\\na10\\na2\\n' > f; sort -d f", 'a1\na10\na2\n', '', 0],
  ["printf '1e3\\n2\\n' > f; sort -g f", '2\n1e3\n', '', 0],
  [
    "printf 'x\\n' > f; sort -k0 f; echo rc=$?",
    'rc=2\n',
    "sort: field number is zero: invalid field specification '0'\n",
    0,
  ],
  ["printf 'x\\n' > f; sort -t ab f; echo rc=$?", 'rc=2\n', "sort: multi-character tab 'ab'\n", 0],
  ['sort nope; echo rc=$?', 'rc=2\n', 'sort: cannot read: nope: No such file or directory\n', 0],
  [
    "printf 'a\\nb\\n' > f; sort -n -M f; echo rc=$?",
    'rc=2\n',
    "sort: options '-Mn' are incompatible\n",
    0,
  ],
  [
    "printf '2\\n1\\n' > f; sort -R --random-source=f f | wc -l",
    '0\n',
    "sort: 'f': end of file\n",
    0,
  ],
  ["printf 'a b\\nc d\\n' > f; sort -k2.1,2.1 -r f", 'c d\na b\n', '', 0],
  ["printf 'aa\\nab\\n' > f; sort -k1.2 f", 'aa\nab\n', '', 0],
  [
    "printf '-1\\n-10\\n2\\n' > f; sort -n f",
    '',
    'bash: line 1: printf: -1: invalid option\nprintf: usage: printf [-v var] format [arguments]\n',
    0,
  ],
  [
    "printf 'b\\n' > f; printf 'a\\n' > g; printf 'f\\0g\\0' > list; sort --files0-from=list",
    'a\nb\n',
    '',
    0,
  ],
  [
    "printf 'b\\n' > f; printf 'f\\0' > list; sort --files0-from=list f; echo rc=$?",
    'rc=2\n',
    "sort: extra operand 'f'\nfile operands cannot be combined with --files0-from\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\n' > f; printf 'a\\n' > g; printf 'f\\0g\\0' | sort --files0-from=-",
    'a\nb\n',
    '',
    0,
  ],
  [
    'mkdir d; sort --files0-from=d; echo rc=$?',
    'rc=2\n',
    "sort: cannot read file names from 'd'\n",
    0,
  ],
  [
    'sort --files0-from=nope; echo rc=$?',
    'rc=2\n',
    'sort: open failed: nope: No such file or directory\n',
    0,
  ],
  [
    "printf '' > list; sort --files0-from=list; echo rc=$?",
    'rc=2\n',
    "sort: no input from 'list'\n",
    0,
  ],
  [
    "printf 'b\\n' > f; printf 'f\\0\\0' > list; sort --files0-from=list; echo rc=$?",
    'rc=2\n',
    'sort: list:2: invalid zero-length file name\n',
    0,
  ],
  [
    "printf -- '-\\0' | sort --files0-from=-; echo rc=$?",
    'rc=2\n',
    "sort: when reading file names from stdin, no file name of '-' allowed\n",
    0,
  ],
  [
    "printf 'b\\n' > f; printf 'f\\0nope\\0' > list; sort --files0-from=list; echo rc=$?",
    'rc=2\n',
    'sort: cannot read: nope: No such file or directory\n',
    0,
  ],
  [
    "printf 'b\\na\\n' > f; sort --batch-size=x f; echo rc=$?",
    'rc=2\n',
    "sort: invalid --batch-size argument 'x'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' > f; sort --batch-size=1 f; echo rc=$?",
    'rc=2\n',
    "sort: invalid --batch-size argument '1'\nsort: minimum --batch-size argument is '2'\n",
    0,
  ],
  [
    "printf 'b\\n' > f; printf 'a\\n' > g; printf 'c\\n' > h; sort --batch-size=2 -m f g h",
    'a\nb\nc\n',
    '',
    0,
  ],
  [
    "printf 'b\\na\\n' > f; sort --compress-program=gzip --compress-program=xz f; echo rc=$?",
    'rc=2\n',
    'sort: multiple compress programs specified\n',
    0,
  ],
  ["printf 'b\\na\\n' > f; sort --compress-program=gzip f", 'a\nb\n', '', 0],
  [
    "for i in $(seq 1 20); do printf '%s\\n' $i > f$i; done; sort -m -n f*",
    '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n',
    '',
    0,
  ],
  [
    "for i in $(seq 1 40); do printf '%s\\n' $((40 - i)) > f$i; done; sort -n f* | head -3",
    '0\n1\n2\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; printf 'b\\n' > g; sort -c f g; echo rc=$?",
    'rc=2\n',
    "sort: extra operand 'g' not allowed with -c\n",
    0,
  ],
  ["printf 'a\\na\\n' > f; sort -cu f; echo rc=$?", 'rc=1\n', 'sort: f:2: disorder: a\n', 0],
  ["printf 'a\\nb\\n' > f; sort -cu f; echo rc=$?", 'rc=0\n', '', 0],
  ["printf 'b\\na\\n' > f; sort -o f f; cat f", 'a\nb\n', '', 0],
  [
    "printf 'b\\na\\n' > f; sort -o g -o h f; echo rc=$?",
    'rc=2\n',
    'sort: multiple output files specified\n',
    0,
  ],
  ["printf 'b 1\\na 2\\n' > f; sort -k2nr f", 'a 2\nb 1\n', '', 0],
  ["printf 'b 1\\na 2\\na 1\\n' > f; sort -k1,1 -k2n f", 'a 1\na 2\nb 1\n', '', 0],
  ["printf 'b\\na\\n' > f; sort -t '' f; echo rc=$?", 'rc=2\n', 'sort: empty tab\n', 0],
  ["printf 'b\\na\\n' > f; sort --check=quiet f; echo rc=$?", 'rc=1\n', '', 0],
  ["printf 'b\\na\\n' > f; sort --check=silent f; echo rc=$?", 'rc=1\n', '', 0],
  [
    "printf 'b\\na\\n' > f; sort --check=diagnose-first f; echo rc=$?",
    'rc=1\n',
    'sort: f:2: disorder: a\n',
    0,
  ],
  [
    "printf 'b\\na\\n' > f; sort --check=bogus f; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--check'\nValid arguments are:\n  - 'quiet', 'silent'\n  - 'diagnose-first'\nTry 'sort --help' for more information.\n",
    0,
  ],
  ["printf '1k\\n1K\\n1M\\n1G\\n' > f; sort -h f", '1K\n1k\n1M\n1G\n', '', 0],
  [
    "printf 'b\\001x\\na\\n' > f; sort -i f | od -c | head -2",
    '0000000   a  \\n   b 001   x  \\n\n0000006\n',
    '',
    0,
  ],
  ["printf 'Jan\\nMar\\nFeb\\n' > f; sort -M -r f", 'Mar\nFeb\nJan\n', '', 0],
  ["printf 'b\\na\\n' > f; printf 'c\\n' | sort - f", 'a\nb\nc\n', '', 0],
  [
    "printf 'b\\n' > f; sort f nope; echo rc=$?",
    'rc=2\n',
    'sort: cannot read: nope: No such file or directory\n',
    0,
  ],
  ['mkdir d; sort d; echo rc=$?', 'rc=2\n', 'sort: read failed: d: Is a directory\n', 0],
  ["printf 'a b\\na c\\n' > f; sort -u -k1,1 f", 'a b\n', '', 0],
  [
    "printf 'b\\na\\n' > f; sort -z -o g f; od -c g | head -1",
    '0000000   b  \\n   a  \\n  \\0\n',
    '',
    0,
  ],
  [
    "printf 'b\\na\\n' > f; sort -k 1.x f; echo rc=$?",
    'rc=2\n',
    "sort: invalid number after '.': invalid count at start of 'x'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' > f; sort -k 1,x f; echo rc=$?",
    'rc=2\n',
    "sort: invalid number after ',': invalid count at start of 'x'\n",
    0,
  ],
  ["printf 'b\\na\\n' > f; sort -k 1b f", 'a\nb\n', '', 0],
  ["printf 'b\\na\\n' > f; sort -k 1.2b,1.3 f", 'a\nb\n', '', 0],
  ["printf 'b\\na\\n' > f; sort -nr -k1 f", 'b\na\n', '', 0],
  ["printf '3\\n1\\n2\\n' > f; sort -n -u f", '1\n2\n3\n', '', 0],
  ["printf '1.5\\n1.25\\n' > f; sort -g -r f", '1.5\n1.25\n', '', 0],
  ["printf 'nan\\n1\\ninf\\n-inf\\n' > f; sort -g f", 'nan\n-inf\n1\ninf\n', '', 0],
  ["printf 'b\\na\\n' > f; sort --reverse --unique f", 'b\na\n', '', 0],
  ["printf 'b\\na\\n' > f; sort --field-separator=, --key=1 f", 'a\nb\n', '', 0],
  [
    "printf 'b\\na\\n' > f; sort --zero-terminated f | od -c | head -1",
    '0000000   b  \\n   a  \\n  \\0\n',
    '',
    0,
  ],
  [
    "printf 'a\\n' > f; sort -m f nope; echo rc=$?",
    'rc=2\n',
    'sort: cannot read: nope: No such file or directory\n',
    0,
  ],
  [
    "printf 'b\\na\\n' > f; printf 'c\\n' > g; sort -m -c f g; echo rc=$?",
    'rc=2\n',
    "sort: extra operand 'g' not allowed with -c\n",
    0,
  ],
  [
    "printf 'b\\na\\n' > f; sort --random-sort --random-source=nope f; echo rc=$?",
    'rc=2\n',
    'sort: open failed: nope: No such file or directory\n',
    0,
  ],
  ["printf 'b\\na\\n' > f; sort -R f | sort", 'a\nb\n', '', 0],
  ["printf 'b\\na\\n' > f; sort -fu f", 'a\nb\n', '', 0],
  ["printf 'B\\nb\\na\\n' > f; sort -f -u f", 'a\nB\n', '', 0],
  ["printf '10\\n9\\n' > f; sort -V -r f", '10\n9\n', '', 0],
  ["printf 'a\\n' > f; sort -s f", 'a\n', '', 0],
  ["printf 'a,b\\nc,d\\n' > f; sort -t, -k2r f", 'c,d\na,b\n', '', 0],
  ["printf 'x\\n' > f; sort -k2,1 f; echo rc=$?", 'x\nrc=0\n', '', 0],
  [
    "printf 'x\\n' > f; sort -o nope/out f; echo rc=$?",
    'rc=2\n',
    'sort: open failed: nope/out: No such file or directory\n',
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

// Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_sort.py.
it.each([
  [
    [
      ['write', '/d/o', 'EACCES'],
      ['create', '/d/o', 'EACCES'],
    ],
    "mkdir d; printf 'b\\na\\n' > f; sort -o d/o f; echo rc=$?",
    'rc=2\n',
    'sort: open failed: d/o: Permission denied\n',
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
