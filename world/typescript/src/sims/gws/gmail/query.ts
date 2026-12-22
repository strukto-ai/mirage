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

import type { GwsState } from '../store/state.ts'
import type { GmailMessage } from '../store/types.ts'
import { holdsPhrase } from '../wire/words.ts'
import { gmailHeaders, labelByName } from './message.ts'

type Test = (msg: GmailMessage) => boolean

const DAY_MS = 86_400_000
// "All dates used in the search query are interpreted as midnight on that date
// in the PST timezone."
const PST_MS = 8 * 3_600_000
const SPAN_DAYS: Record<string, number> = { d: 1, m: 30, y: 365 }
const HEADERS: Record<string, string> = {
  from: 'From',
  to: 'To',
  cc: 'Cc',
  bcc: 'Bcc',
  subject: 'Subject',
}
const PLACES: Record<string, string> = { drafts: 'DRAFT', draft: 'DRAFT' }
const ELSEWHERE = ['INBOX', 'SENT', 'DRAFT', 'TRASH', 'SPAM']
const TOKEN_RE = /\s*(-?)(?:([a-z_\d]+):)?(?:([({])|"([^"]*)"?|([^\s(){}"]+)|([)}]))/giuy

export function gmailDateMs(text: string): number {
  if (/^\d+$/.test(text)) return parseInt(text, 10) * 1000
  const year = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/.exec(text)
  if (year !== null) return Date.UTC(+year[1]!, +year[2]! - 1, +year[3]!) + PST_MS
  const month = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text)
  return month === null ? NaN : Date.UTC(+month[3]!, +month[1]! - 1, +month[2]!) + PST_MS
}

function labelled(st: GwsState, name: string): Test {
  const id = PLACES[name] ?? labelByName(st, name)?.id
  return (msg) => id !== undefined && msg.labelIds.includes(id)
}

// Gmail reads `$1,250` as two words, so it finds no such amount, while `1,250` and
// `$1250` both do. Tried on real Gmail.
function holds(text: string, value: string): boolean {
  return holdsPhrase(
    text,
    value.replace(/\$\d{1,3}(?:,\d{3})+/g, (amount) => amount.replaceAll(',', ' ')),
  )
}

function anyText(value: string): Test {
  return (msg) =>
    [
      ...['From', 'To', 'Cc', 'Subject'].flatMap((name) => gmailHeaders(msg, name)),
      msg.bodyText,
    ].some((text) => holds(text, value))
}

function operator(st: GwsState, name: string, value: string): Test {
  const delivered = name === 'deliveredto' && st.viewer !== undefined ? 'Delivered-To' : undefined
  const header = Object.hasOwn(HEADERS, name) ? HEADERS[name] : delivered
  if (header !== undefined) {
    const asker = value.toLowerCase() === 'me' && !['subject', 'deliveredto'].includes(name)
    const wanted = asker ? st.account().emailAddress : value
    return (msg) => gmailHeaders(msg, header).some((text) => holds(text, wanted))
  }
  const lower = value.toLowerCase()
  const at = gmailDateMs(value)
  const span = /^(\d+)([dmy])$/.exec(lower)
  const since =
    span === null ? NaN : Date.parse(st.current()) - +span[1]! * SPAN_DAYS[span[2]!]! * DAY_MS
  switch (name) {
    case 'after':
    case 'newer':
      return (msg) => msg.internalDate >= at
    case 'before':
    case 'older':
      return (msg) => msg.internalDate < at
    case 'newer_than':
      return (msg) => msg.internalDate >= since
    case 'older_than':
      return (msg) => msg.internalDate < since
    case 'in':
      if (lower === 'anywhere') return () => true
      if (lower === 'archive') return (msg) => !ELSEWHERE.some((id) => msg.labelIds.includes(id))
      return labelled(st, lower)
    case 'is':
      if (lower === 'read') return (msg) => !msg.labelIds.includes('UNREAD')
      return labelled(st, lower)
    case 'label':
      return labelled(st, lower)
    case 'category':
      return labelled(st, `category_${lower === 'primary' ? 'personal' : lower}`)
    case 'has':
      return (msg) => lower === 'attachment' && msg.attachments.length > 0
    case 'filename':
      return (msg) =>
        msg.attachments.some((a) =>
          holds(a.filename.replaceAll('_', ' '), value.replaceAll('_', ' ')),
        )
    default:
      return anyText(`${name} ${value}`)
  }
}

// One group of a query up to its closing bracket: terms side by side must all
// match, `OR` joins the two beside it, and every term in braces is an
// alternative. A group an operator opens, `subject:(a b)`, reads its words
// with that operator.
function group(
  st: GwsState,
  tokens: Iterator<RegExpExecArray>,
  close: string,
  scope?: string,
): Test {
  const all: Test[][] = []
  let joined = false
  for (let next = tokens.next(); next.done !== true; next = tokens.next()) {
    const [, minus, named, open, phrase, word, end] = next.value
    if (end !== undefined) {
      if (end === close) break
      continue
    }
    if (named === undefined && minus === '' && (word === 'OR' || word === 'AND')) {
      joined = word === 'OR' && all.length > 0
      continue
    }
    const name = named?.toLowerCase() ?? scope
    const value = phrase ?? word ?? ''
    let test: Test
    if (open !== undefined) test = group(st, tokens, open === '(' ? ')' : '}', name)
    else if (name !== undefined) test = operator(st, name, value)
    else test = anyText(value)
    const held: Test = minus === '-' ? (msg) => !test(msg) : test
    if (joined || (close === '}' && all.length > 0)) all.at(-1)!.push(held)
    else all.push([held])
    joined = false
  }
  return (msg) => all.every((any) => any.some((test) => test(msg)))
}

export function gmailQuery(st: GwsState, q: string): Test {
  return group(st, q.matchAll(TOKEN_RE), '')
}

// Whether a query asks for trash and spam, which a search leaves out.
export function asksForTrash(q: string): boolean {
  return /(?<!-)\b(?:in|label):(?:"|[({][^)}]*)?\b(?:anywhere|trash|spam)\b/iu.test(q)
}
