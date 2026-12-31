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
import type { fetchMessage } from '../../../../core/email/transport.ts'
import { envelopeDocuments, envelopesTable, type Envelope } from './envelopes.ts'

const ENVELOPE: Envelope = {
  id: '7',
  'message-id': null,
  'in-reply-to': [],
  flags: [
    { raw: '\\Answered', iana: 'answered' },
    { raw: '\\Flagged', iana: 'flagged' },
  ],
  'has-attachment': true,
  subject: 'Hi',
  from: [{ name: null, email: 'a@b.c' }],
  to: [{ name: 'Dee', email: 'd@e.f' }],
  date: '2026-01-05T09:30:00+01:00',
  size: 2048,
}

function rows(table: string): string[][] {
  return table
    .split('\n')
    .filter((line) => line.startsWith('│'))
    .map((line) =>
      line
        .slice(1, -1)
        .split('┆')
        .map((cell) => cell.trim()),
    )
}

it('shows senders by default', () => {
  const table = rows(envelopesTable([ENVELOPE], false, false, null))
  expect(table[0]).toEqual(['ID', 'FLAGS', 'SUBJECT', 'FROM', 'DATE', 'SIZE'])
  expect(table[1]?.[0]).toBe('7')
  expect(table[1]?.[3]).toBe('a@b.c')
  expect(table[1]?.[4]).toBe('2026-01-05 09:30+01:00')
  expect(table[1]?.[5]).toBe('2 KiB')
})

it('keeps each flag glyph in its column', () => {
  expect(envelopesTable([ENVELOPE], false, false, null)).toContain('*R!')
  const seen = { ...ENVELOPE, flags: [{ raw: '\\Seen', iana: 'seen' }] }
  expect(rows(envelopesTable([seen], false, false, null))[1]?.[1]).toBe('')
})

it('adds the recipient and attachment columns', () => {
  const table = rows(envelopesTable([ENVELOPE], true, true, null))
  expect(table[0]?.[2]).toBe('ATT')
  expect(table[1]?.[2]).toBe('@')
  expect(table[0]?.[4]).toBe('TO')
  expect(table[1]?.[4]).toBe('Dee')
})

it('marks an attachment it could not tell with a question mark', () => {
  const unsure = { ...ENVELOPE, 'has-attachment': null }
  const none = { ...ENVELOPE, 'has-attachment': false }
  expect(rows(envelopesTable([unsure], true, false, null))[1]?.[2]).toBe('?')
  expect(rows(envelopesTable([none], true, false, null))[1]?.[2]).toBe('')
})

it('leaves the date cell empty for a message without a date', () => {
  const undated = { ...ENVELOPE, date: null }
  expect(rows(envelopesTable([undated], false, false, null))[1]?.[4]).toBe('')
  const utc = { ...ENVELOPE, date: '2026-01-05T09:30:00Z' }
  expect(rows(envelopesTable([utc], false, false, null))[1]?.[4]).toBe('2026-01-05 09:30+00:00')
})

const MESSAGE: Awaited<ReturnType<typeof fetchMessage>> = {
  uid: '101',
  from: { name: 'Alice', email: 'alice@example.com' },
  reply_to: [],
  to: [],
  cc: [],
  subject: 'Hello',
  date: 'Tue, 06 Jan 2026 08:45:00 +0200',
  body_text: 'hi there',
  body_html: '<p>hi there</p>',
  snippet: 'hi there',
  message_id: '<a@b>',
  in_reply_to: '<x@y> <z@w>',
  references: [],
  has_attachments: true,
  attachments: [{ filename: 'a.txt', content_type: 'text/plain', size: 3 }],
  attached: true,
  flags: ['\\Flagged', '\\Recent', 'custom', '\\Seen'],
  internalDate: '',
  rawSize: 42,
}

describe('envelopeDocuments', () => {
  it('carries no body', () => {
    // Listing a mailbox fetches every full source, because attachment
    // metadata lives in the MIME structure, but the listing itself is the
    // envelope: 25 HTML bodies do not belong in it (#1067).
    const [row] = envelopeDocuments([{ ...MESSAGE, flags: [] }])
    expect(row).toBeDefined()
    expect('body_text' in (row ?? {})).toBe(false)
    expect('body_html' in (row ?? {})).toBe(false)
    expect('snippet' in (row ?? {})).toBe(false)
    expect('internalDate' in (row ?? {})).toBe(false)
  })

  it('keeps identifiers, headers, flags and attachment metadata', () => {
    const [row] = envelopeDocuments([{ ...MESSAGE, flags: [] }])
    expect(row?.id).toBe('101')
    expect(row?.subject).toBe('Hello')
    expect(row?.from).toEqual([{ name: 'Alice', email: 'alice@example.com' }])
    expect(row?.flags).toEqual([])
    expect(row?.['has-attachment']).toBeNull()
  })

  it("uses upstream's field forms", () => {
    const [row] = envelopeDocuments([MESSAGE])
    expect(row).toEqual({
      id: '101',
      'message-id': 'a@b',
      'in-reply-to': ['x@y', 'z@w'],
      flags: [
        { raw: '\\Seen', iana: 'seen' },
        { raw: '\\Flagged', iana: 'flagged' },
        { raw: 'custom', iana: null },
      ],
      subject: 'Hello',
      from: [{ name: 'Alice', email: 'alice@example.com' }],
      to: [],
      date: '2026-01-06T08:45:00+02:00',
      size: 42,
      'has-attachment': null,
    })
  })

  it('sorts keywords by code point', () => {
    const flags = ['b', 'éa', '_x', 'Z-1', 'zz', 'a']
    const [row] = envelopeDocuments([{ ...MESSAGE, flags }])
    expect(row?.flags.map((flag) => flag.raw)).toEqual(['_x', 'a', 'b', 'Z-1', 'zz', 'éa'])
  })

  it('reports attachments only when asked', () => {
    expect(envelopeDocuments([MESSAGE], true)[0]?.['has-attachment']).toBe(true)
  })

  it('renders a UTC date with Z and an unreadable one as null', () => {
    const utc = { ...MESSAGE, date: 'Tue, 06 Jan 2026 08:45:00 GMT' }
    expect(envelopeDocuments([utc])[0]?.date).toBe('2026-01-06T08:45:00Z')
    const named = { ...MESSAGE, date: 'Tue, 06 Jan 2026 08:45:00 -0330 (NST)' }
    expect(envelopeDocuments([named])[0]?.date).toBe('2026-01-06T08:45:00-03:30')
    expect(envelopeDocuments([{ ...MESSAGE, date: 'soon' }])[0]?.date).toBeNull()
  })
})
