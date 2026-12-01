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

import {
  DEVICE_NUMBERS_KEY,
  FileType,
  LINK_TARGET_KEY,
  type FileStat,
  type LsTimeKind,
  type JsonValue,
} from '../../../types.ts'
import { systemNow } from '../../../utils/clock.ts'
import { isoTimestamp } from '../../../utils/dates.ts'
import {
  ALL_MODE_BITS,
  BLOCK_UNIT,
  blockCount,
  contentSize,
  fileMode,
  linkCount,
  posixMode,
  sizeUnknown,
} from '../../../utils/stat_view.ts'
import { UTC_ZONE, type Zone } from '../../../utils/timezone.ts'
import {
  EPOCH_LS_TIME,
  FIND_FUTURE_SECONDS,
  FIND_LS_ESCAPES,
  FIND_OLD_SECONDS,
  LS_RECENT_SECONDS,
  MONTHS,
} from './constants.ts'
import {
  groupId,
  groupLabel,
  groupName,
  ownerId,
  ownerLabel,
  ownerName,
  UNKNOWN_NAME,
  type Identity,
} from './identity.ts'
import { gnuStrftime } from './strftime.ts'

// What a stat field a VFS cannot know renders as, in `stat -c` and in
// the inode column of `find -ls`.
export const UNKNOWN_STAT_FIELD = '?'

// The unit `ls -s` and its `total` line count in when no --block-size
// names another, GNU's default output block size.
export const LS_BLOCK = 1024

// FileStat.extra key marking an `ls` row whose stat failed: the listing
// named the entry, so GNU keeps its row, and every fact only a stat
// supplies prints as UNKNOWN_STAT_FIELD. Its type is a directory's when
// the listing slash-marked it, and unknown otherwise.
export const STAT_FAILED_KEY = 'stat_failed'

const EPOCH = new Date(0)

/** How --block-size scales the size column: bytes per printed unit
 * (sizes round up), the suffix GNU prints after the count, and the
 * human base (1024 for human-readable, 1000 for si) when it is one of
 * the two -h scales instead of a fixed divisor. */
export interface BlockSize {
  readonly divisor: bigint
  readonly suffix: string
  readonly humanBase: number | null
}

/** Which columns an `ls` row carries and how its time is spelled: -g
 * drops the owner, -o the group, -n prints both as ids, --author adds the
 * owner after the group; -i leads with the inode column and -Z puts the
 * context column before the size, each `?` since a VFS has no inode or
 * context; -s leads with the blocks each entry takes, after the inode;
 * timeKind picks the timestamp; timeStyle is `locale` (the six-month
 * rule), `full-iso`, `long-iso`, `iso` or `+FORMAT`; zone is the one the
 * command's `TZ` names, UTC when unset, which the time column reads in. */
export interface LsColumns {
  readonly owner: boolean
  readonly group: boolean
  readonly numeric: boolean
  readonly author: boolean
  readonly inode: boolean
  readonly blocks: boolean
  readonly context: boolean
  readonly timeKind: LsTimeKind
  readonly timeStyle: string
  readonly blockSize: BlockSize | null
  readonly zone: Zone
}

export const DEFAULT_COLUMNS: LsColumns = Object.freeze({
  owner: true,
  group: true,
  numeric: false,
  author: false,
  inode: false,
  blocks: false,
  context: false,
  timeKind: 'mtime',
  timeStyle: 'locale',
  blockSize: null,
  zone: UTC_ZONE,
})

export function blockSizeOf(raw: JsonValue | undefined): BlockSize | null {
  if (raw === null) return null
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const { divisor, suffix, human_base: base } = raw
    if (
      typeof divisor === 'string' &&
      typeof suffix === 'string' &&
      (base === null || typeof base === 'number')
    ) {
      return { divisor: BigInt(divisor), suffix, humanBase: base }
    }
  }
  throw new Error(`mirage-rs read block size as ${JSON.stringify(raw)}`)
}

// The size column under -h or --block-size, bytes otherwise.
export function scaledSize(n: number, block: BlockSize | null, human: boolean): string {
  if (block === null) return human ? humanSize(n) : String(n)
  if (block.humanBase === 1000) return humanScaled(n, 1000, ['', 'k', 'M', 'G', 'T', 'P', 'E'])
  if (block.humanBase !== null) return humanSize(n)
  const count = BigInt(Math.trunc(n))
  return `${((count + block.divisor - 1n) / block.divisor).toString()}${block.suffix}`
}

/**
 * The rounding GNU prints sizes with, shared by `-h` and `-H`.
 *
 * Three rules, none of which fall out of a plain divide-and-format.
 * Below one unit GNU prints the count alone -- `24`, never `24B`. Above
 * it the value is rounded *up* to the precision shown, so 1025 bytes is
 * `1.1K` rather than `1.0K`. And the decimal is dropped once the scaled
 * value reaches ten, giving `10K` rather than `10.0K`. Rounding up can
 * carry past the base (1048575 bytes ceils to 1024K, which GNU shows as
 * `1.0M`), so the unit is re-chosen after rounding instead of once up
 * front.
 *
 * @param n byte count
 * @param base 1024 for `-h`, 1000 for `-H`
 * @param units suffixes indexed by power; index 0 is unused because a
 *   sub-unit count carries no suffix at all
 */
export function humanScaled(n: number, base: number, units: readonly string[]): string {
  if (n < base) return String(n)
  // BigInt, not number: `n * 10` leaves the safe-integer range a little
  // under a petabyte, and the product silently rounds down before the
  // ceiling, which then lands on the wrong tenth -- 1914029841632461
  // bytes read `1.7P` where GNU and Python say `1.8P`. Python does this
  // in arbitrary-precision ints, so BigInt is the faithful mirror rather
  // than a workaround. A count this large is integral; truncating guards
  // the BigInt conversion against a fractional caller.
  const value = BigInt(Math.trunc(n))
  const big = BigInt(base)
  let i = 1
  let divisor = big
  for (;;) {
    const tenths = (value * 10n + divisor - 1n) / divisor
    if (tenths < 100n) {
      const unit = (tenths / 10n).toString()
      const decimal = (tenths % 10n).toString()
      return `${unit}.${decimal}${units[i] ?? ''}`
    }
    const whole = (value + divisor - 1n) / divisor
    if (whole < big || i === units.length - 1) return `${whole.toString()}${units[i] ?? ''}`
    i += 1
    divisor *= big
  }
}

export function humanSize(n: number): string {
  return humanScaled(n, 1024, ['', 'K', 'M', 'G', 'T', 'P', 'E'])
}

export function lsModeString(s: FileStat): string {
  const mode = posixMode(s)
  return fileMode(s.mode === null ? mode : (mode & ~ALL_MODE_BITS) | (s.mode & ALL_MODE_BITS))
}

// The time column: `Mon DD HH:MM` for a recent time, `Mon DD  YYYY` for an
// old or future one, as GNU prints it. `findRule` uses findutils' window
// (old past 180 days, future past an hour) rather than ls's (the last
// half year, never the future).
// A stat timestamp as a Date, null when unknown or unreadable.
function parseWhen(modified: string | null | undefined): Date | null {
  if (modified === null || modified === undefined || modified === '') return null
  const t = Date.parse(modified)
  return Number.isNaN(t) ? null : new Date(t)
}

// GNU's "recent" test: within the last half year and not in the future
// for ls, findutils' wider window for `find -ls`.
function isRecent(when: number, findRule: boolean): boolean {
  const now = systemNow()
  if (findRule) return !(now > when + FIND_OLD_SECONDS || when > now + FIND_FUTURE_SECONDS)
  return now - LS_RECENT_SECONDS < when && when < now
}

// The time column on `zone`'s clock: `Mon DD HH:MM` for a recent time,
// `Mon DD  YYYY` for an old or future one, as GNU prints it.
function lsTimeString(
  modified: string | null | undefined,
  findRule = false,
  zone: Zone = UTC_ZONE,
): string {
  const d = parseWhen(modified)
  if (d === null) return EPOCH_LS_TIME
  const wall = zone.parts(d)
  const month = MONTHS[wall.month] ?? 'Jan'
  const day = String(wall.day).padStart(2)
  if (!isRecent(d.getTime() / 1000, findRule)) return `${month} ${day}  ${String(wall.year)}`
  const hh = String(wall.hour).padStart(2, '0')
  const mm = String(wall.minute).padStart(2, '0')
  return `${month} ${day} ${hh}:${mm}`
}

// The time column under --time-style. full-iso, long-iso and iso are
// GNU's three ISO shapes (iso pads its year form to the width of its
// recent form, which is where its trailing space comes from); +FORMAT is
// a date format, and one holding a newline names two, the first for a
// time outside the recent window and the second for one inside it. An
// unknown time renders the epoch, as the default style does.
// The fraction of a second as the stamp spells it.
const FRACTION = /\d\d:\d\d:\d\d\.(\d+)/

/**
 * The nanoseconds past the second a timestamp spells, 0 when it spells none:
 * a `Date` keeps only milliseconds. Mirrors Python's `nanoseconds_of`.
 */
export function nanosecondsOf(modified: string | null | undefined): number {
  const digits = FRACTION.exec(modified ?? '')?.[1]
  return digits === undefined ? 0 : Number(digits.padEnd(9, '0').slice(0, 9))
}

/**
 * A timestamp in GNU's full-iso layout, `%Y-%m-%d %H:%M:%S.%N %z`. The nine
 * fraction digits are the ones the stamp spells, so both hosts print what the
 * backend recorded rather than what their clock type keeps (a Python
 * `datetime` stops at microseconds, a `Date` at milliseconds). The time reads
 * in `zone`, UTC by default, and an unknown time is the epoch, as GNU renders
 * a missing file's. Mirrors Python's `full_iso_time`.
 */
export function fullIsoTime(modified: string | null | undefined, zone: Zone = UTC_ZONE): string {
  const seconds = isoTimestamp(modified)
  const whole = new Date(Math.floor(seconds ?? 0) * 1000)
  const digits = seconds !== null && modified ? (FRACTION.exec(modified)?.[1] ?? '') : ''
  const fraction = digits.padEnd(9, '0').slice(0, 9)
  return gnuStrftime(whole, `%Y-%m-%d %H:%M:%S.${fraction} %z`, zone)
}

/** A timestamp as a context diff's header gives it, `%a %b %e %T %Y`, read
 * in `zone`; an unknown time is the epoch. Mirrors Python's `context_time`. */
export function contextTime(modified: string | null | undefined, zone: Zone = UTC_ZONE): string {
  const seconds = isoTimestamp(modified)
  return gnuStrftime(new Date(Math.floor(seconds ?? 0) * 1000), '%a %b %e %H:%M:%S %Y', zone)
}

export function styledTime(
  modified: string | null | undefined,
  style: string,
  zone: Zone = UTC_ZONE,
): string {
  if (style === 'locale') return lsTimeString(modified, false, zone)
  if (style === 'full-iso') return fullIsoTime(modified, zone)
  const dt = parseWhen(modified) ?? EPOCH
  if (style === 'long-iso') return gnuStrftime(dt, '%Y-%m-%d %H:%M', zone)
  const recent = isRecent(dt.getTime() / 1000, false)
  if (style === 'iso') return gnuStrftime(dt, recent ? '%m-%d %H:%M' : '%Y-%m-%d ', zone)
  const fmt = style.slice(1)
  const cut = fmt.indexOf('\n')
  if (cut === -1) return gnuStrftime(dt, fmt, zone)
  return gnuStrftime(dt, recent ? fmt.slice(cut + 1) : fmt.slice(0, cut), zone)
}

// The timestamp an ls column shows for one row. A backend reports one
// clock, so the access time falls back to the modification time and the
// status-change time is the modification time (a plain write moves both
// together on POSIX); a birth time is something no backend here reports,
// so it stays unknown.
export function timeOf(s: FileStat, kind: LsTimeKind): string | null {
  if (kind === 'atime') return s.atime ?? s.modified ?? null
  if (kind === 'birth') return null
  return s.modified ?? null
}

/**
 * A count of 512-byte blocks as `ls -s` and its `total` line print it: in
 * 1K units unless --block-size names another, rounded up, or scaled under
 * -h; `?` when unknown.
 */
export function blockText(blocks: number | null, block: BlockSize | null, human: boolean): string {
  if (blocks === null) return UNKNOWN_STAT_FIELD
  const n = blocks * BLOCK_UNIT
  if (block === null && !human) return String(Math.ceil(n / LS_BLOCK))
  return scaledSize(n, block, human)
}

/**
 * The `total` line over a listed directory's rows: the blocks they take, a
 * row whose stat failed counting none; `?` when a row's blocks are unknown.
 */
export function lsTotal(stats: readonly FileStat[], columns: LsColumns, human: boolean): string {
  let blocks: number | null = 0
  for (const s of stats) {
    if (s.extra[STAT_FAILED_KEY] === true) continue
    const count = blockCount(s)
    blocks = blocks === null || count === null ? null : blocks + count
  }
  return `total ${blockText(blocks, columns.blockSize, human)}`
}

/** The -s column of each row, right-aligned to the widest, `?` for a row
 * whose stat failed. */
function blockCells(stats: readonly FileStat[], columns: LsColumns, human: boolean): string[] {
  const cells = stats.map((s) =>
    s.extra[STAT_FAILED_KEY] === true
      ? UNKNOWN_STAT_FIELD
      : blockText(blockCount(s), columns.blockSize, human),
  )
  const width = cells.reduce((m, cell) => Math.max(m, cell.length), 1)
  return cells.map((cell) => cell.padStart(width))
}

/**
 * What -i, -s and (on a short row) -Z put in front of each row, in that
 * order: `?` for the inode and the security context, which a VFS has none
 * of, and the blocks the row takes. `context` says whether -Z leads the
 * row, as on a short one.
 */
export function lsPrefixes(
  stats: readonly FileStat[],
  columns: LsColumns,
  human: boolean,
  context: boolean,
): string[] {
  const blocks = columns.blocks ? blockCells(stats, columns, human) : stats.map(() => '')
  const inode = columns.inode ? `${UNKNOWN_STAT_FIELD} ` : ''
  const tail = context && columns.context ? `${UNKNOWN_STAT_FIELD} ` : ''
  return blocks.map((cell) => inode + (columns.blocks ? `${cell} ` : '') + tail)
}

// The name column: GNU appends `-> target` for a symlink row.
export function lsName(s: FileStat): string {
  if (s.type !== FileType.SYMLINK) return s.name
  const target = s.extra[LINK_TARGET_KEY]
  return typeof target === 'string' && target !== '' ? `${s.name} -> ${target}` : s.name
}

// The size and time columns of one `ls -l` row. A device row carries its
// major and minor numbers where GNU puts them. An entry with neither a
// size nor a time (a synthetic API-backend directory) shows `-` for the
// time rather than inventing the epoch; its size is `-` too unless it is
// a directory, whose size is always DIR_SIZE, or a FIFO, whose size is 0.
// Mirrors the python formatter.
function lsSizeAndTime(
  s: FileStat,
  human: boolean,
  findRule = false,
  columns: LsColumns = DEFAULT_COLUMNS,
): [string, string] {
  const whenIso = timeOf(s, columns.timeKind)
  const knownTime = columns.timeKind !== 'birth'
  const renderTime = (): string =>
    !knownTime
      ? UNKNOWN_NAME
      : findRule
        ? lsTimeString(whenIso, true, columns.zone)
        : styledTime(whenIso, columns.timeStyle, columns.zone)
  const device = s.extra[DEVICE_NUMBERS_KEY]
  if (Array.isArray(device) && device.length === 2) {
    return [
      `${String(device[0])}, ${String(device[1])}`,
      whenIso === null ? UNKNOWN_NAME : renderTime(),
    ]
  }
  const size = sizeUnknown(s) ? UNKNOWN_NAME : scaledSize(contentSize(s), columns.blockSize, human)
  return [size, whenIso === null ? UNKNOWN_NAME : renderTime()]
}

// `ls -l` rows: mode, links, owner, group, size, time, name. The owner is
// the entry's uid when a backend or the attr overlay reports one, else the
// session's, named through the user database and printed as a number where
// it holds no name (always, under -n); the group likewise, each padded to
// its column's widest cell. A row whose stat failed is GNU's: the type
// letter the listing gave, then `?` for every stat field, the time
// right-aligned in its column.
export function formatLsLong(
  stats: readonly FileStat[],
  opts: {
    human?: boolean
    // Who the session is; null outside a workspace, which is root.
    identity?: Identity | null
    // Which columns to carry and how to spell the time.
    columns?: LsColumns
    // The name column per row when the caller decorated it
    // (--hyperlink), else the row's own.
    names?: readonly string[]
  } = {},
): string[] {
  const identity = opts.identity ?? null
  const human = opts.human ?? false
  const columns = opts.columns ?? DEFAULT_COLUMNS
  const cells = stats.map((s): [string, string] =>
    s.extra[STAT_FAILED_KEY] === true
      ? [UNKNOWN_STAT_FIELD, UNKNOWN_STAT_FIELD]
      : lsSizeAndTime(s, human, false, columns),
  )
  const width = cells.reduce((m, [size]) => Math.max(m, size.length), 1)
  const timeWidth = cells.reduce((m, [, time]) => Math.max(m, time.length), 1)
  const owners = stats.map((s) =>
    idCell(s, columns.numeric ? null : ownerName(s.uid, identity), ownerId(s.uid, identity)),
  )
  const groups = stats.map((s) =>
    idCell(s, columns.numeric ? null : groupName(s.gid, identity), groupId(s.gid, identity)),
  )
  const ownerWidth = owners.reduce((m, [owner]) => Math.max(m, owner.length), 1)
  const groupWidth = groups.reduce((m, [group]) => Math.max(m, group.length), 1)
  const links = stats.map((s) =>
    s.extra[STAT_FAILED_KEY] === true ? UNKNOWN_STAT_FIELD : String(linkCount(s)),
  )
  const linksWidth = links.reduce((m, text) => Math.max(m, text.length), 1)
  const leads = lsPrefixes(stats, columns, human, false)
  return stats.map((s, i) => {
    const [rawSize, time] = cells[i] ?? [UNKNOWN_NAME, UNKNOWN_NAME]
    const failed = s.extra[STAT_FAILED_KEY] === true
    const fields = failed
      ? [(s.type === FileType.DIRECTORY ? 'd' : UNKNOWN_STAT_FIELD) + UNKNOWN_STAT_FIELD.repeat(9)]
      : [lsModeString(s)]
    fields.push((links[i] ?? UNKNOWN_STAT_FIELD).padStart(linksWidth))
    const owner = owners[i] ?? [UNKNOWN_STAT_FIELD, false]
    if (columns.owner) fields.push(padId(owner, ownerWidth))
    if (columns.group) fields.push(padId(groups[i] ?? [UNKNOWN_STAT_FIELD, false], groupWidth))
    if (columns.author) fields.push(padId(owner, ownerWidth))
    if (columns.context) fields.push(UNKNOWN_STAT_FIELD)
    fields.push(
      rawSize.padStart(width),
      failed ? time.padStart(timeWidth) : time,
      opts.names?.[i] ?? lsName(s),
    )
    return (leads[i] ?? '') + fields.join(' ')
  })
}

/**
 * An owner or group id as a numeric field prints it: the number, or `?` for a
 * name the user database cannot resolve to one.
 */
export function idText(id: number | string): string {
  return typeof id === 'number' ? String(id) : UNKNOWN_STAT_FIELD
}

/**
 * An owner or group cell of a long listing and whether it is a number,
 * which GNU aligns right where it aligns a name left. `name` is the one the
 * user database holds, null for `-n` or an id it holds no name for.
 */
function idCell(s: FileStat, name: string | null, id: number | string): [string, boolean] {
  if (s.extra[STAT_FAILED_KEY] === true) return [UNKNOWN_STAT_FIELD, false]
  if (name === null) return [idText(id), typeof id === 'number']
  return [name, false]
}

/** An owner or group cell padded to its column's width. */
function padId([text, number]: [string, boolean], width: number): string {
  return number ? text.padStart(width) : text.padEnd(width)
}

/**
 * One `find -ls` row in findutils' own layout. GNU's `find -ls` row is not
 * `ls -l`: it leads with the inode and the allocated 1K blocks, then
 * fixes every column's width (inode 9, blocks 6, links 3, owner and
 * group 8 left-aligned, size 8) instead of fitting them to the listing,
 * so a consumer can count fields. The inode column carries `?`, the
 * answer `stat %i` already gives: a VFS has no inode, and a number
 * invented for one would read as a fact. The blocks are `%k`'s, the links
 * `%n`'s. The remaining columns are the `ls -l` ones, from the same
 * helpers, so the two listings cannot disagree about a row; only the
 * name is spelled differently, escaped (`escapeFindName`) so the row
 * stays one line of fixed fields. `s` is the row named as find printed
 * it; `identity` is null outside a workspace, which is root.
 */
/**
 * Spell a name the way `find -ls` prints it. findutils escapes a name so
 * one row stays one line and its fields stay in place: a backslash, a
 * space and a double quote take a backslash, the C escapes stand for
 * their control characters, and every other control character and every
 * byte outside ASCII is an octal escape (`\303\274` for `ü`, as GNU
 * prints it in the C locale). `-print` is untouched; only the listing is
 * a table.
 */
export function escapeFindName(text: string): string {
  let out = ''
  for (const ch of text) {
    const escaped = FIND_LS_ESCAPES[ch]
    if (escaped !== undefined) out += escaped
    else if (ch > ' ' && ch < '\x7f') out += ch
    else
      for (const byte of new TextEncoder().encode(ch))
        out += `\\${byte.toString(8).padStart(3, '0')}`
  }
  return out
}

// The name column of a `find -ls` row, escaped, with the link target
// escaped the same way.
function findLsName(s: FileStat): string {
  const name = escapeFindName(s.name)
  if (s.type !== FileType.SYMLINK) return name
  const target = s.extra[LINK_TARGET_KEY]
  return typeof target === 'string' && target !== '' ? `${name} -> ${escapeFindName(target)}` : name
}

export function formatFindLs(
  s: FileStat,
  identity: Identity | null,
  zone: Zone = UTC_ZONE,
): string {
  const [size, time] = lsSizeAndTime(s, false, true, { ...DEFAULT_COLUMNS, zone })
  const who = ownerLabel(s.uid, identity)
  const grp = groupLabel(s.gid, identity)
  const blocks = blockText(blockCount(s), null, false)
  return (
    `${UNKNOWN_STAT_FIELD.padStart(9)} ${blocks.padStart(6)} ` +
    `${lsModeString(s)} ${String(linkCount(s)).padStart(3)} ${who.padEnd(8)} ${grp.padEnd(8)} ` +
    `${size.padStart(8)} ${time} ${findLsName(s)}`
  )
}
