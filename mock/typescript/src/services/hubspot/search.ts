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

export type Values = Record<string, string | null>

export interface Filter {
  propertyName: string
  operator: string
  value?: string
  values?: string[]
  highValue?: string
}

export interface Search {
  filterGroups?: { filters: Filter[] }[]
  sorts?: { propertyName: string; direction?: string }[]
  query?: string
  properties?: string[]
  limit?: number
  after?: string
}

const MAX_GROUPS = 5
const MAX_FILTERS = 6
const MAX_TOTAL_FILTERS = 18

const NUMBER = /^-?\d+(\.\d+)?$/
const DAY = /^\d{4}-\d{2}-\d{2}/

/** Each filter limit a search breaks; repeated filters and groups count once. */
export function limitsBroken(search: Search): string[] {
  const groups = new Set(
    (search.filterGroups ?? []).map((group) =>
      JSON.stringify([...new Set(group.filters.map((filter) => JSON.stringify(filter)))]),
    ),
  )
  const sizes = [...groups].map((group) => (JSON.parse(group) as string[]).length)
  const most = Math.max(0, ...sizes)
  const total = sizes.reduce((sum, size) => sum + size, 0)
  const checks: [string, number, number][] = [
    ['filterGroups', groups.size, MAX_GROUPS],
    ['filters per filter group', most, MAX_FILTERS],
    ['total filters across filter groups', total, MAX_TOTAL_FILTERS],
  ]
  return checks
    .filter(([, count, max]) => count > max)
    .map(([what, count, max]) => `too many ${what} (count: ${count}, max allowed: ${max})`)
}

function tokens(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}*]+/gu) ?? []
}

// Numbers compare as numbers and dates as moments, one a filter names by its
// epoch milliseconds too; any other text as text.
export function compare(a: string, b: string): number {
  if (NUMBER.test(a) && NUMBER.test(b)) return Number(a) - Number(b)
  if (DAY.test(a) && DAY.test(b)) return Date.parse(a) - Date.parse(b)
  if (DAY.test(a) && NUMBER.test(b)) return Date.parse(a) - Number(b)
  return a < b ? -1 : a > b ? 1 : 0
}

// A word as a pattern over one of a value's words; a `*` stands for any ending
// or start, and an open word needs only to start the value's.
const wordPattern = (word: string, open = false): RegExp =>
  new RegExp(`^${word.replaceAll('*', '.*')}${open ? '' : '$'}`, 'u')

// Every wanted word is one of the value's words.
function holdsToken(value: string, wanted: string): boolean {
  const held = tokens(value)
  return tokens(wanted).every((word) => {
    const pattern = wordPattern(word)
    return held.some((token) => pattern.test(token))
  })
}

// What HubSpot's text search finds, as the real one answered. Every word of
// the query is a whole word of one of the texts, and the query's last word may
// be only the start of one. Words a mark joins ("a-b", "a.b") are all in the
// same text. A word is a run of letters and digits, so "1,250" is two words and
// "18A" is one.
function textFinds(texts: string[], query: string): boolean {
  const held = texts.map(tokens)
  const asked = query
    .split(/\s+/u)
    .map(tokens)
    .filter((pieces) => pieces.length > 0)
  const last = asked.at(-1)
  return asked.every((pieces) =>
    held.some((words) =>
      pieces.every((piece, at) => {
        const pattern = wordPattern(piece, pieces === last && at === pieces.length - 1)
        return words.some((word) => pattern.test(word))
      }),
    ),
  )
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

function matches(values: Values, filter: Filter): boolean {
  const held = values[filter.propertyName] ?? ''
  const wanted = filter.value ?? ''
  const listed = (filter.values ?? []).some((v) => v.toLowerCase() === held.toLowerCase())
  const same = compare(held.toLowerCase(), wanted.toLowerCase())
  // A negative operator also meets a record whose property is empty.
  switch (filter.operator) {
    case 'NOT_HAS_PROPERTY':
      return held === ''
    case 'NEQ':
      return same !== 0
    case 'NOT_IN':
      return !listed
    case 'NOT_CONTAINS_TOKEN':
      return !holdsToken(held, wanted)
  }
  if (held === '') return false
  switch (filter.operator) {
    case 'HAS_PROPERTY':
      return true
    case 'EQ':
      return same === 0
    case 'GT':
      return same > 0
    case 'GTE':
      return same >= 0
    case 'LT':
      return same < 0
    case 'LTE':
      return same <= 0
    case 'BETWEEN':
      return same >= 0 && compare(held, filter.highValue ?? '') <= 0
    case 'IN':
      return listed
    case 'CONTAINS_TOKEN':
      return holdsToken(held, wanted)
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
): boolean {
  const groups = search.filterGroups ?? []
  const words = search.query ?? ''
  const numbers = phones.flatMap((name) => phoneOf(values[name] ?? '') ?? [])
  const texts = [
    ...searched.map((name) => values[name] ?? ''),
    ...numbers.map((number) => number.abroad),
  ]
  const dialed = numbers.some((number) => dials(words, number.home))
  if (words !== '' && !dialed && !textFinds(texts, words)) return false
  return groups.length === 0 || groups.some((g) => g.filters.every((f) => matches(values, f)))
}
