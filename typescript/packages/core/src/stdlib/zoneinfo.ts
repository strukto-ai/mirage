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

import { TZ_ABBREVS } from './tz_abbrevs.ts'

/** A wall-clock reading: the calendar fields a zone shows for an instant. */
export interface WallParts {
  year: number
  // 0 for January, as `Date` counts it.
  month: number
  day: number
  hour: number
  minute: number
  second: number
  ms: number
}

/** A wall-clock reading with the zone's offset and abbreviation at that instant. */
export interface ZoneParts extends WallParts {
  // 0 for Sunday.
  weekday: number
  // Seconds east of UTC.
  offsetSec: number
  abbrev: string
}

/**
 * A time zone: the wall clock it shows for an instant, and the instant its
 * wall clock reads as. `Date` has no zone of its own, so every rendering
 * (`strftime`) and every reading (`parseDateExpr`) goes through one of
 * these rather than through a `utc` flag.
 */
export interface Zone {
  parts(dt: Date): ZoneParts
  /**
   * The instant whose wall clock reads `p`. A wall clock two instants share
   * (the hour repeated when DST ends) resolves to the one under `prefer`,
   * the offset in seconds east that a displaced moment started from, so a
   * moved time keeps the side of the change its base was on, and to the
   * later one without it, as GNU date resolves an absolute reading. One no
   * instant shows (the hour skipped when DST starts) is read under the
   * offset in force before the change and so lands forward by the gap,
   * which a caller that must refuse it detects by comparing `parts` of the
   * result against `p`.
   */
  fromWall(p: WallParts, prefer?: number): Date
}

export const DAY_MS = 86_400_000

/**
 * A Date from wall-clock fields read as UTC. `Date.UTC` reads a year below
 * 100 as 1900 plus that year; the setters do not, so a year GNU and Python
 * accept as itself (`0042-01-01`) lands where it belongs. Overflowing
 * fields carry, so day 32 is the next month's first.
 */
export function utcFromWall(p: WallParts): Date {
  const d = new Date(0)
  d.setUTCFullYear(p.year, p.month, p.day)
  d.setUTCHours(p.hour, p.minute, p.second, p.ms)
  return d
}

export function utcWall(dt: Date): WallParts & { weekday: number } {
  return {
    year: dt.getUTCFullYear(),
    month: dt.getUTCMonth(),
    day: dt.getUTCDate(),
    hour: dt.getUTCHours(),
    minute: dt.getUTCMinutes(),
    second: dt.getUTCSeconds(),
    ms: dt.getUTCMilliseconds(),
    weekday: dt.getUTCDay(),
  }
}

/** One offset under one abbreviation: `UTC0`, `JST-9`, `<+0530>-5:30`. */
export class FixedZone implements Zone {
  constructor(
    private readonly offsetSec: number,
    private readonly abbrev: string,
  ) {}

  parts(dt: Date): ZoneParts {
    const shown = utcWall(new Date(dt.getTime() + this.offsetSec * 1000))
    return { ...shown, offsetSec: this.offsetSec, abbrev: this.abbrev }
  }

  fromWall(p: WallParts): Date {
    return new Date(utcFromWall(p).getTime() - this.offsetSec * 1000)
  }
}

/**
 * The abbreviation tzdata gives an offset it has no letters for: `+08`,
 * `-03`, `+0530`, with minutes only when they are not zero.
 */
export function numericAbbreviation(offsetSec: number): string {
  const sign = offsetSec < 0 ? '-' : '+'
  const total = Math.abs(offsetSec)
  const hours = String(Math.floor(total / 3600)).padStart(2, '0')
  const minutes = Math.floor((total % 3600) / 60)
  return minutes === 0 ? `${sign}${hours}` : `${sign}${hours}${String(minutes).padStart(2, '0')}`
}

/**
 * The abbreviation tzdata gives `name` at `offsetSec` as of `atSec` (epoch
 * seconds), which is what GNU date prints for `%Z` and what Python's
 * zoneinfo renders. Intl only offers `GMT+8`, so the names ship in
 * TZ_ABBREVS (generated from zoneinfo by scripts/gen_tz_abbrevs.py), one
 * row per name an offset has carried with the moment it took effect: the
 * latest row for the offset that had taken effect by `atSec` wins, the
 * earliest stands in before the table's 1970 start, and an offset with no
 * row is one tzdata spells out (`+08`).
 */
export function tzAbbreviation(name: string, offsetSec: number, atSec: number): string {
  let found: string | undefined
  for (const [offset, abbrev, since] of TZ_ABBREVS[name] ?? []) {
    if (offset !== offsetSec) continue
    if (found === undefined || since <= atSec) found = abbrev
  }
  return found ?? numericAbbreviation(offsetSec)
}

/**
 * A tzdata zone, read through Intl for its offsets and through
 * tzAbbreviation for its `%Z`, so `Asia/Hong_Kong` renders `HKT` here as
 * it does under GNU date and in the Python twin.
 */
export class IntlZone extends Intl.DateTimeFormat implements Zone {
  constructor(private readonly name: string) {
    super('en-US', {
      timeZone: name,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
  }

  parts(dt: Date): ZoneParts {
    const fields: Record<string, string> = {}
    for (const part of this.formatToParts(dt)) fields[part.type] = part.value
    const wall: WallParts = {
      year: Number(fields.year),
      month: Number(fields.month) - 1,
      day: Number(fields.day),
      hour: Number(fields.hour) % 24,
      minute: Number(fields.minute),
      second: Number(fields.second),
      ms: dt.getUTCMilliseconds(),
    }
    const shown = utcFromWall(wall)
    const offsetSec = Math.round((shown.getTime() - dt.getTime()) / 1000)
    return {
      ...wall,
      weekday: shown.getUTCDay(),
      offsetSec,
      abbrev: tzAbbreviation(this.name, offsetSec, Math.floor(dt.getTime() / 1000)),
    }
  }

  fromWall(p: WallParts, prefer?: number): Date {
    const wall = utcFromWall(p).getTime()
    // The offsets a day before and a day after the wall clock read as UTC
    // bracket any change near it; reading under each gives the candidate
    // instants, both of which show `p` in a repeated hour and neither of
    // which does in a skipped one.
    const before = this.parts(new Date(wall - DAY_MS)).offsetSec
    const after = this.parts(new Date(wall + DAY_MS)).offsetSec
    const candidates =
      before === after ? [wall - before * 1000] : [wall - before * 1000, wall - after * 1000]
    const shown = candidates.filter((t) => utcFromWall(this.parts(new Date(t))).getTime() === wall)
    if (shown.length === 0) return new Date(wall - before * 1000)
    const kept = shown.find((t) => this.parts(new Date(t)).offsetSec === prefer)
    return new Date(kept ?? Math.max(...shown))
  }
}

// Midnight of a calendar day, as a Date read as UTC; `day` may overflow.
export function midnightOf(year: number, month: number, day: number): Date {
  return utcFromWall({ year, month, day, hour: 0, minute: 0, second: 0, ms: 0 })
}

export const UTC_ZONE: Zone = new FixedZone(0, 'UTC')
