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
//   after:DATE    strictly after that UTC day (DATE = YYYY-MM-DD)
//   before:DATE   strictly before that UTC day
//   on:DATE       within that UTC day
//   has::name:    only messages carrying that reaction
// Everything else is the literal, matched as an ASCII-case-insensitive
// substring against the stored text/name/title/content -- data-driven, so the
// same sim answers any query, not just the fixture's exact wording. Names
// (#channel / @user) are resolved to ids server-side, like real Slack.
import { holdsWords, stem } from '../../engine/index.ts'

const WORDS = /[\p{L}\p{N}]+/gu

// What an `in:` or `-in:` names: a conversation's own id, a channel's name, the
// other side of a DM, or either of the last two. Tried on real Slack.
export interface Place {
  by: 'id' | 'channel' | 'person' | 'name'
  name: string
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
  after?: string
  before?: string
  on?: string
  reaction?: string
}

// A mention's label may hold spaces.
const TOKEN_RE = /"([^"]*)"|(-?(?:in|from):<[^<>\n]*>|\S+)/g

type Single = 'fromName' | 'after' | 'before' | 'on'

const PREFIXES: [string, Single][] = [
  ['from:@', 'fromName'],
  ['from:', 'fromName'],
  ['after:', 'after'],
  ['before:', 'before'],
  ['on:', 'on'],
  ['during:', 'on'],
]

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

// The days around a month, the latest of its name to have begun, or around a year:
// what `during:` takes besides a day.
function around(value: string, now: Date): { after: string; before: string } | null {
  const month = MONTHS.indexOf(value.toLowerCase())
  if (month === -1 && !/^\d{4}$/.test(value)) return null
  const year =
    month === -1 ? Number(value) : now.getUTCFullYear() - (month > now.getUTCMonth() ? 1 : 0)
  const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10)
  return {
    after: day(Date.UTC(year, Math.max(month, 0), 0)),
    before: day(month === -1 ? Date.UTC(year + 1, 0, 1) : Date.UTC(year, month + 1, 1)),
  }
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

export function parseQuery(query: string, now = new Date()): ParsedQuery {
  const out: ParsedQuery = { wanted: [], unwanted: [], in: [], notIn: [], notFrom: [] }
  for (const { value, quoted } of tokenize(query)) {
    const place = quoted ? null : /^(-?)in:(.*)$/.exec(value)
    if (place !== null) {
      ;(place[1] === '-' ? out.notIn : out.in).push(placeOf(place[2]!))
      continue
    }
    const not = quoted ? null : /^-(from:)?([^\s-].*)$/.exec(value)
    if (not !== null) {
      if (not[1] === undefined) out.unwanted.push(not[2]!)
      else out.notFrom.push(MENTION_RE.exec(not[2]!)?.[2] ?? not[2]!.replace(/^@/, ''))
      continue
    }
    const mention = !quoted && value.startsWith('from:') ? MENTION_RE.exec(value.slice(5)) : null
    if (mention?.[1] === '@') {
      delete out.fromName
      out.fromId = mention[2]!
      continue
    }
    const reaction = quoted ? null : /^has::([^:\s]+):$/.exec(value)
    if (reaction !== null) {
      out.reaction = reaction[1]!
      continue
    }
    const span = !quoted && value.startsWith('during:') ? around(value.slice(7), now) : null
    if (span !== null) {
      Object.assign(out, span)
      continue
    }
    // Order matters: `from:@x` must be tried before `from:x`, which is why
    // PREFIXES is a list rather than a map.
    const hit = quoted ? undefined : PREFIXES.find(([p]) => value.startsWith(p))
    if (hit !== undefined) {
      const [prefix, key] = hit
      out[key] = value.slice(prefix.length)
      if (key === 'fromName') delete out.fromId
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

function dayStartEpoch(date: string): number {
  return Math.floor(Date.parse(`${date}T00:00:00Z`) / 1000)
}

export function withinDates(tsNum: number, parsed: ParsedQuery): boolean {
  if (parsed.after !== undefined && tsNum < dayStartEpoch(parsed.after) + 86400) return false
  if (parsed.before !== undefined && tsNum >= dayStartEpoch(parsed.before)) return false
  if (parsed.on !== undefined) {
    const start = dayStartEpoch(parsed.on)
    if (tsNum < start || tsNum >= start + 86400) return false
  }
  return true
}
