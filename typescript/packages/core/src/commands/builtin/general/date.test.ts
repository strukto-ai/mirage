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

import { PathSpec } from '../../../types.ts'
import { describe, expect, it } from 'vitest'
import { materialize } from '../../../io/types.ts'
import { runWithSystemClock, type Clock } from '../../../utils/clock.ts'
import { MountMode } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { GENERAL_DATE } from './date.ts'

const DEC = new TextDecoder()

async function runDate(
  texts: string[] = [],
  flags: Record<string, string | boolean | number | string[]> = {},
): Promise<string> {
  const vfs = new RAMVFS()
  const cmd = GENERAL_DATE[0]
  if (cmd === undefined) throw new Error('date not registered')
  const result = await cmd.fn((vfs as { accessor?: unknown }).accessor as never, [], texts, {
    stdin: null,
    flags,
    cwd: PathSpec.fromStrPath('/'),
  })
  if (result === null) return ''
  const [out] = result
  if (out === null) return ''
  const buf = out instanceof Uint8Array ? out : await materialize(out as AsyncIterable<Uint8Array>)
  return DEC.decode(buf)
}

async function runDateIo(
  texts: string[] = [],
  flags: Record<string, string | boolean | number | string[]> = {},
): Promise<[string, string, number]> {
  const vfs = new RAMVFS()
  const cmd = GENERAL_DATE[0]
  if (cmd === undefined) throw new Error('date not registered')
  const result = await cmd.fn((vfs as { accessor?: unknown }).accessor as never, [], texts, {
    stdin: null,
    flags,
    cwd: PathSpec.fromStrPath('/'),
  })
  if (result === null) return ['', '', 0]
  const [out, io] = result
  const buf =
    out === null
      ? new Uint8Array()
      : out instanceof Uint8Array
        ? out
        : await materialize(out as AsyncIterable<Uint8Array>)
  const errRaw =
    io.stderr === null
      ? new Uint8Array()
      : io.stderr instanceof Uint8Array
        ? io.stderr
        : await materialize(io.stderr as AsyncIterable<Uint8Array>)
  return [DEC.decode(buf), DEC.decode(errRaw), io.exitCode]
}

describe('date GNU format specifiers', () => {
  const AT = '2026-08-16T13:45:30Z'

  it('renders week numbers and the ISO week-based year', async () => {
    expect(await runDate(['+%V|%U|%W|%G|%g'], { date: AT, utc: true })).toBe('33|33|32|2026|26\n')
  })

  it('renders C-locale %c, %x, %X and the %n/%t escapes', async () => {
    expect(await runDate(['+%c|%x|%X|%n|%t'], { date: AT, utc: true })).toBe(
      'Sun Aug 16 13:45:30 2026|08/16/26|13:45:30|\n|\t\n',
    )
  })
})

describe('date -d expressions', () => {
  it('produces a date, never NaN, for a bare relative expression', async () => {
    const out = await runDate(['+%F'], { date: '24 hours ago', utc: true })
    expect(out).toMatch(/^\d{4}-\d{2}-\d{2}\n$/)
  })

  // GNU ACCEPTS an empty (or blank) `-d`, exit 0, at today 00:00:00:
  // gnulib's parse-datetime sees no component at all and falls through to
  // "a date with no time". Measured on coreutils 9.4 under
  // `LC_ALL=C TZ=UTC`. mirage used to answer `date: invalid date ''` and
  // exit 1. Mirrors test_date.py.
  it('reads an empty expression as today at midnight', async () => {
    const [out, stderr, code] = await runDateIo(['+%H:%M:%S'], { date: '', utc: true })
    expect([out, stderr, code]).toEqual(['00:00:00\n', '', 0])
    const day = await runDate(['+%Y-%m-%d'], { date: '', utc: true })
    expect(day).toBe(await runDate(['+%Y-%m-%d'], { utc: true }))
  })
})

async function runDateEnv(
  env: Record<string, string>,
  texts: string[] = [],
  flags: Record<string, string | boolean | number | string[]> = {},
): Promise<[string, string, number]> {
  const vfs = new RAMVFS()
  const cmd = GENERAL_DATE[0]
  if (cmd === undefined) throw new Error('date not registered')
  const result = await cmd.fn((vfs as { accessor?: unknown }).accessor as never, [], texts, {
    stdin: null,
    flags,
    cwd: PathSpec.fromStrPath('/'),
    env,
  })
  if (result === null) return ['', '', 0]
  const [out, io] = result
  const buf =
    out === null
      ? new Uint8Array()
      : out instanceof Uint8Array
        ? out
        : await materialize(out as AsyncIterable<Uint8Array>)
  const err = io.stderr === null ? new Uint8Array() : await materialize(io.stderr)
  return [DEC.decode(buf), DEC.decode(err), io.exitCode]
}

// Pinned against GNU date 9.x on debian:stable-slim with tzdata: the zone
// is the command environment's TZ, `-u` outranks it, and an instant
// renders on the calendar day the zone shows (issue #1070). The zone comes
// from `ctx.env` alone: process.env.TZ is never read or written.
describe('date honors the command environment TZ', () => {
  it.each([
    [{ TZ: 'UTC' }, ['+%a %Z'], { date: '@0' }, 'Thu UTC\n'],
    [{ TZ: 'UTC' }, [], { date: '@0' }, 'Thu Jan  1 00:00:00 UTC 1970\n'],
  ])('%j %j %j', async (env, texts, flags, expected) => {
    expect(await runDateEnv(env, texts, flags)).toEqual([expected, '', 0])
  })

  it('reads each invocation its own zone with no process state between them', async () => {
    const before = process.env.TZ
    const results = await Promise.all([
      runDateEnv({ TZ: 'Asia/Hong_Kong' }, ['+%H %z'], { date: '@0' }),
      runDateEnv({ TZ: 'UTC' }, ['+%H %z'], { date: '@0' }),
      runDateEnv({ TZ: 'Asia/Hong_Kong' }, ['+%H %z'], { date: '@0' }),
      runDateEnv({}, ['+%H %z'], { date: '@0', utc: true }),
    ])
    expect(results.map((r) => r[0])).toEqual([
      '08 +0800\n',
      '00 +0000\n',
      '08 +0800\n',
      '00 +0000\n',
    ])
    expect(process.env.TZ).toBe(before)
  })
})

it('is UTC with no TZ, whatever zone the server is in', async () => {
  for (const d of ['@1789430400', '@1767225600']) {
    for (const format of [[], ['+%Z %z']]) {
      const implicit = await runDateEnv({}, format, { date: d })
      expect(implicit).toEqual(await runDateEnv({ TZ: 'UTC' }, format, { date: d }))
    }
    expect((await runDateEnv({}, ['+%Z %z'], { date: d }))[0]).toBe('UTC +0000\n')
  }
})

// `date -d` names the refused expression through gnulib's quote(), so a
// byte outside 0x20-0x7e comes back escaped rather than interpolated raw.
// Every row measured against GNU coreutils 9.4 under `LC_ALL=C` with a raw
// `bytes` argv (`date -d x<B>`). Mirrors test_date.py.
async function runDateStderr(d: string): Promise<[string, number]> {
  const vfs = new RAMVFS()
  const cmd = GENERAL_DATE[0]
  if (cmd === undefined) throw new Error('date not registered')
  const result = await cmd.fn((vfs as { accessor?: unknown }).accessor as never, [], [], {
    stdin: null,
    flags: { date: d },
    cwd: PathSpec.fromStrPath('/'),
  })
  if (result === null) throw new Error('date returned no result')
  await materialize(result[0])
  const [, io] = result
  return [DEC.decode(io.stderr as Uint8Array), io.exitCode]
}

describe('date quotes the expression it refuses', () => {
  it.each([
    ['xé', 'x\\303\\251'],
    ['x\\', 'x\\\\'],
  ])('escapes %j in the invalid-date clause', async (value, escaped) => {
    expect(await runDateStderr(value)).toEqual([`date: invalid date '${escaped}'\n`, 1])
  })
})

describe('date output formats through the shell', () => {
  // GNU's output formats, one per option, measured on coreutils 9.7
  // (debian:stable-slim): -I[FMT] takes its precision attached or after `=`
  // and matches it by prefix, --rfc-3339=FMT takes the narrower set, and a
  // line with no format option prints `%e`, a space-padded day. Mirrors
  // test_date.py.
  const AT = '2024-03-05T07:08:09.5Z'
  const ISO_VALID =
    "Valid arguments are:\n  - 'hours'\n  - 'minutes'\n  - 'date'\n  - 'seconds'\n  - 'ns'\n" +
    "Try 'date --help' for more information.\n"

  function makeWs(): Workspace {
    const ram = new RAMVFS()
    return new Workspace({ '/ram': ram }, { mode: MountMode.WRITE })
  }

  it.each([
    [`date -d ${AT} -Isu`, "date: invalid argument 'su' for '--iso-8601'\n" + ISO_VALID],
    [`date -d ${AT} -I -R a b`, 'date: multiple output formats specified\n'],
  ])('%s refuses', async (line, err) => {
    const ws = makeWs()
    const io = await ws.shell(line)
    await ws.close()
    expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual(['', err, 1])
  })
})

// Mirrors test_date_f_closed_early_closes_its_input.
it.each([0, 1])('closes the -f input when its output closes after %i pulls', async (pulls) => {
  let closed = 0
  const enc = new TextEncoder()
  const lines = async function* (): AsyncGenerator<Uint8Array> {
    try {
      await Promise.resolve()
      yield enc.encode('@0\n@1\n')
      yield enc.encode('@2\n')
    } finally {
      closed += 1
    }
  }
  const cmd = GENERAL_DATE[0]
  if (cmd === undefined) throw new Error('date not registered')
  const vfs = { read: () => Promise.resolve(lines()) }
  const result = await cmd.fn(undefined as never, [], ['+%s'], {
    stdin: null,
    flags: { u: true, file: PathSpec.fromStrPath('/l') },
    cwd: PathSpec.fromStrPath('/'),
    vfs,
  } as never)
  const out = (result?.[0] as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
  for (let i = 0; i < pulls; i += 1) {
    const step = await out.next()
    expect(step.done === true ? '' : DEC.decode(step.value)).toMatch(/^0\n/)
  }
  await out.return?.()
  expect(closed).toBe(1)
})

// Mirrors test_date_f_prints_each_line_and_reports_the_rest and
// test_date_f_answers_a_line_naming_its_own_zone.
describe('date -f', () => {
  async function run(setup: string, line: string): Promise<[string, string, number]> {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell(setup)
      const io = await ws.shell(line)
      return [io.stdoutText, io.stderrText, io.exitCode]
    } finally {
      await ws.close()
    }
  }

  it('prints each line and reports the rest', async () => {
    expect(
      await run(
        "printf '2001-02-03 04:05:06.123456789\\n\\n  \\nnot a date\\n@5' > /l",
        "date -u -f /l '+%T.%N'",
      ),
    ).toEqual([
      '04:05:06.123456789\n00:00:00.000000000\n00:00:00.000000000\n00:00:05.000000000\n',
      "date: invalid date 'not a date'\n",
      1,
    ])
  })

  it('answers a line naming its own zone', async () => {
    expect(
      await run(
        `printf 'TZ="Asia/Tokyo" 2001-02-03 04:05:06\\n' > /z`,
        "TZ=America/New_York date -f /z '+%F %T %Z %z'",
      ),
    ).toEqual(['2001-02-02 14:05:06 EST -0500\n', '', 0])
  })
})

// Mirrors test_date_f_reads_the_clock_as_each_read_returns.
it('reads the clock as each -f read returns', async () => {
  let seconds = 1000
  const clock = {
    now: (): number => {
      seconds += 1000
      return seconds
    },
  } as unknown as Clock
  const enc = new TextEncoder()
  const lines = async function* (): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    yield enc.encode('now\n')
    yield enc.encode('now\n')
  }
  const cmd = GENERAL_DATE[0]
  if (cmd === undefined) throw new Error('date not registered')
  const vfs = { read: () => Promise.resolve(lines()) }
  const out = await runWithSystemClock(clock, async () => {
    const result = await cmd.fn(undefined as never, [], ['+%s'], {
      stdin: null,
      flags: { u: true, file: PathSpec.fromStrPath('/l') },
      cwd: PathSpec.fromStrPath('/'),
      vfs,
    } as never)
    return materialize(result?.[0] ?? null)
  })
  const [first, second] = DEC.decode(out).trim().split('\n').map(Number)
  expect((second ?? 0) - (first ?? 0)).toBe(1000)
})

// Outputs from GNU coreutils 9.7 and tzdata (debian:stable-slim), each line in a
// fresh directory. Mirrors test_date.py.
it.each([
  ['TZ=UTC date -d @0 -I', '1970-01-01\n', '', 0],
  ['TZ=UTC date -d @0 -Iseconds', '1970-01-01T00:00:00+00:00\n', '', 0],
  ['TZ=UTC date -d @0 -Iminutes', '1970-01-01T00:00+00:00\n', '', 0],
  ['TZ=UTC date -d @0 -Ihours', '1970-01-01T00+00:00\n', '', 0],
  ['TZ=UTC date -d @0 -Ins', '1970-01-01T00:00:00,000000000+00:00\n', '', 0],
  ['TZ=UTC date -d @0 -Idate', '1970-01-01\n', '', 0],
  [
    'TZ=UTC date -d @0 --iso-8601=bogus; echo rc=$?',
    'rc=1\n',
    "date: invalid argument 'bogus' for '--iso-8601'\nValid arguments are:\n  - 'hours'\n  - 'minutes'\n  - 'date'\n  - 'seconds'\n  - 'ns'\nTry 'date --help' for more information.\n",
    0,
  ],
  ['TZ=UTC date -d @0 --rfc-3339=date', '1970-01-01\n', '', 0],
  ['TZ=UTC date -d @0 --rfc-3339=seconds', '1970-01-01 00:00:00+00:00\n', '', 0],
  ['TZ=UTC date -d @0 --rfc-3339=ns', '1970-01-01 00:00:00.000000000+00:00\n', '', 0],
  [
    'TZ=UTC date -d @0 --rfc-3339; echo rc=$?',
    'rc=1\n',
    "date: option '--rfc-3339' requires an argument\nTry 'date --help' for more information.\n",
    0,
  ],
  [
    'TZ=UTC date -d @0 --rfc-3339=bogus; echo rc=$?',
    'rc=1\n',
    "date: invalid argument 'bogus' for '--rfc-3339'\nValid arguments are:\n  - 'date'\n  - 'seconds'\n  - 'ns'\nTry 'date --help' for more information.\n",
    0,
  ],
  ['TZ=UTC date -d @0 -R', 'Thu, 01 Jan 1970 00:00:00 +0000\n', '', 0],
  ['TZ=UTC date -d @0 --rfc-email', 'Thu, 01 Jan 1970 00:00:00 +0000\n', '', 0],
  ['TZ=UTC date -d @0 -I -R; echo rc=$?', 'rc=1\n', 'date: multiple output formats specified\n', 0],
  [
    'TZ=UTC date -d @0 -I +%s; echo rc=$?',
    'rc=1\n',
    'date: multiple output formats specified\n',
    0,
  ],
  [
    'TZ=UTC date -d @0 +%s +%Y; echo rc=$?',
    'rc=1\n',
    "date: extra operand '+%Y'\nTry 'date --help' for more information.\n",
    0,
  ],
  ['TZ=UTC date -d x +%T; echo rc=$?', '11:00:00\nrc=0\n', '', 0],
  ['TZ=UTC date --resolution', '0.000000001\n', '', 0],
  ['TZ=UTC date --resolution +%s; echo rc=$?', '0\nrc=0\n', '', 0],
  [
    "TZ=UTC date -u -d '2000-01-02 03:04:05' '+%F %T %Z %z %j %U %W %a %A %b %B %p %I %M %S %N %e %k %l %H %y %C %u %w %G %g %V %h %%'",
    '2000-01-02 03:04:05 UTC +0000 002 01 00 Sun Sunday Jan January AM 03 04 05 000000000  2  3  3 03 00 20 7 0 1999 99 52 Jan %\n',
    '',
    0,
  ],
  [
    "TZ=UTC date -u -d '2000-01-02 03:04:05' '+%c|%x|%X|%D|%R|%r|%s'",
    'Sun Jan  2 03:04:05 2000|01/02/00|03:04:05|01/02/00|03:04|03:04:05 AM|946782245\n',
    '',
    0,
  ],
  [
    "TZ=UTC date -u -d '2000-01-02 03:04:05' '+%-d %_d %0e %^a %#b %10S %-H'",
    '2  2 02 SUN JAN 0000000005 3\n',
    '',
    0,
  ],
  ["TZ=UTC date -u -d '2000-01-02 03:04:05' '+%:z %::z %:::z'", '+00:00 +00:00:00 +00\n', '', 0],
  ["TZ=UTC date -u -d '2000-01-02 03:04:05' '+%q %Q'", '1 %Q\n', '', 0],
  [
    "printf 'x\\n' > f; touch -d '2000-01-02 03:04:05' f; TZ=UTC date -r f",
    'Sun Jan  2 03:04:05 UTC 2000\n',
    '',
    0,
  ],
  [
    "printf 'x\\n' > f; touch -d '2000-01-02 03:04:05' f; TZ=UTC date -r f +%s",
    '946782245\n',
    '',
    0,
  ],
  ['TZ=UTC date -r nope; echo rc=$?', 'rc=1\n', 'date: nope: No such file or directory\n', 0],
  [
    "printf '2000-01-02\\n@0\\n' > dates; TZ=UTC date -f dates +%F",
    '2000-01-02\n1970-01-01\n',
    '',
    0,
  ],
  [
    "printf '2000-01-02\\nbogus\\n@0\\n' > dates; TZ=UTC date -f dates +%F; echo rc=$?",
    '2000-01-02\n1970-01-01\nrc=1\n',
    "date: invalid date 'bogus'\n",
    0,
  ],
  ["printf '@0\\n' | TZ=UTC date -f - +%s", '0\n', '', 0],
  ['TZ=UTC date -f nope; echo rc=$?', 'rc=1\n', 'date: nope: No such file or directory\n', 0],
  ['mkdir d; TZ=UTC date -f d; echo rc=$?', 'rc=1\n', 'date: d: read error: Is a directory\n', 0],
  [
    'TZ=UTC date -f dates -d @0; echo rc=$?',
    'rc=1\n',
    "date: the options to specify dates for printing are mutually exclusive\nTry 'date --help' for more information.\n",
    0,
  ],
  [
    'TZ=UTC date -s @0; echo rc=$?',
    'Thu Jan  1 00:00:00 UTC 1970\nrc=1\n',
    'date: cannot set date: Operation not permitted\n',
    0,
  ],
  [
    "TZ=UTC date -s '2000-01-01' +%s; echo rc=$?",
    '946684800\nrc=1\n',
    'date: cannot set date: Operation not permitted\n',
    0,
  ],
  [
    'TZ=UTC date 0101000000; echo rc=$?',
    'Sat Jan  1 00:00:00 UTC 2000\nrc=1\n',
    'date: cannot set date: Operation not permitted\n',
    0,
  ],
  ["TZ=UTC date -u -d '2000-01-02T03:04:05Z' +%s", '946782245\n', '', 0],
  ["TZ=UTC date -u -d '2000-01-02 03:04:05 +0100' +%s", '946778645\n', '', 0],
  ["TZ=UTC date -u -d 'tomorrow' > /dev/null; echo rc=$?", 'rc=0\n', '', 0],
  ["TZ=UTC date -u -d '2000-01-02 + 1 day' +%F", '2000-01-03\n', '', 0],
  ["TZ=UTC date -u -d '2000-01-02 - 1 month' +%F", '1999-12-02\n', '', 0],
  ["TZ=UTC date -u -d 'next monday' > /dev/null; echo rc=$?", 'rc=0\n', '', 0],
  ['TZ=America/New_York date -d @0 +%Z%z', 'EST-0500\n', '', 0],
  ['TZ=UTC date --utc -d @0 +%T', '00:00:00\n', '', 0],
  ['TZ=UTC date --universal -d @0 +%T', '00:00:00\n', '', 0],
  ['TZ=UTC date --date=@86400 +%F', '1970-01-02\n', '', 0],
  [
    'TZ=UTC date --bogus; echo rc=$?',
    'rc=1\n',
    "date: unrecognized option '--bogus'\nTry 'date --help' for more information.\n",
    0,
  ],
  ["TZ=UTC date -d @0 '+%'; echo rc=$?", '%\nrc=0\n', '', 0],
  ["TZ=UTC date -d @0 '+%J'", '%J\n', '', 0],
  [
    'getconf; echo rc=$?',
    'rc=2\n',
    'Usage: getconf [-v specification] variable_name [pathname]\n       getconf -a [pathname]\n',
    0,
  ],
  [
    'TZ=UTC date -d @0 -s @0; echo rc=$?',
    'rc=1\n',
    "date: the options to print and set the time may not be used together\nTry 'date --help' for more information.\n",
    0,
  ],
  [
    'TZ=UTC date -s @0 0101; echo rc=$?',
    'rc=1\n',
    "date: the argument '0101' lacks a leading '+';\nwhen using an option to specify date(s), any non-option\nargument must be a format string beginning with '+'\nTry 'date --help' for more information.\n",
    0,
  ],
  [
    'TZ=UTC date --set=@0 +%s; echo rc=$?',
    '0\nrc=1\n',
    'date: cannot set date: Operation not permitted\n',
    0,
  ],
  [
    'TZ=UTC date -s @0 -I; echo rc=$?',
    '1970-01-01\nrc=1\n',
    'date: cannot set date: Operation not permitted\n',
    0,
  ],
  [
    'TZ=UTC date -s @0 -r /etc; echo rc=$?',
    'rc=1\n',
    "date: the options to print and set the time may not be used together\nTry 'date --help' for more information.\n",
    0,
  ],
  [
    'TZ=UTC date -u -s @0; echo rc=$?',
    'Thu Jan  1 00:00:00 UTC 1970\nrc=1\n',
    'date: cannot set date: Operation not permitted\n',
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
