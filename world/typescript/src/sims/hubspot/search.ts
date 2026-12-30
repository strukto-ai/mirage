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

import { isObject } from '../../engine/index.ts'
import type { JsonValue } from '../../engine/index.ts'
import { MOMENT, momentOf, NUMBER, WRITTEN } from './values.ts'
import type { Values } from './values.ts'

type Types = Map<string, { type: string }>

interface Filter {
  propertyName: string
  operator: string
  value?: string
  values?: string[]
  highValue?: string
}

interface Sort {
  propertyName: string
  direction: string
}

interface Search {
  // Those outside any group.
  filters: Filter[]
  filterGroups: Filter[][]
  sorts: Sort[]
  query: string
  properties: string[]
  limit: number
  after: number
}

type Sent = Record<string, JsonValue | undefined>

/** A body HubSpot cannot read, told without the line and column it names. */
export class Unread extends Error {
  readonly more: { category?: string }

  constructor(
    message: string,
    more: { category?: string } = { category: 'VALIDATION_ERROR' },
    start = 'Invalid input JSON: ',
  ) {
    super(`${start}${message}`)
    this.more = more
  }
}

const MAX_INT = 2 ** 31 - 1
/** A whole number as text. */
export const WHOLE = /^[+-]?\d+$/
// In the order HubSpot lists them.
const OPERATORS = [
  'IN',
  'NOT_HAS_PROPERTY',
  'LT',
  'EQ',
  'GT',
  'NOT_IN',
  'GTE',
  'CONTAINS_TOKEN',
  'HAS_PROPERTY',
  'LTE',
  'NOT_CONTAINS_TOKEN',
  'BETWEEN',
  'NEQ',
]
/** What opens the name a filter gives a record's links to a type. */
export const LINKED = 'associations.'
const LINK_OPERATORS = ['EQ', 'NEQ', 'IN', 'NOT_IN', 'CONTAINS_TOKEN', 'NOT_CONTAINS_TOKEN']
const MAX_SORTS = 1
const MAX_GROUPS = 5
const MAX_FILTERS = 6
const MAX_OUTSIDE = 5
const MAX_TOTAL_FILTERS = 18

/** A whole number a query parameter states, NaN where HubSpot reads none. */
export function wholeOf(text: string): number {
  return WHOLE.test(text) && Math.abs(Number(text)) <= MAX_INT ? Number(text) : NaN
}

// A number loses its fraction, and null or an empty text is 0.
function countOf(sent: Sent, field: string, absent: number): number {
  const value = sent[field] === undefined ? absent : (sent[field] ?? 0)
  const count =
    typeof value === 'number' ? wholeOf(String(Math.trunc(value))) : wholeOf(textOf(value) || '0')
  if (!Number.isNaN(count)) return count
  throw new Unread(`unable to deserialize field "${field}". Invalid value: ${textOf(value)}`)
}

/** A value as its text, a number too; it throws Unread for a list or an object. */
export function textOf(value: JsonValue): string {
  if (typeof value === 'string') return value
  if (typeof value !== 'object') return String(value)
  throw new Unread('Cannot deserialize value of type `java.lang.String`')
}

/** A list a body has, empty where it names none; it throws Unread. */
export function listOf(sent: Sent, field: string): JsonValue[] {
  const list = sent[field] ?? []
  if (Array.isArray(list)) return list
  throw new Unread(`Cannot deserialize value of "${field}"`)
}

/** As `listOf`, of a list that holds no null. */
export function elementsOf(sent: Sent, field: string): JsonValue[] {
  const list = listOf(sent, field)
  if (list.includes(null)) throw new Unread(`${field} element`)
  return list
}

function filterOf(sent: Sent, place: string): Filter {
  const { propertyName, operator } = sent
  if (typeof operator === 'string' && operator.trim() === '')
    throw new Unread(`unable to deserialize field "${place}.operator". Invalid value: `)
  if (operator != null && !OPERATORS.includes(textOf(operator).trim()))
    throw new Unread(`Enum type must be one of: [${OPERATORS.join(', ')}]`)
  for (const field of ['propertyName', 'operator'])
    if (sent[field] == null) throw new Unread(`Some required fields were not set: [${field}]`)
  const filter: Filter = {
    propertyName: textOf(propertyName ?? ''),
    operator: textOf(operator ?? '').trim(),
  }
  for (const field of ['value', 'highValue'] as const) {
    if (sent[field] == null) continue
    filter[field] = textOf(sent[field])
    if (filter[field].trim() === '')
      throw new Unread(
        `${field} must be non-empty and non-blank, if specified ` +
          `{propertyName: '${filter.propertyName}'}`,
      )
  }
  if (sent.values != null) {
    const list = listOf(sent, 'values')
    if (list.includes(null)) throw new Unread("Filter 'values' must not contain null", {}, '')
    filter.values = list.map(textOf)
  }
  const { value, values, highValue } = filter
  if (value !== undefined && values !== undefined)
    throw new Unread('value and values are mutually exclusive')
  const needs = (what: string): Unread => new Unread(`operator ${filter.operator} requires ${what}`)
  if (filter.operator.endsWith('HAS_PROPERTY')) {
    if (value !== undefined) throw needs('no value')
    if (values !== undefined) throw needs('no values')
  } else if (['IN', 'NOT_IN'].includes(filter.operator)) {
    if (values === undefined) throw needs('values')
  } else if (value === undefined) {
    throw filter.operator === 'BETWEEN' ? new Unread('Error validating request.') : needs('a value')
  } else if (filter.operator === 'BETWEEN' && highValue === undefined) throw needs('a highValue')
  return filter
}

const distinct = <T>(items: T[]): T[] => [
  ...new Map(items.map((item) => [JSON.stringify(item), item])).values(),
]

// A sort is an object, or a name that a minus turns round.
function sortOf(sent: JsonValue): Sort {
  if (typeof sent === 'string') {
    const down = sent.startsWith('-')
    return { propertyName: sent.slice(down ? 1 : 0), direction: down ? 'DESCENDING' : 'ASCENDING' }
  }
  const { propertyName, direction } = sent as Sent
  const way = textOf(direction ?? 'ASCENDING')
  if (way !== 'ASCENDING' && way !== 'DESCENDING') throw new Unread(`No enum constant .${way}`)
  if (typeof propertyName !== 'string')
    throw new Unread(
      'Cannot build SortField, some of required attributes are not set [propertyName]',
      {},
    )
  return { propertyName, direction: way }
}

const filtersOf = (sent: Sent, place = ''): Filter[] =>
  distinct(
    elementsOf(sent, 'filters').map((filter, i) =>
      filterOf(filter as Sent, `${place}filters[${i}]`),
    ),
  )

/** A search's body as HubSpot reads it, what it repeats once; it throws Unread. */
export function readSearch(sent: Sent): Search {
  return {
    filters: filtersOf(sent),
    filterGroups: distinct(
      elementsOf(sent, 'filterGroups').map((group, i) => {
        if (!isObject(group)) throw new Unread('Cannot deserialize a filter group')
        return filtersOf(group, `filterGroups[${i}].`)
      }),
    ),
    sorts: distinct(elementsOf(sent, 'sorts').map(sortOf)),
    query: textOf(sent.query ?? ''),
    properties: elementsOf(sent, 'properties').map(textOf),
    limit: countOf(sent, 'limit', 10),
    after: countOf(sent, 'after', 0),
  }
}

/** The filters a search asks for, any group of them; one that has both kinds is refused. */
export const groupsOf = ({ filters, filterGroups }: Search): Filter[][] =>
  filters.length > 0 ? [filters] : filterGroups

/** Why HubSpot refuses a search with both kinds of filter. */
export const BOTH = 'cannot accept both filters and filterGroups'

/** Whether HubSpot can read a filter by links: it takes whole IDs, under some operators. */
export const readsLinks = ({ operator, value = '', values = [value] }: Filter): boolean =>
  LINK_OPERATORS.includes(operator) && values.every((id) => /^\+?\d+$/.test(id))

/** What a search has too much of, or too little. */
export function limitsBroken(search: Search): string[] {
  const { filters, filterGroups, sorts } = search
  const sizes = filterGroups.map((group) => group.length)
  const most = Math.max(0, ...sizes)
  const total = sizes.reduce((sum, size) => sum + size, 0)
  const checks: [string, number, number][] = [
    ['sorts', sorts.length, MAX_SORTS],
    ['filters', filters.length, MAX_OUTSIDE],
    ['filterGroups', sizes.length, MAX_GROUPS],
    ['filters per filter group', most, MAX_FILTERS],
    ['total filters across filter groups', total, MAX_TOTAL_FILTERS],
  ]
  const broken = checks
    .filter(([, count, max]) => count > max)
    .map(([what, count, max]) => `too many ${what} (count: ${count}, max allowed: ${max})`)
  if (filters.length > 0 && filterGroups.length > 0) broken.push(BOTH)
  if ([...filters, ...filterGroups.flat()].some((filter) => filter.values?.length === 0))
    broken.push('filters are invalid')
  return broken
}

/** A text as HubSpot looks for it: in lower case, with no accents. */
const folded = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()

// A text's words, "Rosa's" as "Rosa".
function tokens(text: string): string[] {
  const plain = text.replace(/(?<=[\p{L}\p{N}])['’]s(?![\p{L}\p{N}])/gu, '')
  return plain.match(/[\p{L}\p{N}*]+/gu) ?? []
}

// Numbers compare as numbers and dates as moments; any other text as text.
function compare(a: string, b: string): number {
  if (NUMBER.test(a) && NUMBER.test(b)) return Number(a) - Number(b)
  const [x, y] = [a, b].map((text) => (MOMENT.test(text) ? momentOf(text) : NaN)) as [
    number,
    number,
  ]
  if (!Number.isNaN(x) && !Number.isNaN(y)) return x - y
  return a < b ? -1 : a > b ? 1 : 0
}

// Whether a text is what a word says, whose `*` stands for any run of characters;
// an open word needs only to start the text.
function fits(text: string, word: string, open = false): boolean {
  const [first = '', ...rest] = `${word}${open ? '*' : ''}`.split('*')
  const last = rest.pop()
  if (last === undefined) return text === first
  if (!text.startsWith(first)) return false
  let at = first.length
  for (const part of rest) {
    const start = text.indexOf(part, at)
    if (start === -1) return false
    at = start + part.length
  }
  return text.length - last.length >= at && text.endsWith(last)
}

interface Term {
  pieces: string[]
  // Whether a record must have it, may have it, or must not.
  need: 'must' | 'may' | 'not'
  open: boolean
}

// A query's terms: its words, and what stands between quotes as one. Between two
// terms AND, OR and NOT join them, and OR makes the ones beside it optional.
function termsOf(query: string): Term[] {
  const parts = query.match(/"[^"]*"|[^\s"]+/gu) ?? []
  const terms: Term[] = []
  let need: Term['need'] = 'must'
  for (const [at, part] of parts.entries()) {
    const joins = at > 0 && at < parts.length - 1
    if (joins && part === 'AND') continue
    if (joins && part === 'NOT') need = 'not'
    else if (joins && part === 'OR') {
      const before = terms.at(-1)
      if (before?.need === 'must') before.need = 'may'
      need = 'may'
    } else {
      const pieces = tokens(folded(part))
      const open = at === parts.length - 1 && !part.startsWith('"')
      if (pieces.length > 0) terms.push({ pieces, need, open })
      need = 'must'
    }
  }
  return terms
}

// What HubSpot's text search finds, as the real one answered. Every word the
// query must have is a whole word of one of the texts, and its last word may be
// only the start of one, where `starts` says so. Words a mark joins ("a-b",
// "a.b") or quotes hold are all in the same text. A word is a run of letters and
// digits, so "1,250" is two words and "18A" is one.
function textFinds(texts: string[], query: string, starts: boolean): boolean {
  const held = texts.map(tokens)
  const holds = ({ pieces, open }: Term): boolean =>
    held.some((words) =>
      pieces.every((piece, at) => {
        const start = starts && open && at === pieces.length - 1
        return words.some((word) => fits(word, piece, start))
      }),
    )
  const terms = termsOf(query)
  const of = (need: Term['need']): Term[] => terms.filter((term) => term.need === need)
  const musts = of('must')
  return musts.every(holds) && !of('not').some(holds) && (musts.length > 0 || of('may').some(holds))
}

// The country calling codes of two digits (ITU-T E.164); 1 and 7 stand alone and
// every other code has three.
const TWO_DIGIT_CODES = new Set(
  (
    '20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 ' +
    '60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98'
  ).split(' '),
)

interface Phone {
  // The number without its country code.
  home: string
  // The number with its country code, or '' where HubSpot derives none.
  abroad: string
}

// A phone value as HubSpot's search reads it, beside its words: the digits
// before any letter, so an extension is dropped and a value that opens with a
// word is no number. One written with a plus loses its country code; one
// without is a number of the account's own country, taken here as 1.
function phoneOf(value: string): Phone | null {
  const run = /^[^\p{L}]*/u.exec(value)?.[0] ?? ''
  const digits = run.replace(/\D/gu, '')
  if (run.trimStart().startsWith('+')) {
    const two = TWO_DIGIT_CODES.has(digits.slice(0, 2)) ? 2 : 3
    const home = digits.slice(/^[17]/u.test(digits) ? 1 : two)
    return home === '' ? null : { home, abroad: digits }
  }
  const bare = digits.replace(/^0+/u, '')
  if (bare === '') return null
  if (digits.startsWith('0')) return { home: bare, abroad: '' }
  const home = bare.length === 11 && bare.startsWith('1') ? bare.slice(1) : bare
  return { home, abroad: home.length === 10 ? `1${home}` : '' }
}

// Whether a query read as one phone number reaches a number: its letters and
// digits run together, leading zeros dropped, start the number with three
// digits or more, or start with the whole of it.
function dials(query: string, home: string): boolean {
  const asked = (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join('').replace(/^0+/u, '')
  return asked.startsWith(home) || (asked.length >= 3 && home.startsWith(asked))
}

// Whether a record is linked to one of those a filter names, or to none of them.
function linkedTo(held: string, { operator, value = '', values = [value] }: Filter): boolean {
  const ids = held.split(' ')
  const any = values.some((id) => ids.includes(String(BigInt(id))))
  return operator.startsWith('N') ? !any : any
}

// A number as a filter may write it: with commas, and its exponent in a capital.
function numberOf(text: string): number {
  const plain = text.trim().replaceAll(',', '')
  return WRITTEN.test(plain) ? Number(plain) : NaN
}

// A filter takes the moments from 1653 to 2286, each year opening in US Eastern time.
const FIRST = Date.UTC(1653, 0, 1, 5)
const LAST = Date.UTC(2286, 0, 1, 5)

// How a type of property reads a value, NaN where it cannot; the others are text.
const READERS = new Map<string, (text: string) => string | number>([
  ['number', numberOf],
  ['date', momentOf],
  ['datetime', momentOf],
  ['bool', (text) => (/^(true|1)$/i.test(text) ? 1 : 0)],
  // An option is compared as it is, and any other text without its case.
  ['enumeration', (text) => text],
])

/** How a type of property sorts: a number or a date by what it is, however it is written. */
export function orderOf(type = ''): (a: string, b: string) => number {
  const read = READERS.get(type)
  if (read === undefined || !/^(number|date)/.test(type)) return compare
  const size = (text: string): number => {
    const n = text === '' ? -Infinity : Number(read(text))
    return Number.isNaN(n) ? Infinity : n
  }
  return (a, b) => size(a) - size(b)
}

const RANGES = new Set(['LT', 'LTE', 'GT', 'GTE', 'BETWEEN'])

/** Whether each value of a filter is one its property's type can read. */
export const readsValues = (
  { operator, value, values = [], highValue }: Filter,
  type: string,
): boolean =>
  [value, highValue, ...values].every((sent) => {
    const read = sent === undefined ? '' : (READERS.get(type)?.(sent) ?? '')
    if (typeof read === 'string') return true
    // A number too large to hold is only the end of a range.
    if (!type.startsWith('date'))
      return RANGES.has(operator) ? !Number.isNaN(read) : Number.isFinite(read)
    return read >= FIRST && read <= LAST
  })

const NEGATIVE = new Set(['NOT_HAS_PROPERTY', 'NEQ', 'NOT_IN', 'NOT_CONTAINS_TOKEN'])

function matches(values: Values, filter: Filter, properties: Types): boolean {
  if (filter.propertyName.startsWith(LINKED))
    return linkedTo(values[filter.propertyName] ?? '', filter)
  const reader = READERS.get(properties.get(filter.propertyName)?.type ?? '')
  const read = reader ?? folded
  const { value = '', highValue = '' } = filter
  const text = values[filter.propertyName] ?? ''
  // An empty property meets every negative operator and no other.
  if (text === '') return NEGATIVE.has(filter.operator)
  const held = read(text)
  const listed = (filter.values ?? []).some((v) => read(v) === held)
  const same =
    reader === undefined && value.includes('*')
      ? fits(String(held), folded(value))
      : read(value) === held
  const holds = reader === undefined ? textFinds([String(held)], value, false) : same
  // The ends of a range of text keep the case they are typed in.
  const past = (end: string): number => {
    if (typeof held !== 'number') return compare(held, end)
    const other = Number(read(end))
    return held === other ? 0 : held - other
  }
  switch (filter.operator) {
    case 'NEQ':
      return !same
    case 'NOT_IN':
      return !listed
    case 'NOT_CONTAINS_TOKEN':
      return !holds
    case 'HAS_PROPERTY':
      return true
    case 'EQ':
      return same
    case 'GT':
      return past(value) > 0
    case 'GTE':
      return past(value) >= 0
    case 'LT':
      return past(value) < 0
    case 'LTE':
      return past(value) <= 0
    case 'BETWEEN':
      return past(value) >= 0 && past(highValue) <= 0
    case 'IN':
      return listed
    case 'CONTAINS_TOKEN':
      return holds
    default:
      return false
  }
}

/**
 * Whether a record meets a search: its text in the searched properties, then
 * any group, all of its filters.
 */
export function found(
  values: Values,
  search: Search,
  searched: string[],
  phones: string[],
  properties: Types,
): boolean {
  const groups = groupsOf(search)
  const words = search.query
  const numbers = phones.flatMap((name) => phoneOf(values[name] ?? '') ?? [])
  const texts = [
    ...searched.map((name) => values[name] ?? ''),
    ...numbers.map((number) => number.abroad),
  ].map(folded)
  const dialed = numbers.some((number) => dials(words, number.home))
  const asked = words.replaceAll('"', '').trim() !== ''
  if (asked && !dialed && !textFinds(texts, words, true)) return false
  return (
    groups.length === 0 ||
    groups.some((group) => group.every((filter) => matches(values, filter, properties)))
  )
}
