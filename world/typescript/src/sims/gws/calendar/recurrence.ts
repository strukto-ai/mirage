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

import type { JsonValue } from '../../../engine/index.ts'
import type { CalendarEvent, EventTime } from '../store/types.ts'
import { asObj, asStr } from '../wire/json.ts'
import {
  isDated,
  isIanaZone,
  parseDate,
  parseDateTime,
  slotMs,
  utcDay,
  wallClockMs,
  zoneOffsetMs,
} from './zone.ts'

const DAY_MS = 86_400_000
// Live Calendar gives a series 730 instances, whatever its rules and RDATEs, and
// none past 2099 (measured 2026-12-22 and 2026-12-28).
const MAX_INSTANCES = 730
const LAST = Date.UTC(2100, 0, 1) - 1
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const FREQS = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'] as const
const LINE = /^(RRULE|EXRULE|RDATE|EXDATE)((?:;[A-Z]+=[^;:\r\n]+)*):(.+)$/
const VALUE = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?$/
// Live, a rule is held with its end before its interval, and a count or an
// interval of none left out. The parts that name an hour, a minute or a second
// are held and change nothing.
const RULE_PARTS = [
  'FREQ',
  'WKST',
  'UNTIL',
  'COUNT',
  'INTERVAL',
  'BYYEARDAY',
  'BYMONTH',
  'BYMONTHDAY',
  'BYWEEKNO',
  'BYDAY',
  'BYHOUR',
  'BYMINUTE',
  'BYSECOND',
  'BYSETPOS',
]
const CLOCK_PARTS: Record<string, number> = { BYHOUR: 23, BYMINUTE: 59, BYSECOND: 59 }
// The end of an instance's id, a form Google's docs do not give (live).
const INSTANCE = /^(.+)_(\d{8}(?:T\d{6}Z)?)$/

// A time here is a wall clock in the series' own zone, as if it were UTC, so a
// day is always 24 hours and an instance keeps its hour across a DST change.
interface Rule {
  freq: (typeof FREQS)[number]
  interval: number
  count: number | null
  until: number | null
  weekStart: number
  days: { nth: number; weekday: number }[]
  monthDays: number[]
  months: number[]
  yearDays: number[]
  weeks: number[]
  positions: number[]
}

interface Recurrence {
  rules: Rule[]
  excluded: Rule[]
  added: number[]
  dropped: number[]
}

interface Series {
  allDay: boolean
  zone: string
  recurrence: Recurrence
}

function integer(text: string): number {
  return /^[+-]?\d+$/.test(text) ? Number(text) : NaN
}

function wholes(text: string, most: number, signed = false): number[] | null {
  const out = text.split(',').map(integer)
  return out.every((n) => n !== 0 && Math.abs(n) <= most && (signed || n > 0)) ? out : null
}

function weekdays(text: string): Rule['days'] | null {
  const out: Rule['days'] = []
  for (const part of text.split(',')) {
    const [, prefix, name = ''] = /^([+-]?\d{1,2})?([A-Z]{2})$/.exec(part) ?? []
    const weekday = WEEKDAYS.indexOf(name)
    const nth = Number(prefix ?? 0)
    if (weekday < 0 || (prefix !== undefined && nth === 0) || Math.abs(nth) > 53) return null
    out.push({ nth, weekday })
  }
  return out
}

// An RFC 5545 date or date-time as a wall clock in `zone`, null when it is neither.
function wallOf(text: string, zone: string, readIn = zone): { at: number; day: boolean } | null {
  const m = VALUE.exec(text)
  if (m === null) return null
  const date = `${m[1] ?? ''}-${m[2] ?? ''}-${m[3] ?? ''}`
  if (m[4] === undefined) {
    const at = parseDate(date)
    return at === null ? null : { at, day: true }
  }
  const read = parseDateTime(`${date}T${m[4]}:${m[5] ?? ''}:${m[6] ?? ''}`)
  if (read === null) return null
  if (m[7] !== 'Z' && readIn === zone) return { at: read.wall, day: false }
  const instant = m[7] === 'Z' ? read.wall : wallClockMs(read.wall, readIn)
  return { at: instant + zoneOffsetMs(instant, zone), day: false }
}

// Part names and weekdays ignore case. Frequency values are case-sensitive.
function ruleParts(text: string): Map<string, string> | null {
  const parts = new Map<string, string>()
  for (const part of text.split(';')) {
    if (part === '') continue
    const [, key, value] = /^([a-z]+)=([^=]+)$/i.exec(part) ?? []
    if (key === undefined || value === undefined) return null
    const name = key.toUpperCase()
    if (parts.has(name)) return null
    parts.set(name, name === 'WKST' || name === 'BYDAY' ? value.toUpperCase() : value)
  }
  return parts
}

function parseRule(text: string, zone: string, allDay: boolean): Rule | null {
  const parts = ruleParts(text)
  if (parts === null || (parts.has('COUNT') && parts.has('UNTIL'))) return null
  const freq = FREQS.find((name) => name === parts.get('FREQ'))
  if (freq === undefined) return null
  const rule: Rule = {
    freq,
    interval: 1,
    count: null,
    until: null,
    weekStart: 1,
    days: [],
    monthDays: [],
    months: [],
    yearDays: [],
    weeks: [],
    positions: [],
  }
  for (const [name, value] of parts) {
    if (name === 'FREQ') continue
    if (name === 'UNTIL') {
      const until = wallOf(value, zone)
      if (until === null || (!allDay && !until.day && !value.endsWith('Z'))) return null
      rule.until = until.at
    } else if (name === 'WKST') {
      rule.weekStart = WEEKDAYS.indexOf(value)
      if (rule.weekStart < 0) return null
    } else if (name === 'BYDAY') {
      const days = weekdays(value)
      const counted = freq === 'MONTHLY' || freq === 'YEARLY'
      if (days === null || (!counted && days.some(({ nth }) => nth !== 0))) return null
      rule.days = days
    } else if (name === 'INTERVAL' || name === 'COUNT') {
      const n = integer(value)
      if (!(n >= -2147483648 && n <= 2147483647)) return null
      if (n === 0) continue
      if (name === 'COUNT') rule.count = n
      else rule.interval = Math.max(1, n)
    } else if (name in CLOCK_PARTS) {
      const most = CLOCK_PARTS[name] ?? 0
      if (
        !value
          .split(',')
          .map(integer)
          .every((n) => n >= 0 && n <= most)
      )
        return null
    } else {
      const yearly = freq === 'YEARLY'
      const list =
        name === 'BYMONTH'
          ? wholes(value, 12)
          : name === 'BYMONTHDAY'
            ? wholes(value, 31, true)
            : name === 'BYSETPOS'
              ? wholes(value, 366, true)
              : name === 'BYYEARDAY' && yearly
                ? wholes(value, 366, true)
                : name === 'BYWEEKNO' && yearly
                  ? wholes(value, 53, true)
                  : null
      if (list === null) return null
      if (name === 'BYMONTH') rule.months = list
      else if (name === 'BYMONTHDAY') rule.monthDays = list
      else if (name === 'BYYEARDAY') rule.yearDays = list
      else if (name === 'BYWEEKNO') rule.weeks = list
      else rule.positions = list
    }
  }
  return rule
}

// A rule's text as Calendar holds it.
function heldRule(text: string): string {
  const parts = ruleParts(text)
  if (parts === null) return text
  const held: string[] = []
  for (const name of RULE_PARTS) {
    const value = parts.get(name)
    if (value === undefined) continue
    if ((name === 'COUNT' || name === 'INTERVAL') && Number(value) === 0) continue
    const normalized =
      name === 'UNTIL' ? value : value.replace(/[+-]?\d+/g, (n) => String(Number(n)))
    held.push(`${name}=${normalized}`)
  }
  return held.join(';')
}

/**
 * The lines of a recurrence as Calendar holds them: by name, a UTC time in the
 * series' zone and a period as its start.
 */
export function heldRecurrence(lines: JsonValue[], { timeZone }: EventTime): JsonValue[] {
  const held = lines.map((line) => {
    const [, name = '', params = '', value = ''] = LINE.exec(asStr(line) ?? '') ?? []
    if (name === 'RRULE' || name === 'EXRULE') return `${name}${params}:${heldRule(value)}`
    const times = value.split(',').map((part) => part.split('/')[0] ?? '')
    if (timeZone === undefined || !times.every((time) => time.endsWith('Z'))) {
      return `${name}${params.replace(';VALUE=PERIOD', '')}:${times.join(',')}`
    }
    const walls = times.map((time) =>
      new Date(wallOf(time, timeZone)?.at ?? 0).toISOString().replace(/[-:]|\.\d+Z/g, ''),
    )
    // A time that has no year of four digits in the zone stays in UTC.
    if (!walls.every((wall) => VALUE.test(wall))) return `${name}:${times.join(',')}`
    return `${name};TZID=${timeZone}:${walls.join(',')}`
  })
  return held.sort((a, b) => (a.split(/[;:]/)[0] ?? '').localeCompare(b.split(/[;:]/)[0] ?? ''))
}

function parseRecurrence(
  lines: JsonValue | undefined,
  zone: string,
  allDay: boolean,
): Recurrence | null {
  if (!Array.isArray(lines)) return null
  const out: Recurrence = { rules: [], excluded: [], added: [], dropped: [] }
  for (const line of lines) {
    const [, name, params = '', value = ''] = LINE.exec(asStr(line) ?? '') ?? []
    if (name === undefined) return null
    if (name === 'RRULE' || name === 'EXRULE') {
      const rule = parseRule(value, zone, allDay)
      if (rule === null) return null
      ;(name === 'RRULE' ? out.rules : out.excluded).push(rule)
      continue
    }
    const readIn = /;TZID=([^;]+)/.exec(params)?.[1] ?? zone
    if (!isIanaZone(readIn)) return null
    for (const part of value.split(',')) {
      const wall = wallOf(part.split('/')[0] ?? '', zone, readIn)
      if (wall === null) return null
      // A day left out of a series with a time is held and leaves nothing out (live).
      if (name === 'EXDATE' && wall.day && !allDay) continue
      if (wall.day !== allDay) return null
      ;(name === 'RDATE' ? out.added : out.dropped).push(wall.at)
    }
  }
  return out
}

function seriesOf(
  start: EventTime,
  recurrence: JsonValue | undefined,
  fallbackTz: string,
): Series | null {
  const allDay = start.date !== undefined
  const zone = allDay ? 'UTC' : (start.timeZone ?? fallbackTz)
  const parsed = isIanaZone(zone) ? parseRecurrence(recurrence, zone, allDay) : null
  return parsed === null ? null : { allDay, zone, recurrence: parsed }
}

// Period `n` of a rule, counted from the one holding `first`, as its first day
// and the day after its last.
function period(rule: Rule, first: number, n: number): [number, number] {
  const day = new Date(first)
  const [year, month] = [day.getUTCFullYear(), day.getUTCMonth()]
  if (rule.freq === 'YEARLY') return [utcDay(year + n, 0, 1), utcDay(year + n + 1, 0, 1)]
  if (rule.freq === 'MONTHLY') return [utcDay(year, month + n, 1), utcDay(year, month + n + 1, 1)]
  const span = rule.freq === 'WEEKLY' ? 7 : 1
  const back = span === 7 ? (day.getUTCDay() - rule.weekStart + 7) % 7 : 0
  const from = utcDay(year, month, day.getUTCDate() - back + n * span)
  return [from, from + span * DAY_MS]
}

// A rule that names no day repeats the first one's.
function filled(rule: Rule, first: number): Rule {
  const names = [rule.days, rule.monthDays, rule.yearDays, rule.weeks].some(
    (list) => list.length > 0,
  )
  if (names || rule.freq === 'DAILY') return rule
  const day = new Date(first)
  if (rule.freq === 'WEEKLY') return { ...rule, days: [{ nth: 0, weekday: day.getUTCDay() }] }
  const yearly = rule.freq === 'YEARLY' && rule.months.length === 0
  return {
    ...rule,
    monthDays: [day.getUTCDate()],
    ...(yearly ? { months: [day.getUTCMonth() + 1] } : {}),
  }
}

function falls(rule: Rule, at: number): boolean {
  const day = new Date(at)
  const [year, month] = [day.getUTCFullYear(), day.getUTCMonth()]
  const [open, close] = [utcDay(year, month, 1), utcDay(year, month + 1, 1)]
  if (rule.months.length > 0 && !rule.months.includes(month + 1)) return false
  const [newYear, nextYear] = [utcDay(year, 0, 1), utcDay(year + 1, 0, 1)]
  const inYear = [(at - newYear) / DAY_MS + 1, (at - nextYear) / DAY_MS]
  if (rule.yearDays.length > 0 && !rule.yearDays.some((n) => inYear.includes(n))) return false
  if (rule.weeks.length > 0) {
    // Calendar counts from the first and last weeks with four days in
    // this year. A partial week never wraps into the adjacent year's count.
    const middle = at + (3 - ((day.getUTCDay() - rule.weekStart + 7) % 7)) * DAY_MS
    const forward = Math.floor((middle - newYear) / (7 * DAY_MS)) + 1
    const backward = Math.floor((middle - nextYear) / (7 * DAY_MS))
    if (!rule.weeks.includes(forward) && !rule.weeks.includes(backward)) return false
  }
  const fromEnd = (at - close) / DAY_MS
  if (
    rule.monthDays.length > 0 &&
    !rule.monthDays.includes(day.getUTCDate()) &&
    !rule.monthDays.includes(fromEnd)
  ) {
    return false
  }
  if (rule.days.length === 0) return true
  const whole = rule.freq === 'YEARLY' && rule.months.length === 0
  const [from, to] = whole ? [newYear, nextYear] : [open, close]
  const nth = Math.floor((at - from) / DAY_MS / 7) + 1
  const nthLast = -Math.ceil((to - at) / DAY_MS / 7)
  return rule.days.some(
    (want) => want.weekday === day.getUTCDay() && [0, nth, nthLast].includes(want.nth),
  )
}

// The wall clocks from `first` a rule gives, up to `limit` and `most` in all.
function* repeats(given: Rule, first: number, limit: number, most: number): Generator<number> {
  const rule = filled(given, first)
  const last = Math.min(limit, rule.until ?? limit)
  const midnight = Math.floor(first / DAY_MS) * DAY_MS
  let left = Math.min(rule.count ?? most, most)
  for (let n = 0; ; n += rule.interval) {
    const [from, to] = period(rule, midnight, n)
    if (!(from <= last)) return
    let days: number[] = []
    for (let day = from; day < to; day += DAY_MS) if (falls(rule, day)) days.push(day)
    if (rule.positions.length > 0) {
      const picked = rule.positions.map((at) => days.at(at > 0 ? at - 1 : at))
      days = days.filter((day) => picked.includes(day))
    }
    for (const day of days) {
      const wall = day + first - midnight
      if (wall < first) continue
      if (wall > last || left <= 0) return
      left -= 1
      yield wall
    }
  }
}

export function isSeries(ev: CalendarEvent): boolean {
  return Array.isArray(ev.details.recurrence) && ev.details.recurrence.length > 0
}

/** The id of the series an event is one instance of. */
export function instanceOf(ev: CalendarEvent): string | undefined {
  return asStr(ev.details.recurringEventId)
}

/** The series id an instance id begins with. */
export function seriesIdIn(id: string): string | undefined {
  return INSTANCE.exec(id)?.[1]
}

/** Whether a series starting at `start` can be expanded by these lines. */
export function isRecurrence(start: EventTime, recurrence: JsonValue, calendarTz: string): boolean {
  return seriesOf(start, recurrence, calendarTz) !== null
}

function instanceId(series: string, at: number, allDay: boolean): string {
  const stamp = new Date(at).toISOString().replace(/[-:]|\.\d+/g, '')
  return `${series}_${allDay ? stamp.slice(0, 8) : stamp}`
}

/**
 * The id Calendar gives the instance an event is, which a loaded row may not
 * have; undefined for an event that is none or does not say which.
 */
export function slotIdOf(ev: CalendarEvent, calendarTz: string): string | undefined {
  const series = instanceOf(ev)
  if (series === undefined) return undefined
  if (seriesIdIn(ev.id) === series) return ev.id
  const start = asObj(ev.details.originalStartTime)
  // An all-day instance is named by its date, whatever the zone.
  const at = slotMs(start, start.date === undefined ? calendarTz : 'UTC')
  return at === null ? undefined : instanceId(series, at, start.date !== undefined)
}

/**
 * The instances of a series, in order.
 *
 * @param ev the series.
 * @param calendarTz the zone it repeats in when its start names none.
 * @param before the instant every instance starts before, null for no bound.
 */
export function instancesOf(
  ev: CalendarEvent,
  calendarTz: string,
  before: number | null,
): CalendarEvent[] {
  const series = seriesOf(ev.start, ev.details.recurrence, calendarTz)
  if (series === null) {
    throw new Error(
      `event ${ev.id} has a recurrence this cannot read: ${JSON.stringify(ev.details.recurrence)}`,
    )
  }
  const { allDay, zone, recurrence } = series
  const begin = slotMs(ev.start, zone) ?? 0
  const length = (slotMs(ev.end, zone) ?? begin) - begin
  const first = begin + zoneOffsetMs(begin, zone)
  const instantOf = (wall: number): number => (allDay ? wall : wallClockMs(wall, zone))
  const added = recurrence.added.filter((wall) => isDated(instantOf(wall)))
  const given = new Set([first, ...added].filter((wall) => wall <= LAST))
  // A day over, since a wall clock can be that far from its instant.
  const limit = before === null ? LAST : Math.min(before + DAY_MS, LAST)
  for (const rule of recurrence.rules) {
    for (const wall of repeats(rule, first, limit, MAX_INSTANCES)) given.add(wall)
  }
  const walls = new Set([...given].sort((a, b) => a - b).slice(0, MAX_INSTANCES))
  const last = Math.max(...walls)
  for (const rule of recurrence.excluded) {
    for (const wall of repeats(rule, first, last, Infinity)) walls.delete(wall)
  }
  for (const wall of recurrence.dropped) walls.delete(wall)
  const { recurrence: _, ...details } = ev.details
  return [...walls]
    .sort((a, b) => a - b)
    .map((wall): CalendarEvent => {
      // The first is the instant the start names, which a clock may show twice.
      const at = !allDay && wall === first ? begin : instantOf(wall)
      const slot = (instant: number, from: EventTime): EventTime => {
        const iso = new Date(instant).toISOString()
        return allDay ? { date: iso.slice(0, 10) } : { ...from, dateTime: iso }
      }
      const start = slot(at, ev.start)
      return {
        ...ev,
        id: instanceId(ev.id, at, allDay),
        start,
        end: slot(at + length, ev.end),
        details: { ...details, recurringEventId: ev.id, originalStartTime: { ...start } },
      }
    })
}

/** An instance a series no longer has, as Calendar names one nobody changed (live). */
export function lostInstance(ev: CalendarEvent, id: string): CalendarEvent {
  const wall = wallOf(INSTANCE.exec(id)?.[2] ?? '', 'UTC')
  if (wall === null) throw new Error(`no instance id: ${id}`)
  const length = (slotMs(ev.end, 'UTC') ?? 0) - (slotMs(ev.start, 'UTC') ?? 0)
  const slot = (instant: number, { timeZone }: EventTime): EventTime => {
    const dateTime = new Date(instant).toISOString()
    if (wall.day) return { date: dateTime.slice(0, 10) }
    return timeZone === undefined ? { dateTime } : { dateTime, timeZone }
  }
  return {
    id,
    status: 'cancelled',
    summary: 'CANCELLED',
    start: slot(wall.at, ev.start),
    end: slot(wall.at + length, ev.end),
    details: { sequence: 1 },
    created: ev.created,
    updated: ev.updated,
  }
}

/** The instance of `ev` an id names, undefined when the series has none there. */
export function instanceNamed(
  ev: CalendarEvent,
  id: string,
  calendarTz: string,
): CalendarEvent | undefined {
  const wall = wallOf(INSTANCE.exec(id)?.[2] ?? '', 'UTC')
  if (wall === null) return undefined
  return instancesOf(ev, calendarTz, wall.at + DAY_MS).find((one) => one.id === id)
}
