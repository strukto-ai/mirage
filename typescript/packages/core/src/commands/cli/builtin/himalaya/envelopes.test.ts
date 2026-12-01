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
import { envelopesTable, type EnvelopeDocument } from './envelopes.ts'

const ENVELOPE: EnvelopeDocument = {
  id: '7',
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
