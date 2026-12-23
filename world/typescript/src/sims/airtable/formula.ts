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

import moment from 'moment-timezone'
import type { Moment, unitOfTime } from 'moment-timezone'
import { RE2JS } from 're2js'
import { localeNamed } from './locales.ts'

export type FValue = string | number | boolean | null

// A date a formula works out keeps its type while it runs, since one compared
// with a number is an error where text is not. A stored one is its ISO text, kept
// as a date for its zone alone. A looked-up field is a list of its items.
export type Value = FValue | Moment | Value[]

// What breaks a formula: "5" * 2, TODAY() > 5. NaN and Infinity are plain
// numbers instead, so IF(0/0, 1, 2) answers 2 and IF("5" * 2, 1, 2) nothing.
export class FormulaError extends Error {}

// What a function breaks on: LEN(123), ERROR(). It passes on through whatever
// reads it, but COUNTA() counts it, SWITCH() takes its default, and a comparison
// may answer it: NOT(LEN(123) > 3) is TRUE.
class FunctionError extends FormulaError {}

// What RIGHT(5) or REPT("a", -2) breaks with, which no operator or function answers.
class TotalError extends FormulaError {}

export class FormulaSyntaxError extends Error {}

export class UnknownFieldsError extends Error {
  readonly names: string[]

  constructor(names: string[]) {
    super(`unknown fields: ${names.join(', ')}`)
    this.names = names
  }
}

export class UnknownFunctionsError extends Error {
  readonly names: string[]

  constructor(names: string[]) {
    super(`unknown functions: ${names.join(', ')}`)
    this.names = names
  }
}

type Kind = 'num' | 'str' | 'field' | 'ident' | 'func' | 'op' | 'lp' | 'rp' | 'comma'

interface Tok {
  kind: Kind
  text: string
}

type Node =
  | { kind: 'num'; value: number }
  | { kind: 'str'; value: string }
  | { kind: 'field'; ref: string }
  | { kind: 'call'; name: string; args: Node[] }
  | { kind: 'bin'; op: string; left: Node; right: Node }
  | { kind: 'neg'; arg: Node }

// Airtable's formula language, shared by filterByFormula, a view's filter and
// the formula FIELD, so the three cannot disagree about what a formula means.
//
//   literals     'text'  "text"  3  2.5  .5
//   fields       {Field name}  {fldXXXXXXXXXXXXXX}  and a bare single-word
//                name (`Priority = 3`), which Airtable reads as a field too
//   operators    =  !=  <  >  <=  >=  |  &  +  -  |  *  /  |  unary -
//                loosest first; & + - are one level, read left to right
//   functions    the keys of FUNCS and LAZY, in any case
//
// Every rule below is what live Airtable answered on 2026-12-22 unless a line
// says otherwise. Operators are JavaScript's: `=` is a loose == that takes a
// blank for '', `!=` is a loose != that does not, so "" and BLANK() are both
// equal and unequal. A call takes any number of arguments, and a missing one
// is blank. A record passes a filter when its value is truthy, which Infinity
// is and NaN is not. A list of one item is that item, except to a function that
// takes text, which breaks on any list; one of several breaks what wants a single
// value (live Airtable on 2026-12-23, which answers its + - * / with a TRUE or
// FALSE of no use).
const COMPARE = new Set(['=', '!=', '<', '>', '<=', '>='])
const ADDITIVE = new Set(['&', '+', '-'])

function readString(src: string, start: number): [string, number] {
  const quote = src.charAt(start)
  let out = ''
  let i = start + 1
  while (i < src.length) {
    const ch = src.charAt(i)
    if (ch === '\\') {
      const next = src.charAt(i + 1)
      // Any other escape keeps its backslash, so "\d" is a pattern's \d.
      if (next === 'n') out += '\n'
      else out += next === '\\' || next === '"' || next === quote ? next : ch + next
      i += 2
      continue
    }
    if (ch === quote) return [out, i + 1]
    out += ch
    i += 1
  }
  throw new FormulaSyntaxError('unterminated string')
}

function tokenize(src: string): Tok[] {
  const out: Tok[] = []
  let i = 0
  while (i < src.length) {
    const ch = src.charAt(i)
    if (/\s/.test(ch)) {
      i += 1
      continue
    }
    if (ch === '{') {
      const ref = /^\{((?:\\}|[^}])*)\}/.exec(src.slice(i))
      if (ref === null) throw new FormulaSyntaxError('unterminated field reference')
      out.push({ kind: 'field', text: (ref[1] ?? '').replaceAll('\\}', '}') })
      i += ref[0].length
      continue
    }
    if (ch === "'" || ch === '"') {
      const [text, next] = readString(src, i)
      out.push({ kind: 'str', text })
      i = next
      continue
    }
    const rest = src.slice(i)
    const num = /^(\d+(\.\d+)?|\.\d+)/.exec(rest)
    if (num !== null) {
      out.push({ kind: 'num', text: num[0] })
      i += num[0].length
      continue
    }
    const ident = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest)
    if (ident !== null) {
      i += ident[0].length
      out.push({ kind: src.charAt(i) === '(' ? 'func' : 'ident', text: ident[0] })
      continue
    }
    const two = rest.slice(0, 2)
    if (two === '!=' || two === '<=' || two === '>=') {
      out.push({ kind: 'op', text: two })
      i += 2
      continue
    }
    if ('=<>&-+*/'.includes(ch)) {
      out.push({ kind: 'op', text: ch })
      i += 1
      continue
    }
    if (ch === '(' || ch === ')' || ch === ',') {
      out.push({ kind: ch === '(' ? 'lp' : ch === ')' ? 'rp' : 'comma', text: ch })
      i += 1
      continue
    }
    throw new FormulaSyntaxError(`unexpected ${ch}`)
  }
  return out
}

class Parser {
  private at = 0
  private readonly toks: Tok[]
  readonly unknown = new Set<string>()

  constructor(toks: Tok[]) {
    this.toks = toks
  }

  parse(): Node {
    if (this.toks.length === 0) throw new FormulaSyntaxError('empty formula')
    const node = this.compare()
    if (this.at !== this.toks.length) throw new FormulaSyntaxError('trailing input')
    return node
  }

  private peek(): Tok | undefined {
    return this.toks[this.at]
  }

  private next(): Tok {
    const tok = this.toks[this.at]
    if (tok === undefined) throw new FormulaSyntaxError('unexpected end')
    this.at += 1
    return tok
  }

  private compare(): Node {
    let left = this.additive()
    for (let tok = this.peek(); tok?.kind === 'op' && COMPARE.has(tok.text); tok = this.peek()) {
      this.at += 1
      left = { kind: 'bin', op: tok.text, left, right: this.additive() }
    }
    return left
  }

  private additive(): Node {
    let left = this.product()
    for (let tok = this.peek(); tok?.kind === 'op' && ADDITIVE.has(tok.text); tok = this.peek()) {
      this.at += 1
      left = { kind: 'bin', op: tok.text, left, right: this.product() }
    }
    return left
  }

  private product(): Node {
    let left = this.unary()
    for (
      let tok = this.peek();
      tok?.kind === 'op' && (tok.text === '*' || tok.text === '/');
      tok = this.peek()
    ) {
      this.at += 1
      left = { kind: 'bin', op: tok.text, left, right: this.unary() }
    }
    return left
  }

  private unary(): Node {
    const tok = this.peek()
    if (tok?.kind === 'op' && tok.text === '-') {
      this.at += 1
      return { kind: 'neg', arg: this.unary() }
    }
    return this.primary()
  }

  private primary(): Node {
    const tok = this.next()
    switch (tok.kind) {
      case 'num':
        return { kind: 'num', value: Number(tok.text) }
      case 'str':
        return { kind: 'str', value: tok.text }
      case 'field':
        return { kind: 'field', ref: tok.text }
      case 'ident':
        return { kind: 'field', ref: tok.text }
      case 'func':
        return this.call(tok.text)
      case 'lp': {
        const inner = this.compare()
        if (this.next().kind !== 'rp') throw new FormulaSyntaxError('expected )')
        return inner
      }
      default:
        throw new FormulaSyntaxError(`unexpected ${tok.text}`)
    }
  }

  private call(raw: string): Node {
    const name = raw.toUpperCase()
    if (!Object.hasOwn(FUNCS, name) && !LAZY.has(name)) this.unknown.add(name)
    this.next()
    const args: Node[] = []
    if (this.peek()?.kind === 'rp') {
      this.next()
    } else {
      for (;;) {
        args.push(this.compare())
        const sep = this.next()
        if (sep.kind === 'rp') break
        if (sep.kind !== 'comma') throw new FormulaSyntaxError('expected , or )')
      }
    }
    const patterns = args.slice(1).filter((_, i) => i % 2 === 0 && i + 2 < args.length)
    if (name === 'SWITCH' && (args.length === 0 || !patterns.every(isLiteral))) {
      throw new FormulaSyntaxError('SWITCH takes a value and literal patterns')
    }
    return { kind: 'call', name, args }
  }
}

function isLiteral(node: Node): boolean {
  return node.kind === 'num' || node.kind === 'str' || (node.kind === 'neg' && isLiteral(node.arg))
}

function refsOf(node: Node, out: string[]): string[] {
  switch (node.kind) {
    case 'field':
      if (!out.includes(node.ref)) out.push(node.ref)
      break
    case 'call':
      for (const arg of node.args) refsOf(arg, out)
      break
    case 'bin':
      refsOf(node.left, out)
      refsOf(node.right, out)
      break
    case 'neg':
      refsOf(node.arg, out)
      break
    default:
      break
  }
  return out
}

export interface Compiled {
  node: Node
  // Each reference as written, resolved to the id of the field it names.
  refs: Map<string, string>
}

// `resolve` answers a field id for a reference, or undefined when it names
// nothing; the refusal then lists every such name, in formula order, and names
// the unknown functions only once every field is known.
export function compile(src: string, resolve: (ref: string) => string | undefined): Compiled {
  const parser = new Parser(tokenize(src.startsWith('=') ? src.slice(1) : src))
  const node = parser.parse()
  const refs = new Map<string, string>()
  const unknown = new Set<string>()
  for (const ref of refsOf(node, [])) {
    const id = resolve(ref)
    if (id === undefined) unknown.add(ref.toLowerCase())
    else refs.set(ref, id)
  }
  if (unknown.size > 0) throw new UnknownFieldsError([...unknown])
  if (parser.unknown.size > 0) throw new UnknownFunctionsError([...parser.unknown])
  return { node, refs }
}

export interface Env {
  record: { id: string; createdTime: string; modifiedTime: string }
  now: string
  value: (fieldId: string) => Value
}

type Arg = Value | undefined

// An invalid date is "null" in a text, and one DATEADD() took too far "Invalid date".
function plain(v: Arg): FValue {
  if (Array.isArray(v)) return v.map(itemText).join('')
  if (moment.isMoment(v)) {
    if (!v.isValid()) return 'null'
    return Number.isNaN(v.valueOf()) ? 'Invalid date' : v.toISOString()
  }
  return v ?? null
}

function only(v: Arg): Value {
  return (Array.isArray(v) && v.length === 1 ? v[0] : v) ?? null
}

function itemsOf(args: Value[]): Value[] {
  return args.flatMap<Value>((v) => (Array.isArray(v) ? v : [v]))
}

export function toText(v: Arg): string {
  const p = plain(v)
  if (typeof p === 'boolean') return p ? 'TRUE' : 'FALSE'
  return p === null ? '' : String(p)
}

// A computed date in a list is worded "Thu Jan 01 2026 00:00:00 GMT+0000".
function itemText(v: Value): string {
  return isComputed(v) ? v.toString() : toText(v)
}

// As JavaScript turns a value to text, for the functions that leave it to: a checkbox
// is "true", a blank "null", and a list its items with a blank as nothing.
function coerced(v: Arg): string {
  if (!Array.isArray(v)) return String(plain(v))
  return v.map((x) => (x === null ? '' : isComputed(x) ? x.toString() : coerced(x))).join(',')
}

export function truthy(v: Value): boolean {
  return Boolean(v)
}

// `home` is the zone a date was in before SET_TIMEZONE(), which DAY() and
// IS_SAME() read. `stored` marks a field's date, and is lost to any copy.
type Dated = Moment & { home?: string | undefined; stored?: true }

export function stored(v: Value): Value {
  return moment.isMoment(v) ? Object.assign(v, { stored: true as const }) : v
}

function isStored(v: Arg | Error): v is Moment {
  return moment.isMoment(v) && (v as Dated).stored === true
}

function isComputed(v: Arg): v is Moment {
  return moment.isMoment(v) && !isStored(v)
}

// A stored date is its text.
function asStored(v: Value): Value {
  return isStored(v) ? plain(v) : v
}

// Text a function reads as it is: LEN(123) and REGEX_MATCH(TODAY(), "a") break.
function text(v: Arg): string {
  const s = asStored(v ?? null)
  if (typeof s !== 'string') throw new FormulaError('expected text')
  return s
}

function textOrDate(v: Arg): string {
  return text(moment.isMoment(v) ? plain(v) : v)
}

// A number a value gives: what starts a text that is one, so "0x2" is 0. What
// JavaScript takes for a number and does not start with one is NaN: a blank, a
// checkbox, " " or an empty list.
function parsed(v: Arg): number | undefined {
  if (v === undefined || v === '' || moment.isMoment(v)) return undefined
  const s = coerced(v)
  return Number.isNaN(Number(Array.isArray(v) ? s : v)) ? undefined : Number.parseFloat(s)
}

// EXP("2") reads 2, and EXP("a"), EXP(0/0), EXP(BLANK()) and EXP(TRUE()) break.
function num(arg: Arg): number {
  const n = parsed(arg) ?? Number.NaN
  if (Number.isNaN(n)) throw new FormulaError('expected a number')
  return n
}

function isUnset(v: Arg): boolean {
  return v === null || typeof v === 'boolean'
}

function isEmpty(v: Arg): boolean {
  return Array.isArray(v) && v.length === 0
}

// As most functions read one, so IF(ABS(BLANK()), 1, 2) answers 2.
function numOrNaN(arg: Arg): number {
  const n = parsed(arg)
  if (n === undefined) throw new FormulaError('expected a number')
  return n
}

function finite(n: number): number {
  if (!Number.isFinite(n)) throw new FormulaError('no such number')
  return n
}

// An ISO date with whatever trails it dropped, as Airtable reads one:
// "2026-06-24 5:00 PM" is that midnight, and its hour takes two digits.
const ISO_DATE =
  /^\d{4}-\d\d-\d\d(?:[T ]\d\d(?::?\d\d(?::?\d\d(?:[.,]\d+)?)?)?(?: ?(?:Z|[+-]\d\d:?\d\d))?)?/

moment.suppressDeprecationWarnings = true

const ZONED = /\dZ\b|\b(?:UTC?|GMT|[ECMP][SD]T)\b|:\d\d(?:\.\d+)?\s*[+-]\d/i

// The instant a text names, in UTC unless it names its own zone. What is not ISO goes
// to the JavaScript parser, which Moment would have read past "EST" or "+02:00", and
// so do six digits, a year.
function instantOf(s: string): Moment {
  if (/^\d{6}$/.test(s)) return moment.utc(new Date(`${s} UTC`))
  const iso = moment.utc(s, moment.ISO_8601, true)
  if (iso.isValid()) return iso
  return ZONED.test(s) ? moment.utc(new Date(s)) : moment.utc(s)
}

// A date as a write reads it: by JavaScript's parser, to which February 30 is
// March 2, or with typecast by the formats of the field, the day first in a
// European one.
export function dateWritten(s: string, zone: string, format: string | undefined): Moment {
  if (format === undefined) {
    if (ZONED.test(s)) return moment.utc(new Date(s))
    const at = new Date(`${s.replace(/^(\d{4}-\d\d-\d\d)T(?=\d\d)/, '$1 ')} UTC`)
    return moment.utc(at).tz(zone, true)
  }
  const iso = moment.tz(s, moment.ISO_8601, true, zone)
  if (iso.isValid()) return iso
  const slashed =
    format === 'iso'
      ? []
      : format === 'european'
        ? ['D/M/YYYY', 'D/M/YY', 'D-M-YYYY']
        : ['M/D/YYYY', 'M/D/YY', 'M-D-YYYY']
  const timed = slashed.flatMap((day) => [`${day} H:mm`, `${day} h:mma`, `${day} h:mm a`])
  const days = ['YYYY-M-D', 'MMMM D, YYYY', 'MMM D, YYYY', 'D MMMM YYYY', 'D MMM YYYY']
  return moment.tz(s, [...days, ...slashed, ...timed], true, zone)
}

function valid(date: Moment): Moment {
  if (!date.isValid()) throw new FormulaError('no such date')
  return date
}

// Text that is no date is an invalid one, which YEAR() answers NaN of and
// IS_BEFORE() FALSE; a blank, a number, a checkbox or an invalid date that
// DATEADD() made breaks the formula.
export function dateOf(arg: Arg): Moment {
  const v = only(arg)
  if (moment.isMoment(v)) return valid(v)
  const s = text(v).trim()
  return instantOf(ISO_DATE.exec(s)?.[0] ?? s)
}

export function zoneOf(name: string | undefined): string {
  return moment.tz.zone(name ?? '')?.name ?? 'UTC'
}

function atHome(date: Dated): Moment {
  return date.clone().tz(date.home ?? date.tz() ?? 'UTC')
}

function order<T extends string | number>(a: T, b: T): number {
  return a < b ? -1 : a > b ? 1 : a === b ? 0 : Number.NaN
}

function namesNoDate(v: Value): boolean {
  return typeof v === 'string' && !dateOf(v).isValid()
}

function compareValues(a: Value, b: Value): number {
  if (Array.isArray(a) || Array.isArray(b)) throw new FormulaError('a list has no order')
  for (const v of [a, b]) if (moment.isMoment(v)) valid(v)
  const [l, r] = [plain(a), plain(b)]
  if ((isComputed(a) && typeof r !== 'string') || (isComputed(b) && typeof l !== 'string')) {
    throw new FormulaError('a computed date compares with a date or text')
  }
  // Text is compared as written, "6/1/2026" too, but what names no date has no
  // order beside a computed one: TODAY() < "abc" and TODAY() > "abc" are FALSE.
  if ((isComputed(a) && namesNoDate(b)) || (isComputed(b) && namesNoDate(a))) {
    return order(Number(a), Number(b))
  }
  return typeof l === 'string' && typeof r === 'string' ? order(l, r) : order(Number(l), Number(r))
}

function looselyEqual(l: FValue, r: FValue): boolean {
  if (l === null || r === null) return l === r
  return typeof l === 'string' && typeof r === 'string' ? l === r : Number(l) === Number(r)
}

// `+` and `-` read text as a number, NaN when it is none; `*` and `/` take none.
function addend(v: Value): number {
  if (typeof v === 'object' && v !== null && !isStored(v)) {
    throw new FormulaError('expected a number')
  }
  return Number(plain(v))
}

function isTextual(v: Value | undefined): boolean {
  return typeof v === 'string' || isStored(v)
}

// A computed date compares by its words, "Thu Jan 01 2026 00:00:00 GMT+0000", when it
// is invalid or when it or the text beside it is a list's one item, and only with text.
function isWorded(a: Value, b: Value): boolean {
  const dates = [only(a), only(b)].filter(isComputed)
  return dates.length > 0 && ([a, b].some(Array.isArray) || dates.some((date) => !date.isValid()))
}

function besideWorded(op: string, l: Value, r: Value): Value {
  const words = (v: Value): Value => (isComputed(v) ? v.toString() : v)
  if (isTextual(l) || isTextual(r)) return binary(op, words(l), words(r))
  if (op === '=') return false
  if (op === '!=' && (l === null || r === null)) return true
  throw new FormulaError('a computed date compares with a date or text')
}

function negated(v: Value): Value {
  return isEmpty(v) ? v : -addend(v)
}

// A computed date is NaN beside text, and breaks beside anything else.
function added(a: Value, b: Value, sign: 1 | -1): number {
  const textual = [a, b].some(isTextual)
  const [l, r] = [a, b].map((v) => (textual && isComputed(v) ? Number.NaN : addend(v)))
  return (l ?? 0) + sign * (r ?? 0)
}

function factor(v: Value): number {
  if (isTextual(v)) throw new FormulaError('expected a number')
  return addend(v)
}

// What an operator answers of a function's error, which is a text starting "Error"
// beside another text and has no order beside anything else.
function besideError(op: string, a: Value | FunctionError, b: Value | FunctionError): Value {
  const broken = a instanceof FunctionError ? a : b
  const beside = broken === a ? b : a
  const other = beside instanceof FunctionError ? undefined : only(beside)
  const textual = isTextual(other)
  if (op === '!=' && (textual || other === null)) return true
  if (op === '+' || op === '-') {
    if (textual) return Number.NaN
    if (isEmpty(other)) return true
  }
  if (textual && ['<', '>', '<=', '>='].includes(op)) {
    const read = (v: Value | FunctionError): Value => (v instanceof FunctionError ? 'Error: ' : v)
    return binary(op, read(a), read(b))
  }
  if (op === '>') return broken === b
  throw broken
}

// An empty list is empty text beside text. Beside anything else it is TRUE to
// arithmetic, "=" and "!=" a blank, and has no order.
function besideEmpty(op: string, l: Value, r: Value): Value {
  const other = isEmpty(l) ? r : l
  if (isTextual(other)) {
    return binary(op, isEmpty(l) ? '' : l, isEmpty(r) ? '' : r)
  }
  if (isEmpty(r) && op === '/') throw new FormulaError('nothing to divide by')
  if (['+', '-', '*', '/', '='].includes(op) || (op === '!=' && other === null)) return true
  throw new FormulaError('an empty list has no order')
}

function binary(op: string, a: Value, b: Value): Value {
  const [l, r] = [only(a), only(b)]
  if (op !== '&' && isEmpty(l) !== isEmpty(r)) return besideEmpty(op, l, r)
  if (COMPARE.has(op) && isWorded(a, b)) return besideWorded(op, l, r)
  const mixed = Array.isArray(l) !== Array.isArray(r)
  switch (op) {
    case '+':
      return added(l, r, 1)
    case '-':
      return added(l, r, -1)
    case '*':
      return factor(l) * factor(r)
    case '/':
      return factor(l) / factor(r)
    case '&':
      return toText(a) + toText(b)
    case '=':
      return !mixed && looselyEqual(plain(l) ?? '', plain(r) ?? '')
    case '!=':
      if (mixed && toText(l) !== '' && toText(r) !== '') throw new FormulaError('expected a list')
      if ([l, r].some(isComputed) && [l, r].some((v) => ['number', 'boolean'].includes(typeof v))) {
        throw new FormulaError('a computed date compares with a date or text')
      }
      return !looselyEqual(plain(l), plain(r))
    case '<':
      return compareValues(l, r) < 0
    case '>':
      return compareValues(l, r) > 0
    case '<=':
      return compareValues(l, r) <= 0
    case '>=':
      return compareValues(l, r) >= 0
    default:
      throw new Error(`unimplemented formula operator ${op}`)
  }
}

function numbers(args: Value[]): number[] {
  return itemsOf(args).filter((v) => typeof v === 'number')
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0)
}

function round(how: (n: number) => number, v: Arg, precision: Arg): number {
  const scale = 10 ** numOrNaN(precision)
  return how(numOrNaN(v) * scale) / scale
}

// Rounded half away from zero to the digit the step starts at: CEILING(17, 2.9) is
// 17, for 17.4, and CEILING(1.1, 0.25) 1.3.
function toMultiple(how: (n: number) => number, v: Arg, step: number): number {
  const by = Math.abs(finite(step))
  if (by === 0) return 0
  const scale = 10 ** -Math.floor(Math.log(by) / Math.log(10))
  const n = how(numOrNaN(v) / by) * by
  return (Math.sign(n) * Math.round(Math.abs(n) * scale)) / scale
}

function modulo(v: Arg, by: Arg): number {
  const [n, m] = [numOrNaN(v), numOrNaN(by)]
  if (m === 0) throw new FormulaError('no such number')
  return (Math.abs(n) % Math.abs(m)) * Math.sign(m)
}

function power(v: Arg, by: Arg): number {
  return num(num(v) ** num(by))
}

function root(v: Arg): number {
  const n = numOrNaN(v)
  if (n < 0) throw new FormulaError('no such number')
  return Math.sqrt(n)
}

// LEFT() and RIGHT() of an empty text are blank.
function left(source: Arg, count: Arg = 1): Value {
  if (source === '') return null
  const chars = Array.from(textOrDate(source))
  const n = numOrNaN(count)
  return chars.slice(0, Number.isNaN(n) ? chars.length : Math.max(0, n)).join('')
}

function right(source: Arg, count: Arg = 1): Value {
  const n = numOrNaN(count)
  if (source === undefined || !truthy(source)) return null
  if (typeof source !== 'string' && !moment.isMoment(source)) throw new TotalError('expected text')
  const chars = Array.from(textOrDate(source))
  // Nothing at all for a count past the text, which LEFT() answers whole.
  return n > 0 && n <= chars.length ? chars.slice(chars.length - n).join('') : ''
}

// The count itself where there is no text to read or no place to start.
function mid(source: Arg, start: Arg, count: Arg): Value {
  const n = numOrNaN(count)
  if (typeof source === 'number' || isUnset(source) || Array.isArray(source)) return count ?? null
  const chars = Array.from(textOrDate(source))
  const at = parsed(start)
  if (at === undefined) return count ?? null
  if (Number.isNaN(at) || n < 0) return ''
  // A start below 1 counts from the end: MID("abcdef", -2, 2) is "de".
  return chars.slice(at - 1, Number.isNaN(n) ? chars.length : at - 1 + n).join('')
}

function replace(source: Arg, start: Arg, count: Arg, by: Arg): string {
  const [s, at] = [textOrDate(source), numOrNaN(start) - 1]
  return s.substring(0, at) + textOrDate(by) + s.slice(at + numOrNaN(count))
}

function repeat(v: Arg, count: Arg): string {
  const n = numOrNaN(count)
  if (!Number.isInteger(n) || n < -1) throw new TotalError('expected a whole number')
  const s = coerced(v ?? null)
  // shortcut: live Airtable gives a million characters; where it stops is not known.
  if (s.length * n > 10_000_000) throw new FormulaError('too long a text')
  return s.repeat(Math.max(0, n))
}

function substitute(source: Arg, old: Arg, by: Arg, which: Arg): Value {
  if (source === undefined || !truthy(source)) return source ?? null
  const [s, to] = [textOrDate(source), textOrDate(by)]
  if (old === undefined || !truthy(old) || moment.isMoment(old)) return s
  const parts = s.split(text(old))
  if (which === undefined) return parts.join(to)
  if (typeof which !== 'number') throw new FormulaError('expected a number')
  if (!Number.isInteger(which) || which < 1 || which >= parts.length) return s
  return parts.slice(0, which).join(text(old)) + to + parts.slice(which).join(text(old))
}

// The digits and points of a text, whatever stands between them: "FT-3" is -3,
// "1e3" 13 and "a" 0. Each minus sign flips it, and so do brackets.
export function valueOf(v: Arg): number {
  const s = text(v)
  const n = Number(s.replace(/[^\d.]/g, '')) / (s.includes('%') ? 100 : 1)
  const flips = s.split('-').length - 1 + (/\(.*\)/.test(s) ? 1 : 0)
  return flips % 2 === 1 ? -n : n
}

function find(needle: Arg, hay: Arg, start: Arg): Value {
  const from = Number(Array.isArray(start) ? coerced(start) : plain(start)) - 1
  if (Array.isArray(hay)) {
    // Whole items of the same kind, and live Airtable misses the first of several.
    const [items, item] = [hay.map(asStored), asStored(needle ?? null)]
    const at = items.indexOf(item)
    return at === 0 && hay.length > 1 ? 0 : at + 1
  }
  if (hay === undefined || !truthy(hay)) return null
  if (typeof hay !== 'string' && !moment.isMoment(hay)) throw new TotalError('expected text')
  return textOrDate(hay).indexOf(coerced(needle ?? null), from) + 1
}

function matcherOf(source: Arg, pattern: Arg): ReturnType<RE2JS['matcher']> {
  const [s, p] = [text(source), text(pattern)]
  try {
    return RE2JS.compile(p).matcher(s)
  } catch (err: unknown) {
    throw new FormulaError('no such pattern', { cause: err })
  }
}

function regexExtract(source: Arg, pattern: Arg): Value {
  const m = matcherOf(source, pattern)
  if (!m.find()) throw new FormulaError('no match')
  return m.group(m.groupCount() > 0 ? 1 : 0)
}

// The replacement is JavaScript's: $1 or $01 is a group, $10 the tenth where there
// is one, $<name> a named one where the pattern names any, $& the match, $` and $'
// the text before and after it, and $$ a dollar.
function regexReplace(source: Arg, pattern: Arg, by: Arg): string {
  const [s, replacement] = [text(source), text(by)]
  const m = matcherOf(source, pattern)
  let out = ''
  let from = 0
  while (m.find()) {
    const filled = replacement.replace(/\$([$&`']|\d\d?|<[^>]*>)/g, (whole, ref: string) => {
      if (ref === '$') return '$'
      if (ref === '&') return m.group(0) ?? ''
      if (ref === '`') return s.slice(0, m.start())
      if (ref === "'") return s.slice(m.end())
      if (ref.startsWith('<')) {
        const named = m.pattern().namedGroups()
        if (Object.keys(named).length === 0) return whole
        const group = Object.entries(named).find(([name]) => name === ref.slice(1, -1))
        return group === undefined ? '' : (m.group(group[1]) ?? '')
      }
      const digits = [ref, ref.slice(0, 1)].find(
        (d) => Number(d) >= 1 && Number(d) <= m.groupCount(),
      )
      return digits === undefined
        ? whole
        : (m.group(Number(digits)) ?? '') + ref.slice(digits.length)
    })
    out += s.slice(from, m.start()) + filled
    from = m.end()
  }
  return out + s.slice(from)
}

function isDefault(v: Arg): boolean {
  return v == null || v === ''
}

// Airtable's Moment is older than this one: it prints y, N and k as they are, and
// zz as z.
function tokens(format: string): string {
  return format.replace(/\[[^\]]*\]|[yNk]+|zz/g, (token) => {
    if (token.startsWith('[')) return token
    return token === 'zz' ? 'z[]' : `[${token}]`
  })
}

function unitOf(v: Arg, fallback: string): unitOfTime.Diff {
  return (v == null ? fallback : text(v)) as unitOfTime.Diff
}

function unitNamed(unit: string): string | undefined {
  return moment.normalizeUnits(unit as unitOfTime.All) as string | undefined
}

const WHOLE_UNITS: Record<string, readonly ['months' | 'days', number]> = {
  year: ['months', 12],
  quarter: ['months', 3],
  month: ['months', 1],
  week: ['days', 7],
  day: ['days', 1],
}

// A count that is no number adds nothing, and neither does an ISO week.
function dateAdd(v: Arg, count: Arg, unit: Arg): Moment {
  const by = unitOf(unit, 'millisecond')
  const named = unitNamed(by) ?? ''
  const whole = WHOLE_UNITS[named]
  if (count === undefined) throw new FormulaError('expected a count')
  const n = typeof count === 'number' || typeof count === 'string' ? Number(count) || 0 : 0
  const date = dateOf(v).clone()
  if (!date.isValid() || named === 'isoWeek') return date
  if (whole === undefined) date.add(n, by)
  else date.add(Math.trunc(n * whole[1]), whole[0])
  // Past the last date there is, the older Moment still takes it for one until it
  // is copied, so YEAR() of it is NaN and DATEADD() of it null.
  if (!date.isValid()) date.isValid = () => true
  return date
}

// A blank, a number or a checkbox counts from 1970 here, and only here, and a
// list is the text of its one item.
function dateDiff(a: Arg, b: Arg, unit: Arg): number {
  const at = (v: Arg): Moment => {
    const it = only(v)
    if (moment.isMoment(it)) return it.clone().utc()
    if (Array.isArray(it)) return moment.invalid()
    return Array.isArray(v) || typeof it === 'string' ? dateOf(coerced(v)) : moment.utc(Number(it))
  }
  return at(a).diff(at(b), unitOf(isDefault(unit) ? null : unit, 'seconds'))
}

// What the format leaves out is today's, by the world's clock.
function dateParse(v: Arg, format: Arg, locale: Arg, now: string): Moment {
  const name = locale == null ? 'en' : localeNamed(text(locale))
  if (name === undefined) throw new FormulaError('no such language')
  if (Array.isArray(v) || isComputed(v)) throw new FormulaError('expected text')
  if (format == null) return valid(typeof v === 'number' ? moment.utc(v) : dateOf(v).clone())
  const s = typeof v === 'number' ? String(v) : text(v)
  const clock = moment.now
  moment.now = () => Date.parse(now)
  try {
    const f = tokens(text(format))
    const date = valid(moment.utc(s, f, name))
    const bare = f.replace(/\[[^\]]*\]/g, '')
    if (!/[de]/.test(bare) || /[wWgG]/.test(bare)) return date
    // A weekday that stands alone is one of the year's first week.
    const [year, its] = /Y/.test(bare)
      ? ['', '']
      : [`${String(moment.utc().isoWeekYear())} `, 'gggg ']
    return moment.utc(`${year}1 ${s}`, `${its}w ${f}`, name)
  } finally {
    moment.now = clock
  }
}

// A number is a day of a spreadsheet, counted from 1900, and so is text that is one;
// other text is read by JavaScript's parser. No other function counts so.
function dayOf(v: Arg): number {
  const it = only(v)
  if (Array.isArray(v) && isComputed(it)) throw new FormulaError('expected a date')
  if (moment.isMoment(it)) return valid(atHome(dateOf(it))).date()
  if (!Number.isNaN(Number(it))) {
    const day = Number.parseInt(String(it), 10)
    if (day < 0) throw new FormulaError('no such date')
    return moment.utc(Date.UTC(1900, 0, day <= 60 ? day : day - 1)).date()
  }
  return valid(dateWritten(text(it), 'UTC', undefined)).date()
}

function setLocale(v: Arg, locale: Arg): Moment {
  const [date, name] = [dateOf(v).clone(), localeNamed(locale == null ? '' : text(only(locale)))]
  return name === undefined ? date : date.locale(name)
}

// By "D" or "date" no date is the same, itself included.
function isSame(a: Arg, b: Arg, unit: unitOfTime.Diff): boolean {
  return atHome(dateOf(a)).isSame(dateOf(b), unit) && unitNamed(unit) !== 'date'
}

// The same instant read in a zone; one that names no zone leaves it as it was.
function setTimezone(v: Arg, zone: Arg): Dated {
  const date = dateOf(v).clone()
  const name = moment.tz.zone(text(zone))?.name
  if (name === undefined) return date
  return Object.assign(date.tz(name), { home: atHome(dateOf(v)).tz() })
}

function fromMonday(v: Arg): boolean {
  const day = isDefault(v) ? 'sunday' : text(v).toLowerCase()
  if (day !== 'sunday' && day !== 'monday') throw new FormulaError('expected Sunday or Monday')
  return day === 'monday'
}

function dayNumber(date: Moment): number {
  valid(date.clone())
  return Math.floor(date.valueOf() / 86_400_000)
}

// shortcut: a range is counted a day at a time, so one over the years 0 to 9999
// is refused; count whole weeks at once when a formula needs more.
const MAX_DAYS = 3_660_000

function isWorkday(day: number, off: ReadonlySet<number>): boolean {
  const weekday = (((day + 4) % 7) + 7) % 7
  return weekday !== 0 && weekday !== 6 && !off.has(day)
}

function holidays(v: Arg): Set<number> {
  const days = v === undefined ? [] : text(v).split(',')
  return new Set(days.map((day) => dayNumber(valid(dateOf(day)))))
}

// The count is what a text starts with: 3 in "3x" and the year of a stored date.
function workday(v: Arg, count: Arg, off: Arg): Value {
  const n = Math.trunc(finite(Number.parseFloat(isComputed(count) ? '' : toText(count))))
  const [date, skip] = [valid(dateOf(v)), holidays(off)]
  const step = Math.sign(n)
  const first = dayNumber(date)
  let day = first
  for (let left = Math.abs(n); left > 0;) {
    day += step
    if (Math.abs(day - first) > MAX_DAYS) throw new FormulaError('no such date')
    if (isWorkday(day, skip)) left -= 1
  }
  return stored(date.clone().add(day - first, 'days'))
}

// The working days of a range, both ends counted, negative when it runs back.
function workdayDiff(from: Arg, to: Arg, off: Arg): number {
  const [a, b, skip] = [dayNumber(valid(dateOf(from))), dayNumber(valid(dateOf(to))), holidays(off)]
  if (Math.abs(a - b) > MAX_DAYS) throw new FormulaError('too long a range')
  let n = 0
  for (let day = Math.min(a, b); day <= Math.max(a, b); day += 1) if (isWorkday(day, skip)) n += 1
  return a > b ? -n : n
}

// Counted from 1, both ends in, and a negative one from the end.
function slice(items: Value[], from: Arg, to: Arg): Value[] {
  const first = numOrNaN(from)
  const last = to === undefined ? items.length : numOrNaN(to)
  return items.slice(
    first < 0 ? first : Math.max(0, first - 1),
    last < 0 ? items.length + last + 1 : last,
  )
}

function encodeUrl(v: Arg): string {
  return encodeURIComponent(typeof v === 'number' ? String(v) : text(v)).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16)}`,
  )
}

// Functions Airtable's reference has and live Airtable has not been asked
// about answer as it says: https://support.airtable.com/docs/formula-field-reference.
const FUNCS: Record<string, (args: Value[], env: Env) => Value> = {
  AND: (args) => itemsOf(args).every(truthy),
  OR: (args) => itemsOf(args).some(truthy),
  XOR: (args) => itemsOf(args).filter(truthy).length % 2 === 1,
  NOT: ([v = null]) => !truthy(v),
  TRUE: () => true,
  FALSE: () => false,
  BLANK: () => null,
  ERROR: () => {
    throw new FormulaError('ERROR()')
  },
  RECORD_ID: (_, env) => env.record.id,
  CREATED_TIME: (_, env) => stored(dateOf(env.record.createdTime)),
  // A record keeps one modified time, so the fields named do not narrow it.
  LAST_MODIFIED_TIME: (_, env) =>
    env.record.modifiedTime === '' ? null : stored(dateOf(env.record.modifiedTime)),

  ABS: ([v]) => Math.abs(numOrNaN(v)),
  AVERAGE: (args) => sum(numbers(args)) / numbers(args).length,
  CEILING: ([v, step = 1]) =>
    toMultiple(Math.ceil, v, Number(Array.isArray(step) ? coerced(step) : plain(step))),
  COUNT: (args) => numbers(args).length,
  COUNTALL: (args) => itemsOf(args).length,
  EVEN: ([v]) => Math.sign(num(v)) * 2 * Math.ceil(Math.abs(num(v)) / 2),
  EXP: ([v]) => Math.exp(num(v)),
  FLOOR: ([v, step = 1]) => toMultiple(Math.floor, v, num(step)),
  INT: ([v]) => Math.floor(numOrNaN(v)),
  LOG: ([v, base = 10]) => Math.log(numOrNaN(v)) / Math.log(numOrNaN(base)),
  MAX: (args) => (numbers(args).length === 0 ? 0 : Math.max(...numbers(args))),
  MIN: (args) => (numbers(args).length === 0 ? 0 : Math.min(...numbers(args))),
  MOD: ([v, by]) => modulo(v, by),
  ODD: ([v]) => (numOrNaN(v) > 0 ? 1 : -1) * (2 * Math.ceil((Math.abs(numOrNaN(v)) + 1) / 2) - 1),
  POWER: ([v, by]) => power(v, by),
  ROUND: ([v, precision = 0]) => round(Math.round, v, precision),
  ROUNDDOWN: ([v, precision]) => round(Math.trunc, v, precision),
  ROUNDUP: ([v, precision]) => round((n) => Math.sign(n) * Math.ceil(Math.abs(n)), v, precision),
  SQRT: ([v]) => root(v),
  // Text that is no number is left out, and a NaN is not.
  SUM: (args) =>
    sum(
      itemsOf(args).map((v) => {
        if (typeof v === 'number') return v
        return isUnset(v) ? Number(v === true) : (parsed(v) ?? 0)
      }),
    ),
  VALUE: ([v]) =>
    moment.isMoment(v) && !Number.isNaN(v.valueOf())
      ? Number.NaN
      : valueOf(moment.isMoment(v) ? '' : v),

  CONCATENATE: (args) => args.map(toText).join(''),
  ENCODE_URL_COMPONENT: ([v]) => encodeUrl(v),
  FIND: ([needle, hay, start]) => find(needle, hay, start),
  LEFT: ([v, count]) => left(v, count),
  LEN: ([v]) => Array.from(textOrDate(v)).length,
  LOWER: ([v]) => textOrDate(v).toLowerCase(),
  MID: ([v, start, count]) => mid(v, start, count),
  REPLACE: ([v, start, count, by]) => replace(v, start, count, by),
  REPT: ([v, count]) => repeat(v, count),
  RIGHT: ([v, count]) => right(v, count),
  // Case-sensitive, and 0 for no match, though the reference says otherwise.
  SEARCH: ([needle, hay, start]) => find(textOrDate(needle), textOrDate(hay), start) ?? 0,
  SUBSTITUTE: ([v, old, by, which]) => substitute(v, old, by, which),
  T: ([v]) => (typeof v === 'string' || moment.isMoment(v) ? plain(v) : ''),
  TRIM: ([v]) => textOrDate(v).trim(),
  UPPER: ([v]) => textOrDate(v).toUpperCase(),
  REGEX_EXTRACT: ([v, pattern]) => regexExtract(v, pattern),
  REGEX_MATCH: ([v, pattern]) => matcherOf(v, pattern).find(),
  REGEX_REPLACE: ([v, pattern, by]) => regexReplace(v, pattern, by),

  TODAY: (_, env) => dateOf(env.now).startOf('day'),
  NOW: (_, env) => dateOf(env.now),
  YEAR: ([v]) => dateOf(v).year(),
  MONTH: ([v]) => dateOf(v).month() + 1,
  DAY: ([v]) => dayOf(v),
  HOUR: ([v]) => dateOf(v).hour(),
  MINUTE: ([v]) => dateOf(v).minute(),
  SECOND: ([v]) => dateOf(v).second(),
  WEEKDAY: ([v, start]) => (dateOf(v).day() + (fromMonday(start) ? 6 : 0)) % 7,
  WEEKNUM: ([v, start]) =>
    fromMonday(start) ? dateOf(v).isoWeek() : dateOf(v).clone().locale('en').week(),
  DATEADD: ([v, count, unit]) => dateAdd(v, count, unit),
  DATESTR: ([v]) => valid(dateOf(v)).format('YYYY-MM-DD'),
  TIMESTR: ([v]) => valid(dateOf(v)).format('HH:mm:ss'),
  DATETIME_DIFF: ([a, b, unit]) => dateDiff(a, b, unit),
  DATETIME_FORMAT: ([v, format]) =>
    valid(dateOf(v)).format(isDefault(format) ? 'YYYY-MM-DDTHH:mm:ssZ' : tokens(text(format))),
  DATETIME_PARSE: ([v, format, locale], env) => dateParse(v, format, locale, env.now),
  SET_LOCALE: ([v, locale]) => setLocale(v, locale),
  SET_TIMEZONE: ([v, zone]) => setTimezone(v, zone),
  FROMNOW: ([v], env) => dateOf(v).from(dateOf(env.now), true),
  TONOW: ([v], env) => dateOf(v).to(dateOf(env.now), true),
  // A third argument is taken and not read.
  IS_BEFORE: ([a, b]) => dateOf(a).isBefore(dateOf(b)),
  IS_AFTER: ([a, b]) => dateOf(a).isAfter(dateOf(b)),
  IS_SAME: ([a, b, unit]) => isSame(a, b, unitOf(unit, 'second')),
  WORKDAY: ([v, count, off]) => workday(v, count, off),
  WORKDAY_DIFF: ([a, b, off]) => workdayDiff(a, b, off),

  // A field of links or of several selects is one text here, not a list.
  ARRAYJOIN: ([v, by]) =>
    Array.isArray(v) ? v.map(itemText).join(by == null ? ',' : toText(by)) : toText(v),
  // It reads one list, whatever the reference says of several.
  ARRAYFLATTEN: ([v]) => {
    if (v === undefined) throw new FormulaError('expected a list')
    return itemsOf([v])
  },
  ARRAYCOMPACT: ([v = null]) => itemsOf([v]).filter((x) => x !== null && x !== ''),
  ARRAYUNIQUE: ([v = null]) => [...new Map(itemsOf([v]).map((x) => [plain(x), x])).values()],
  ARRAYSLICE: ([v = null, from, to]) => slice(itemsOf([v]), from, to),
}

// Functions that read an argument unevaluated: one never reached, or one that
// may break without breaking them.
const LAZY = new Set(['IF', 'SWITCH', 'ISERROR', 'COUNTA'])

function attempt(node: Node | undefined, env: Env, c: Compiled): Value | FunctionError {
  try {
    return node === undefined ? null : run(node, env, c)
  } catch (err: unknown) {
    if (err instanceof FunctionError) return err
    throw err
  }
}

// What a minus sign or a condition reads, which a function's error breaks for good.
function operand(node: Node | undefined, env: Env, c: Compiled): Value {
  const v = attempt(node, env, c)
  if (v instanceof FunctionError) throw new FormulaError('no value', { cause: v })
  return v
}

function breaks(node: Node, env: Env, c: Compiled): boolean {
  try {
    const v = run(node, env, c)
    return typeof v === 'number' && !Number.isFinite(v)
  } catch (err: unknown) {
    if (err instanceof FormulaError) return true
    throw err
  }
}

function runLazy(node: Extract<Node, { kind: 'call' }>, env: Env, c: Compiled): Value {
  const { name, args } = node
  const at = (i: number): Value => {
    const arg = args[i]
    return arg === undefined ? null : run(arg, env, c)
  }
  switch (name) {
    case 'IF': {
      const v = only(operand(args[0], env, c))
      if (isComputed(v)) throw new FormulaError('a computed date is no condition')
      return at(truthy(v) && !(Array.isArray(v) && v.length === 0) ? 1 : 2)
    }
    case 'SWITCH': {
      // A broken value matches no pattern.
      const v = attempt(args[0], env, c)
      const value = v instanceof FunctionError ? v : only(v)
      if (Array.isArray(value)) throw new FunctionError('a list matches no pattern')
      let i = 1
      for (; i + 1 < args.length; i += 2) if (at(i) === value) return at(i + 1)
      return at(i)
    }
    case 'ISERROR':
      return args[0] === undefined ? null : Number(breaks(args[0], env, c))
    case 'COUNTA':
      return args
        .flatMap<Value | FunctionError>((arg) => attempt(arg, env, c))
        .filter((v) => v !== null && v !== '').length
    default:
      throw new Error(`unimplemented formula function ${name}`)
  }
}

function run(node: Node, env: Env, c: Compiled): Value {
  try {
    return step(node, env, c)
  } catch (err: unknown) {
    // A text too long to build.
    if (err instanceof RangeError) throw new FormulaError('no such value', { cause: err })
    throw err
  }
}

function called(name: string, args: Value[], env: Env): Value {
  try {
    return FUNCS[name]?.(args, env) ?? null
  } catch (err: unknown) {
    if (err instanceof TotalError) throw err
    // Half a character to encode is a URIError.
    if (err instanceof FormulaError || err instanceof RangeError || err instanceof URIError) {
      throw new FunctionError(`${name}() has no value`, { cause: err })
    }
    throw err
  }
}

function step(node: Node, env: Env, c: Compiled): Value {
  switch (node.kind) {
    case 'num':
    case 'str':
      return node.value
    case 'field':
      return env.value(c.refs.get(node.ref) ?? '')
    case 'neg':
      return negated(operand(node.arg, env, c))
    case 'bin': {
      const [l, r] = [attempt(node.left, env, c), attempt(node.right, env, c)]
      return l instanceof FunctionError || r instanceof FunctionError
        ? besideError(node.op, l, r)
        : binary(node.op, l, r)
    }
    case 'call':
      return LAZY.has(node.name)
        ? runLazy(node, env, c)
        : called(
            node.name,
            node.args.map((arg) => run(arg, env, c)),
            env,
          )
  }
}

export function evaluate(c: Compiled, env: Env): Value {
  return run(c.node, env, c)
}
