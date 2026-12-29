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

import { asStr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { formatMoment } from './typed.ts'

// What a type with no pattern of its own shows in an en_US spreadsheet, the
// locale every spreadsheet here has, as live Sheets rendered it on
// 2026-09-21: CURRENCY takes this pattern, PERCENT shows the plain number
// scaled by 100, and NUMBER, SCIENTIFIC and TEXT show the plain number.
const CURRENCY = '"$"#,##0.00'
// The same for dates and times, as Google's NumberFormatType shows each.
const MOMENTS: Record<string, string> = {
  DATE: 'm/d/yyyy',
  TIME: 'h:mm:ss am/pm',
  DATE_TIME: 'm/d/yyyy h:mm:ss',
}

type Part = 'whole' | 'point' | 'exponent' | 'over' | 'under'

// One piece of a section: a digit placeholder of one of its parts, or text
// shown as it is.
interface Piece {
  text: string
  part?: Part
}

// One `;` section of a numeric pattern, read into what rendering needs.
interface Section {
  pieces: Piece[]
  group: boolean
  // The power of ten the value is multiplied by: 2 for each `%`, -3 for each `,` after the digits.
  shift: number
  exponent: { mark: string; plus: boolean } | null
  // The denominator a fraction names itself, 0 for one it asks to be found.
  denominator: number | null
}

const PIECES = /"[^"]*"?|\\.|_.|\*.|\[[^\]]*\]?|[Ee][+-]|[1-9]\d*|./gsu
// A color may stand before a condition.
const CONDITION = /^(?:\[[^\]]*\])*?\[(<=|>=|<>|=|<|>) *(-?\d+(?:\.\d+)?)\]/

// The text a number shows under a NumberFormat, by Google's formats guide; null for a
// format that names no way to show one.
export function formatNumber(value: number, format: JsonObj): string | null {
  const type = asStr(format.type) ?? ''
  let pattern = asStr(format.pattern) ?? ''
  if (pattern === '') {
    if (type === 'PERCENT') return `${String(Number((value * 100).toPrecision(15)))}%`
    const usual = type === 'CURRENCY' ? CURRENCY : MOMENTS[type]
    if (usual === undefined) return null
    pattern = usual
  }
  if (splitSections(pattern).length > 4 || /^"[^"]*$/.test(pattern.match(PIECES)?.at(-1) ?? ''))
    return '#VALUE!'
  const { numbers } = sectionsOf(pattern)
  if (MOMENTS[type] !== undefined) return formatMoment(value, numbers[0] ?? '')
  const pick = sectionFor(value, numbers)
  if (pick === null) return '#####'
  const section = parseSection(numbers[pick] ?? '')
  if (section === null) return null
  // Unconfirmed: a fraction with a part too large to be a number shows as if it had no format.
  const { denominator, shift } = section
  if (denominator !== null && !Number.isFinite(value * 10 ** shift * denominator)) return null
  const conditional = numbers.some((one) => CONDITION.test(one))
  const shown = render(Math.abs(value), section)
  // What rounds to nothing has no sign.
  return value < 0 && (pick === 0 || conditional) && /[1-9]/.test(shown) ? `-${shown}` : shown
}

/** The text a cell's own text shows under a NumberFormat, whose last section may be for text. */
export function formatText(value: string, format: JsonObj): string {
  const { text } = sectionsOf(asStr(format.pattern) ?? '')
  if (text === null) return value
  return (text.match(PIECES) ?? [])
    .map((piece) => (piece === '@' ? value : literalOf(piece)))
    .join('')
}

// A fourth section is for text, and so is a last one that holds an `@`.
function sectionsOf(pattern: string): { numbers: string[]; text: string | null } {
  const all = splitSections(pattern)
  const last = all.at(-1) ?? ''
  const forText = all.length > 3 || last.match(PIECES)?.some((piece) => piece === '@') === true
  if (!forText) return { numbers: all, text: null }
  return { numbers: all.length > 1 ? all.slice(0, -1) : all, text: last }
}

// The section a number takes: the first whose condition it meets, or, with
// none, by its sign. Null when every section has a condition it does not meet.
function sectionFor(value: number, sections: readonly string[]): number | null {
  const conditions = sections.map((section) => CONDITION.exec(section))
  if (conditions.every((condition) => condition === null)) {
    if (value < 0 && sections.length > 1) return 1
    return value === 0 && sections.length > 2 ? 2 : 0
  }
  const met = conditions.findIndex((condition) => {
    if (condition === null) return true
    const [, how = '', limit = ''] = condition
    const order = Math.sign(value - Number(limit))
    return { '<': [-1], '<=': [-1, 0], '=': [0], '>=': [0, 1], '>': [1], '<>': [-1, 1] }[
      how
    ]?.includes(order)
  })
  return met === -1 ? null : met
}

function splitSections(pattern: string): string[] {
  const out = ['']
  for (const piece of pattern.match(PIECES) ?? []) {
    if (piece === ';') out.push('')
    else out[out.length - 1] += piece
  }
  return out
}

function literalOf(piece: string): string {
  if (piece.startsWith('"')) return piece.replaceAll('"', '')
  if (piece.startsWith('\\')) return piece.slice(1)
  if (piece.startsWith('_')) return ' '
  if (piece.startsWith('[$')) return /^\[\$([^\]-]*)/.exec(piece)?.[1] ?? ''
  // A character that fills the cell shows once, as a cell here has no width.
  if (/^\*./su.test(piece)) return piece.slice(1)
  return piece.startsWith('[') ? '' : piece
}

const isDigit = (piece: string | undefined): boolean => piece !== undefined && /^[0#?]$/.test(piece)

function parseSection(text: string): Section | null {
  if (/^general$/i.test(text)) return null
  const parts = text.match(PIECES) ?? []
  const slash = parts.findIndex(
    (piece, i) =>
      piece === '/' && isDigit(parts[i - 1]) && /^(?:[#?]|\d+)$/.test(parts[i + 1] ?? ''),
  )
  let over = slash
  while (over > 0 && isDigit(parts[over - 1])) over -= 1
  const s: Section = { pieces: [], group: false, shift: 0, exponent: null, denominator: null }
  let part: Part = 'whole'
  for (const [i, piece] of parts.entries()) {
    if (slash !== -1 && i === over) part = 'over'
    if (isDigit(piece)) s.pieces.push({ text: piece, part })
    else if (piece === '.' && part === 'whole') {
      part = 'point'
      s.pieces.push({ text: '.' })
    } else if (i === slash) {
      part = 'under'
      s.denominator = Number(/^[1-9]/.test(parts[i + 1] ?? '') ? parts[i + 1] : 0)
      s.pieces.push({ text: '/', part })
    } else if (piece === ',' && s.pieces.some((one) => one.part !== undefined)) {
      const next = parts.slice(i).find((one) => one !== ',')
      if (!isDigit(next)) s.shift -= 3
      else s.group = true
    } else if (/^[Ee][+-]$/.test(piece) && s.pieces.some((one) => one.part !== undefined)) {
      part = 'exponent'
      s.exponent = { mark: piece.charAt(0), plus: piece.endsWith('+') }
      s.pieces.push({ text: '', part })
    } else if (/^[ymdhs@]/i.test(piece)) return null
    else {
      if (piece === '%') s.shift += 2
      s.pieces.push(
        part === 'under' && i === slash + 1 ? { text: piece, part } : { text: literalOf(piece) },
      )
    }
  }
  return s
}

const EMPTY: Record<string, string> = { '0': '0', '?': ' ' }

// Digits put in their placeholders from the right, those that find none going
// before the first. A zero stands wherever a `0` is asked for or stood before.
function fillWhole(digits: string, places: readonly string[], group = false): string[] {
  const out = places.map((place, i) => {
    const digit = digits.at(i - places.length)
    if (i >= places.length - digits.length) return digit ?? ''
    return places.slice(0, i).includes('0') ? '0' : (EMPTY[place] ?? '')
  })
  if (digits.length > places.length)
    out[0] = digits.slice(0, digits.length - places.length) + (out[0] ?? '')
  if (!group) return out
  let seen = 0
  return out.reduceRight<string[]>((done, text) => {
    let spaced = ''
    for (const ch of [...text].reverse()) {
      if (ch !== ' ' && seen > 0 && seen % 3 === 0) spaced = `,${spaced}`
      if (ch !== ' ') seen += 1
      spaced = ch + spaced
    }
    return [spaced, ...done]
  }, [])
}

function fillPoint(digits: string, places: readonly string[]): string[] {
  const shown = Math.max(digits.replace(/0+$/, '').length, places.lastIndexOf('0') + 1)
  return places.map((place, i) => (i < shown ? (digits[i] ?? '0') : (EMPTY[place] ?? '')))
}

// Rounded on the 15 digits a spreadsheet keeps, not the binary ones `toFixed` reads (1.005 is 1.01).
function digitsOf(value: number, shift: number, places: number): [string, string] {
  const [mantissa = '', power = ''] = value.toExponential(14).split('e')
  const digits = mantissa.replace('.', '')
  const point = Number(power) + 1 + shift
  const kept = point + places
  const next = kept < 0 ? '0' : (digits[kept] ?? '0')
  const cut = BigInt(kept > 0 ? digits.slice(0, kept).padEnd(kept, '0') : '0')
  const rounded = String(cut + (next >= '5' ? 1n : 0n)).padStart(places + 1, '0')
  const at = rounded.length - places
  return [rounded.slice(0, at).replace(/^0+/, ''), rounded.slice(at)]
}

function render(value: number, s: Section): string {
  const places = (part: Part): string[] =>
    s.pieces.filter((one) => one.part === part && isDigit(one.text)).map((one) => one.text)
  const filled = new Map<Part, string[]>()
  const [whole, point] = [places('whole'), places('point')]
  if (s.denominator !== null) {
    fraction(value * 10 ** s.shift, s.denominator, places, filled)
  } else {
    let shift = s.shift
    if (s.exponent !== null) {
      const step = Math.max(whole.length, 1)
      const size = value === 0 ? 0 : Number(value.toExponential(14).split('e')[1]) + shift
      let power = Math.floor(size / step) * step
      if (digitsOf(value, shift - power, point.length)[0].length > step) power += step
      shift -= power
      const sign = power < 0 ? '-' : s.exponent.plus ? '+' : ''
      const digits = fillWhole(String(Math.abs(power)), places('exponent')).join('')
      filled.set('exponent', [`${s.exponent.mark}${sign}${digits}`])
    }
    const [before, after] = digitsOf(value, shift, point.length)
    filled.set('whole', fillWhole(before, whole, s.group))
    filled.set('point', fillPoint(after, point))
  }
  const plain = filled.get('over')?.length === 0
  let out = ''
  for (const { text, part } of s.pieces) {
    if (part === undefined) {
      // With no placeholder before the point, the digits still stand there.
      if (text === '.' && whole.length === 0) out += filled.get('whole')?.shift() ?? ''
      out += plain && text === ' ' ? '' : text
    } else out += filled.get(part)?.shift() ?? ''
  }
  return out
}

// A fraction's whole, numerator and denominator, the denominator the smallest
// that comes nearest among those its placeholders hold.
function fraction(
  value: number,
  given: number,
  places: (part: Part) => string[],
  filled: Map<Part, string[]>,
): void {
  const mixed = places('whole').length > 0
  const rest = mixed ? value % 1 : value
  let [over, under] = given > 0 ? [Math.round(rest * given), given] : [0, 1]
  let error = Infinity
  // shortcut: a denominator is looked for among those of 4 digits, the pattern may ask for more.
  const most = given > 0 ? 0 : 10 ** Math.min(places('under').length, 4) - 1
  for (let d = 1; d <= most; d += 1) {
    const n = Math.round(rest * d)
    const off = Math.abs(rest - n / d)
    if (off < error - 1e-12) [over, under, error] = [n, d, off]
  }
  const whole = Math.floor(value) + (mixed && over === under ? 1 : 0)
  filled.set('whole', fillWhole(whole === 0 ? '' : String(whole), places('whole')))
  if (mixed && (over === 0 || over === under)) {
    filled.set('over', [])
    return
  }
  const bottom = given === 0 ? String(under).padEnd(places('under').length, ' ') : String(given)
  const padded = places('under').includes('?') ? bottom : bottom.trim()
  filled.set('over', fillWhole(String(over), places('over')))
  filled.set('under', ['/', padded])
}

// Digits as a plain decimal, the first of them standing for that power of ten.
function plainDigits(digits: string, power: number): string {
  if (power < 0) return `0.${'0'.repeat(-power - 1)}${digits}`
  const whole = digits.slice(0, power + 1).padEnd(power + 1, '0')
  return digits.length > power + 1 ? `${whole}.${digits.slice(power + 1)}` : whole
}

// A number to so many digits, with no zeros after them, and the power of ten of the first.
function shortDigits(value: number, count: number): [digits: string, power: number] {
  const [mantissa = '', power = ''] = Math.abs(value)
    .toExponential(count - 1)
    .split('e')
  return [mantissa.replace('.', '').replace(/0+$/, '') || '0', Number(power)]
}

function scientific(digits: string, power: number): string {
  const rest = digits.length > 1 ? `.${digits.slice(1)}` : ''
  return `${digits.charAt(0)}${rest}E${power < 0 ? '-' : '+'}${String(Math.abs(power))}`
}

/** A number as a formula writes it: 15 digits, plain up to 1e20 and down to 1e-10. */
export function plainNumber(value: number): string {
  const [digits, power] = shortDigits(value, 15)
  const plain = power >= -10 && power <= 20
  return (value < 0 ? '-' : '') + (plain ? plainDigits : scientific)(digits, power)
}

const MIN_NORMAL = 2 ** -1022

/** Sheets prints a subnormal as zero in scientific notation but still calculates with it. */
export function subnormalText(value: number): string | undefined {
  const magnitude = Math.abs(value)
  if (magnitude === 0 || magnitude >= MIN_NORMAL) return undefined
  const scaled = magnitude * 1e308
  return magnitude >= 1e-308 && Math.abs(scaled - Math.round(scaled)) < 1e-15 ? '0E-02' : '0.E-02'
}

/** Sheets compares at 15 significant digits, rounding ties up. Arithmetic keeps full precision. */
export function formulaNumber(value: number): number {
  const magnitude = Math.abs(value)
  if (magnitude < MIN_NORMAL) return 0
  // Sheets uses the rounded logarithm even just below a power of ten.
  // Take the small difference first to preserve the last bit at the boundary.
  const power = Math.round(Math.log10(magnitude))
  const unit = 10 ** power
  const order = power + Math.log1p((magnitude - unit) / unit) * Math.LOG10E
  const places = 14 - Math.floor(order)
  // Split a scale too large for a double before applying it to a tiny value.
  const extra = Math.max(0, places - 308)
  const shift = 10 ** extra
  const scale = 10 ** (places - extra)
  const rounded = Math.round(value * shift * scale) / scale / shift
  return Number.isFinite(rounded) ? rounded : value
}

/** A text join rounds the magnitude first, so a tie goes away from zero. */
export function joinedNumber(value: number): string {
  const tiny = subnormalText(value)
  if (tiny !== undefined) return tiny
  const rounded = Math.sign(value) * formulaNumber(Math.abs(value))
  const shown = plainNumber(rounded)
  if (shown.includes('.')) return shown
  // A fractional mantissa can leave a point when the last digit rounds away.
  const at = shown.indexOf('E')
  if (at < 0 && Math.abs(rounded) >= 1e14) return shown
  const mantissa = at < 0 ? value : value * 10 ** -Number(shown.slice(at + 1))
  if (Math.abs(mantissa - Math.round(mantissa)) < 1e-15) return shown
  return at < 0 ? `${shown}.` : shown.replace('E', '.E')
}

/** A number as a cell with no format shows it: 10 digits, and every one before the point. */
export function generalNumber(value: number): string {
  if (Math.abs(value) < 1e-10) return '0'
  const sign = value < 0 ? '-' : ''
  const [digits, power] = shortDigits(value, 10)
  // 999999999999994 is shown whole, and 999999999999999 is 1E+15.
  if (shortDigits(value, 14)[1] >= 15) return sign + scientific(...shortDigits(value, 6))
  if (power < 10) return sign + plainDigits(digits, power)
  return sign + digitsOf(Math.abs(value), 0, 0)[0]
}

/** A number rounded to so many places, half away from zero, before the point when negative. */
export function roundHalfUp(value: number, places: number): number {
  const [before, after] = digitsOf(Math.abs(value), Math.min(places, 0), Math.max(places, 0))
  const size = Number(`${before || '0'}.${after || '0'}`) * 10 ** Math.max(-places, 0)
  return value < 0 ? -size : size
}
