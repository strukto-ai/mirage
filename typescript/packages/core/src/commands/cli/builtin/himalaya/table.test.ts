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

import { describe, expect, it } from 'vitest'
import { envelopesTable, type Envelope } from './envelopes.ts'
import { cell, formatSize, renderTable, row, splitLine } from './table.ts'

function envelope(
  id: string,
  subject: string,
  sender: [string | null, string],
  date: string,
  size: number,
): Envelope {
  const [name, email] = sender
  return {
    id,
    'message-id': `m${id}@example.com`,
    'in-reply-to': [],
    flags: [],
    subject,
    from: [{ name, email }],
    to: [{ name: null, email: 'integ@example.com' }],
    date,
    size,
    'has-attachment': null,
  }
}

// What the real himalaya 2.2.1 printed for `envelope list --json` over four
// messages added to an empty mailbox: a plain sender, a bare address, a
// subject with no space to break at, and double-width CJK text.
const ENVELOPES = [
  envelope('4', 'hi', ['Dee', 'd@example.com'], '2026-02-05T23:59:00Z', 139),
  envelope(
    '3',
    '会議の議事録と次のステップ',
    ['山田太郎', 'yamada@example.jp'],
    '2026-02-04T09:15:00-05:00',
    228,
  ),
  envelope(
    '2',
    'https://example.com/a/very/long/path/that/never/breaks',
    [null, 'bob@example.com'],
    '2026-02-03T11:30:00+01:00',
    186,
  ),
  envelope(
    '1',
    'Quarterly numbers for the board meeting next week',
    ['Alice Liddell', 'alice@example.com'],
    '2026-02-02T10:00:00Z',
    202,
  ),
]

// `mailbox list --counts --json` from the same server, with one long name.
const MAILBOXES: [string, string | null, number, number][] = [
  ['Inbox', 'inbox', 3, 2],
  ['Sent', null, 0, 0],
  ['Trash', 'trash', 1, 1],
  ['Archive', null, 1, 0],
  ['Projects/Quarterly reports and other long names', null, 0, 0],
]

// The tables below are the real himalaya's stdout for `envelope list -w N`
// and `mailbox list [--counts] -w N` over that data, byte for byte.
const ENVELOPE_TABLES: [number | null, string[]][] = [
  [
    10,
    [
      '┌────┬───┬───┬───┬───┬───┐',
      '│ ID ┆ … ┆ … ┆ … ┆ … ┆ … │',
      '╞════╪═══╪═══╪═══╪═══╪═══╡',
      '│ 4  ┆ * ┆ … ┆ … ┆ … ┆ … │',
      '│ 3  ┆ * ┆ … ┆ … ┆ … ┆ … │',
      '│ 2  ┆ * ┆ … ┆ … ┆ … ┆ … │',
      '│ 1  ┆ * ┆ … ┆ … ┆ … ┆ … │',
      '└────┴───┴───┴───┴───┴───┘',
    ],
  ],
  [
    30,
    [
      '┌────┬────┬────┬────┬────┬───┐',
      '│ ID ┆ F… ┆ S… ┆ F… ┆ D… ┆ … │',
      '╞════╪════╪════╪════╪════╪═══╡',
      '│ 4  ┆ *  ┆ hi ┆ D… ┆ 2… ┆ … │',
      '│ 3  ┆ *  ┆ …  ┆ …  ┆ 2… ┆ … │',
      '│ 2  ┆ *  ┆ h… ┆ b… ┆ 2… ┆ … │',
      '│ 1  ┆ *  ┆ Q… ┆ A… ┆ 2… ┆ … │',
      '└────┴────┴────┴────┴────┴───┘',
    ],
  ],
  [
    40,
    [
      '┌────┬──────┬──────┬──────┬──────┬─────┐',
      '│ ID ┆ FLA… ┆ SUB… ┆ FROM ┆ DATE ┆ SI… │',
      '╞════╪══════╪══════╪══════╪══════╪═════╡',
      '│ 4  ┆ *    ┆ hi   ┆ Dee  ┆ 202… ┆ 13… │',
      '│ 3  ┆ *    ┆ 会…  ┆ 山…  ┆ 202… ┆ 22… │',
      '│ 2  ┆ *    ┆ htt… ┆ bob… ┆ 202… ┆ 18… │',
      '│ 1  ┆ *    ┆ Qua… ┆ Ali… ┆ 202… ┆ 20… │',
      '└────┴──────┴──────┴──────┴──────┴─────┘',
    ],
  ],
  [
    60,
    [
      '┌────┬───────┬────────────┬────────────┬───────────┬───────┐',
      '│ ID ┆ FLAGS ┆ SUBJECT    ┆ FROM       ┆ DATE      ┆  SIZE │',
      '╞════╪═══════╪════════════╪════════════╪═══════════╪═══════╡',
      '│ 4  ┆ *     ┆ hi         ┆ Dee        ┆ 2026-02-… ┆ 139 B │',
      '│ 3  ┆ *     ┆ 会議の議…  ┆ 山田太郎   ┆ 2026-02-… ┆ 228 B │',
      '│ 2  ┆ *     ┆ https://e… ┆ bob@examp… ┆ 2026-02-… ┆ 186 B │',
      '│ 1  ┆ *     ┆ Quarterly… ┆ Alice…     ┆ 2026-02-… ┆ 202 B │',
      '└────┴───────┴────────────┴────────────┴───────────┴───────┘',
    ],
  ],
  [
    80,
    [
      '┌────┬───────┬─────────────────────────┬─────────────────┬─────────────┬───────┐',
      '│ ID ┆ FLAGS ┆ SUBJECT                 ┆ FROM            ┆ DATE        ┆  SIZE │',
      '╞════╪═══════╪═════════════════════════╪═════════════════╪═════════════╪═══════╡',
      '│ 4  ┆ *     ┆ hi                      ┆ Dee             ┆ 2026-02-05… ┆ 139 B │',
      '│ 3  ┆ *     ┆ 会議の議事録と次のステ… ┆ 山田太郎        ┆ 2026-02-04… ┆ 228 B │',
      '│ 2  ┆ *     ┆ https://example.com/a/… ┆ bob@example.com ┆ 2026-02-03… ┆ 186 B │',
      '│ 1  ┆ *     ┆ Quarterly numbers for…  ┆ Alice Liddell   ┆ 2026-02-02… ┆ 202 B │',
      '└────┴───────┴─────────────────────────┴─────────────────┴─────────────┴───────┘',
    ],
  ],
  [
    130,
    [
      '┌────┬───────┬────────────────────────────────────────────────────────┬─────────────────┬────────────────────────┬───────┐',
      '│ ID ┆ FLAGS ┆ SUBJECT                                                ┆ FROM            ┆ DATE                   ┆  SIZE │',
      '╞════╪═══════╪════════════════════════════════════════════════════════╪═════════════════╪════════════════════════╪═══════╡',
      '│ 4  ┆ *     ┆ hi                                                     ┆ Dee             ┆ 2026-02-05 23:59+00:00 ┆ 139 B │',
      '│ 3  ┆ *     ┆ 会議の議事録と次のステップ                             ┆ 山田太郎        ┆ 2026-02-04 09:15-05:00 ┆ 228 B │',
      '│ 2  ┆ *     ┆ https://example.com/a/very/long/path/that/never/breaks ┆ bob@example.com ┆ 2026-02-03 11:30+01:00 ┆ 186 B │',
      '│ 1  ┆ *     ┆ Quarterly numbers for the board meeting next week      ┆ Alice Liddell   ┆ 2026-02-02 10:00+00:00 ┆ 202 B │',
      '└────┴───────┴────────────────────────────────────────────────────────┴─────────────────┴────────────────────────┴───────┘',
    ],
  ],
  [
    null,
    [
      '┌────┬───────┬────────────────────────────────────────────────────────┬─────────────────┬────────────────────────┬───────┐',
      '│ ID ┆ FLAGS ┆ SUBJECT                                                ┆ FROM            ┆ DATE                   ┆  SIZE │',
      '╞════╪═══════╪════════════════════════════════════════════════════════╪═════════════════╪════════════════════════╪═══════╡',
      '│ 4  ┆ *     ┆ hi                                                     ┆ Dee             ┆ 2026-02-05 23:59+00:00 ┆ 139 B │',
      '│ 3  ┆ *     ┆ 会議の議事録と次のステップ                             ┆ 山田太郎        ┆ 2026-02-04 09:15-05:00 ┆ 228 B │',
      '│ 2  ┆ *     ┆ https://example.com/a/very/long/path/that/never/breaks ┆ bob@example.com ┆ 2026-02-03 11:30+01:00 ┆ 186 B │',
      '│ 1  ┆ *     ┆ Quarterly numbers for the board meeting next week      ┆ Alice Liddell   ┆ 2026-02-02 10:00+00:00 ┆ 202 B │',
      '└────┴───────┴────────────────────────────────────────────────────────┴─────────────────┴────────────────────────┴───────┘',
    ],
  ],
]

const MAILBOX_TABLES: [boolean, number, string[]][] = [
  [
    false,
    20,
    [
      '┌──────┬─────┬─────┐',
      '│ ID   ┆ NAM ┆ ROL │',
      '│      ┆ E   ┆ E   │',
      '╞══════╪═════╪═════╡',
      '│ Inb… ┆ In… ┆ in… │',
      '│ Sent ┆ Se… ┆     │',
      '│ Tra… ┆ Tr… ┆ tr… │',
      '│ Arc… ┆ Ar… ┆     │',
      '│ Pro… ┆ Pr… ┆     │',
      '└──────┴─────┴─────┘',
    ],
  ],
  [
    true,
    16,
    [
      '┌───┬───┬───┬───┬───┐',
      '│ I ┆ N ┆ R ┆ T ┆ U │',
      '│ D ┆ A ┆ O ┆ O ┆ N │',
      '│   ┆ M ┆ L ┆ T ┆ R │',
      '│   ┆ E ┆ E ┆ A ┆ E │',
      '│   ┆   ┆   ┆ L ┆ A │',
      '│   ┆   ┆   ┆   ┆ D │',
      '╞═══╪═══╪═══╪═══╪═══╡',
      '│ … ┆ … ┆ … ┆ 3 ┆ 2 │',
      '│ … ┆ … ┆   ┆ 0 ┆ 0 │',
      '│ … ┆ … ┆ … ┆ 1 ┆ 1 │',
      '│ … ┆ … ┆   ┆ 1 ┆ 0 │',
      '│ … ┆ … ┆   ┆ 0 ┆ 0 │',
      '└───┴───┴───┴───┴───┘',
    ],
  ],
  [
    true,
    40,
    [
      '┌───────┬───────┬───────┬───────┬──────┐',
      '│ ID    ┆ NAME  ┆ ROLE  ┆ TOTAL ┆ UNRE │',
      '│       ┆       ┆       ┆       ┆ AD   │',
      '╞═══════╪═══════╪═══════╪═══════╪══════╡',
      '│ Inbox ┆ Inbox ┆ inbox ┆ 3     ┆ 2    │',
      '│ Sent  ┆ Sent  ┆       ┆ 0     ┆ 0    │',
      '│ Trash ┆ Trash ┆ trash ┆ 1     ┆ 1    │',
      '│ Arch… ┆ Arch… ┆       ┆ 1     ┆ 0    │',
      '│ Proj… ┆ Proj… ┆       ┆ 0     ┆ 0    │',
      '└───────┴───────┴───────┴───────┴──────┘',
    ],
  ],
  [
    false,
    50,
    [
      '┌────────────────────┬───────────────────┬───────┐',
      '│ ID                 ┆ NAME              ┆ ROLE  │',
      '╞════════════════════╪═══════════════════╪═══════╡',
      '│ Inbox              ┆ Inbox             ┆ inbox │',
      '│ Sent               ┆ Sent              ┆       │',
      '│ Trash              ┆ Trash             ┆ trash │',
      '│ Archive            ┆ Archive           ┆       │',
      '│ Projects/Quarterl… ┆ Projects/Quarter… ┆       │',
      '└────────────────────┴───────────────────┴───────┘',
    ],
  ],
]

describe('the envelope listing', () => {
  // 10 leaves no average room past the fitted ID column, 30 and 40 cut every
  // column, 60 and 80 settle some columns at their natural width and split
  // the rest, 130 has room for every column, and null never measures the
  // terminal at all.
  it.each(ENVELOPE_TABLES)('squeezes into %s columns like himalaya', (width, lines) => {
    expect(envelopesTable(ENVELOPES, false, false, width)).toBe(`\n${lines.join('\n')}\n`)
  })
})

describe('the mailbox listing', () => {
  // The header row has no height limit, so a title wider than its column
  // breaks over several lines while the body rows cut to one.
  it.each(MAILBOX_TABLES)('wraps its header (counts %s, %s columns)', (counts, width, lines) => {
    const titles = ['ID', 'NAME', 'ROLE', ...(counts ? ['TOTAL', 'UNREAD'] : [])]
    const rows = MAILBOXES.map(([name, role, total, unread]) =>
      row([
        cell(name),
        cell(name),
        cell(role ?? ''),
        ...(counts ? [cell(String(total)), cell(String(unread))] : []),
      ]),
    )
    const header = row(
      titles.map((title) => cell(title)),
      null,
    )
    expect(renderTable(header, rows, width)).toBe(lines.join('\n'))
  })
})

it('breaks a line between words and inside the long ones', () => {
  expect(splitLine('Quarterly numbers for the board', 10)).toEqual([
    'Quarterly',
    'numbers',
    'for the',
    'board',
  ])
  expect(splitLine('see https://example.com/long', 12)).toEqual([
    'see https://',
    'example.com/',
    'long',
  ])
  expect(splitLine('x'.repeat(7), 3)).toEqual(['xxx', 'xxx', 'x'])
  // A double-width character never straddles the cut.
  expect(splitLine('会議の議事録', 5)).toEqual(['会議', 'の議', '事録'])
})

it('keeps every wrapped line of a row with no height limit', () => {
  const header = row([cell('NOTE')], null)
  const body = [row([cell('one two three four')], null)]
  expect(renderTable(header, body, 12)).toBe(
    [
      '┌──────────┐',
      '│ NOTE     │',
      '╞══════════╡',
      '│ one two  │',
      '│ three    │',
      '│ four     │',
      '└──────────┘',
    ].join('\n'),
  )
})

it('marks where a row was cut to its height', () => {
  const header = row([cell('NOTE')], null)
  const body = [row([cell('line one\nline two that is long')], 2)]
  expect(renderTable(header, body, 14)).toBe(
    [
      '┌────────────┐',
      '│ NOTE       │',
      '╞════════════╡',
      '│ line one   │',
      '│ line two…  │',
      '└────────────┘',
    ].join('\n'),
  )
})

it('counts sizes in binary units', () => {
  expect(formatSize(0)).toBe('0 B')
  expect(formatSize(1023)).toBe('1023 B')
  expect(formatSize(1024)).toBe('1 KiB')
  expect(formatSize(1536)).toBe('1.50 KiB')
  expect(formatSize(5 * 1024 * 1024)).toBe('5 MiB')
})
