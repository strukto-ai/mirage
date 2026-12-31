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

import { encodebytes } from './base64.ts'

const MONTHS = [
  'january',
  'february',
  'march',
  'april',
  'may',
  'june',
  'july',
  'august',
  'september',
  'october',
  'november',
  'december',
]

// The zone names a date header may state, in minutes east of UTC.
const ZONES: Readonly<Record<string, number>> = {
  UT: 0,
  UTC: 0,
  GMT: 0,
  Z: 0,
  AST: -240,
  ADT: -180,
  EST: -300,
  EDT: -240,
  CST: -360,
  CDT: -300,
  MST: -420,
  MDT: -360,
  PST: -480,
  PDT: -420,
}

const DAY_MINUTES = 24 * 60

/** A date header as written: its wall clock, and its offset in minutes east, null when it states none. */
export interface HeaderDate {
  readonly year: number
  // 1 for January.
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
  readonly offset: number | null
}

/** A month's number by its name or first three letters, 0 for neither. */
function monthOf(word: string): number {
  const name = word.toLowerCase()
  return MONTHS.findIndex((month) => month === name || month.slice(0, 3) === name) + 1
}

/** A header without its comments, `(EST)` after an offset the usual one. */
function withoutComments(value: string): string {
  let depth = 0
  let out = ''
  for (const char of value) {
    if (char === '(') depth += 1
    else if (char === ')' && depth > 0) depth -= 1
    else if (depth === 0) out += char
  }
  return out
}

/** The offset a zone states, null for `-0000` and for a name that is none, which leave it unknown. */
function offsetOf(zone: string): number | null {
  const stated = /^([+-])(\d\d)(\d\d)$/.exec(zone)
  if (stated === null) return ZONES[zone.toUpperCase()] ?? null
  const minutes = Number(stated[2]) * 60 + Number(stated[3])
  if (stated[1] === '+') return minutes
  return minutes === 0 ? null : -minutes
}

/**
 * A mail's `Date:` header, null for one that is not a date, as
 * `email.utils.parsedate_to_datetime` reads it: RFC 5322's form, its obsolete
 * ones, and `5-Jan-2026`, which IMAP writes.
 */
export function parsedate(value: string): HeaderDate | null {
  const words = withoutComments(value)
    .split(/[\s,]+/)
    .filter(Boolean)
  if (/^[a-z]+$/i.test(words[0] ?? '') && monthOf(words[0] ?? '') === 0) words.shift()
  if (/^\d+-[a-z]+-\d+$/i.test(words[0] ?? '')) words.splice(0, 1, ...(words[0] ?? '').split('-'))
  let [day = '', month = '', year = '', time = ''] = words
  if (monthOf(month) === 0) [day, month] = [month, day]
  if (year.includes(':')) [year, time] = [time, year]
  const clock = /^(\d{1,2})[:.](\d{1,2})(?:[:.](\d{1,2}))?([+-]\d{4})?$/.exec(time)
  if (clock === null || !/^\d{1,2}$/.test(day) || !/^\d{1,4}$/.test(year)) return null
  let full = Number(year)
  if (full < 100) full += full > 68 ? 1900 : 2000
  const date = {
    year: full,
    month: monthOf(month),
    day: Number(day),
    hour: Number(clock[1]),
    minute: Number(clock[2]),
    second: Number(clock[3] ?? 0),
    offset: offsetOf(clock[4] ?? words[4] ?? ''),
  }
  // Day 0 of the next month is the last of this one.
  const last = new Date(Date.UTC(date.year, date.month, 0)).getUTCDate()
  const valid =
    date.month > 0 &&
    date.day > 0 &&
    date.day <= last &&
    date.hour < 24 &&
    date.minute < 60 &&
    date.second < 60 &&
    Math.abs(date.offset ?? 0) < DAY_MINUTES
  return valid ? date : null
}

/** A `name=value` header parameter, the RFC 2231 way when it holds more than printable ASCII. */
export function headerParameter(name: string, value: string): string {
  if (/^[\x20-\x7e]*$/u.test(value)) return `${name}="${value.replace(/(["\\])/gu, '\\$1')}"`
  const escaped = encodeURIComponent(value).replace(
    /['()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `${name}*=utf-8''${escaped}`
}

/** A text part's headers and body, as `MIMEText` writes it for SMTP. */
export function textPart(body: string): string[] {
  const utf8 = /[^\t\r\n\x20-\x7e]/u.test(body)
  const wire = body.replace(/\r\n|\r|\n/gu, '\r\n')
  return [
    'Content-Type: text/plain; charset="utf-8"',
    `Content-Transfer-Encoding: ${utf8 ? 'base64' : '7bit'}`,
    '',
    utf8 ? encodebytes(new TextEncoder().encode(wire)) : wire,
  ]
}
