import { describe, expect, it } from 'vitest'
import { ContentType, DEVICE_NUMBERS_KEY, FileStat, FileType } from '../../../types.ts'
import {
  blockSizeOf,
  contextTime,
  DEFAULT_COLUMNS,
  formatFindLs,
  formatLsLong,
  fullIsoTime,
  humanSize,
  lsModeString,
  scaledSize,
  styledTime,
  timeOf,
} from './formatting.ts'
import { resolveTz } from '../../../utils/timezone.ts'
import { ManualClock, runWithSystemClock } from '../../../utils/clock.ts'

it.each([
  [null, '2020-01-02T03:04:00Z', '- Jan  2  2020'],
  [0, null, '0 -'],
  [null, null, '- -'],
] as const)('keeps unknown size and time independent', (size, modified, expected) => {
  const row = new FileStat({ name: 'file', type: FileType.FILE, size, modified })
  expect(formatLsLong([row])[0]).toBe(`-rw-r--r-- 1 root root ${expected} file`)
})

it('a fifo row is prw with size zero', () => {
  const row = new FileStat({ name: '63', type: FileType.FIFO })
  expect(lsModeString(row)).toBe('prw-------')
  const line = formatLsLong([row])[0] ?? ''
  expect(line.startsWith('prw------- ')).toBe(true)
  expect(line.endsWith(' 0 - 63')).toBe(true)
})

it('renders full-iso with the stamp digits in the zone', () => {
  const stamp = '2026-03-04T05:06:07.123456789Z'
  expect(fullIsoTime(stamp)).toBe('2026-03-04 05:06:07.123456789 +0000')
  expect(fullIsoTime(stamp, resolveTz('Asia/Hong_Kong'))).toBe(
    '2026-03-04 13:06:07.123456789 +0800',
  )
  expect(fullIsoTime(null, resolveTz('UTC-8'))).toBe('1970-01-01 08:00:00.000000000 +0800')
})

// A millisecond clock can read the same for the file and the listing.
it.each([
  [0, 'Jan  2 03:04'],
  [1, 'Jan  2  2030'],
])('shows the time of a file made as the clock reads, %d s ahead', async (ahead, column) => {
  const modified = '2030-01-02T03:04:00Z'
  const made = new FileStat({ name: 'f', type: FileType.FILE, modified })
  const clock = new ManualClock(Date.parse(modified) / 1000 - ahead)
  const lines = await runWithSystemClock(clock, () => Promise.resolve(formatLsLong([made])))
  expect(lines[0]?.endsWith(` ${column} f`)).toBe(true)
})

it('reads ls and find -ls times in the zone TZ names', () => {
  // GNU: `TZ=Asia/Shanghai ls -l` and `find -ls` print the wall clock of
  // the zone `TZ` names, the date included; unset is UTC here.
  const old = new FileStat({
    name: 'old',
    type: FileType.FILE,
    size: 1,
    modified: '2020-01-02T20:04:00Z',
  })
  const shanghai = resolveTz('Asia/Shanghai')
  const columns = { ...DEFAULT_COLUMNS, zone: shanghai }
  expect(formatLsLong([old], { columns })[0]).toMatch(/ 1 Jan {2}3 {2}2020 old$/)
  expect(formatFindLs(old, null, shanghai)).toMatch(/ Jan {2}3 {2}2020 old$/)
  expect(formatLsLong([old])[0]).toMatch(/ 1 Jan {2}2 {2}2020 old$/)
  expect(styledTime(old.modified, '+%F %H %z', shanghai)).toBe('2020-01-03 04 +0800')
  expect(styledTime(old.modified, 'full-iso', shanghai)).toBe('2020-01-03 04:04:00.000000000 +0800')
})

it.each([
  ['9999-12-31T23:59:59.999999', '9999-12-31 23:59:59.999999000 +0000'],
  ['2026-03-04T05:06:07.999999', '2026-03-04 05:06:07.999999000 +0000'],
])('never rounds %s into the next second', (stamp, shown) => {
  expect(fullIsoTime(stamp)).toBe(shown)
  expect(styledTime(stamp, 'full-iso')).toBe(shown)
  expect(styledTime(stamp, '+%F %T')).toBe(shown.slice(0, 19))
})

// Read off GNU coreutils 9.7 (`ls -lh` on a file of each size, debian
// stable-slim). The three rows that matter are the ones a plain
// divide-and-format gets wrong: no suffix under 1024, rounding *up* to
// the shown precision (1025 -> 1.1K), and the decimal dropping once the
// value reaches ten (10240 -> 10K). 1048575 pins the carry: it ceils to
// 1024K, which GNU re-scales to 1.0M.
const GNU_HUMAN_SIZES: readonly (readonly [number, string])[] = [
  [0, '0'],
  [1, '1'],
  [24, '24'],
  [500, '500'],
  [999, '999'],
  [1000, '1000'],
  [1023, '1023'],
  [1024, '1.0K'],
  [1025, '1.1K'],
  [1126, '1.1K'],
  [1127, '1.2K'],
  [1536, '1.5K'],
  [2048, '2.0K'],
  [10188, '10K'],
  [10240, '10K'],
  [10241, '11K'],
  [11263, '11K'],
  [1048575, '1.0M'],
  [1048576, '1.0M'],
  [1024 * 1024 + 512 * 1024, '1.5M'],
  [1073741824, '1.0G'],
  // Past 2**53/10, so a `n * 10` intermediate stops being exact.
  // GNU says 1.8P; a float product rounds down and yields 1.7P.
  [1914029841632461, '1.8P'],
]

describe('humanSize', () => {
  it.each(GNU_HUMAN_SIZES)('formats %i as GNU does', (size, expected) => {
    expect(humanSize(size)).toBe(expected)
  })
})

describe('formatLsLong', () => {
  it('emits standard Unix ls -l format for a regular file', () => {
    const stat = new FileStat({
      name: 'file.txt',
      size: 5,
      type: FileType.FILE,
      content: ContentType.TEXT,
      modified: '2026-01-01T00:00:00Z',
    })
    const [line] = formatLsLong([stat])
    expect(line).toBe('-rw-r--r-- 1 root root 5 Jan  1  2026 file.txt')
  })

  it('renders the profile as both the owner and the group', () => {
    const stat = new FileStat({
      name: 'file.txt',
      size: 5,
      type: FileType.FILE,
      content: ContentType.TEXT,
      modified: '2026-01-01T00:00:00Z',
    })
    const identity = { profile: 'admin' }
    expect(formatLsLong([stat], { identity })[0]).toBe(
      '-rw-r--r-- 1 admin admin 5 Jan  1  2026 file.txt',
    )
    // A reported uid/gid (disk, or a chown in the overlay) wins over both.
    const owned = stat.with({ uid: 501, gid: 'staff' })
    expect(formatLsLong([owned], { identity })[0]).toBe(
      '-rw-r--r-- 1 501 staff 5 Jan  1  2026 file.txt',
    )
  })

  it('aligns a number right and a name left', () => {
    const stat = new FileStat({
      name: 'f',
      size: 0,
      type: FileType.FILE,
      modified: '2026-01-01T00:00:00Z',
    })
    const rows = [stat.with({ uid: 77, gid: 77 }), stat.with({ uid: 0, gid: 0 })]
    expect(formatLsLong(rows).map((line) => line.slice(0, 22))).toEqual([
      '-rw-r--r-- 1   77   77',
      '-rw-r--r-- 1 root root',
    ])
    const numeric = formatLsLong(rows, { columns: { ...DEFAULT_COLUMNS, numeric: true } })
    expect(numeric.map((line) => line.slice(0, 18))).toEqual([
      '-rw-r--r-- 1 77 77',
      '-rw-r--r-- 1  0  0',
    ])
  })

  it('keeps the owner columns on a metadata-less row', () => {
    // A synthetic directory with neither size nor mtime shows DIR_SIZE
    // and `-` for the time rather than inventing the epoch, and still
    // names who the session is; a file with neither shows `-` for both.
    const stat = new FileStat({ name: 'dev', type: FileType.DIRECTORY })
    expect(formatLsLong([stat])[0]).toBe('drwxr-xr-x 1 root root 4096 - dev')
    expect(formatLsLong([stat], { identity: { profile: 'admin' } })[0]).toBe(
      'drwxr-xr-x 1 admin admin 4096 - dev',
    )
    expect(formatLsLong([stat], { human: true })[0]).toBe('drwxr-xr-x 1 root root 4.0K - dev')
    const page = new FileStat({ name: 'page', type: FileType.FILE })
    expect(formatLsLong([page])[0]).toBe('-rw-r--r-- 1 root root - - page')
  })

  it('renders a device row with its numbers in the size column', () => {
    const nul = new FileStat({
      name: 'null',
      type: FileType.CHAR_DEVICE,
      extra: { [DEVICE_NUMBERS_KEY]: [1, 3] },
    })
    expect(formatLsLong([nul], { identity: { profile: 'admin' } })[0]).toBe(
      'crw-rw-rw- 1 admin admin 1, 3 - null',
    )
  })

  it('emits "d" type char and dir perms for directories', () => {
    const stat = new FileStat({
      name: 'sub',
      size: 0,
      type: FileType.DIRECTORY,
      modified: '2026-01-01T00:00:00Z',
    })
    const [line] = formatLsLong([stat])
    expect(line?.startsWith('drwxr-xr-x ')).toBe(true)
    expect(line?.endsWith(' sub')).toBe(true)
  })

  it('right-aligns sizes to common width', () => {
    const stats = [
      new FileStat({
        name: 'a',
        size: 5,
        type: FileType.FILE,
        content: ContentType.TEXT,
        modified: '2026-01-01T00:00:00Z',
      }),
      new FileStat({
        name: 'b',
        size: 1234,
        type: FileType.FILE,
        content: ContentType.TEXT,
        modified: '2026-01-01T00:00:00Z',
      }),
    ]
    const lines = formatLsLong(stats)
    expect(lines[0]).toContain('    5 Jan  1  2026 a')
    expect(lines[1]).toContain(' 1234 Jan  1  2026 b')
  })

  it('uses humanSize when human=true', () => {
    const stat = new FileStat({
      name: 'big',
      size: 2048,
      type: FileType.FILE,
      content: ContentType.TEXT,
      modified: '2026-01-01T00:00:00Z',
    })
    const [line] = formatLsLong([stat], { human: true })
    expect(line).toContain('2.0K')
    expect(line).not.toContain(' 2048 ')
  })
})

// mirage-rs answers --block-size as a divisor, a suffix and a human base;
// anything else is its bug, refused rather than guessed at.
it('reads the block size mirage-rs answers, and refuses another shape', () => {
  expect(blockSizeOf(null)).toBeNull()
  expect(blockSizeOf({ divisor: '1024', suffix: 'K', human_base: null })).toEqual({
    divisor: 1024n,
    suffix: 'K',
    humanBase: null,
  })
  expect(() => blockSizeOf('1K')).toThrow(/read block size as "1K"/)
  expect(() => blockSizeOf({ divisor: 1024, suffix: 'K', human_base: null })).toThrow()
})

// --block-size=si scales by 1000 with GNU's lowercase k, human-readable by
// 1024, and a fixed size rounds each count up to whole units (GNU ls 9.7).
it.each([
  ['si', { divisor: 1000n, suffix: '', humanBase: 1000 }, '1.5k'],
  ['human-readable', { divisor: 1024n, suffix: '', humanBase: 1024 }, '1.5K'],
  ['1K', { divisor: 1024n, suffix: 'K', humanBase: null }, '2K'],
])('scales 1500 bytes by --block-size=%s', (_name, block, shown) => {
  expect(scaledSize(1500, block, false)).toBe(shown)
})

// A context diff's header names the day, `%a %b %e %T %Y`; an unknown time is
// the epoch's.
it('gives a context diff time, the epoch for an unknown one', () => {
  expect(contextTime('2001-09-09T01:46:40Z')).toBe('Sun Sep  9 01:46:40 2001')
  expect(contextTime(null)).toBe('Thu Jan  1 00:00:00 1970')
})

// long-iso always prints the minute; iso pads an old time's year form to its
// recent form's width; +FORMAT holding a newline names the old form first.
it('renders the ISO and format time styles', () => {
  const old = '2001-09-09T01:46:40Z'
  expect(styledTime(old, 'long-iso')).toBe('2001-09-09 01:46')
  expect(styledTime(old, 'iso')).toBe('2001-09-09 ')
  expect(styledTime(old, '+%Y')).toBe('2001')
  expect(styledTime(old, '+%Y\n%H:%M')).toBe('2001')
  const recent = new Date(Date.now() - 3_600_000)
  const hhmm = `${String(recent.getUTCHours()).padStart(2, '0')}:${String(recent.getUTCMinutes()).padStart(2, '0')}`
  expect(styledTime(recent.toISOString(), '+%Y\n%H:%M')).toBe(hhmm)
  expect(styledTime(null, 'long-iso')).toBe('1970-01-01 00:00')
})

it('reads a time that names no zone as UTC, wherever the host runs', () => {
  const saved = process.env.TZ
  process.env.TZ = 'America/Los_Angeles'
  try {
    expect(styledTime('2001-09-09T01:46:40', 'long-iso')).toBe('2001-09-09 01:46')
  } finally {
    if (saved === undefined) delete process.env.TZ
    else process.env.TZ = saved
  }
})

// --author repeats the owner after the group, and -Z adds a security context
// no backend reports, `?`, as GNU ls 9.7 prints one it cannot read.
it('carries the author and context columns', () => {
  const row = new FileStat({
    name: 'f',
    type: FileType.FILE,
    size: 5,
    modified: '2001-09-09T01:46:40Z',
  })
  const columns = { ...DEFAULT_COLUMNS, author: true, context: true }
  expect(formatLsLong([row], { columns })).toEqual([
    '-rw-r--r-- 1 root root root ? 5 Sep  9  2001 f',
  ])
})

// A backend reports one clock: the access time falls back to it, and a birth
// time is never known.
it('picks the time an ls column shows', () => {
  const row = new FileStat({ name: 'f', type: FileType.FILE, modified: '2001-09-09T01:46:40Z' })
  expect([timeOf(row, 'atime'), timeOf(row, 'birth'), timeOf(row, 'mtime')]).toEqual([
    '2001-09-09T01:46:40Z',
    null,
    '2001-09-09T01:46:40Z',
  ])
})
