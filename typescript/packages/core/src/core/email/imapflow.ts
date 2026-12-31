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

/**
 * imapflow's search object. AND is expressed by several keys on one
 * object; `or` and `not` nest further objects.
 */
export interface SearchQuery {
  keyword?: string
  all?: boolean
  seen?: boolean
  answered?: boolean
  flagged?: boolean
  draft?: boolean
  deleted?: boolean
  body?: string
  text?: string
  subject?: string
  from?: string
  to?: string
  on?: Date
  since?: Date
  before?: Date
  sentOn?: Date
  sentSince?: Date
  sentBefore?: Date
  not?: SearchQuery
  or?: SearchQuery[]
}

const FLAG_KEYS: Record<string, keyof SearchQuery> = {
  SEEN: 'seen',
  ANSWERED: 'answered',
  FLAGGED: 'flagged',
  DRAFT: 'draft',
  DELETED: 'deleted',
}

const TEXT_KEYS: Record<string, 'body' | 'text' | 'subject' | 'from' | 'to'> = {
  BODY: 'body',
  TEXT: 'text',
  SUBJECT: 'subject',
  FROM: 'from',
  TO: 'to',
}

// ON/SINCE/BEFORE match the mailbox's internal date, SENT* the `Date:`
// header. They are different searches, so both spellings map through.
const DATE_KEYS: Record<string, 'on' | 'since' | 'before' | 'sentOn' | 'sentSince' | 'sentBefore'> =
  {
    ON: 'on',
    SINCE: 'since',
    BEFORE: 'before',
    SENTON: 'sentOn',
    SENTSINCE: 'sentSince',
    SENTBEFORE: 'sentBefore',
  }

export function parseSearchCriteria(criteria: string): SearchQuery {
  if (criteria === 'ALL' || criteria === '') return { all: true }
  const tokens = tokenizeCriteria(criteria)
  let index = 0

  function take(): string {
    const token = tokens[index]
    if (token === undefined) throw new Error('email: truncated IMAP search criteria')
    index += 1
    return token
  }

  /**
   * One or more keys juxtaposed, which IMAP reads as AND.
   *
   * imapflow ANDs the keys of one object, so a plain merge works until the
   * same key appears twice (`SUBJECT a SUBJECT b`). De Morgan expresses
   * that case without dropping either half, which a merge would do
   * silently.
   */
  function parseSequence(stopAtParen: boolean): SearchQuery {
    let query: SearchQuery | null = null
    while (index < tokens.length) {
      if (stopAtParen && tokens[index] === ')') break
      const next = parseKey()
      if (query === null) {
        query = next
        continue
      }
      const left: SearchQuery = query
      query = Object.keys(next).some((key) => key in left)
        ? { not: { or: [{ not: left }, { not: next }] } }
        : { ...left, ...next }
    }
    return query ?? { all: true }
  }

  function parseKey(): SearchQuery {
    const token = take()
    if (token === '(') {
      const inner = parseSequence(true)
      if (tokens[index] !== ')') throw new Error('email: unbalanced IMAP search criteria')
      index += 1
      return inner
    }
    const word = token.toUpperCase()
    if (word === 'ALL') return { all: true }
    if (word === 'NOT') return { not: parseKey() }
    if (word === 'OR') return { or: [parseKey(), parseKey()] }
    if (word === 'UNSEEN') return { seen: false }
    if (word === 'KEYWORD') return { keyword: take() }
    const flag = FLAG_KEYS[word]
    if (flag !== undefined) return { [flag]: true }
    const textKey = TEXT_KEYS[word]
    if (textKey !== undefined) return { [textKey]: take() }
    const dateKey = DATE_KEYS[word]
    if (dateKey !== undefined) {
      const parsed = parseImapDate(take())
      if (parsed === null) throw new Error(`email: bad date in IMAP search criteria: ${token}`)
      return { [dateKey]: parsed }
    }
    // Never fall through silently: a dropped key would widen the search
    // and quietly return the wrong messages.
    throw new Error(`email: unsupported IMAP search key '${token}'`)
  }

  return parseSequence(false)
}

function tokenizeCriteria(criteria: string): string[] {
  const tokens: string[] = []
  let i = 0
  while (i < criteria.length) {
    const char = criteria.charAt(i)
    if (char === ' ') {
      i += 1
      continue
    }
    if (char === '(' || char === ')') {
      tokens.push(char)
      i += 1
      continue
    }
    if (char === '"') {
      let value = ''
      let j = i + 1
      while (j < criteria.length && criteria.charAt(j) !== '"') {
        if (criteria.charAt(j) === '\\' && j + 1 < criteria.length) j += 1
        value += criteria.charAt(j)
        j += 1
      }
      tokens.push(value)
      i = j + 1
      continue
    }
    let end = i
    while (end < criteria.length && !' ()'.includes(criteria.charAt(end))) end += 1
    tokens.push(criteria.slice(i, end))
    i = end
  }
  return tokens
}

function parseImapDate(s: string): Date | null {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s)
  if (m === null) return null
  const months: Record<string, number> = {
    Jan: 0,
    Feb: 1,
    Mar: 2,
    Apr: 3,
    May: 4,
    Jun: 5,
    Jul: 6,
    Aug: 7,
    Sep: 8,
    Oct: 9,
    Nov: 10,
    Dec: 11,
  }
  const day = Number.parseInt(m[1] ?? '0', 10)
  const monKey = (m[2] ?? '').slice(0, 1).toUpperCase() + (m[2] ?? '').slice(1).toLowerCase()
  const mon = months[monKey]
  const year = Number.parseInt(m[3] ?? '1970', 10)
  // An unknown month defaulting to January, or a day rolling over into
  // the next month, would hand the server a confidently wrong date.
  if (mon === undefined) return null
  const value = new Date(Date.UTC(year, mon, day))
  if (value.getUTCMonth() !== mon || value.getUTCDate() !== day) return null
  return value
}
