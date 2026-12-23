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

import { expect, it } from 'vitest'
import {
  pageSlice,
  pageWindow,
  parseQuery,
  QueryError,
  sortHeaders,
  uidBudget,
  type Sorter,
} from './query.ts'

type Headers = Parameters<typeof sortHeaders>[0]

function criteria(source: string): string {
  return parseQuery(source).criteria
}

function message(source: string): string {
  try {
    parseQuery(source)
  } catch (error) {
    expect(error).toBeInstanceOf(QueryError)
    return (error as Error).message
  }
  throw new Error(`${source} parsed`)
}

it('matches everything for an empty query', () => {
  expect(parseQuery('')).toEqual({ criteria: 'ALL', sorters: [] })
})

it('turns text conditions into quoted IMAP keys', () => {
  expect(criteria('from alice')).toBe('FROM "alice"')
  expect(criteria('to bob')).toBe('TO "bob"')
  expect(criteria('subject invoice')).toBe('SUBJECT "invoice"')
  expect(criteria('body refund')).toBe('BODY "refund"')
})

it('reads and as juxtaposition and or as a prefix', () => {
  expect(criteria('from alice and to bob')).toBe('(FROM "alice" TO "bob")')
  expect(criteria('from alice or to bob')).toBe('OR FROM "alice" TO "bob"')
})

it('binds and tighter than or', () => {
  expect(criteria('from a and to b or subject c')).toBe('OR (FROM "a" TO "b") SUBJECT "c"')
})

it('regroups with parentheses', () => {
  expect(criteria('from a and (to b or subject c)')).toBe('(FROM "a" OR TO "b" SUBJECT "c")')
})

it('negates the next condition with not', () => {
  expect(criteria('not flag seen')).toBe('NOT SEEN')
})

it('maps flags to IMAP keywords', () => {
  expect(criteria('flag answered')).toBe('ANSWERED')
  expect(criteria('flag DRAFT')).toBe('DRAFT')
})

it('searches an unknown flag as a keyword', () => {
  expect(criteria('flag nope')).toBe('KEYWORD nope')
})

it('reads a date condition as an exact day', () => {
  expect(criteria('date 2026-02-03')).toBe('SENTON 03-Feb-2026')
})

it('has no before condition, like upstream', () => {
  expect(() => parseQuery('before 2026-02-03')).toThrow("found 'e' expected `body`")
})

it('asks for the next day for after, which is strictly greater', () => {
  // IMAP SENTSINCE is inclusive; himalaya's `after` is not.
  expect(criteria('after 2026-01-01')).toBe('SENTSINCE 02-Jan-2026')
})

it('searches the date header, not the received-at timestamp', () => {
  // ON/BEFORE/SINCE would match the mailbox internal date, which is the
  // wrong day for imported or delayed mail.
  for (const source of ['date 2026-02-03', 'after 2026-02-03']) {
    expect(criteria(source).startsWith('SENT')).toBe(true)
  }
})

it('refuses a bad date', () => {
  expect(() => parseQuery('date 2026-13-40')).toThrow('date format after `date`')
})

it('keeps spaces in a quoted pattern and defuses keywords', () => {
  expect(criteria('subject "and or not"')).toBe('SUBJECT "and or not"')
})

it('escapes quotes inside a pattern for IMAP', () => {
  expect(criteria('subject "say \\"hi\\""')).toBe('SUBJECT "say \\"hi\\""')
})

it('reads an unterminated quote as an unquoted word', () => {
  expect(criteria('subject "open')).toBe('SUBJECT "\\"open"')
})

it('parses sorters, ascending by default', () => {
  const query = parseQuery('order by subject from desc')
  expect(query.criteria).toBe('ALL')
  expect(query.sorters).toEqual([
    { kind: 'subject', descending: false },
    { kind: 'from', descending: true },
  ])
})

it('combines a filter and a sort', () => {
  const query = parseQuery('from alice order by date desc')
  expect(query.criteria).toBe('FROM "alice"')
  expect(query.sorters).toEqual([{ kind: 'date', descending: true }])
})

it('keeps the default order for order by without a key', () => {
  expect(parseQuery('order by').sorters).toEqual([])
})

it('rejects trailing tokens', () => {
  expect(() => parseQuery('from alice bogus')).toThrow('expected')
})

it('refuses an unknown condition', () => {
  expect(() => parseQuery('sender alice')).toThrow("found 'e' expected `subject`")
})

const HEADERS = [
  { uid: '1', subject: 'b', date: 'Mon, 02 Feb 2026 10:00:00 +0000', from: { email: 'z@x' } },
  { uid: '2', subject: 'a', date: 'Tue, 03 Feb 2026 10:00:00 +0000', from: { email: 'a@x' } },
] as unknown as Headers

function uids(headers: Headers): string[] {
  return headers.map((header) => header.uid)
}

it('orders by date descending without sorters', () => {
  expect(uids(sortHeaders(HEADERS, []))).toEqual(['2', '1'])
})

it('makes the first sorter the primary key', () => {
  const subject: Sorter[] = [{ kind: 'subject', descending: false }]
  expect(uids(sortHeaders(HEADERS, subject))).toEqual(['2', '1'])
  const from: Sorter[] = [{ kind: 'from', descending: true }]
  expect(uids(sortHeaders(HEADERS, from))).toEqual(['1', '2'])
})

it('sorts undated headers last rather than raising', () => {
  const undated = { uid: '3', date: 'not a date' } as unknown as Headers[number]
  expect(sortHeaders([undated, ...HEADERS], []).at(-1)).toBe(undated)
})

it('sorts a date in an unknown zone as UTC', () => {
  const headers = [
    { uid: '1', date: 'Mon, 02 Feb 2026 10:00:00 -0000' },
    { uid: '2', date: 'Mon, 02 Feb 2026 12:00:00 +0000' },
  ] as unknown as Headers
  expect(uids(sortHeaders(headers, []))).toEqual(['2', '1'])
})

it('counts pages from one', () => {
  const items = [1, 2, 3, 4, 5]
  expect(pageSlice(items, 1, 2)).toEqual([1, 2])
  expect(pageSlice(items, 3, 2)).toEqual([5])
  expect(pageSlice(items, 9, 2)).toEqual([])
})

it('needs only the pages asked for in the default order', () => {
  expect(uidBudget(1, 25, [], 200)).toBe(25)
  expect(uidBudget(3, 25, [], 200)).toBe(75)
})

it('caps deep paging at the account window', () => {
  expect(uidBudget(40, 25, [], 200)).toBe(200)
})

it('considers the whole window for an explicit sort', () => {
  expect(uidBudget(1, 25, [{ kind: 'subject', descending: false }], 200)).toBe(200)
})

it('still costs page zero one page', () => {
  expect(uidBudget(0, 25, [], 200)).toBe(25)
})

it('takes the account window for a page size of zero', () => {
  expect(pageWindow(3, 0, 200)).toEqual([1, 200])
  expect(pageWindow(3, 10, 200)).toEqual([3, 10])
})

it('shows only the failing line in a report', () => {
  expect(message('subject a\nand\n  zzz qq')).toBe(
    'Error: cannot parse search emails query `subject a\nand\n  zzz qq`\n' +
      '   ╭─[ query:3:3 ]\n' +
      '   │\n' +
      ' 3 │   zzz qq\n' +
      '   │   ┬  \n' +
      "   │   ╰── found 'z' expected space between filters, `and`, `or`, or end of input\n" +
      '───╯\n',
  )
})

it('grows the gutter with the line number', () => {
  const report = message(`subject a${'\n'.repeat(10)}and zzz`)
  expect(report).toContain('    ╭─[ query:11:5 ]\n')
  expect(report).toContain(' 11 │ and zzz\n')
  expect(report.endsWith('\n────╯\n')).toBe(true)
})

it('counts bytes for a position', () => {
  expect(message('subject é zz')).toContain('query:1:12 ]')
  expect(message('subject é and')).toBe('Error: cannot parse search emails query `subject é and`\n')
})

it('underlines the bytes of a wide found character', () => {
  const report = message('not 日abc')
  expect(report).toContain('   │     ──┬─  \n')
  expect(report).toContain("   │       ╰─── found '日' expected")
})

it('draws no text for a label past its line', () => {
  expect(message('not é')).toBe(
    'Error: cannot parse search emails query `not é`\n' +
      '   ╭─[ query:1:5 ]\n' +
      '   │\n' +
      '   │ \n' +
      '───╯\n',
  )
})

it('requires a keyword to be an atom', () => {
  expect(message('flag a"b')).toBe('Invalid IMAP keyword `a"b`')
  expect(criteria('flag custom')).toBe('KEYWORD custom')
})

it('finds nothing for a pattern with a line break', () => {
  expect(criteria('subject a\nzzz')).toBe('NOT ALL')
})

it('draws nothing for a mark on a combining accent', () => {
  const report = message('subject é x́')
  expect(report).toContain('   │              \n')
  expect(report).toContain("   │            ── found 'x' expected")
})

it('counts a combining accent in the margin', () => {
  const report = message('not x́ y')
  expect(report).toContain('   │     ┬ \n')
  expect(report).toContain("   │     ╰─ found 'x' expected")
})

// What the real himalaya 2.2.1 printed for `envelope search QUERY`, less the
// second `Error: ` its CLI layer adds and the suggestions after the report:
// escapes, groups left open, a dangling `and`/`or`/`not`, sorters, and tabs,
// which take their width from the character's index in the line.
const REPORTS: [string, string][] = [
  [
    'subject a\\',
    'Error: cannot parse search emails query `subject a\\`\n' +
      '   ╭─[ query:1:11 ]\n' +
      '   │\n' +
      ' 1 │ subject a\\\n' +
      '   │           │ \n' +
      "   │           ╰─ found end of input expected '\\', ' ', '(', or ')'\n" +
      '───╯\n',
  ],
  [
    'subject a\\x',
    'Error: cannot parse search emails query `subject a\\x`\n' +
      '   ╭─[ query:1:11 ]\n' +
      '   │\n' +
      ' 1 │ subject a\\x\n' +
      '   │           ┬  \n' +
      "   │           ╰── found 'x' expected '\\', ' ', '(', or ')'\n" +
      '───╯\n',
  ],
  [
    'subject "a\\',
    'Error: cannot parse search emails query `subject "a\\`\n' +
      '   ╭─[ query:1:12 ]\n' +
      '   │\n' +
      ' 1 │ subject "a\\\n' +
      '   │            │ \n' +
      "   │            ╰─ found end of input expected '\\', '\"', ' ', '(', or ')'\n" +
      '───╯\n',
  ],
  [
    'subject "a\\x"',
    'Error: cannot parse search emails query `subject "a\\x"`\n' +
      '   ╭─[ query:1:12 ]\n' +
      '   │\n' +
      ' 1 │ subject "a\\x"\n' +
      '   │            ┬  \n' +
      "   │            ╰── found 'x' expected '\\', '\"', ' ', '(', or ')'\n" +
      '───╯\n',
  ],
  [
    'subject (',
    'Error: cannot parse search emails query `subject (`\n' +
      '   ╭─[ query:1:9 ]\n' +
      '   │\n' +
      ' 1 │ subject (\n' +
      '   │         ┬  \n' +
      "   │         ╰── found '(' expected space after `subject`, or pattern after `subject`\n" +
      '───╯\n',
  ],
  [
    '(from a',
    'Error: cannot parse search emails query `(from a`\n' +
      '   ╭─[ query:1:8 ]\n' +
      '   │\n' +
      ' 1 │ (from a\n' +
      '   │        │ \n' +
      "   │        ╰─ found end of input expected backslash, something else, space between filters, `and`, `or`, or nested filter closing ')'\n" +
      '───╯\n',
  ],
  [
    '(from a or',
    'Error: cannot parse search emails query `(from a or`\n' +
      '   ╭─[ query:1:11 ]\n' +
      '   │\n' +
      ' 1 │ (from a or\n' +
      '   │           │ \n' +
      '   │           ╰─ found end of input expected space after `or`\n' +
      '───╯\n',
  ],
  [
    '(from a or to b',
    'Error: cannot parse search emails query `(from a or to b`\n' +
      '   ╭─[ query:1:16 ]\n' +
      '   │\n' +
      ' 1 │ (from a or to b\n' +
      '   │                │ \n' +
      "   │                ╰─ found end of input expected backslash, something else, space between filters, `and`, `or`, or nested filter closing ')'\n" +
      '───╯\n',
  ],
  [
    'from a and',
    'Error: cannot parse search emails query `from a and`\n' +
      '   ╭─[ query:1:11 ]\n' +
      '   │\n' +
      ' 1 │ from a and\n' +
      '   │           │ \n' +
      '   │           ╰─ found end of input expected space after `and`\n' +
      '───╯\n',
  ],
  [
    'from a or',
    'Error: cannot parse search emails query `from a or`\n' +
      '   ╭─[ query:1:10 ]\n' +
      '   │\n' +
      ' 1 │ from a or\n' +
      '   │          │ \n' +
      '   │          ╰─ found end of input expected space after `or`\n' +
      '───╯\n',
  ],
  [
    'not',
    'Error: cannot parse search emails query `not`\n' +
      '   ╭─[ query:1:4 ]\n' +
      '   │\n' +
      ' 1 │ not\n' +
      '   │    │ \n' +
      '   │    ╰─ found end of input expected space after `not`\n' +
      '───╯\n',
  ],
  [
    'not ',
    'Error: cannot parse search emails query `not`\n' +
      '   ╭─[ query:1:4 ]\n' +
      '   │\n' +
      ' 1 │ not\n' +
      '   │    │ \n' +
      '   │    ╰─ found end of input expected space after `not`\n' +
      '───╯\n',
  ],
  [
    'order by subject asc x',
    'Error: cannot parse search emails query `subject asc x`\n' +
      '   ╭─[ query:1:13 ]\n' +
      '   │\n' +
      ' 1 │ subject asc x\n' +
      '   │             ┬  \n' +
      "   │             ╰── found 'x' expected space between sorters, `date`, `from`, `to`, or `subject`\n" +
      '───╯\n',
  ],
  [
    'order by subject desc x',
    'Error: cannot parse search emails query `subject desc x`\n' +
      '   ╭─[ query:1:14 ]\n' +
      '   │\n' +
      ' 1 │ subject desc x\n' +
      '   │              ┬  \n' +
      "   │              ╰── found 'x' expected space between sorters, `date`, `from`, `to`, or `subject`\n" +
      '───╯\n',
  ],
  [
    'order by x',
    'Error: cannot parse search emails query `x`\n' +
      '   ╭─[ query:1:1 ]\n' +
      '   │\n' +
      ' 1 │ x\n' +
      '   │ ┬  \n' +
      "   │ ╰── found 'x' expected `date`, `from`, `to`, `subject`, or end of input\n" +
      '───╯\n',
  ],
  [
    'order',
    'Error: cannot parse search emails query `order`\n' +
      '   ╭─[ query:1:1 ]\n' +
      '   │\n' +
      ' 1 │ order\n' +
      '   │ ┬  \n' +
      "   │ ╰── found 'o' expected `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n" +
      '───╯\n',
  ],
  [
    'from a and not',
    'Error: cannot parse search emails query `from a and not`\n' +
      '   ╭─[ query:1:15 ]\n' +
      '   │\n' +
      ' 1 │ from a and not\n' +
      '   │               │ \n' +
      '   │               ╰─ found end of input expected space after `not`\n' +
      '───╯\n',
  ],
  [
    'from a or (',
    'Error: cannot parse search emails query `from a or (`\n' +
      '   ╭─[ query:1:12 ]\n' +
      '   │\n' +
      ' 1 │ from a or (\n' +
      '   │            │ \n' +
      '   │            ╰─ found end of input expected `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n' +
      '───╯\n',
  ],
  [
    'flag',
    'Error: cannot parse search emails query `flag`\n' +
      '   ╭─[ query:1:5 ]\n' +
      '   │\n' +
      ' 1 │ flag\n' +
      '   │     │ \n' +
      '   │     ╰─ found end of input expected space after `flag`\n' +
      '───╯\n',
  ],
  [
    'subject\ta',
    'Error: cannot parse search emails query `subject\ta`\n' +
      '   ╭─[ query:1:8 ]\n' +
      '   │\n' +
      ' 1 │ subject a\n' +
      '   │        ┬  \n' +
      "   │        ╰── found '\t' expected space after `subject`\n" +
      '───╯\n',
  ],
  [
    'subject\t\ta and\tzz',
    'Error: cannot parse search emails query `subject\t\ta and\tzz`\n' +
      '   ╭─[ query:1:8 ]\n' +
      '   │\n' +
      ' 1 │ subject     a and  zz\n' +
      '   │        ┬     \n' +
      "   │        ╰───── found '\t' expected space after `subject`\n" +
      '───╯\n',
  ],
  [
    'date',
    'Error: cannot parse search emails query `date`\n' +
      '   ╭─[ query:1:5 ]\n' +
      '   │\n' +
      ' 1 │ date\n' +
      '   │     │ \n' +
      '   │     ╰─ found end of input expected space after `date`\n' +
      '───╯\n',
  ],
  [
    'after x',
    'Error: cannot parse search emails query `after x`\n' +
      '   ╭─[ query:1:7 ]\n' +
      '   │\n' +
      ' 1 │ after x\n' +
      '   │       ┬  \n' +
      "   │       ╰── found 'x' expected space after `after`, or pattern after `after`\n" +
      '───╯\n',
  ],
  [
    'from a and or',
    'Error: cannot parse search emails query `from a and or`\n' +
      '   ╭─[ query:1:12 ]\n' +
      '   │\n' +
      ' 1 │ from a and or\n' +
      '   │            ┬  \n' +
      "   │            ╰── found 'o' expected space after `and`, `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n" +
      '───╯\n',
  ],
  [
    'from a or or',
    'Error: cannot parse search emails query `from a or or`\n' +
      '   ╭─[ query:1:11 ]\n' +
      '   │\n' +
      ' 1 │ from a or or\n' +
      '   │           ┬  \n' +
      "   │           ╰── found 'o' expected space after `or`, `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n" +
      '───╯\n',
  ],
  [
    'not é\tx y',
    'Error: cannot parse search emails query `not é\tx y`\n' +
      '   ╭─[ query:1:5 ]\n' +
      '   │\n' +
      ' 1 │ not é   x y\n' +
      '   │     ─┬──  \n' +
      "   │      ╰──── found 'é' expected space after `not`, `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n" +
      '───╯\n',
  ],
  [
    'subject a\n\tb\tc zz',
    'Error: cannot parse search emails query `subject a\n' +
      '\tb\tc zz`\n' +
      '   ╭─[ query:2:6 ]\n' +
      '   │\n' +
      ' 2 │     b  c zz\n' +
      '   │          ┬  \n' +
      "   │          ╰── found 'z' expected space between filters, `and`, `or`, or end of input\n" +
      '───╯\n',
  ],
  [
    'subject "x\\\\" and "y\\"z" or zz',
    'Error: cannot parse search emails query `subject "x\\\\" and "y\\"z" or zz`\n' +
      '   ╭─[ query:1:19 ]\n' +
      '   │\n' +
      ' 1 │ subject "x\\\\" and "y\\"z" or zz\n' +
      '   │                   ┬  \n' +
      "   │                   ╰── found '\"' expected space after `and`, `not`, `date`, `after`, `from`, `to`, `subject`, `body`, `flag`, or (nested filter)\n" +
      '───╯\n',
  ],
]
const PARSES = [
  'subject ""',
  'order by subject asc',
  'order by subject from asc to',
  'from a order by',
  'not not flag seen',
  '((from a))',
  'subject a\t\tzz',
  'subject a\r\nzz',
  'order by date desc from',
  'subject 日\t\tzz',
]

it.each(REPORTS)('reports a failed query like himalaya: %j', (source, report) => {
  expect(message(source)).toBe(report)
})

// Queries the same binary accepted.
it.each(PARSES)('parses a query himalaya accepts: %j', (source) => {
  expect(() => parseQuery(source)).not.toThrow()
})
