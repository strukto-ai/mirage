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

import { docPlainText } from '../docs/body.ts'
import type { GwsState } from '../store/state.ts'
import type { DriveItem } from '../store/types.ts'
import { holdsPhrase, termsOf } from '../wire/words.ts'
import { storedParent } from './parents.ts'
import { pdfText } from './pdf.ts'
import { colleague } from './resource.ts'

export interface QueryClause {
  field: string
  op: string
  value: string
}

export function unescapeQ(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    if (value[i] === '\\' && i + 1 < value.length) {
      i += 1
      out += value[i]
      continue
    }
    out += value[i]
  }
  return out
}

export type QueryExpression =
  | { kind: 'clause'; clause: QueryClause }
  | { kind: 'and' | 'or'; left: QueryExpression; right: QueryExpression }
  | { kind: 'not'; operand: QueryExpression }

const QUERY_TOKEN = /\s*(?:'((?:[^'\\]|\\.)*)'|([()]|!=|>=|<=|=|>|<)|([A-Za-z][A-Za-z0-9_]*))/y
const QUERY_OPERATORS: Record<string, readonly string[]> = {
  parents: ['in'],
  name: ['=', '!=', 'contains'],
  mimeType: ['=', '!=', 'contains'],
  fullText: ['contains'],
  trashed: ['=', '!='],
  starred: ['=', '!='],
  sharedWithMe: ['=', '!='],
  owners: ['in'],
  writers: ['in'],
  readers: ['in'],
  createdTime: ['=', '!=', '>', '>=', '<', '<='],
  modifiedTime: ['=', '!=', '>', '>=', '<', '<='],
}
const FLAGS = ['trashed', 'starred', 'sharedWithMe']

interface QueryToken {
  value: string
  quoted: boolean
}

class QueryReader {
  private position = 0
  constructor(private readonly tokens: QueryToken[]) {}

  private take(value: string): boolean {
    const token = this.tokens[this.position]
    if (token === undefined || token.quoted || token.value !== value) return false
    this.position += 1
    return true
  }

  private next(): QueryToken {
    const token = this.tokens[this.position++]
    if (token === undefined) throw new Error('incomplete query')
    return token
  }

  parse(): QueryExpression {
    const result = this.expression(0)
    if (this.position !== this.tokens.length) throw new Error('unexpected query token')
    return result
  }

  private expression(depth: number): QueryExpression {
    let left = this.conjunction(depth)
    while (this.take('or')) left = { kind: 'or', left, right: this.conjunction(depth) }
    return left
  }

  private conjunction(depth: number): QueryExpression {
    let left = this.atom(depth)
    while (this.take('and')) left = { kind: 'and', left, right: this.atom(depth) }
    return left
  }

  private atom(depth: number): QueryExpression {
    if (depth > 128) throw new Error('query nesting too deep')
    if (this.take('not')) return { kind: 'not', operand: this.atom(depth + 1) }
    if (this.take('(')) {
      const inner = this.expression(depth + 1)
      if (!this.take(')')) throw new Error('unclosed query group')
      return inner
    }
    const first = this.next()
    // `sharedWithMe` also stands alone, as Drive's own example writes it.
    const after = this.tokens[this.position]
    const compared = after !== undefined && !after.quoted && ['=', '!='].includes(after.value)
    if (!first.quoted && first.value === 'sharedWithMe' && !compared) {
      return { kind: 'clause', clause: { field: 'sharedWithMe', op: '=', value: 'true' } }
    }
    const operator = this.next()
    const last = this.next()
    const field = first.quoted ? last.value : first.value
    const value = first.quoted ? first : last
    const op = operator.value
    if (!Object.hasOwn(QUERY_OPERATORS, field)) throw new Error(`unsupported query field: ${field}`)
    if (
      operator.quoted ||
      (op === 'in' && !first.quoted) ||
      (first.quoted && (last.quoted || op !== 'in')) ||
      !QUERY_OPERATORS[field]?.includes(op)
    ) {
      throw new Error(`unsupported query clause: ${field} ${op}`)
    }
    if (
      FLAGS.includes(field)
        ? value.quoted || !['true', 'false'].includes(value.value)
        : !value.quoted
    ) {
      throw new Error(`invalid query value for ${field}`)
    }
    return { kind: 'clause', clause: { field, op, value: value.value } }
  }
}

export function parseDriveQuery(q: string): QueryExpression {
  const tokens: QueryToken[] = []
  let position = 0
  const end = q.trimEnd().length
  while (position < end) {
    QUERY_TOKEN.lastIndex = position
    const match = QUERY_TOKEN.exec(q)
    if (match === null) throw new Error(`invalid query at ${String(position)}`)
    tokens.push({
      value: match[1] === undefined ? (match[2] ?? match[3] ?? '') : unescapeQ(match[1]),
      quoted: match[1] !== undefined,
    })
    position = QUERY_TOKEN.lastIndex
  }
  return new QueryReader(tokens).parse()
}

/** The parent buckets that together cover every match, or none for an unbounded query. */
export function candidateParentIds(query: QueryExpression): string[] {
  const parents: string[] = []
  collectParents(query, parents)
  return parents
}

function collectParents(query: QueryExpression, parents: string[]): boolean {
  switch (query.kind) {
    case 'clause':
      if (query.clause.field !== 'parents') return false
      parents.push(storedParent(query.clause.value))
      return true
    case 'and':
      return collectParents(query.left, parents) || collectParents(query.right, parents)
    case 'or': {
      const before = parents.length
      if (collectParents(query.left, parents) && collectParents(query.right, parents)) return true
      parents.length = before
      return false
    }
    case 'not':
      return false
  }
}

export function matchQuery(st: GwsState, item: DriveItem, query: QueryExpression): boolean {
  switch (query.kind) {
    case 'clause':
      return matchClause(st, item, query.clause)
    case 'not':
      return !matchQuery(st, item, query.operand)
    case 'and':
      return matchQuery(st, item, query.left) && matchQuery(st, item, query.right)
    case 'or':
      return matchQuery(st, item, query.left) || matchQuery(st, item, query.right)
  }
}

// Everything the live index searches for `fullText`: the name and description, a
// Doc's text across every tab, a Sheet's cell values, a deck's slide text, and
// an uploaded file's bytes.
// Case-insensitive, the way the real search index answers.
export function fullTextOf(st: GwsState, item: DriveItem): string {
  const parts: string[] = [item.name, item.description]
  const doc = st.docs.get(item.id)
  if (doc !== undefined) parts.push(docPlainText(doc))
  const sheet = st.sheets.get(item.id)
  if (sheet !== undefined) {
    for (const tab of sheet.tabs) parts.push([...tab.cells.values()].join(' '))
  }
  const deck = st.presentations.get(item.id)
  if (deck !== undefined) {
    for (const slide of deck.slides) parts.push([...slide.texts.values()].join(' '))
  }
  if (item.mimeType === 'application/pdf') parts.push(pdfText(item.content))
  else if (item.content.length > 0) parts.push(item.content.toString('utf8'))
  return parts.join('\n')
}

// `name contains` finds each word, in any order and case, whole where punctuation
// or a capital parts it from the one before, and by its start after a space. Tried
// on real Drive.
function nameHolds(name: string, query: string): boolean {
  const words = (value: string): string[] => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
  const whole = words(`${name} ${name.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')}`)
  const starts = name
    .toLowerCase()
    .split(/\s+/)
    .map((part) => part.replace(/^[^\p{L}\p{N}]+/u, ''))
  return words(query).every(
    (word) => whole.includes(word) || starts.some((part) => part.startsWith(word)),
  )
}

function plural(held: string, asked: string): boolean {
  const [one, many] = held.length < asked.length ? [held, asked] : [asked, held]
  if (many === one || many === `${one}s`) return true
  if (one.endsWith('y')) return many === `${one.slice(0, -1)}ies`
  return /(?:[sxzo]|[cs]h)$/.test(one) && many === `${one}es`
}

// `fullText contains` finds whole words, singular or plural, and a hyphenated one
// written as one; a phrase the value quotes only as it is written. Tried on real
// Drive, which also finds about half the other forms of a word (`sign` by
// `signed`), by no rule seen.
function holdsText(text: string, query: string): boolean {
  const apart = (value: string): string => value.replaceAll('_', ' ')
  const joined = text.match(/\p{L}+(?:-\p{L}+)+|\d{3}-\d{3}-\d{4}/gu) ?? []
  const loose = apart(`${text} ${joined.join(' ').replaceAll('-', '')}`)
  return termsOf(query).every((term) =>
    term.startsWith('"')
      ? holdsPhrase(apart(text), apart(term))
      : holdsPhrase(loose, apart(term), plural),
  )
}

// The addresses a file is shared with in one of these roles or above. A shared
// drive's file belongs to the drive, so no one owns it.
function people(st: GwsState, item: DriveItem, field: string): string[] {
  const owned = field !== 'owners' || item.driveId === undefined
  const own = colleague(st, item) === undefined && owned ? [st.account().emailAddress] : []
  const granted = item.permissions.filter(
    (p) =>
      field === 'readers' || p.role === 'owner' || (field === 'writers' && p.role === 'writer'),
  )
  return [...own, ...granted.flatMap((p) => p.emailAddress ?? [])]
}

function compareTimes(op: string, a: string, b: string): boolean {
  const gap = Date.parse(a) - Date.parse(b)
  if (op === '=') return gap === 0
  if (op === '!=') return gap !== 0
  if (op.startsWith('>')) return gap > 0 || (op === '>=' && gap === 0)
  return gap < 0 || (op === '<=' && gap === 0)
}

function matchClause(st: GwsState, item: DriveItem, clause: QueryClause): boolean {
  switch (clause.field) {
    case 'parents':
      return item.parents.includes(storedParent(clause.value))
    case 'name':
      if (clause.op === 'contains') return nameHolds(item.name, clause.value)
      if (clause.op === '!=') return item.name !== clause.value
      return item.name === clause.value
    case 'mimeType':
      if (clause.op === 'contains') return item.mimeType.includes(clause.value)
      if (clause.op === '!=') return item.mimeType !== clause.value
      return item.mimeType === clause.value
    case 'fullText':
      // The live API defines only `contains` for fullText; any other
      // operator is an invalid query, reported as the 400 the caller
      // catches below.
      if (clause.op !== 'contains') {
        throw new Error(`unsupported operator for fullText: ${clause.op}`)
      }
      return holdsText(fullTextOf(st, item), clause.value)
    case 'owners':
    case 'writers':
    case 'readers': {
      const who = clause.value === 'me' ? st.account().emailAddress : clause.value
      return people(st, item, clause.field).includes(who)
    }
    case 'trashed':
    case 'starred':
    case 'sharedWithMe': {
      const holds =
        clause.field === 'sharedWithMe' ? colleague(st, item) !== undefined : item[clause.field]
      return (clause.op === '=') === (holds === (clause.value === 'true'))
    }
    case 'createdTime':
    case 'modifiedTime':
      return compareTimes(clause.op, item[clause.field], clause.value)
    default:
      throw new Error(`unsupported query field: ${clause.field}`)
  }
}
