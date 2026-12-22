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

// Slack search-query DSL (a faithful subset). Unquoted operator tokens are
// stripped and interpreted; a "quoted phrase" is kept verbatim as literal:
//   in:#channel   scope to a channel by name (also in:##channel)
//   in:<#C…>      scope to a conversation by its own ID
//   in:@user      scope to a DM by the other member's name or ID (also in:<@U…>)
//   in:name       scope to a channel, or a DM, by any of those names
//                 Several scope to all they name; -in: leaves out what it names.
//   from:@user    only messages authored by that user (name resolved to id)
//   from:<@U…>    only messages authored by that user ID
//   after:DATE    after the last second of DATE
//   before:DATE   before its first second
//   on:DATE       within it, as during:DATE is; several name any of theirs
//                 DATE is a day, week, month or year, of the forms `spanOf`
//                 reads. A leading `-` turns a term round. Days are those of the
//                 searcher's time zone, UTC for one who has none.
//   has::name:    only messages carrying that reaction
// Everything else is the literal, matched as an ASCII-case-insensitive
// substring against the stored text/name/title/content -- data-driven, so the
// same sim answers any query, not just the fixture's exact wording. Names
// (#channel / @user) are resolved to ids server-side, like real Slack.
import { holdsWords, stem } from '../../engine/index.ts'
import { zoneOffset } from './wire.ts'

const WORDS = /[\p{L}\p{N}]+/gu

// What an `in:` or `-in:` names: a conversation's own id, a channel's name, the
// other side of a DM, or either of the last two. Tried on real Slack.
export interface Place {
  by: 'id' | 'channel' | 'person' | 'name'
  name: string
}

// Seconds since 1970, from `start` until `end`.
interface Span {
  start: number
  end: number
}

// A date term; `span` is null when Slack cannot read its date.
interface DateTerm {
  by: 'after' | 'before' | 'on'
  not: boolean
  span: Span | null
}

export interface ParsedQuery {
  // Words or quoted phrases a match holds, and ones it must not.
  wanted: { text: string; quoted: boolean }[]
  unwanted: string[]
  // The conversations searched, all of them when empty, and the ones left out.
  in: Place[]
  notIn: Place[]
  // The people left out, by name or id.
  notFrom: string[]
  fromName?: string
  fromId?: string
  dates: DateTerm[]
  reaction?: string
}

// A mention's label may hold spaces.
const TOKEN_RE = /"([^"]*)"|(-?(?:in|from):<[^<>\n]*>|\S+)/gi

function tokenize(query: string): { value: string; quoted: boolean }[] {
  const tokens: { value: string; quoted: boolean }[] = []
  let m: RegExpExecArray | null
  TOKEN_RE.lastIndex = 0
  while ((m = TOKEN_RE.exec(query)) !== null) {
    if (m[1] !== undefined) tokens.push({ value: m[1], quoted: true })
    else if (m[2] !== undefined) tokens.push({ value: m[2], quoted: false })
  }
  return tokens
}

const MONTHS =
  'january february march april may june july august september october november december'.split(' ')
const WEEKDAYS = 'sunday monday tuesday wednesday thursday friday saturday'.split(' ')

// Where a list holds a name, written whole or as its first three letters.
function indexOfName(names: string[], word: string): number {
  return names.findIndex((name) => word === name || word === name.slice(0, 3))
}

// From one day until another, on a clock at UTC, whose month and day may run past their ends.
function between(from: [number, number, number], to: [number, number, number]): Span {
  return { start: Date.UTC(...from) / 1000, end: Date.UTC(...to) / 1000 }
}

const yearSpan = (year: number): Span => between([year, 0, 1], [year + 1, 0, 1])
const monthSpan = (year: number, month: number): Span =>
  between([year, month, 1], [year, month + 1, 1])

// A date in numbers: `2026`, `2026-12`, `2026-12-22`, `12/22/2026`, or `12/22` of
// this year. The month is first in the last two, so `22/12/2026` is no date.
function numberSpan(word: string, thisYear: number): Span | null {
  if (/^\d{4}$/.test(word)) return yearSpan(Number(word))
  const [, y1, m1, d1] = /^(\d{4})[-/](\d{1,2})(?:[-/](\d{1,2}))?$/.exec(word) ?? []
  const [, m2, d2, y2] = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(word) ?? []
  const [, m3, d3] = /^(\d{1,2})\/(\d{1,2})$/.exec(word) ?? []
  const year = Number(y1 ?? y2 ?? thisYear)
  const month = Number(m1 ?? m2 ?? m3) - 1
  if (!(month >= 0 && month < 12)) return null
  const day = Number(d1 ?? d2 ?? d3)
  if (m1 !== undefined && d1 === undefined) return monthSpan(year, month)
  const real = new Date(Date.UTC(year, month, day)).getUTCMonth() === month
  return real ? between([year, month, day], [year, month, day + 1]) : null
}

// What a date covers, null for one Slack cannot read, `tomorrow` among them. A
// month or weekday is the latest of its name to have begun. Each form was tried on
// live Slack on 2026-12-22, which could not show the first day of a `week`, here
// Sunday, or that a month still to come is last year's.
function spanOf(value: string, now: Date): Span | null {
  const word = value.toLowerCase()
  const [year, month, day] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()]
  const daysAgo = (ago: number, count = 1): Span =>
    between([year, month, day - ago], [year, month, day - ago + count])
  if (word === 'today') return daysAgo(0)
  if (word === 'yesterday') return daysAgo(1)
  if (word === 'week') return daysAgo(now.getUTCDay(), 7)
  if (word === 'month') return monthSpan(year, month)
  if (word === 'year') return yearSpan(year)
  const named = indexOfName(MONTHS, word === 'sept' ? 'sep' : word)
  if (named !== -1) return monthSpan(named > month ? year - 1 : year, named)
  const weekday = indexOfName(WEEKDAYS, word)
  if (weekday !== -1) return daysAgo((now.getUTCDay() - weekday + 7) % 7)
  return numberSpan(word, year)
}

// When the clocks of a zone read what a clock at UTC reads over a span.
function inZone({ start, end }: Span, zone: string): Span {
  const at = (read: number): number => read - zoneOffset(zone, read - zoneOffset(zone, read))
  return { start: at(start), end: at(end) }
}

// The id a mention names, whatever its label: `<@U1>`, `<@U1|ana>`, `<#C1>`.
const MENTION_RE = /^<([#@])([A-Z0-9_]+)(?:\|[^>]*)?>$/

function placeOf(term: string): Place {
  const mention = MENTION_RE.exec(term)
  if (mention !== null) return { by: mention[1] === '#' ? 'id' : 'person', name: mention[2]! }
  if (term.startsWith('#')) return { by: 'channel', name: term.replace(/^#+/, '') }
  if (term.startsWith('@')) return { by: 'person', name: term.slice(1) }
  return { by: 'name', name: term }
}

// Live Slack read a day in the searcher's zone on 2026-12-22: a message of 00:20
// UTC was found on the day before by someone in Los Angeles.
export function parseQuery(
  query: string,
  now = new Date(),
  zone: string | null = null,
): ParsedQuery {
  const ahead = zone === null ? 0 : zoneOffset(zone, now.getTime() / 1000)
  const clock = new Date(now.getTime() + ahead * 1000)
  const out: ParsedQuery = { wanted: [], unwanted: [], in: [], notIn: [], notFrom: [], dates: [] }
  for (const { value, quoted } of tokenize(query)) {
    const place = quoted ? null : /^(-?)in:(.*)$/i.exec(value)
    if (place !== null) {
      ;(place[1] === '-' ? out.notIn : out.in).push(placeOf(place[2]!))
      continue
    }
    const date = quoted ? null : /^(-?)(after|before|on|during):(.*)$/i.exec(value)
    if (date !== null) {
      const by = date[2]!.toLowerCase()
      const span = spanOf(date[3]!, clock)
      out.dates.push({
        by: by === 'after' || by === 'before' ? by : 'on',
        not: date[1] === '-',
        span: span === null || zone === null ? span : inZone(span, zone),
      })
      continue
    }
    const not = quoted ? null : /^-(from:)?([^\s-].*)$/i.exec(value)
    if (not !== null) {
      if (not[1] === undefined) out.unwanted.push(not[2]!)
      else out.notFrom.push(MENTION_RE.exec(not[2]!)?.[2] ?? not[2]!.replace(/^@/, ''))
      continue
    }
    const from = quoted ? null : /^from:(.*)$/i.exec(value)
    if (from !== null) {
      const mention = MENTION_RE.exec(from[1]!)
      delete out.fromName
      delete out.fromId
      if (mention?.[1] === '@') out.fromId = mention[2]!
      else out.fromName = from[1]!.replace(/^@/, '')
      continue
    }
    const reaction = quoted ? null : /^has::([^:\s]+):$/.exec(value)
    if (reaction !== null) {
      out.reaction = reaction[1]!
      continue
    }
    if (quoted || !IGNORED.has(value.toLowerCase())) out.wanted.push({ text: value, quoted })
  }
  return out
}

// The words Slack's search passes over, `OR` among them: each was tried on real
// Slack. Every other word must match.
const IGNORED = new Set(
  (
    'a an and are as at be but by for if in into is it no not of on or such that the their ' +
    'then there these they this to was with'
  ).split(' '),
)

// The other words Slack finds a message by: a word with punctuation in it written
// as one (`esign`, `1475`), and the letters, or three digits and more, of a word
// that mixes them (`43B` by `B`, never `3B` or `43`). Tried on real Slack.
function pieces(text: string): string[] {
  return text
    .toLowerCase()
    .split(/\s+/)
    .flatMap((part) => {
      const words = part.match(WORDS) ?? []
      return [words.join(''), ...words.flatMap((word) => word.match(/\p{L}+|\p{N}{3,}/gu) ?? [])]
    })
}

function unmixed(text: string): string {
  return text.replace(/\p{L}(?=\p{N})|\p{N}(?=\p{L})/gu, '$& ')
}

function holdsAnyForm(text: string, phrase: string): boolean {
  if (holdsWords(text, phrase, stem)) return true
  const asked = phrase.toLowerCase().match(WORDS) ?? []
  return asked.length === 1
    ? pieces(text).some((one) => stem(one) === stem(asked[0]!))
    : holdsWords(unmixed(text), unmixed(phrase), stem)
}

// Slack looks for each word on its own, in any of `texts` and any of its forms
// (`reply` finds `replied`, and `parent` finds `parental`), for a quoted phrase
// as it is written, and for words that start as `rep*` does.
export function matchesWords(texts: string[], parsed: ParsedQuery): boolean {
  const found = (phrase: string, quoted: boolean): boolean =>
    texts.some((text) => {
      if (quoted) {
        return holdsWords(text, phrase) && text.toLowerCase().includes(phrase.toLowerCase())
      }
      if (!phrase.endsWith('*')) return holdsAnyForm(text, phrase)
      const start = phrase.slice(0, -1).toLowerCase()
      return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).some((w) => w.startsWith(start))
    })
  return (
    parsed.wanted.every((term) => found(term.text, term.quoted)) &&
    !parsed.unwanted.some((word) => found(word, false))
  )
}

function holds(second: number, { by, span }: DateTerm): boolean {
  if (span === null) return false
  if (by === 'after') return second >= span.end
  if (by === 'before') return second < span.start
  return second >= span.start && second < span.end
}

// Every term must hold, save that one `on:` or `during:` with no `-` is enough.
export function withinDates(second: number, { dates }: ParsedQuery): boolean {
  const any = dates.filter((term) => term.by === 'on' && !term.not)
  return (
    dates.every((term) => any.includes(term) || holds(second, term) !== term.not) &&
    (any.length === 0 || any.some((term) => holds(second, term)))
  )
}
