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
  env?: Context['env']
}

async function run(r: Run): Promise<[string, string, number]> {
  const ctx = {
    stdin: r.stdin ?? null,
    flags: r.flags ?? {},
    cwd: PathSpec.fromStrPath('/'),
    vfs: { kind: 'ram' } as never,
    env: r.env,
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

it.each(['unstarted', 'drained'])(
  '--debug warns and releases the records, read or not: %s',
  async (stop) => {
    const stores = new Set<ByteSpool>()
    // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with each tracked spool
    const append = ByteSpool.prototype.append
    const appendSpy = vi.spyOn(ByteSpool.prototype, 'append').mockImplementation(async function (
      this: ByteSpool,
      data,
    ) {
      stores.add(this)
      await append.call(this, data)
    })
    try {
      const context = {
        stdin: null,
        flags: { merge: true, debug: true },
        cwd: PathSpec.fromStrPath('/'),
      } as Context
      const paths = Array.from({ length: 17 }, (_, i) => spec(`/input${String(i)}`))
      const result = await sortGeneric(paths, context, mergeInput)
      if (result === null || !(result[0] instanceof OutputStream))
        throw new Error('expected marked output')
      const [output, io] = result
      expect(io.stderr).toBeNull()
      expect(stores.size).toBe(2)
      expect([...stores].every((s) => !s.closed)).toBe(true)
      if (stop === 'drained') {
        expect(DEC.decode(await materialize(output))).toBe('a\n_\n'.repeat(17))
      }
      await output.return()
      expect([...stores].every((s) => s.closed)).toBe(true)
      expect([DEC.decode(io.stderr as Uint8Array), io.exitCode]).toEqual([
        'sort: text ordering performed using simple byte comparison\n',
        0,
      ])
    } finally {
      appendSpy.mockRestore()
    }
  },
)

it('--debug warns ahead of the input that fails', async () => {
  expect(
    await run({
      paths: [spec('/nofile')],
      files: { '/nofile': enoent('/nofile') },
      flags: { debug: true, key: ['2,2n'] },
      env: { LC_ALL: 'C.UTF-8', HOME: '/root' },
    }),
  ).toEqual([
    '',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\n' +
      'sort: numbers use ‘.’ as a decimal point in this locale\n' +
      'sort: cannot read: /nofile: No such file or directory\n',
    2,
  ])
})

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
  ["printf 'b\\na\\n' | sort -T /tmp; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -T /nonexistent; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -T; echo rc=$?",
    'rc=2\n',
    "sort: option requires an argument -- 'T'\nTry 'sort --help' for more information.\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort --temporary-directory=/tmp; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort --temporary-directory /tmp; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -T /tmp -T /var/tmp; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -T ''; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -T/tmp; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort --temp=/tmp; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=numeric; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=general-numeric; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  ["printf '1K\\n1M\\n2\\n' | sort --sort=human-numeric; echo rc=$?", '2\n1K\n1M\nrc=0\n', '', 0],
  ["printf 'feb\\njan\\n' | sort --sort=month; echo rc=$?", 'jan\nfeb\nrc=0\n', '', 0],
  ["printf 'b\\na\\nc\\n' | sort --sort=random | sort; echo rc=$?", 'a\nb\nc\nrc=0\n', '', 0],
  ["printf 'v1.10\\nv1.9\\n' | sort --sort=version; echo rc=$?", 'v1.9\nv1.10\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=n; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=g; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=nu; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  [
    "printf '10\\n9\\n' | sort --sort=bogus; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf '10\\n9\\n' | sort --sort; echo rc=$?",
    'rc=2\n',
    "sort: option '--sort' requires an argument\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf '10\\n9\\n' | sort --sort=; echo rc=$?",
    'rc=1\n',
    "sort: ambiguous argument '' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  ["printf '10\\n9\\n' | sort --sort numeric; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  [
    "printf '10\\n9\\n' | sort --sort=numeric --sort=month; echo rc=$?",
    'rc=2\n',
    "sort: options '-Mn' are incompatible\n",
    0,
  ],
  ["printf '10\\n9\\n' | sort -n --sort=numeric; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  [
    "printf '10\\n9\\n' | sort -n --sort=month; echo rc=$?",
    'rc=2\n',
    "sort: options '-Mn' are incompatible\n",
    0,
  ],
  ["printf '10\\n9\\n' | sort --sort=numeric -r; echo rc=$?", '10\n9\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=h; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=m; echo rc=$?", '10\n9\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=r | sort -n; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=v; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=general; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --sort=human; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  ["printf '10\\n9\\n' | sort --so=numeric; echo rc=$?", '9\n10\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort --compress-program=cat; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort --batch-size=4; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort --batch-size=1; echo rc=$?",
    'rc=2\n',
    "sort: invalid --batch-size argument '1'\nsort: minimum --batch-size argument is '2'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort --parallel=2; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 1M; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort --buffer-size=10%; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S x; echo rc=$?", 'rc=2\n', "sort: invalid -S argument 'x'\n", 0],
  ["printf 'b\\na\\n' | sort -S 0; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 1b; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 10%; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 101%; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 1K; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 1Q; echo rc=$?", 'rc=2\n', "sort: -S argument '1Q' too large\n", 0],
  ["printf 'b\\na\\n' | sort -S ''; echo rc=$?", 'rc=2\n', "sort: invalid -S argument ''\n", 0],
  [
    "printf 'b\\na\\n' | sort -S; echo rc=$?",
    'rc=2\n',
    "sort: option requires an argument -- 'S'\nTry 'sort --help' for more information.\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S -1; echo rc=$?", 'rc=2\n', "sort: invalid -S argument '-1'\n", 0],
  [
    "printf 'b\\na\\n' | sort -S 1KiB; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1KiB'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S 99999999999999999999999; echo rc=$?",
    'rc=2\n',
    "sort: -S argument '99999999999999999999999' too large\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S 1 -S x; echo rc=$?",
    'rc=2\n',
    "sort: invalid -S argument 'x'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort --buffer-size=1M; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort --buf=1M; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort --parallel=0; echo rc=$?",
    'rc=2\n',
    'sort: number in parallel must be nonzero\n',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel=x; echo rc=$?",
    'rc=2\n',
    "sort: invalid --parallel argument 'x'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel=-1; echo rc=$?",
    'rc=2\n',
    "sort: invalid --parallel argument '-1'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort --parallel=1; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort --parallel=99999999999999999999; echo rc=$?",
    'rc=2\n',
    'sort: memory exhausted\n',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel; echo rc=$?",
    'rc=2\n',
    "sort: option '--parallel' requires an argument\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel=; echo rc=$?",
    'rc=2\n',
    "sort: invalid --parallel argument ''\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort --parallel 2; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort --par=2; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -T /tmp -S 1M --parallel=2 --sort=numeric; echo rc=$?",
    'a\nb\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --sort=bogus -S x; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S x --sort=bogus; echo rc=$?",
    'rc=2\n',
    "sort: invalid -S argument 'x'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel=0 -S x; echo rc=$?",
    'rc=2\n',
    'sort: number in parallel must be nonzero\n',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S x --parallel=0; echo rc=$?",
    'rc=2\n',
    "sort: invalid -S argument 'x'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -t ab --sort=bogus; echo rc=$?",
    'rc=2\n',
    "sort: multi-character tab 'ab'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --sort=bogus -t ab; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -k 0 --sort=bogus; echo rc=$?",
    'rc=2\n',
    "sort: field number is zero: invalid field specification '0'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --batch-size=1 --sort=bogus; echo rc=$?",
    'rc=2\n',
    "sort: invalid --batch-size argument '1'\nsort: minimum --batch-size argument is '2'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --sort=bogus --batch-size=1; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S x --batch-size=1; echo rc=$?",
    'rc=2\n',
    "sort: invalid -S argument 'x'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --batch-size=1 -S x; echo rc=$?",
    'rc=2\n',
    "sort: invalid --batch-size argument '1'\nsort: minimum --batch-size argument is '2'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S 1E; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 15E; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -S 16E; echo rc=$?",
    'rc=2\n',
    "sort: -S argument '16E' too large\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S 1Z; echo rc=$?", 'rc=2\n', "sort: -S argument '1Z' too large\n", 0],
  ["printf 'b\\na\\n' | sort -S 1Y; echo rc=$?", 'rc=2\n', "sort: -S argument '1Y' too large\n", 0],
  ["printf 'b\\na\\n' | sort -S 1R; echo rc=$?", 'rc=2\n', "sort: -S argument '1R' too large\n", 0],
  ["printf 'b\\na\\n' | sort -S 1k; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -S 1KB; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1KB'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S 1kB; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1kB'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S 1.5M; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1.5M'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S ' 1'; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -S '1 '; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1 '\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S +1; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -S 0x10; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '0x10'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S 1%%; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1%%'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S 1bb; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1bb'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S %; echo rc=$?", 'rc=2\n', "sort: invalid -S argument '%'\n", 0],
  ["printf 'b\\na\\n' | sort -S K; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 1m; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 1g; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -S 1B; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1B'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S 1T; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 1P; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 18446744073709551615b; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -S 18446744073709551616b; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '18446744073709551616b'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S 18014398509481983; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -S 18014398509481984; echo rc=$?",
    'rc=2\n',
    "sort: -S argument '18014398509481984' too large\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S 1MiB; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1MiB'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S 1Mx; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1Mx'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S 1x; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1x'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S 01; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -S 99999999999999999999999%; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '99999999999999999999999%'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel=18446744073709551615; echo rc=$?",
    'rc=2\n',
    'sort: memory exhausted\n',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel=18446744073709551616; echo rc=$?",
    'rc=2\n',
    'sort: memory exhausted\n',
    0,
  ],
  ["printf 'b\\na\\n' | sort --parallel=1000000; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort --parallel=+2; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort --parallel=' 2'; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort --parallel=2x; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in --parallel argument '2x'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel=2K; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in --parallel argument '2K'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort --parallel=02; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort --parallel=0x2; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in --parallel argument '0x2'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel=00; echo rc=$?",
    'rc=2\n',
    'sort: number in parallel must be nonzero\n',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --batch-size=x --sort=bogus; echo rc=$?",
    'rc=2\n',
    "sort: invalid --batch-size argument 'x'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --compress-program=a --compress-program=b --sort=bogus; echo rc=$?",
    'rc=2\n',
    'sort: multiple compress programs specified\n',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --sort=bogus --compress-program=a --compress-program=b; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --temporary-directory; echo rc=$?",
    'rc=2\n',
    "sort: option '--temporary-directory' requires an argument\nTry 'sort --help' for more information.\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S '1t'; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort -S '1p'; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1p'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S '1e'; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1e'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S '1z'; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1z'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S '1y'; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1y'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S '1q'; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1q'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S '1r'; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1r'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S '1G'; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S '1M'; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S '1K'; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S '0K'; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S '0%'; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S 'b'; echo rc=$?", 'rc=2\n', "sort: invalid -S argument 'b'\n", 0],
  [
    "printf 'b\\na\\n' | sort -S '1bK'; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1bK'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S ' '; echo rc=$?", 'rc=2\n', "sort: invalid -S argument ' '\n", 0],
  ["printf 'b\\na\\n' | sort -S '+'; echo rc=$?", 'rc=2\n', "sort: invalid -S argument '+'\n", 0],
  ["printf 'b\\na\\n' | sort -S '+K'; echo rc=$?", 'rc=2\n', "sort: invalid -S argument '+K'\n", 0],
  [
    "printf 'b\\na\\n' | sort -S '1 K'; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1 K'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -S '100%'; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  ["printf 'b\\na\\n' | sort -S '0b'; echo rc=$?", 'a\nb\nrc=0\n', '', 0],
  [
    "printf 'b\\na\\n' | sort --sort=bogus -S; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --sort=numeric -S; echo rc=$?",
    'rc=2\n',
    "sort: option requires an argument -- 'S'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --check=bogus -S; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--check'\nValid arguments are:\n  - 'quiet', 'silent'\n  - 'diagnose-first'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --check=quiet -S; echo rc=$?",
    'rc=2\n',
    "sort: option requires an argument -- 'S'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --sort=bogus --nope; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --nope --sort=bogus; echo rc=$?",
    'rc=2\n',
    "sort: unrecognized option '--nope'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --sort=bogus --sort; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --sort=bogus --s; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --check=bogus --debug=x; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--check'\nValid arguments are:\n  - 'quiet', 'silent'\n  - 'diagnose-first'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --sort=bogus -x; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --sort= -S; echo rc=$?",
    'rc=1\n',
    "sort: ambiguous argument '' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --so=bogus -S; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -cCS; echo rc=$?",
    'rc=2\n',
    "sort: options '-cC' are incompatible\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -cCx; echo rc=$?",
    'rc=2\n',
    "sort: options '-cC' are incompatible\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -c -C -S; echo rc=$?",
    'rc=2\n',
    "sort: options '-cC' are incompatible\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -g -n -S; echo rc=$?",
    'rc=2\n',
    "sort: option requires an argument -- 'S'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -gn --nope; echo rc=$?",
    'rc=2\n',
    "sort: unrecognized option '--nope'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -t ab --nope; echo rc=$?",
    'rc=2\n',
    "sort: multi-character tab 'ab'\n",
    0,
  ],
  ["printf 'b\\na\\n' | sort -t a -t b -S; echo rc=$?", 'rc=2\n', 'sort: incompatible tabs\n', 0],
  [
    "printf 'b\\na\\n' | sort -k 0 --nope; echo rc=$?",
    'rc=2\n',
    "sort: field number is zero: invalid field specification '0'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -k1,1 -kx -S; echo rc=$?",
    'rc=2\n',
    "sort: invalid number at field start: invalid count at start of 'x'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -o a -o b --nope; echo rc=$?",
    'rc=2\n',
    'sort: multiple output files specified\n',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel=0 -S; echo rc=$?",
    'rc=2\n',
    'sort: number in parallel must be nonzero\n',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --parallel=18446744073709551616 -S; echo rc=$?",
    'rc=2\n',
    "sort: option requires an argument -- 'S'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -S 1x -S; echo rc=$?",
    'rc=2\n',
    "sort: invalid suffix in -S argument '1x'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --batch-size=1 -S; echo rc=$?",
    'rc=2\n',
    "sort: invalid --batch-size argument '1'\nsort: minimum --batch-size argument is '2'\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --compress-program=a --compress-program=b -S; echo rc=$?",
    'rc=2\n',
    'sort: multiple compress programs specified\n',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --random-source=a --random-source=b --nope; echo rc=$?",
    'rc=2\n',
    'sort: multiple random sources specified\n',
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --files0-from=/nonexistent --sort=bogus -S; echo rc=$?",
    'rc=1\n',
    "sort: invalid argument 'bogus' for '--sort'\nValid arguments are:\n  - 'general-numeric'\n  - 'human-numeric'\n  - 'month'\n  - 'numeric'\n  - 'random'\n  - 'version'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort --debug -o x -S; echo rc=$?",
    'rc=2\n',
    "sort: option requires an argument -- 'S'\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'b\\na\\n' | sort -c a b --nope; echo rc=$?",
    'rc=2\n',
    "sort: unrecognized option '--nope'\nTry 'sort --help' for more information.\n",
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

// Outputs from sort 9.7 (debian:stable-slim).
it.each([
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nc 1\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2; echo rc=$?",
    'c 1\n __\n___\na 10\n ___\n____\nb 2\n __\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2n; echo rc=$?",
    'c 1\n  _\n___\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2,2n; echo rc=$?",
    'c 1\n  _\n___\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nc 1\n^ no match for key\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2,2n -k1,1; echo rc=$?",
    'c 1\n  _\n_\n___\nb 2\n  _\n_\n___\na 10\n  __\n_\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 2; consider also specifying 'b'\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -s -k2,2n; echo rc=$?",
    'c 1\n  _\nb 2\n  _\na 10\n  __\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -u -k2,2n; echo rc=$?",
    'c 1\n  _\nb 2\n  _\na 10\n  __\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -r; echo rc=$?",
    'c 1\n___\nb 2\n___\na 10\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2,2nr; echo rc=$?",
    'a 10\n  __\n____\nb 2\n  _\n___\nc 1\n  _\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -r -k2,2n; echo rc=$?",
    'c 1\n  _\n___\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\nsort: option '-r' only applies to last-resort comparison\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k1,1 -r; echo rc=$?",
    'c 1\n_\n___\nb 2\n_\n___\na 10\n_\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k1,1r -n; echo rc=$?",
    'c 1\n_\n___\nb 2\n_\n___\na 10\n_\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\nsort: option '-n' is ignored\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k3; echo rc=$?",
    'a 10\n    ^ no match for key\n____\nb 2\n   ^ no match for key\n___\nc 1\n   ^ no match for key\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2,1; echo rc=$?",
    'a 10\n ^ no match for key\n____\nb 2\n ^ no match for key\n___\nc 1\n ^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\nsort: key 1 has zero width and will be ignored\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k1.5; echo rc=$?",
    'a 10\n    ^ no match for key\n____\nb 2\n   ^ no match for key\n___\nc 1\n   ^ no match for key\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k1.2,1.3; echo rc=$?",
    'a 10\n __\n____\nc 1\n __\n___\nb 2\n __\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2b; echo rc=$?",
    'c 1\n  _\n___\na 10\n  __\n____\nb 2\n  _\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -b -k2; echo rc=$?",
    'c 1\n  _\n___\na 10\n  __\n____\nb 2\n  _\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -t' ' -k2; echo rc=$?",
    'c 1\n  _\n___\na 10\n  __\n____\nb 2\n  _\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -t' ' -k2n; echo rc=$?",
    'c 1\n  _\n___\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b\\t2\\na\\t10\\nc\\t1\\n' | sort --debug -k2n; echo rc=$?",
    'c>1\n  _\n___\nb>2\n  _\n___\na>10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b\\t2\\na\\t10\\nc\\t1\\n' | sort --debug; echo rc=$?",
    'a>10\n____\nb>2\n___\nc>1\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b\\t2\\na\\t10\\nc\\t1\\n' | sort --debug -t\"$(printf '\\t')\" -k2,2; echo rc=$?",
    'c>1\n  _\n___\na>10\n  __\n____\nb>2\n  _\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf '  b  2\\n a 10\\nc 1\\n' | sort --debug -k2; echo rc=$?",
    '  b  2\n   ___\n______\nc 1\n __\n___\n a 10\n  ___\n_____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf '  b  2\\n a 10\\nc 1\\n' | sort --debug -k2n; echo rc=$?",
    'c 1\n  _\n___\n  b  2\n     _\n______\n a 10\n   __\n_____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '  b  2\\n a 10\\nc 1\\n' | sort --debug -n; echo rc=$?",
    '  b  2\n  ^ no match for key\n______\n a 10\n ^ no match for key\n_____\nc 1\n^ no match for key\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '  b  2\\n a 10\\nc 1\\n' | sort --debug -b; echo rc=$?",
    ' a 10\n ____\n_____\n  b  2\n  ____\n______\nc 1\n___\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf '1.5\\n-2\\n+3\\n 1e3\\n0x10\\nabc\\n\\n1,000\\n' | sort --debug -n; echo rc=$?",
    '-2\n__\n__\n\n^ no match for key\n^ no match for key\n+3\n^ no match for key\n__\n0x10\n_\n____\nabc\n^ no match for key\n___\n 1e3\n _\n____\n1,000\n_\n_____\n1.5\n___\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '1.5\\n-2\\n+3\\n 1e3\\n0x10\\nabc\\n\\n1,000\\n' | sort --debug -g; echo rc=$?",
    '\n^ no match for key\n^ no match for key\nabc\n^ no match for key\n___\n-2\n__\n__\n1,000\n_\n_____\n1.5\n___\n___\n+3\n__\n__\n0x10\n____\n____\n 1e3\n ___\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '1.5\\n-2\\n+3\\n 1e3\\n0x10\\nabc\\n\\n1,000\\n' | sort --debug -h; echo rc=$?",
    '-2\n__\n__\n\n^ no match for key\n^ no match for key\n+3\n^ no match for key\n__\n0x10\n_\n____\nabc\n^ no match for key\n___\n 1e3\n _\n____\n1,000\n_\n_____\n1.5\n___\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '1K\\n2M\\n3G\\n10\\n1Ki\\n1.5K\\n-1K\\nK\\n' | sort --debug -h; echo rc=$?",
    '-1K\n___\n___\nK\n^ no match for key\n_\n10\n__\n__\n1K\n__\n__\n1Ki\n__\n___\n1.5K\n____\n____\n2M\n__\n__\n3G\n__\n__\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'jan\\nFEB\\n mar\\nxyz\\nDecember\\n' | sort --debug -M; echo rc=$?",
    'xyz\n^ no match for key\n___\njan\n___\n___\nFEB\n___\n___\n mar\n ___\n____\nDecember\n___\n________\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a1\\na10\\na2\\n' | sort --debug -V; echo rc=$?",
    'a1\n__\n__\na2\n__\n__\na10\n___\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a-b\\nA b\\na_c\\n' | sort --debug -d; echo rc=$?",
    'A b\n___\n___\na-b\n___\n___\na_c\n___\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a-b\\nA b\\na_c\\n' | sort --debug -f; echo rc=$?",
    'A b\n___\n___\na-b\n___\n___\na_c\n___\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a-b\\nA b\\na_c\\n' | sort --debug -i; echo rc=$?",
    'A b\n___\n___\na-b\n___\n___\na_c\n___\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a-b\\nA b\\na_c\\n' | sort --debug -df; echo rc=$?",
    'A b\n___\n___\na-b\n___\n___\na_c\n___\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'x.5.y\\nx.10.y\\n' | sort --debug -t. -k2n; echo rc=$?",
    'x.5.y\n  __\n_____\nx.10.y\n  ___\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: field separator '.' is treated as a decimal point in numbers\n",
    0,
  ],
  [
    "printf 'x.5.y\\nx.10.y\\n' | sort --debug -t. -k2,2n; echo rc=$?",
    'x.5.y\n  _\n_____\nx.10.y\n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'x.5.y\\nx.10.y\\n' | sort --debug -t. -k2,2g; echo rc=$?",
    'x.5.y\n  _\n_____\nx.10.y\n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'x-5-y\\nx-10-y\\n' | sort --debug -t- -k2n; echo rc=$?",
    'x-5-y\n  _\n_____\nx-10-y\n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: field separator '-' is treated as a minus sign in numbers\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'x-5-y\\nx-10-y\\n' | sort --debug -t- -k2,2n; echo rc=$?",
    'x-5-y\n  _\n_____\nx-10-y\n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'x,5,y\\nx,10,y\\n' | sort --debug -t, -k2n; echo rc=$?",
    'x,5,y\n  _\n_____\nx,10,y\n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'x+5+y\\nx+10+y\\n' | sort --debug -t+ -k2g; echo rc=$?",
    'x+5+y\n  _\n_____\nx+10+y\n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: field separator '+' is treated as a plus sign in numbers\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'x5y\\nx10y\\n' | sort --debug -t5 -k2n; echo rc=$?",
    'x10y\n    ^ no match for key\n____\nx5y\n  ^ no match for key\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1n -k2n; echo rc=$?",
    'b 2\n^ no match for key\n  _\n___\na 10\n^ no match for key\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: key 2 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1n -k2,2n; echo rc=$?",
    'b 2\n^ no match for key\n  _\n___\na 10\n^ no match for key\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2n,2; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,2n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,2; echo rc=$?",
    'a 10\n____\n____\nb 2\n___\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -b; echo rc=$?",
    'a 10\n_\n____\nb 2\n_\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1n -b -d -f -i -r; echo rc=$?",
    'b 2\n^ no match for key\n___\na 10\n^ no match for key\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\nsort: options '-bdf' are ignored\nsort: option '-r' only applies to last-resort comparison\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -g -h -M -R -V; echo rc=$?",
    'rc=2\n',
    "sort: options '-ghMRV' are incompatible\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -s -r; echo rc=$?",
    'b 2\n_\na 10\n_\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -u -r; echo rc=$?",
    'b 2\n_\na 10\n_\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1b,1; echo rc=$?",
    'a 10\n_\n____\nb 2\n_\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1b; echo rc=$?",
    'a 10\n_\n____\nb 2\n_\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2,2; echo rc=$?",
    'a 10\n ___\n____\nb 2\n __\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2b,2; echo rc=$?",
    'a 10\n  __\n____\nb 2\n  _\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2,2b; echo rc=$?",
    'a 10\n ___\n____\nb 2\n __\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2.1,2.2; echo rc=$?",
    'a 10\n __\n____\nb 2\n __\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1.1,1.1; echo rc=$?",
    'a 10\n_\n____\nb 2\n_\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1.2; echo rc=$?",
    'a 10\n ___\n____\nb 2\n __\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1.0; echo rc=$?",
    'a 10\n_\n____\nb 2\n_\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2.3,2.1; echo rc=$?",
    'a 10\n   ^ no match for key\n____\nb 2\n   ^ no match for key\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -c; echo rc=$?",
    'rc=2\n',
    "sort: options '-c --debug' are incompatible\n",
    0,
  ],
  [
    "printf 'a 10\\nb 2\\n' | sort --debug -c; echo rc=$?",
    'rc=2\n',
    "sort: options '-c --debug' are incompatible\n",
    0,
  ],
  [
    "printf 'a 10\\nb 2\\n' | sort --debug -C; echo rc=$?",
    'rc=2\n',
    "sort: options '-C --debug' are incompatible\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -c -k2n; echo rc=$?",
    'rc=2\n',
    "sort: options '-c --debug' are incompatible\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -m; echo rc=$?",
    'b 2\n___\na 10\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -z | tr '\\0' '@'; echo rc=$?",
    'b 2\na 10\n\n_______\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\0a 10\\0' | sort --debug -z | tr '\\0' '@'; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -o out; cat out; echo rc=$?",
    'rc=1\n',
    "sort: options '-o --debug' are incompatible\ncat: out: No such file or directory\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' > f; sort --debug f; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' > f; sort --debug -k2n f f; echo rc=$?",
    'b 2\n  _\n___\nb 2\n  _\n___\na 10\n  __\n____\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10' | sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf '' | sort --debug; echo rc=$?",
    'rc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf '\\n\\n' | sort --debug; echo rc=$?",
    '\n^ no match for key\n\n^ no match for key\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf '\\n\\n' | sort --debug -k1; echo rc=$?",
    '\n^ no match for key\n^ no match for key\n\n^ no match for key\n^ no match for key\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf '\\n\\n' | sort --debug -n; echo rc=$?",
    '\n^ no match for key\n^ no match for key\n\n^ no match for key\n^ no match for key\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '\\303\\251a 2\\nzz 1\\n' | sort --debug -k2n; echo rc=$?",
    'zz 1\n   _\n____\néa 2\n    _\n_____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '\\303\\251a 2\\nzz 1\\n' | sort --debug; echo rc=$?",
    'zz 1\n____\néa 2\n_____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a\\tb\\tc\\n' | sort --debug -k2; echo rc=$?",
    'a>b>c\n ____\n_____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'a\\tb\\tc\\n' | sort --debug -k2,2; echo rc=$?",
    'a>b>c\n __\n_____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'a \\tb\\n' | sort --debug -k2; echo rc=$?",
    'a >b\n ___\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf '  12  \\n 3\\n' | sort --debug -n; echo rc=$?",
    ' 3\n _\n__\n  12  \n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '  12  \\n 3\\n' | sort --debug -k1n; echo rc=$?",
    ' 3\n _\n__\n  12  \n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '  12  \\n 3\\n' | sort --debug -k1,1n; echo rc=$?",
    ' 3\n _\n__\n  12  \n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '  12  \\n 3\\n' | sort --debug -k1bn; echo rc=$?",
    ' 3\n _\n__\n  12  \n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '  12  \\n 3\\n' | sort --debug -k1g; echo rc=$?",
    ' 3\n _\n__\n  12  \n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '  12  \\n 3\\n' | sort --debug -k1h; echo rc=$?",
    ' 3\n _\n__\n  12  \n  __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '  12  \\n 3\\n' | sort --debug -k1M; echo rc=$?",
    '  12  \n  ^ no match for key\n______\n 3\n ^ no match for key\n__\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf ' -12abc\\n- 3\\n--4\\n.5\\n-.5\\n1.\\n1..2\\n' | sort --debug -n; echo rc=$?",
    ' -12abc\n ___\n_______\n-.5\n___\n___\n- 3\n^ no match for key\n___\n--4\n^ no match for key\n___\n.5\n__\n__\n1.\n__\n__\n1..2\n__\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf ' -12abc\\n- 3\\n--4\\n.5\\n-.5\\n1.\\n1..2\\n' | sort --debug -g; echo rc=$?",
    '- 3\n^ no match for key\n___\n--4\n^ no match for key\n___\n -12abc\n ___\n_______\n-.5\n___\n___\n.5\n__\n__\n1.\n__\n__\n1..2\n__\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'inf\\n-inf\\nnan\\n1e\\n1e+\\n0x1p3\\n INFINITY\\nnanx\\n' | sort --debug -g; echo rc=$?",
    'nan\n___\n___\nnanx\n___\n____\n-inf\n____\n____\n1e\n_\n__\n1e+\n_\n___\n0x1p3\n_____\n_____\n INFINITY\n ________\n_________\ninf\n___\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '1k\\n1K\\n1 K\\n1Kx\\n1E\\n1.5.5K\\n' | sort --debug -h; echo rc=$?",
    '1 K\n_\n___\n1.5.5K\n___\n______\n1K\n__\n__\n1Kx\n__\n___\n1k\n__\n__\n1E\n__\n__\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k 2n -k 1; echo rc=$?",
    'b 2\n  _\n___\n___\na 10\n  __\n____\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: leading blanks are significant in key 2; consider also specifying 'b'\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug --key=2n; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -nr; echo rc=$?",
    'b 2\n^ no match for key\n___\na 10\n^ no match for key\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -n -r -u; echo rc=$?",
    'b 2\n^ no match for key\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -n -s; echo rc=$?",
    'b 2\n^ no match for key\na 10\n^ no match for key\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -k2,2; echo rc=$?",
    'a 10\n_\n ___\n____\nb 2\n_\n __\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\nsort: leading blanks are significant in key 2; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -k1,1; echo rc=$?",
    'a 10\n_\n_\n____\nb 2\n_\n_\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\nsort: leading blanks are significant in key 2; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -f -k1,1d; echo rc=$?",
    'a 10\n_\n____\nb 2\n_\n___\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\nsort: option '-f' is ignored\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -t: -k2; echo rc=$?",
    'a 10\n    ^ no match for key\n____\nb 2\n   ^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b:2\\na:10\\n' | sort --debug -t: -k2 -k3; echo rc=$?",
    'a:10\n  __\n    ^ no match for key\n____\nb:2\n  _\n   ^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b:2\\na:10\\n' | sort --debug -t: -k2n; echo rc=$?",
    'b:2\n  _\n___\na:10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b:2\\na:10\\n' | sort --debug -t: -k2.2; echo rc=$?",
    'b:2\n   ^ no match for key\n___\na:10\n   _\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b:2\\na:10\\n' | sort --debug -t: -k1.3; echo rc=$?",
    'a:10\n  __\n____\nb:2\n  _\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -S 1M -T /tmp --parallel=2; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug --batch-size=4; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debu; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf '\\303\\251a 2\\nzz 1\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'zz 1\n   _\n____\néa 2\n   _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf '\\303\\251a\\tb 2\\nzz 1\\n' | LC_ALL=C.UTF-8 sort --debug -k2; echo rc=$?",
    'éa>b 2\n  ____\n______\nzz 1\n  __\n____\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf '\\343\\201\\202a 2\\nzz 1\\n' | LC_ALL=C.UTF-8 sort --debug -k2; echo rc=$?",
    'zz 1\n  __\n____\nあa 2\n   __\n_____\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf '\\343\\201\\202a 2\\nzz 1\\n' | sort --debug -k2; echo rc=$?",
    'zz 1\n  __\n____\nあa 2\n    __\n______\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'a\\033b 2\\nzz 1\\n' | sort --debug -k2 | od -c | head -5; echo rc=$?",
    '0000000   z   z       1  \\n           _   _  \\n   _   _   _   _  \\n   a\n0000020 033   b       2  \\n           _   _  \\n   _   _   _   _  \\n\n0000037\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'a\\rb 2\\nzz 1\\n' | sort --debug -k2 | od -c | head -5; echo rc=$?",
    '0000000   z   z       1  \\n           _   _  \\n   _   _   _   _  \\n   a\n0000020  \\r   b       2  \\n           _   _  \\n   _   _   _   _  \\n\n0000037\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2,2n 2>/dev/null; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k0; echo rc=$?",
    'rc=2\n',
    "sort: field number is zero: invalid field specification '0'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k1,1x; echo rc=$?",
    'rc=2\n',
    "sort: stray character in field spec: invalid field specification '1,1x'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug nofile; echo rc=$?",
    'rc=2\n',
    'sort: text ordering performed using simple byte comparison\nsort: cannot read: nofile: No such file or directory\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -k2,1; echo rc=$?",
    'a 10\n ^ no match for key\n____\nb 2\n ^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 has zero width and will be ignored\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -k1,1n -b -d -f -i -r; echo rc=$?",
    'b 2\n^ no match for key\n___\na 10\n^ no match for key\n____\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: numbers use ‘.’ as a decimal point in this locale\nsort: options '-bdf' are ignored\nsort: option '-r' only applies to last-resort comparison\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -k1,1r -n; echo rc=$?",
    'b 2\n_\n___\na 10\n_\n____\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 1; consider also specifying 'b'\nsort: option '-n' is ignored\n",
    0,
  ],
  [
    "printf 'x.5.y\\nx.10.y\\n' | LC_ALL=C.UTF-8 sort --debug -t. -k2n; echo rc=$?",
    'x.5.y\n  __\n_____\nx.10.y\n  ___\n______\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: field separator ‘.’ is treated as a decimal point in numbers\n',
    0,
  ],
  [
    "printf 'x-5-y\\nx-10-y\\n' | LC_ALL=C.UTF-8 sort --debug -t- -k2n; echo rc=$?",
    'x-5-y\n  _\n_____\nx-10-y\n  __\n______\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: field separator ‘-’ is treated as a minus sign in numbers\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x+5+y\\nx+10+y\\n' | LC_ALL=C.UTF-8 sort --debug -t+ -k2g; echo rc=$?",
    'x+5+y\n  _\n_____\nx+10+y\n  __\n______\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: field separator ‘+’ is treated as a plus sign in numbers\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -c; echo rc=$?",
    'rc=2\n',
    "sort: options '-c --debug' are incompatible\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -o out; echo rc=$?",
    'rc=2\n',
    "sort: options '-o --debug' are incompatible\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -k2; echo rc=$?",
    'a 10\n ___\n____\nb 2\n __\n___\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 LC_ALL=C sort --debug -k2n; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 LC_COLLATE=C sort --debug -k2n; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=C LC_COLLATE=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using 'C.UTF-8' sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=C LC_CTYPE=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_CTYPE=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_MESSAGES=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_NUMERIC=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=POSIX sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=C.utf8 sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.utf8’ sorting rules\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=bogus sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: failed to set locale\nsort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf '\\303\\251a 2\\nzz 1\\n' | LC_CTYPE=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'zz 1\n   _\n____\néa 2\n   _\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf '\\303\\251a 2\\nzz 1\\n' | LC_COLLATE=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'zz 1\n   _\n____\néa 2\n    _\n_____\nrc=0\n',
    "sort: text ordering performed using 'C.UTF-8' sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'a\\001b c\\na\\177b d\\n' | LC_ALL=C.UTF-8 sort --debug -k2 | od -c | head -6; echo rc=$?",
    '0000000   a 001   b       c  \\n           _   _  \\n   _   _   _   _  \\n\n0000020   a 177   b       d  \\n           _   _  \\n   _   _   _   _  \\n\n0000040\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'a\\001b c\\na\\177b d\\n' | sort --debug -k2 | od -c | head -6; echo rc=$?",
    '0000000   a 001   b       c  \\n           _   _  \\n   _   _   _   _  \\n\n0000020   a 177   b       d  \\n           _   _  \\n   _   _   _   _  \\n\n0000040\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -T /nonexistent; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -hMnRV -k1,1r 2>&1; echo rc=$?",
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\nsort: options '-hMnRV' are ignored\nb 2\n_\n___\na 10\n_\n____\nrc=0\n",
    '',
    0,
  ],
  [
    "printf 'b 2\\0a 10\\0' | sort --debug -z -k2n | od -c | head -4; echo rc=$?",
    '0000000   b       2  \\n           _  \\n   _   _   _  \\n   a       1   0\n0000020  \\n           _   _  \\n   _   _   _   _  \\n\n0000033\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' > f; printf 'c 1\\n' > g; sort --debug -m f g; echo rc=$?",
    'b 2\n___\na 10\n____\nc 1\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -b -d -f -g -i -M -n -R -V -h -k1,1r 2>&1; echo rc=$?",
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\nsort: options '-bdfghMnRV' are ignored\nb 2\n_\n___\na 10\n_\n____\nrc=0\n",
    '',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -t- -k1n -r -b; echo rc=$?",
    'b 2\n^ no match for key\n___\na 10\n^ no match for key\n____\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: field separator ‘-’ is treated as a minus sign in numbers\nsort: numbers use ‘.’ as a decimal point in this locale\nsort: option '-b' is ignored\nsort: option '-r' only applies to last-resort comparison\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_CTYPE=C.UTF-8 sort --debug -k2,1 -r; echo rc=$?",
    'b 2\n ^ no match for key\n___\na 10\n ^ no match for key\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\nsort: key 1 has zero width and will be ignored\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL= LANG=C.UTF-8 sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 LANG=bogus sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_COLLATE=bogus sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: failed to set locale\nsort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_CTYPE=bogus sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: failed to set locale\nsort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_TIME=bogus sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: failed to set locale\nsort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug nofile; echo rc=$?",
    'rc=2\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: cannot read: nofile: No such file or directory\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2n nofile; echo rc=$?",
    'rc=2\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\nsort: cannot read: nofile: No such file or directory\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2n -T /nonexistent; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2,2n --files0-from=/nonexistent; echo rc=$?",
    'rc=2\n',
    'sort: open failed: /nonexistent: No such file or directory\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2,2n --random-source=/nonexistent; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2,2R --random-source=/nonexistent; echo rc=$?",
    'rc=2\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\nsort: open failed: /nonexistent: No such file or directory\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2,2n --batch-size=1; echo rc=$?",
    'rc=2\n',
    "sort: invalid --batch-size argument '1'\nsort: minimum --batch-size argument is '2'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2,2n -S x; echo rc=$?",
    'rc=2\n',
    "sort: invalid -S argument 'x'\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort -k2,2n --debug=x; echo rc=$?",
    'rc=2\n',
    "sort: option '--debug' doesn't allow an argument\nTry 'sort --help' for more information.\n",
    0,
  ],
  [
    "printf 'á 2\\nz 1\\n' | LC_ALL=C.UTF-8 sort --debug -k2,2n -k1,1; echo rc=$?",
    'z 1\n  _\n_\n___\ná 2\n  _\n_\n___\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 2; consider also specifying 'b'\nsort: numbers use ‘.’ as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'ab\\302\\205c d\\nz 1\\n' | LC_ALL=C.UTF-8 sort --debug -k2; echo rc=$?",
    'z 1\n __\n___\nabc d\n   __\n_____\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'ab\\302\\240c d\\nz 1\\n' | LC_ALL=C.UTF-8 sort --debug -k2; echo rc=$?",
    'z 1\n __\n___\nab c d\n    __\n______\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'ab\\342\\200\\213c d\\nz 1\\n' | LC_ALL=C.UTF-8 sort --debug -k2; echo rc=$?",
    'z 1\n __\n___\nab​c d\n   __\n_____\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf '\\357\\274\\241 d\\nz 1\\n' | LC_ALL=C.UTF-8 sort --debug -k2; echo rc=$?",
    'z 1\n __\n___\nＡ d\n  __\n____\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'a \\001\\002 b\\n' | sort --debug -k2,2b | od -c | head; echo rc=$?",
    '0000000   a     001 002       b  \\n       _  \\n   _   _   _   _  \\n\n0000017\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\n",
    0,
  ],
  [
    "printf 'a \\001\\002\\n' | sort --debug -k2b | od -c | head; echo rc=$?",
    '0000000   a     001 002  \\n           ^       n   o       m   a   t   c\n0000020   h       f   o   r       k   e   y  \\n   _   _  \\n\n0000035\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf '\\001\\n' | sort --debug | od -c | head; echo rc=$?",
    '0000000 001  \\n   ^       n   o       m   a   t   c   h       f   o   r\n0000020       k   e   y  \\n\n0000025\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -k1,1 -k2,2n -t- -g; echo rc=$?",
    'a 10\n^ no match for key\n    ^ no match for key\n____\nb 2\n^ no match for key\n   ^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf '\\343\\201\\202 5\\n\\303\\251 7\\n' | LC_ALL=C.UTF-8 sort --debug -k2n -k1,1; echo rc=$?",
    'あ 5\n   _\n__\n____\né 7\n  _\n_\n___\nrc=0\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: leading blanks are significant in key 2; consider also specifying 'b'\nsort: numbers use ‘.’ as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '\\343\\201\\202\\t5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'あ>5\n   _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\302\\255y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x­y 5\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\341\\205\\237y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'xᅟy 5\n     _\n______\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\360\\237\\221\\215\\360\\237\\217\\275y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x👍🏽y 5\n       _\n________\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\357\\270\\217y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x️y 5\n   _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\342\\200\\215y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x‍y 5\n   _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\355\\237\\277y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x퟿y 5\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\357\\277\\275y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x�y 5\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\343\\200\\200y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x　y 5\n     _\n______\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\342\\200\\250y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x y 5\n   _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\302\\200y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'xy 5\n   _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\314\\200\\314\\201y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x̀́y 5\n   _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=POSIX sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=posix sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: failed to set locale\nsort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=c sort --debug; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: failed to set locale\nsort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.utf-8 sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.utf-8’ sorting rules\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF8 sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF8’ sorting rules\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.ISO-8859-1 sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    "sort: failed to set locale\nsort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C@x sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    "sort: failed to set locale\nsort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8@x sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8@x’ sorting rules\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG= LC_COLLATE=C.UTF-8 LC_CTYPE=POSIX sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    "sort: text ordering performed using 'C.UTF-8' sorting rules\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 LC_COLLATE=POSIX sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 LC_COLLATE= sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 LC_ALL= LC_CTYPE=C sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    "sort: text ordering performed using 'C.UTF-8' sorting rules\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LANGUAGE=fr LANG=C.UTF-8 sort --debug -n; echo rc=$?",
    'a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -k2,2R --random-source=/nonexistent; echo rc=$?",
    'rc=2\n',
    "sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: leading blanks are significant in key 1; consider also specifying 'b'\nsort: open failed: /nonexistent: No such file or directory\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -t. -k2n -T x; echo rc=$?",
    'a 10\n    ^ no match for key\n____\nb 2\n   ^ no match for key\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: field separator ‘.’ is treated as a decimal point in numbers\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug --debug -k1,1 2>&1 >/dev/null | wc -l; echo rc=$?",
    '2\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a 2\\nb 10\\n' | sort -k2,1.5; echo rc=$?", 'b 10\na 2\nrc=0\n', '', 0],
  ["printf 'a 2\\nb 10\\n' | sort -k2,1; echo rc=$?", 'a 2\nb 10\nrc=0\n', '', 0],
  ["printf 'a 2\\nb 10\\n' | sort -s -k2,1.5; echo rc=$?", 'b 10\na 2\nrc=0\n', '', 0],
  ["printf 'b 2\\na 10\\n' | sort -s -k2,1; echo rc=$?", 'b 2\na 10\nrc=0\n', '', 0],
  [
    "printf '\\v5\\n\\r7\\n\\f1\\n' | sort --debug -g | od -c | head; echo rc=$?",
    '0000000  \\f   1  \\n   _  \\n   _  \\n  \\v   5  \\n   _  \\n   _  \\n  \\r   7\n0000020  \\n   _  \\n   _  \\n\n0000025\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf '\\v5\\n\\r7\\n\\f1\\n' | sort --debug -n | od -c | head; echo rc=$?",
    '0000000  \\v   5  \\n   ^       n   o       m   a   t   c   h       f   o\n0000020   r       k   e   y  \\n   _  \\n  \\f   1  \\n   ^       n   o    \n0000040   m   a   t   c   h       f   o   r       k   e   y  \\n   _  \\n\n0000060  \\r   7  \\n   ^       n   o       m   a   t   c   h       f   o\n0000100   r       k   e   y  \\n   _  \\n\n0000110\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'x\\315\\270y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x͸y 5\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\357\\277\\277y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x￿y 5\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\356\\200\\200y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'xy 5\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\363\\240\\200\\201y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x󠀁y 5\n   _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\360\\237\\207\\246y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x🇦y 5\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\342\\201\\245y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x⁥y 5\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\341\\205\\240y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'xᅠy 5\n   _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\343\\205\\244y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'xㅤy 5\n   _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\330\\200y 5\\n' | LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
    'x؀y 5\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\n',
    0,
  ],
  [
    "printf 'x\\303\\251 5\\n' | LC_ALL=C.UTF-8 sort --debug -k1.3,1.3 -k1.2,1.2; echo rc=$?",
    'xé 5\n  _\n _\n____\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --debug -k2,2n 2>&1; echo rc=$?",
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
    '',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' > f; sort --debug -k2,2n f nofile 2>&1; echo rc=$?",
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\nsort: cannot read: nofile: No such file or directory\nrc=2\n",
    '',
    0,
  ],
  [
    "printf '1.5.5K\\n1K\\n2\\n1.6\\n1.4K\\n' | sort -h; echo rc=$?",
    '1.5.5K\n1.6\n2\n1K\n1.4K\nrc=0\n',
    '',
    0,
  ],
  [
    "printf '1..K\\n1K\\n2\\n1.K\\n0.5K\\n' | sort -h; echo rc=$?",
    '1..K\n2\n0.5K\n1.K\n1K\nrc=0\n',
    '',
    0,
  ],
  [
    "printf '1.5.K\\n1K\\n2\\n.5.K\\n.5K\\n3\\n' | sort -h; echo rc=$?",
    '.5.K\n1.5.K\n2\n3\n.5K\n1K\nrc=0\n',
    '',
    0,
  ],
  [
    "printf '1,5K\\n1K\\n2\\n1.5..5K\\n-1.5.5K\\n-1K\\n-2\\n' | sort -h; echo rc=$?",
    '-1K\n-2\n-1.5.5K\n1,5K\n1.5..5K\n2\n1K\nrc=0\n',
    '',
    0,
  ],
  [
    "printf '1.2.3M\\n1.2M\\n1.3\\n1.1M\\n9K\\n' | sort -h; echo rc=$?",
    '1.2.3M\n1.3\n9K\n1.1M\n1.2M\nrc=0\n',
    '',
    0,
  ],
  [
    "printf '..5K\\n.K\\n-.K\\n0K\\n1\\n-1\\n' | sort -h; echo rc=$?",
    '-1\n-.K\n..5K\n.K\n0K\n1\nrc=0\n',
    '',
    0,
  ],
  [
    "printf '1.5.5K\\n1K\\n2\\n1.6\\n1.4K\\n' | sort -s -k1,1h; echo rc=$?",
    '1.5.5K\n1.6\n2\n1K\n1.4K\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'x 1.5.5K\\nx 1K\\nx 2\\nx 1.6\\n' | sort -k2h; echo rc=$?",
    'x 1.5.5K\nx 1.6\nx 2\nx 1K\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a: z\\nb:y\\n' | sort -t: -k2b; echo rc=$?", 'b:y\na: z\nrc=0\n', '', 0],
  ["printf 'a: z\\nb:y\\n' | sort -t: -k2; echo rc=$?", 'a: z\nb:y\nrc=0\n', '', 0],
  ["printf 'a: z\\nb:y\\n' | sort -t: -b -k2; echo rc=$?", 'b:y\na: z\nrc=0\n', '', 0],
  ["printf 'a: z\\nb:y\\n' | sort -t: -k2b,2; echo rc=$?", 'b:y\na: z\nrc=0\n', '', 0],
  ["printf 'a: z\\nb:y\\n' | sort -t: -k2,2b; echo rc=$?", 'a: z\nb:y\nrc=0\n', '', 0],
  ["printf 'a:  zx\\nb: y\\n' | sort -t: -k2.2b; echo rc=$?", 'b: y\na:  zx\nrc=0\n', '', 0],
  ["printf 'a:  zx\\nb: y\\n' | sort -t: -k2.2; echo rc=$?", 'a:  zx\nb: y\nrc=0\n', '', 0],
  [
    "printf 'a: zx:q\\nb: zw:q\\n' | sort -t: -k2,2.2b; echo rc=$?",
    'b: zw:q\na: zx:q\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a: zx:q\\nb: zw:q\\n' | sort -t: -k2,2.3b; echo rc=$?",
    'b: zw:q\na: zx:q\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'a: zx:q\\nb: zw:q\\n' | sort -t: -k2,2.3; echo rc=$?",
    'b: zw:q\na: zx:q\nrc=0\n',
    '',
    0,
  ],
  ["printf 'a:\\t z\\nb:y\\n' | sort -t: -k2b; echo rc=$?", 'b:y\na:\t z\nrc=0\n', '', 0],
  ["printf 'a:  :c\\nb: :a\\n' | sort -t: -k2b; echo rc=$?", 'b: :a\na:  :c\nrc=0\n', '', 0],
  ["printf 'a:  :c\\nb: :a\\n' | sort -t: -k2b,2; echo rc=$?", 'a:  :c\nb: :a\nrc=0\n', '', 0],
  [
    "printf 'a:  :c\\nb: :a\\n' | sort --debug -t: -k2b,2; echo rc=$?",
    'a:  :c\n    ^ no match for key\n______\nb: :a\n   ^ no match for key\n_____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  ["printf 'a  b\\nc  a\\n' | sort -t' ' -k2b; echo rc=$?", 'c  a\na  b\nrc=0\n', '', 0],
  [
    "printf 'a  b\\nc  a\\n' | sort --debug -t' ' -k2b; echo rc=$?",
    'c  a\n   _\n____\na  b\n   _\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a  b\\nc  a\\n' | sort --debug -t' ' -k2b,2; echo rc=$?",
    'a  b\n   ^ no match for key\n____\nc  a\n   ^ no match for key\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a  b\\nc  a\\n' | sort --debug -t' ' -k2,2; echo rc=$?",
    'a  b\n  ^ no match for key\n____\nc  a\n  ^ no match for key\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a  b\\nc  a\\n' | sort --debug -t' ' -k2,2b; echo rc=$?",
    'a  b\n  ^ no match for key\n____\nc  a\n  ^ no match for key\n____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a  b x\\nc  a y\\n' | sort --debug -t' ' -k2b,3; echo rc=$?",
    'c  a y\n   _\n______\na  b x\n   _\n______\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a  b x\\nc  a y\\n' | sort --debug -t' ' -k2,3.1b; echo rc=$?",
    'c  a y\n  __\n______\na  b x\n  __\n______\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'a  b x\\nc  a y\\n' | sort --debug -t' ' -k2,3.1; echo rc=$?",
    'c  a y\n  __\n______\na  b x\n  __\n______\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf ' a:b\\nc:a\\n' | sort --debug -t: -k1b; echo rc=$?",
    ' a:b\n ___\n____\nc:a\n___\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  ["printf ' a:b\\nc:a\\n' | sort -t: -k1b; echo rc=$?", ' a:b\nc:a\nrc=0\n', '', 0],
  ["printf ' a:b\\nc:a\\n' | sort -t: -b; echo rc=$?", ' a:b\nc:a\nrc=0\n', '', 0],
  [
    "printf ' a:b\\nc:a\\n' | sort --debug -t: -b; echo rc=$?",
    ' a:b\n ___\n____\nc:a\n___\n___\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  ["printf 'a:  10\\nb: 9\\n' | sort -t: -k2n; echo rc=$?", 'b: 9\na:  10\nrc=0\n', '', 0],
  [
    "printf 'a:  10:x\\nb: 9:y\\n' | sort --debug -t: -k2,2n; echo rc=$?",
    'b: 9:y\n   _\n______\na:  10:x\n    __\n________\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'a:\\t10\\nb: 9\\n' | sort --debug -t: -k2bn; echo rc=$?",
    'b: 9\n   _\n____\na:>10\n   __\n_____\nrc=0\n',
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\n",
    0,
  ],
  [
    "printf 'ab: cd:e\\nxy: z\\n' | sort --debug -t: -k2b; echo rc=$?",
    'ab: cd:e\n    ____\n________\nxy: z\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'ab: cd:e\\nxy: z\\n' | sort --debug -t: -k2b,2; echo rc=$?",
    'ab: cd:e\n    __\n________\nxy: z\n    _\n_____\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'ab: cd: e\\nxy: z: f\\n' | sort --debug -t: -k2b,3b; echo rc=$?",
    'ab: cd: e\n    _____\n_________\nxy: z: f\n    ____\n________\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'ab: cd: e\\nxy: z: f\\n' | sort --debug -t: -k2,3.2b; echo rc=$?",
    'ab: cd: e\n   ______\n_________\nxy: z: f\n   _____\n________\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'ab: cd: e\\nxy: z: f\\n' | sort --debug -t: -k2,3.2; echo rc=$?",
    'ab: cd: e\n   ______\n_________\nxy: z: f\n   _____\n________\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'ab: cd: e\\nxy: z: f\\n' | sort --debug -t: -k2.2b,3.1b; echo rc=$?",
    'xy: z: f\n     ___\n________\nab: cd: e\n     ____\n_________\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'ab: cd: e\\nxy: z: f\\n' | sort --debug -t: -k3.1b,3.1b; echo rc=$?",
    'ab: cd: e\n        _\n_________\nxy: z: f\n       _\n________\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'ab: cd:\\nxy: z:   \\n' | sort --debug -t: -k3b; echo rc=$?",
    'ab: cd:\n       ^ no match for key\n_______\nxy: z:   \n         ^ no match for key\n_________\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'ab: cd:\\nxy: z:   \\n' | sort --debug -t: -k3b,3; echo rc=$?",
    'ab: cd:\n       ^ no match for key\n_______\nxy: z:   \n         ^ no match for key\n_________\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'ab: cd:\\nxy: z:   \\n' | sort --debug -t: -k3,3.2b; echo rc=$?",
    'ab: cd:\n       ^ no match for key\n_______\nxy: z:   \n      ___\n_________\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort -R --random-source=/dev/null; echo rc=$?",
    'rc=2\n',
    "sort: '/dev/null': end of file\n",
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | sort --sort=random --random-source=/dev/null; echo rc=$?",
    'rc=2\n',
    "sort: '/dev/null': end of file\n",
    0,
  ],
  [
    'seq 3 | sort --parallel=18446744073709551616 --parallel=1; echo rc=$?',
    '1\n2\n3\nrc=0\n',
    '',
    0,
  ],
  ['seq 3 | sort -m --parallel=18446744073709551616; echo rc=$?', '1\n2\n3\nrc=0\n', '', 0],
  [
    'seq 3 | sort --batch-size=+4294967296; echo rc=$?',
    'rc=2\n',
    "sort: --batch-size argument '+4294967296' too large\nsort: maximum --batch-size argument with current rlimit is 1048573\n",
    0,
  ],
  [
    'sort --debug --files0-from=nope -o out; echo rc=$?',
    'rc=2\n',
    'sort: open failed: nope: No such file or directory\n',
    0,
  ],
  [
    "printf 'a\\n' | sort --debug -b -k1b,1b; echo rc=$?",
    'a\n_\n_\nrc=0\n',
    'sort: text ordering performed using simple byte comparison\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' > f; printf 'f\\0' > list; LC_ALL=C.UTF-8 sort --debug --files0-from=list; echo rc=$?",
    'a 10\n____\nb 2\n___\nrc=0\n',
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\n',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' > f; printf 'f\\0' > list; sort --debug -k2n --files0-from=list 2>&1; echo rc=$?",
    "sort: text ordering performed using simple byte comparison\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use '.' as a decimal point in this locale\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
    '',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -k2n 2>&1 >/dev/null; echo rc=$?",
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -k2n 2>/dev/null; echo rc=$?",
    'b 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'b 2\\na 10\\n' > f; printf 'c 1\\n' > g; LANG=C.UTF-8 sort --debug -m -k2,2n f g 2>&1; echo rc=$?",
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: numbers use ‘.’ as a decimal point in this locale\nc 1\n  _\n___\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n',
    '',
    0,
  ],
  [
    "printf 'b 2\\nb 2\\na 10\\n' | LC_CTYPE=C.UTF-8 sort --debug -u -k1,1 2>&1; echo rc=$?",
    "sort: text ordering performed using simple byte comparison\nsort: leading blanks are significant in key 1; consider also specifying 'b'\na 10\n_\nb 2\n_\nrc=0\n",
    '',
    0,
  ],
  [
    "printf '' | LC_ALL=C.UTF-8 sort --debug -k2n 2>&1; echo rc=$?",
    'sort: text ordering performed using ‘C.UTF-8’ sorting rules\nsort: key 1 is numeric and spans multiple fields\nsort: numbers use ‘.’ as a decimal point in this locale\nrc=0\n',
    '',
    0,
  ],
])('%s marks keys and warns under --debug as sort does', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([stdout, stderr, status])
  } finally {
    await ws.close()
  }
})
