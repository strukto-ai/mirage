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

import type { JsonObj } from '../wire/json.ts'

interface Typed {
  value: JsonObj
  // The number format Sheets gives the cell, absent when it gives none.
  format?: { type: string; pattern: string }
}

const DAY_SECONDS = 86_400
// The day a date's serial counts from.
const EPOCH_MS = Date.UTC(1899, 11, 30)
const DIGITS = String.raw`(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+`
const AMOUNT = new RegExp(String.raw`^(\()?(-)?\s*(?:([$€%])\s*)?(-)?(${DIGITS})([$€%])?(\))?$`)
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
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
const NAMED = MONTHS.flatMap((name) => [name, name.slice(0, 3)]).join('|')
const WEEKDAY = new RegExp(
  `^(?:(${DAYS.join('|')})|(${DAYS.map((d) => d.slice(0, 3)).join('|')})), `,
  'i',
)
// A date's shapes, and where the year, month and day stand in each.
const DATES: [RegExp, string][] = [
  [/^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/, 'y-m-d'],
  [/^(\d{4})(-)(\d{2})$/, 'y-m'],
  [/^(\d{1,2})([-/])(\d{1,2})\2(\d{4,5}|\d{1,2})$/, 'm-d-y'],
  [/^(\d{1,2})([-/])(\d{4})$/, 'm-y'],
  [/^(\d{1,2})([-/])(\d{1,2})$/, 'm-d'],
  [new RegExp(`^(${NAMED})( )(\\d{1,2}), (\\d{4})$`, 'i'), 'm-d,y'],
  [new RegExp(`^(${NAMED})( )(\\d{1,2}) (\\d{4})$`, 'i'), 'm-d-y'],
  [new RegExp(`^(${NAMED})( )(\\d{4})$`, 'i'), 'm-y'],
  [new RegExp(`^(${NAMED})( )(\\d{1,2})$`, 'i'), 'm-d'],
  [new RegExp(`^(\\d{1,2})([- ])(${NAMED})\\2(\\d{4})$`, 'i'), 'd-m-y'],
  [new RegExp(`^(\\d{1,2})([- ])(${NAMED})$`, 'i'), 'd-m'],
]
const TIME = /^(-)?(\d{1,4})(?::(\d{1,2})(?::(\d{1,2}(?:\.\d*)?))?)?(?: ?([ap]m))?$/i

/** How each kind of error shows in a cell. */
export const ERRORS: Record<string, string> = {
  ERROR: '#ERROR!',
  DIVIDE_BY_ZERO: '#DIV/0!',
  VALUE: '#VALUE!',
  REF: '#REF!',
  NAME: '#NAME?',
  NUM: '#NUM!',
  N_A: '#N/A',
  NULL_VALUE: '#NULL!',
}

/** The kind of error a text shows, if it is one's. */
export const errorNamed = (text: string): string | undefined =>
  Object.keys(ERRORS).find((kind) => ERRORS[kind] === text.toUpperCase())

/** The number a decimal says, of which Sheets reads the first 15 digits and takes the rest for zeros. */
export function keptNumber(text: string): number {
  const [mantissa = '', power = '0'] = text.replaceAll(',', '').split(/e/i)
  let kept = 0
  const cut = mantissa.replace(/\d/g, (digit) => {
    if (digit !== '0' || kept > 0) kept += 1
    return kept > 15 ? '0' : digit
  })
  return Number(`${cut}e${power}`)
}

/** The number a plain decimal says, with or without an exponent, null for other text. */
export function decimalOf(text: string): number | null {
  const plain = /^[+-]?(\d+(\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.test(text.trim())
  const number = plain ? keptNumber(text.trim()) : Infinity
  return Number.isFinite(number) ? number : null
}

function amountOf(text: string): Typed | null {
  const [, open, minus, before = '', inner, digits = '', after = '', close] =
    AMOUNT.exec(text) ?? []
  const signs = [open, minus, inner].filter((sign) => sign !== undefined).length
  if (digits === '' || signs > 1 || (open === undefined) !== (close === undefined)) return null
  if (before !== '' && after !== '') return null
  const mark = before + after
  const size = keptNumber(digits)
  if (!Number.isFinite(size)) return null
  const number = Number((mark === '%' ? size / 100 : size).toPrecision(15))
  const value = { numberValue: signs === 0 ? number : -number }
  const cents = digits.includes('.') ? '.00' : ''
  if (mark === '%') return { value, format: { type: 'PERCENT', pattern: `0${cents}%` } }
  const pattern = `#,##0${cents}`
  if (mark !== '') {
    const held = before === '' ? `${pattern}"${mark}"` : `"${mark}"${pattern}`
    return { value, format: { type: 'CURRENCY', pattern: held } }
  }
  return digits.includes(',') ? { value, format: { type: 'NUMBER', pattern } } : { value }
}

interface Moment {
  serial: number
  pattern: string
}

function dateOf(text: string, thisYear: number): Moment | null {
  const [lead = '', long] = WEEKDAY.exec(text) ?? []
  for (const [shape, order] of DATES) {
    const found = shape.exec(text.slice(lead.length))
    if (found === null) continue
    const [, first = '', gap = '', ...rest] = found
    let [year, month, day] = [thisYear, 1, 1]
    let pattern = lead === '' ? '' : `${long === undefined ? 'ddd' : 'dddd'}, `
    const parts = [first, ...rest]
    // Two digits are asked for by a leading zero, or by a year first.
    const two = (part: string): boolean =>
      part.startsWith('0') || (order.startsWith('y') && part.length === 2)
    const marks = order.split(/[a-z]/).filter((mark) => mark !== '')
    for (const [i, which] of [...order.replace(/[^a-z]/g, '')].entries()) {
      const part = parts[i] ?? ''
      const named = MONTHS.findIndex((name) => name.startsWith(part.toLowerCase()))
      if (which === 'y') {
        // shortcut: 30 to 99 fall in the 1900s as in Excel, not measured on Sheets.
        year = Number(part) + (Number(part) > 99 ? 0 : Number(part) < 30 ? 2000 : 1900)
        pattern += part.length === 2 ? 'yy' : 'yyyy'
      } else if (which === 'd') {
        day = Number(part)
        pattern += two(part) ? 'dd' : 'd'
      } else if (/\d/.test(part)) {
        month = Number(part)
        pattern += two(part) ? 'mm' : 'm'
      } else {
        month = named + 1
        pattern += MONTHS[named] === part.toLowerCase() ? 'mmmm' : 'mmm'
      }
      if (i < parts.length - 1) pattern += marks[i] === ',' ? ', ' : gap
    }
    // Such a year was asked for as 1/2/0099 only, so the other shapes stay text.
    if (order !== 'm-d-y' && /^0\d{3}$/.test(parts[order.split(/[^a-z]/).indexOf('y')] ?? ''))
      return null
    const at = new Date(Date.UTC(year, month - 1, day))
    if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return null
    return { serial: (at.getTime() - EPOCH_MS) / (DAY_SECONDS * 1000), pattern }
  }
  return null
}

function timeOf(text: string): Moment | null {
  const [, minus, hours = '', minutes, seconds, half] = TIME.exec(text) ?? []
  if (hours === '' || (minutes === undefined && half === undefined)) return null
  if (minutes?.length === 1 && seconds === undefined) return null
  const hour = Number(hours)
  if (half !== undefined && (hour < 1 || hour > 12)) return null
  const lasted =
    (half === undefined ? hour : hour % 12) * 3600 +
    Number(minutes ?? 0) * 60 +
    Number(seconds ?? 0)
  // A minus counts back from noon where the time is one of the afternoon.
  const from = half?.toLowerCase() === 'pm' ? DAY_SECONDS / 2 : 0
  const serial = (minus === undefined ? from + lasted : from - lasted) / DAY_SECONDS
  const pattern = `h:mm${seconds === undefined ? '' : ':ss'}${half === undefined ? '' : ' am/pm'}`
  return { serial, pattern: serial < 0 || serial >= 1 ? '[h]:mm:ss' : pattern }
}

function momentOf(text: string, thisYear: number): Typed | null {
  const typed = (type: string, { serial, pattern }: Moment): Typed => ({
    value: { numberValue: serial },
    format: { type, pattern },
  })
  const date = dateOf(text, thisYear)
  if (date !== null) return typed('DATE', date)
  const time = timeOf(text)
  if (time !== null) return typed('TIME', time)
  const [, day = '', clock = ''] = /^(.*\d)[ T](\d{1,4}:\d.*)$/.exec(text) ?? []
  const [on, at] = [dateOf(day, thisYear), timeOf(clock)]
  if (on === null || at === null) return null
  const pattern = `${on.pattern} ${at.pattern}`
  return typed('DATE_TIME', { serial: on.serial + at.serial, pattern })
}

/**
 * What Sheets makes of text typed into a cell of an en_US spreadsheet, as live
 * Sheets read each shape on 2026-12-22.
 *
 * @param text what was typed.
 * @param thisYear the year of a date that names none.
 */
export function typedValue(text: string, thisYear: number): Typed {
  if (text.startsWith("'")) return { value: { stringValue: text.slice(1) } }
  if (text.startsWith('=')) return { value: { formulaValue: text } }
  const error = errorNamed(text)
  if (error !== undefined) return { value: { errorValue: { type: error } } }
  if (/^(true|false)$/i.test(text)) return { value: { boolValue: text.toLowerCase() === 'true' } }
  const trimmed = text.trim()
  // A `+` starts a formula, a phone number's too.
  if (trimmed.startsWith('+')) return { value: { formulaValue: trimmed } }
  // A whole number of more digits than Sheets keeps stays text, as an id must.
  if (/^0*[1-9]\d{15,}$/.test(trimmed)) return { value: { stringValue: text } }
  const numberValue = decimalOf(trimmed)
  if (numberValue !== null) {
    if (!/e/i.test(trimmed)) return { value: { numberValue } }
    return { value: { numberValue }, format: { type: 'SCIENTIFIC', pattern: '0.00E+00' } }
  }
  return amountOf(trimmed) ?? momentOf(trimmed, thisYear) ?? { value: { stringValue: text } }
}

// The parts of a date pattern: https://developers.google.com/workspace/sheets/api/guides/formats
const PARTS = /"[^"]*"|\\.|\[(?:h+|m+|s+)\]|am\/pm|a\/p|am|pm|y+|m+|d+|h+|s+|0{1,3}|./gis
const UNIT = /^(?:\[[hms]|[ymdhs0]|am|pm|a\/p)/i

/** A serial as a date or time pattern shows it, null for one no calendar reaches. */
export function formatMoment(serial: number, pattern: string): string | null {
  const parts = pattern.match(PARTS) ?? []
  const units = parts.filter((part) => UNIT.test(part))
  const precision = 10 ** Math.max(0, ...units.map((unit) => /^0+$/.exec(unit)?.[0].length ?? 0))
  const back = serial < 0 && units.some((unit) => unit.startsWith('['))
  const total = Math.round((back ? -serial : serial) * DAY_SECONDS * precision) / precision
  const at = new Date(EPOCH_MS + Math.round(total * 1000))
  if (Number.isNaN(at.getTime())) return null
  const halved = units.some((unit) => /^[ap]/i.test(unit))
  const title = (name = ''): string => name.charAt(0).toUpperCase() + name.slice(1)
  const pad = (n: number, width: number): string => String(Math.floor(n)).padStart(width, '0')
  let [out, unit] = [back && total > 0 ? '-' : '', -1]
  for (const part of parts) {
    if (!UNIT.test(part)) {
      out += part.replace(/^\\|"/g, '')
      continue
    }
    unit += 1
    const token = part.toLowerCase()
    const short = Math.min(token.length, 2)
    const hour = at.getUTCHours()
    const minutes = /^\[?h/i.test(units[unit - 1] ?? '') || /^s/i.test(units[unit + 1] ?? '')
    if (token === 'a/p') out += part.charAt(hour < 12 ? 0 : 2)
    else if (/^[ap]/.test(token)) out += hour < 12 ? 'AM' : 'PM'
    else if (token.startsWith('[')) {
      const size = { h: 3600, m: 60, s: 1 }[token.charAt(1)] ?? 1
      out += pad(total / size, token.length - 2)
    } else if (token.startsWith('0')) {
      out += String(at.getUTCMilliseconds()).padStart(3, '0').slice(0, token.length)
    } else if (token.startsWith('h')) out += pad(halved ? hour % 12 || 12 : hour, short)
    else if (token.startsWith('s')) out += pad(at.getUTCSeconds(), short)
    else if (token.startsWith('y')) {
      const year = at.getUTCFullYear()
      out += token.length < 3 ? pad(year % 100, 2) : pad(year, 4)
    } else if (token.startsWith('d')) {
      const name = title(DAYS[at.getUTCDay()])
      if (token.length < 3) out += pad(at.getUTCDate(), short)
      else out += token.length === 3 ? name.slice(0, 3) : name
    } else if (token.length < 3) {
      out += pad(
        minutes && !part.startsWith('M') ? at.getUTCMinutes() : at.getUTCMonth() + 1,
        short,
      )
    } else {
      const name = title(MONTHS[at.getUTCMonth()])
      out += token.length === 3 ? name.slice(0, 3) : token.length === 5 ? name.charAt(0) : name
    }
  }
  return out
}
