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
import { specOf } from '../../spec/builtins.ts'
import { ByteSpool } from '../../../io/spool.ts'
import { CHUNK_SIZE } from '../../../io/constants.ts'
import { closeQuietly } from '../../../io/stream.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { FlagValue } from '../../spec/types.ts'
import type { Context } from '../../types.ts'
import { parseFlags as parseLineFlags } from '../../../workspace/executor/command/flags.ts'
import { SeededIdSource } from '../../../utils/ids.ts'
import { sha256Hex } from '../../../stdlib/hashlib.ts'
import { IOResult, materialize } from '../../../io/types.ts'
import { emitCount, parseFlags, shufGeneric, type ShufFlags } from './shuf.ts'
import { onLog } from '../../../test-utils.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const UINTMAX = 2n ** 64n - 1n

function refusal(parsed: ShufFlags | IOResult): string | null {
  if (!(parsed instanceof IOResult)) return null
  return parsed.stderr instanceof Uint8Array ? DEC.decode(parsed.stderr) : ''
}

function rangeOf(raw: string): readonly [bigint, bigint] | 'invalid' | 'overflow' | null {
  const parsed = parseFlags({ input_range: raw })
  if (!(parsed instanceof IOResult)) return parsed.inputRange
  return refusal(parsed)?.endsWith(': Value too large for defined data type\n') === true
    ? 'overflow'
    : 'invalid'
}

function stubStream(): AsyncIterable<Uint8Array> {
  throw new Error('shuf read an operand although its line count was refused')
}

function stubWrite(): Promise<void> {
  throw new Error('shuf wrote although its line count was refused')
}

async function* stdinOf(text: string): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  yield ENC.encode(text)
}

async function run(
  flags: Record<string, FlagValue>,
  stdinText = 'x\n',
): Promise<{ exit: number; stdout: string; stderr: string }> {
  const ctx = {
    stdin: stdinOf(stdinText),
    flags,
    cwd: PathSpec.fromStrPath('/'),
    vfs: { kind: 'ram' } as never,
  } as Context
  // `CommandFnResult` is nullable — null is how a handler says it does not
  // apply — and shuf never answers that way, so say so rather than
  // destructure a union.
  const result = await shufGeneric([], [], ctx, stubStream, stubWrite)
  if (result === null) throw new Error('shuf declined to handle its own operands')
  const [out, io] = result
  return {
    exit: io.exitCode,
    stdout: out === null ? '' : DEC.decode(await materialize(out)),
    stderr: io.stderr instanceof Uint8Array ? DEC.decode(io.stderr) : '',
  }
}

describe('shuf -n refuses a line count it cannot read whole', () => {
  // GNU coreutils 9.4: exit 1, a single stderr line, no `Try --help` line,
  // and the WHOLE argument quoted — `-n 2x` reports '2x', not 'x'. To shuf
  // a `-` is an invalid character rather than a sign, so `-1` is refused
  // while scanning and carries NO `: Numerical result out of range` clause
  // the way `nl -w -3` does.
  it.each([
    ['abc', "shuf: invalid line count: 'abc'\n"],
    ['2x', "shuf: invalid line count: '2x'\n"],
    ['-1', "shuf: invalid line count: '-1'\n"],
    ['', "shuf: invalid line count: ''\n"],
  ])('refuses -n %j before reading anything', async (value, message) => {
    const got = await run({ head_count: value })
    expect(got.exit).toBe(1)
    expect(got.stdout).toBe('')
    expect(got.stderr).toBe(message)
  })

  it('still shuffles with a valid line count', async () => {
    const got = await run({ head_count: '1' })
    expect(got.exit).toBe(0)
    expect(got.stdout).toBe('x\n')
    expect(got.stderr).toBe('')
  })

  // `+2` is a sign, and reads as 2 would.
  it('accepts a leading plus as a sign', async () => {
    const got = await run({ head_count: '+1' })
    expect(got.exit).toBe(0)
    expect(got.stdout).toBe('x\n')
    expect(got.stderr).toBe('')
  })

  // Only the sign is refused: zero is a valid count, and it prints zero
  // bytes rather than one bare separator.
  it('reads 0 as a valid count that prints nothing', async () => {
    const got = await run({ head_count: '0' })
    expect(got.exit).toBe(0)
    expect(got.stdout).toBe('')
    expect(got.stderr).toBe('')
  })
})

describe('shuf -i answers every malformed range with one message', () => {
  // GNU is totally uniform here: non-numeric bounds, a decreasing range, a
  // negative low bound, a missing dash and an empty value all read the same,
  // with the WHOLE argument quoted and no `Try --help` line. shuf has no
  // decreasing-range diagnostic of its own, so cut's is not borrowed.
  it.each([['1-x'], ['x-3'], ['abc'], ['3-1'], ['-2-1'], ['1'], ['']])(
    'refuses -i %j',
    async (value) => {
      const got = await run({ input_range: value })
      expect(got.exit).toBe(1)
      expect(got.stdout).toBe('')
      expect(got.stderr).toBe(`shuf: invalid input range: '${value}'\n`)
    },
  )

  it('reads a single-element range', async () => {
    const got = await run({ input_range: '2-2' })
    expect(got.exit).toBe(0)
    expect(got.stdout).toBe('2\n')
    expect(got.stderr).toBe('')
  })

  it('emits every value of an ascending range, ignoring stdin', async () => {
    const got = await run({ input_range: '1-3' })
    expect(got.exit).toBe(0)
    expect(got.stdout.split('\n').slice(0, 3).sort()).toEqual(['1', '2', '3'])
    expect(got.stderr).toBe('')
  })
})

// A trailing newline in a value is refused on both hosts, and the python
// twin was the one that accepted it: its `$` also matches immediately BEFORE
// a trailing newline, so `re.match(r'^\+?[0-9]+$', '2\n')` SUCCEEDED and read
// `shuf -n $'2\n'` as the valid count 2 (ground truth NL2-A). The value is
// rendered through gnulib `quote()`, so the newline is the two characters
// `\n` and not the byte (NL3-A).
describe('shuf refuses a trailing newline in a value', () => {
  it.each([
    ['2\n', '2\\n'],
    ['1\n2', '1\\n2'],
    ['0\n', '0\\n'],
    ['2\r', '2\\r'],
    ['2\x01', '2\\001'],
  ] as [string, string][])('-n %j', async (value, quoted) => {
    const got = await run({ head_count: value })
    expect(got.exit).toBe(1)
    expect(got.stdout).toBe('')
    expect(got.stderr).toBe(`shuf: invalid line count: '${quoted}'\n`)
  })

  it.each([
    ['1-3\n', '1-3\\n'],
    ['1-3\n5', '1-3\\n5'],
    ['2-2\n', '2-2\\n'],
  ] as [string, string][])('-i %j', async (value, quoted) => {
    const got = await run({ input_range: value })
    expect(got.exit).toBe(1)
    expect(got.stdout).toBe('')
    expect(got.stderr).toBe(`shuf: invalid input range: '${quoted}'\n`)
  })

  // The control: the anchoring must not refuse a clean value.
  it.each(['2', '+2', '0'])('still accepts -n %s', (value) => {
    expect(parseFlags({ head_count: value })).not.toBeInstanceOf(IOResult)
  })
})

// LEADING C whitespace is SKIPPED, because that is `strtoumax`'s own skip,
// while trailing whitespace is garbage. `\s` would be wrong for the same
// reason as in nl: it also matches every Unicode space, which GNU refuses.
// Ground truth NL3-C.
describe('shuf skips leading C whitespace on -n', () => {
  it.each([' 2', '\t2', '\n2', '\x0b2', '\f2', '\r2', '  2', ' +2'])('accepts %j', (value) => {
    expect(parseFlags({ head_count: value })).not.toBeInstanceOf(IOResult)
  })

  // `-n` is unsigned, so ' -2' is refused where nl's `-v` accepts it.
  it.each([
    ['2 ', '2 '],
    [' -2', ' -2'],
    ['+ 2', '+ 2'],
    ['\x1c2', '\\0342'],
  ] as [string, string][])('refuses %j', (value, quoted) => {
    expect(refusal(parseFlags({ head_count: value }))).toBe(
      `shuf: invalid line count: '${quoted}'\n`,
    )
  })
})

// `-i` splits at the FIRST dash and scans each bound on its own, so a `+` and
// a leading blank ride on either bound independently. Every row measured
// against GNU (ground truth NL3-D).
describe('shuf -i takes a prefix on either bound', () => {
  it.each([
    ['1-3', [1n, 3n]],
    ['+1-3', [1n, 3n]],
    ['1-+3', [1n, 3n]],
    ['+1-+3', [1n, 3n]],
    [' +1-3', [1n, 3n]],
    ['1- 3', [1n, 3n]],
    ['+0-0', [0n, 0n]],
    ['10-20', [10n, 20n]],
    ['2-2', [2n, 2n]],
    ['01-03', [1n, 3n]],
  ] as [string, [bigint, bigint]][])('accepts %j', (raw, bounds) => {
    expect(rangeOf(raw)).toEqual(bounds)
  })

  // A `-` is never a sign, and shuf has one message for all of it.
  it.each([
    '-1-3',
    '1--3',
    '++1-3',
    '1-2-3',
    '1-3-',
    ' 1 - 3 ',
    '1 -3',
    '-',
    '1-',
    '-3',
    '3-1',
    '1-3\n',
    'abc',
    '1',
    '',
  ])('refuses %j', (raw) => {
    expect(rangeOf(raw)).toBe('invalid')
  })
})

// shuf reads its flags once into a frozen struct through a module-level
// parseFlags on a spec-bound FlagView, the shape CLAUDE.md requires of every
// generic and the shape the python twin already had; the body reads struct
// fields rather than querying the bag inline.
describe('shuf parseFlags is the one flag read', () => {
  it('returns the struct for a line GNU accepts', () => {
    // `-e` is left off: GNU refuses it beside `-i` (`cannot combine -e
    // and -i options`), which is its own case below.
    const parsed = parseFlags({
      head_count: '+2',
      zero_terminated: true,
      repeat: true,
      input_range: '1-3',
      output: [PathSpec.fromStrPath('/data/out.txt')],
    })
    expect(parsed).toEqual({
      count: 2n,
      echo: false,
      zeroTerminated: true,
      withReplacement: true,
      inputRange: [1n, 3n],
      output: PathSpec.fromStrPath('/data/out.txt'),
      randomSource: null,
    })
  })

  it('returns the stderr text for a line GNU refuses', () => {
    expect(refusal(parseFlags({ head_count: '-1' }))).toBe("shuf: invalid line count: '-1'\n")
  })

  it('defaults every field when the line carried no flag', () => {
    expect(parseFlags({})).toEqual({
      count: null,
      echo: false,
      zeroTerminated: false,
      withReplacement: false,
      inputRange: null,
      output: null,
      randomSource: null,
    })
  })
})

// `-i`'s bounds are `uintmax_t`, so UINTMAX_MAX is a legal bound and one past
// it earns gnulib's LONGINT_OVERFLOW clause. The SPAN has a second, different
// limit at UINTMAX and that one reads as the PLAIN message, the same one a
// decreasing range gets. Every row measured against GNU coreutils 9.4 (ground
// truth SH1, SH3, SH4).
describe('shuf -i reads a bound as an exact integer up to UINTMAX', () => {
  it.each([
    ['9007199254740992-9007199254740992', [2n ** 53n, 2n ** 53n]],
    ['9007199254740993-9007199254740993', [2n ** 53n + 1n, 2n ** 53n + 1n]],
    ['9223372036854775807-9223372036854775807', [2n ** 63n - 1n, 2n ** 63n - 1n]],
    ['9223372036854775808-9223372036854775808', [2n ** 63n, 2n ** 63n]],
    [`${String(UINTMAX)}-${String(UINTMAX)}`, [UINTMAX, UINTMAX]],
    [`${String(UINTMAX - 1n)}-${String(UINTMAX)}`, [UINTMAX - 1n, UINTMAX]],
    [`0-${String(UINTMAX - 1n)}`, [0n, UINTMAX - 1n]],
    [`1-${String(UINTMAX)}`, [1n, UINTMAX]],
  ] as [string, [bigint, bigint]][])('accepts -i %j', (raw, bounds) => {
    expect(rangeOf(raw)).toEqual(bounds)
  })

  // A bound past UINTMAX_MAX is `overflow`, and the clause is EOVERFLOW's --
  // not ERANGE's `: Numerical result out of range`, which `nl -w` uses for a
  // value outside an option's OWN range. `shuf -i` has no range below the C
  // type's.
  it.each([
    '18446744073709551616-18446744073709551616',
    '1-18446744073709551616',
    '18446744073709551616-1',
    '18446744073709551616-x',
    '99999999999999999999-1',
    '+18446744073709551616-1',
    ' 18446744073709551616-1',
    '99999999999999999999999999-99999999999999999999999999',
  ])('refuses -i %j with the overflow clause', async (raw) => {
    expect(rangeOf(raw)).toBe('overflow')
    const got = await run({ input_range: raw })
    expect(got.exit).toBe(1)
    expect(got.stdout).toBe('')
    expect(got.stderr).toBe(
      `shuf: invalid input range: '${raw}': Value too large for defined data type\n`,
    )
  })

  // A bad LOW bound decides, whatever the high one is: an overflowing low
  // bound outranks a non-numeric high one, and a non-numeric low bound
  // outranks an overflowing high one (SH4).
  it('scans the bounds left to right', () => {
    expect(rangeOf('18446744073709551616-x')).toBe('overflow')
    expect(rangeOf('x-18446744073709551616')).toBe('invalid')
  })

  // `hi - lo` must be strictly under UINTMAX, and that limit is `invalid`,
  // not `overflow`: exactly one argument trips it -- the one whose element
  // count is 2**64 -- and it carries no clause, so it reads identically to
  // `-i 3-1` (SH3).
  it('refuses a span at UINTMAX with the plain message', async () => {
    const raw = `0-${String(UINTMAX)}`
    expect(rangeOf(raw)).toBe('invalid')
    expect(rangeOf(`+0-${String(UINTMAX)}`)).toBe('invalid')
    expect(rangeOf(`0-${String(UINTMAX - 1n)}`)).toEqual([0n, UINTMAX - 1n])
    const got = await run({ input_range: raw })
    expect(got.exit).toBe(1)
    expect(got.stderr).toBe(`shuf: invalid input range: '${raw}'\n`)
  })
})

// The reviewed bug, and the one shape that proves the bounds are exact rather
// than merely wide: read as float64, `9007199254740992` (2**53) incremented to
// itself so this loop never terminated, and `9007199254740993` parsed to 2**53
// and printed the WRONG integer with exit 0 (ground truth SH2). Both are
// one-element ranges, so the assertion is on the byte, and neither can hang
// the suite even if the fix regresses in some other direction.
describe('shuf -i emits a large bound exactly', () => {
  it.each([2n ** 53n, 2n ** 53n + 1n, 2n ** 63n - 1n, 2n ** 63n, UINTMAX])(
    'prints %s for its own one-element range',
    async (low) => {
      const got = await run({ input_range: `${String(low)}-${String(low)}` })
      expect(got.exit).toBe(0)
      expect(got.stdout).toBe(`${String(low)}\n`)
      expect(got.stderr).toBe('')
    },
  )
})

// GNU never builds the population when `-n` is below the element count, which
// is why `shuf -i 1-18446744073709551615 -n 3` answers instantly (ground truth
// SH5). Each case names a range far too large to enumerate, so an
// implementation that enumerates fails by timing out rather than by assertion
// -- which is exactly the failure the reviewer reported.
describe('shuf -i samples a huge range without enumerating it', () => {
  it.each([`1-${String(UINTMAX)}`, '1-1000000000000', '1-100000000'])(
    'draws three distinct values from -i %s',
    async (raw) => {
      const got = await run({ input_range: raw, head_count: '3' })
      expect(got.exit).toBe(0)
      const lines = got.stdout.split('\n').slice(0, -1)
      expect(lines).toHaveLength(3)
      expect(new Set(lines).size).toBe(3)
      const bounds = rangeOf(raw)
      if (bounds === null || typeof bounds === 'string')
        throw new Error(`refused a valid range: ${String(bounds)}`)
      for (const line of lines) {
        expect(BigInt(line) >= bounds[0] && BigInt(line) <= bounds[1]).toBe(true)
      }
    },
  )

  it('emits nothing for -n 0 however large the range is', async () => {
    const got = await run({ input_range: `1-${String(UINTMAX)}`, head_count: '0' })
    expect(got.exit).toBe(0)
    expect(got.stdout).toBe('')
    expect(got.stderr).toBe('')
  })

  it('draws with replacement from a huge range too', async () => {
    const got = await run({
      input_range: `1-${String(UINTMAX)}`,
      head_count: '4',
      repeat: true,
    })
    expect(got.exit).toBe(0)
    expect(got.stdout.split('\n').slice(0, -1)).toHaveLength(4)
  })
})

// A range whose order or drawn values would pass what shuf holds gets the
// reference's out-of-memory line, exit 1; nothing else has a ceiling, since
// records spool and `-r` holds nothing (ground truth SH5).
describe('shuf memory', () => {
  it.each([[`1-${String(UINTMAX)}`], ['1-1000000000000']])(
    'refuses the range %s it cannot hold',
    async (range) => {
      const got = await run({ input_range: range })
      expect(got.exit).toBe(1)
      expect(got.stdout).toBe('')
      expect(got.stderr).toBe('shuf: memory exhausted\n')
    },
  )

  it.each([
    [{ input_range: '1-1000001' }, '', 1000001],
    [{ input_range: `1-${String(UINTMAX)}`, head_count: '3' }, '', 3],
    [{ input_range: '1-3', head_count: '1000001', repeat: true }, '', 1000001],
    [{ head_count: '1000001', repeat: true }, 'a\n', 1000001],
  ] as [Record<string, FlagValue>, string, number][])(
    'has no line ceiling for %j',
    async (flags, stdin, lines) => {
      const got = await run(flags, stdin)
      expect(got.exit).toBe(0)
      expect(got.stdout.split('\n').length - 1).toBe(lines)
    },
  )
})

// `-n` past UINTMAX_MAX is CLAMPED to UINTMAX, never refused, which is the
// opposite of what the same overflow does to `-i`. The clamp is stated rather
// than left to the host's numbers: `Number.parseInt` answers `Infinity` for a
// 400-digit count, which `BigInt` then refuses outright, where python reads
// the bignum. Measured, ground truth SH6.
describe('shuf -n clamps an overflowing count', () => {
  it.each([
    String(UINTMAX),
    '18446744073709551616',
    '+18446744073709551616',
    '99999999999999999999999999',
    '9'.repeat(400),
  ])('clamps -n %j to UINTMAX', (raw) => {
    const parsed = parseFlags({ head_count: raw })
    if (parsed instanceof IOResult) throw new Error('refused a count GNU accepts')
    expect(parsed.count).toBe(UINTMAX)
  })

  it.each([
    ['2', 2n],
    [' +2', 2n],
    ['0', 0n],
    [String(UINTMAX - 1n), UINTMAX - 1n],
  ] as [string, bigint][])('keeps -n %j below the clamp', (raw, expected) => {
    const parsed = parseFlags({ head_count: raw })
    if (parsed instanceof IOResult) throw new Error('refused a count GNU accepts')
    expect(parsed.count).toBe(expected)
  })
})

// `emitCount` is what lets the range path sample rather than enumerate, so it
// is pinned on its own: `-r` emits exactly the count it was asked for however
// few values it draws from, while a head count cannot exceed what is there.
// `emit_count` in shuf.py is the twin and carries the same table.
describe('shuf decides the emitted count before anything is built', () => {
  it.each([
    [3n, null, false, 3n],
    [3n, 5n, false, 3n],
    [3n, 2n, false, 2n],
    [3n, 0n, false, 0n],
    [3n, null, true, 3n],
    [3n, 5n, true, 5n],
    [1n, 7n, true, 7n],
    [0n, 5n, true, 0n],
    [0n, null, true, 0n],
    [0n, 5n, false, 0n],
    [UINTMAX, 3n, false, 3n],
    [UINTMAX, null, false, UINTMAX],
  ] as [bigint, bigint | null, boolean, bigint][])(
    'emitCount(%s, %s, %s) is %s',
    (available, count, repeat, expected) => {
      expect(emitCount(available, count, repeat)).toBe(expected)
    },
  )
})

// GNU validates options as getopt hands them over, so the first bad one on
// the line speaks, and a repeated -i or a second, different -o is its own
// refusal. Measured on coreutils 9.7; mirrored in test_shuf.py.
describe('shuf refuses in command-line order', () => {
  function parseLine(...argv: string[]): ShufFlags | string {
    const parsed = parseFlags(parseLineFlags(argv, specOf('shuf'), 'shuf', '/').flagKwargs)
    return refusal(parsed) ?? (parsed as ShufFlags)
  }

  it.each([
    [['-i', '1-x', '-n', 'abc'], "shuf: invalid input range: '1-x'\n"],
    [['-n', 'abc', '-i', '1-x'], "shuf: invalid line count: 'abc'\n"],
    [['-i', '1-2', '-i', '3-4'], 'shuf: multiple -i options specified\n'],
    [['-i', '1-2', '-i', '1-2'], 'shuf: multiple -i options specified\n'],
    [['-i', '1-x', '-i', '2-3'], "shuf: invalid input range: '1-x'\n"],
    [['-i', '1-2', '-n', 'abc', '-i', '3-4'], "shuf: invalid line count: 'abc'\n"],
    [['-i', '1-2', '-o', '/a', '-o', '/b'], 'shuf: multiple output files specified\n'],
    [
      ['-e', 'a', '-i', '1-2'],
      "shuf: cannot combine -e and -i options\nTry 'shuf --help' for more information.\n",
    ],
  ])('refuses %j', (argv, message) => {
    expect(parseLine(...argv)).toBe(message)
  })

  it('keeps the least of several counts', () => {
    expect(parseLine('-n', '3', '-n', '1')).toMatchObject({ count: 1n })
  })

  it('accepts the same output twice', () => {
    expect(typeof parseLine('-i', '1-2', '-o', '/a', '-o', '/a')).not.toBe('string')
  })
})

describe('shuf over several files', () => {
  it('takes one file operand, as GNU does', async () => {
    const files = new Map([
      ['/a', 'a'],
      ['/b', 'b\n'],
    ])
    async function* stream(p: PathSpec): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield ENC.encode(files.get(p.virtual) ?? '')
    }
    const ctx = {
      stdin: null,
      flags: {},
      cwd: PathSpec.fromStrPath('/'),
      vfs: { kind: 'ram' } as never,
    } as Context
    const paths = ['/a', '/b'].map((p) => PathSpec.fromStrPath(p))
    const result = await shufGeneric(paths, [], ctx, stream, stubWrite)
    if (result === null) throw new Error('shuf declined to handle its own operands')
    const [out, io] = result
    expect(out).toBeNull()
    expect(io.exitCode).toBe(1)
    expect(DEC.decode(await io.materializeStderr())).toBe(
      "shuf: extra operand '/b'\nTry 'shuf --help' for more information.\n",
    )
  })
})

async function seededRun(
  flags: Record<string, FlagValue>,
  texts: string[],
  stdinText = '',
): Promise<string> {
  const ctx = {
    stdin: stdinText === '' ? null : stdinOf(stdinText),
    flags,
    cwd: PathSpec.fromStrPath('/'),
    vfs: { kind: 'ram' } as never,
    ids: new SeededIdSource(5),
  } as Context
  const result = await shufGeneric([], texts, ctx, stubStream, stubWrite)
  if (result === null) throw new Error('shuf declined to handle its own operands')
  const [out, io] = result
  expect(io.exitCode).toBe(0)
  return out === null ? '' : DEC.decode(await materialize(out))
}

// Pinned by tests/commands/builtin/generic/test_shuf.py too: one seed
// shuffles the same way on both hosts.
describe('shuf draws from the context id source', () => {
  it.each<[Record<string, FlagValue>, string[], string]>([
    [{ input_range: '1-1000', head_count: '5' }, [], '263\n510\n609\n684\n499\n'],
    [
      { input_range: '1-18446744073709551615', head_count: '3' },
      [],
      '11217175675983945601\n2690887512640883574\n14695936735223002468\n',
    ],
    [{ echo: true }, ['a', 'b', 'c', 'd', 'e'], 'd\na\nc\nb\ne\n'],
    [{ echo: true, repeat: true, head_count: '4' }, ['a', 'b', 'c', 'd', 'e'], 'e\ne\nb\ne\n'],
  ])('replays %j', async (flags, texts, expected) => {
    expect(await seededRun(flags, texts)).toBe(expected)
    expect(await seededRun(flags, texts)).toBe(expected)
  })

  it.each<[Record<string, FlagValue>, string]>([
    [{}, '4\n1\n3\n2\n6\n5\n'],
    [{ repeat: true, head_count: '4' }, '5\n5\n2\n5\n'],
  ])('replays records with %j', async (flags, expected) => {
    expect(await seededRun(flags, [], '1\n2\n3\n4\n5\n6\n')).toBe(expected)
  })
})

// Past the spool's memory limit, so a shuffle scatters into buckets and a draw
// with replacement reads records back from disk.
const LARGE = ENC.encode(
  Array.from({ length: 300_000 }, (_, n) => `${String(n).padStart(7, '0')}\n`).join(''),
)

async function* chunksOf(data: Uint8Array, size: number): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  for (let start = 0; start < data.length; start += size) yield data.subarray(start, start + size)
}

// Pinned by tests/commands/builtin/generic/test_shuf.py too, with the draw that
// follows, so a host that drew once more or once less than the other shows here.
describe('shuf replays past the memory limit', () => {
  it.each<[Record<string, FlagValue>, string, number, number]>([
    [{}, '8eb383374346a93ffbbdeb29edbebeccd4192ff7d4262267e4498ebf05d1a933', 2601269980, 4096],
    [{}, '8eb383374346a93ffbbdeb29edbebeccd4192ff7d4262267e4498ebf05d1a933', 2601269980, 65537],
    [
      { repeat: true, head_count: '1000' },
      'fb6124666c6999dbdc514f28a0023b37539fbe8a53a76be4816802053f86427a',
      2616697384,
      4096,
    ],
    [
      { repeat: true, head_count: '1000' },
      'fb6124666c6999dbdc514f28a0023b37539fbe8a53a76be4816802053f86427a',
      2616697384,
      65537,
    ],
  ])('replays %j', async (flags, digest, after, chunk) => {
    const ids = new SeededIdSource(5)
    const ctx = {
      stdin: chunksOf(LARGE, chunk),
      flags,
      cwd: PathSpec.fromStrPath('/'),
      vfs: { kind: 'ram' } as never,
      ids,
    } as Context
    const result = await shufGeneric([], [], ctx, stubStream, stubWrite)
    if (result === null) throw new Error('shuf declined to handle its own operands')
    const [out, io] = result
    expect(io.exitCode).toBe(0)
    expect(await sha256Hex(out === null ? new Uint8Array() : await materialize(out))).toBe(digest)
    expect(ids.randomU32()).toBe(after)
  })
})

it.each([
  [1, '0676561be74db478b3b56abfeb7da14cb94e9c535944518dc9c16eedc8919874', 2628924735],
  [3, '3e560f541a346a4611f39bc97cf4d8bc0c319f2212288ae8286b95fcfaab7326', 227733378],
] as const)('replays %i oversized record buckets', async (rows, digest, after) => {
  const data = ENC.encode(
    Array.from(
      { length: rows },
      (_, row) => `${String.fromCharCode(97 + row).repeat(1024 * 1024 + 32)}\n`,
    ).join(''),
  )
  const ids = new SeededIdSource(5)
  const ctx = {
    stdin: chunksOf(data, 4096),
    flags: {},
    ids,
    cwd: PathSpec.fromStrPath('/'),
    vfs: { kind: 'ram' } as never,
  } as Context
  const result = await shufGeneric([], [], ctx, stubStream, stubWrite)
  if (result?.[0] == null) throw new Error('shuf declined')
  expect(result[1].exitCode).toBe(0)
  expect(await sha256Hex(await materialize(result[0]))).toBe(digest)
  expect(ids.randomU32()).toBe(after)
})

it.each([
  [false, false],
  [true, false],
  [false, true],
])('keeps large records spilled and closes spools (repeat %s, early %s)', async (repeat, early) => {
  const stores = new Set<ByteSpool>()
  // The spy calls the saved method with its original receiver.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const read = ByteSpool.prototype.read
  const spy = vi.spyOn(ByteSpool.prototype, 'read').mockImplementation(async function (
    this: ByteSpool,
    offset: number,
    size: number,
  ) {
    stores.add(this)
    expect(size).toBeLessThanOrEqual(CHUNK_SIZE)
    return read.call(this, offset, size)
  })
  const piece = new Uint8Array(CHUNK_SIZE).fill(120)
  const pieces = (17 * 1024 * 1024) / CHUNK_SIZE
  async function* source(): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    for (let record = 0; record < 2; record++) {
      for (let at = 0; at < pieces; at++) yield piece
      yield Uint8Array.of(10)
    }
  }
  const ctx = {
    stdin: source(),
    flags: { head_count: '2', repeat },
    ids: new SeededIdSource(5),
    cwd: PathSpec.fromStrPath('/'),
    vfs: { kind: 'ram' } as never,
  } as Context
  try {
    const result = await shufGeneric([], [], ctx, stubStream, stubWrite)
    if (result === null) throw new Error('shuf declined')
    const [output, io] = result
    if (output === null || output instanceof Uint8Array) throw new Error('shuf must stream')
    let total = 0
    try {
      for await (const chunk of output) {
        total += chunk.length
        expect(chunk.length).toBeLessThanOrEqual(CHUNK_SIZE)
        if (early) break
      }
    } finally {
      await closeQuietly(output)
    }
    expect(io.exitCode).toBe(0)
    expect(total).toBe(early ? CHUNK_SIZE : 2 * (pieces * CHUNK_SIZE + 1))
    expect(stores.size).toBeGreaterThan(0)
    expect([...stores].every((store) => store.closed)).toBe(true)
  } finally {
    spy.mockRestore()
  }
})

it.each([
  [0, false],
  [1, false],
  [0, true],
  [1, true],
] as const)('closes every spool after cleanup failure %i (early %s)', async (failedAt, early) => {
  const closed: ByteSpool[] = []
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const original = ByteSpool.prototype.close
  const first = new Error('first close failed')
  const later = new Error('later close failed')
  const debug = vi.fn()
  const stopLog = onLog('mirage.commands.builtin.generic.shuf', 'debug', debug)
  const close = vi.spyOn(ByteSpool.prototype, 'close').mockImplementation(async function (
    this: ByteSpool,
  ) {
    closed.push(this)
    await original.call(this)
    if (closed.length === failedAt + 1) throw first
    if (failedAt === 0 && closed.length === 3) throw later
  })
  const ctx = {
    flags: { echo: true },
    stdin: null,
    ids: new SeededIdSource(5),
    cwd: PathSpec.fromStrPath('/'),
    vfs: { kind: 'ram' } as never,
  } as Context
  try {
    const result = await shufGeneric([], ['a', 'b'], ctx, stubStream, stubWrite)
    if (result?.[0] == null) throw new Error('shuf declined')
    expect(result[1].exitCode).toBe(0)
    if (early) await closeQuietly(result[0])
    else await expect(materialize(result[0])).rejects.toBe(first)
    await closeQuietly(result[0])
    expect(closed).toHaveLength(3)
    expect(closed.every((spool) => spool.closed)).toBe(true)
    if (failedAt === 0) expect(debug).toHaveBeenCalledWith(`shuf cleanup failed: ${String(later)}`)
  } finally {
    close.mockRestore()
    stopLog()
  }
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_shuf.py.
it.each([
  ['seq 5 > r; shuf -n 0 -e a b', '', '', 0],
  ['seq 5 > r; shuf -i 5-1; echo rc=$?', 'rc=1\n', "shuf: invalid input range: '5-1'\n", 0],
  ['seq 5 > r; shuf -i x; echo rc=$?', 'rc=1\n', "shuf: invalid input range: 'x'\n", 0],
  ['shuf nope; echo rc=$?', 'rc=1\n', 'shuf: nope: No such file or directory\n', 0],
  ['seq 5 > r; shuf -n x -e a; echo rc=$?', 'rc=1\n', "shuf: invalid line count: 'x'\n", 0],
  ['seq 5 > r; shuf -e; echo rc=$?', 'rc=0\n', '', 0],
  [
    'shuf -i 1-3 -e a; echo rc=$?',
    'rc=1\n',
    "shuf: cannot combine -e and -i options\nTry 'shuf --help' for more information.\n",
    0,
  ],
  ['shuf -e a b c | sort', 'a\nb\nc\n', '', 0],
  ['shuf -n 1 -e a', 'a\n', '', 0],
  ['shuf -e /data/x', '/data/x\n', '', 0],
  ['shuf -e a -n 1', 'a\n', '', 0],
  ['shuf -n 0 -e a b', '', '', 0],
  ['shuf -e', '', '', 0],
  ['shuf -r -n 2 -e a', 'a\na\n', '', 0],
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
