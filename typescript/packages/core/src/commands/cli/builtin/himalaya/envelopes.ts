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

import type { fetchMessage } from '../../../../core/email/transport.ts'
import { cell, formatSize, renderTable, row, type Cell } from './table.ts'
import { parsedate } from '../../../../stdlib/email.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

const UNSEEN_CHAR = '*'
const REPLIED_CHAR = 'R'
const FLAGGED_CHAR = '!'
const ATTACHMENT_CHAR = '@'

const IANA_FLAGS = [
  'seen',
  'answered',
  'flagged',
  'draft',
  'deleted',
  'forwarded',
  'junk',
  'not-junk',
  'phishing',
  'important',
  'mdn-sent',
]
const IANA_BY_BARE_NAME = new Map(IANA_FLAGS.map((name) => [name.replace('-', ''), name]))

interface EnvelopeFlag {
  raw: string
  iana: string | null
}

interface EnvelopeAddress {
  name: string | null
  email: string
}

export interface Envelope {
  id: string
  'message-id': string | null
  'in-reply-to': string[]
  flags: EnvelopeFlag[]
  subject: string
  from: EnvelopeAddress[]
  to: EnvelopeAddress[]
  date: string | null
  size: number
  'has-attachment': boolean | null
}

function normalizedId(raw: string): string | null {
  let trimmed = raw.trim()
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) trimmed = trimmed.slice(1, -1).trim()
  return trimmed === '' ? null : trimmed
}

function messageIds(raw: string): string[] {
  const chunks = raw.includes('<')
    ? raw
        .split('<')
        .filter((chunk) => chunk.includes('>'))
        .map((chunk) => chunk.slice(0, chunk.indexOf('>')))
    : raw.split(/\s+/)
  return chunks.map(normalizedId).filter((id): id is string => id !== null)
}

function flagRank(flag: Envelope['flags'][number]): number {
  return flag.iana === null ? IANA_FLAGS.length : IANA_FLAGS.indexOf(flag.iana)
}

/**
 * A message's flags as upstream renders them: classified against the IANA
 * registry, one entry per flag, IANA flags first in the registry's order and
 * keywords after them by name. `\\Recent` is the server's own bookkeeping and is
 * left out.
 */
function flagDocuments(flags: readonly string[]): Envelope['flags'] {
  const found = new Map<string, Envelope['flags'][number]>()
  for (const raw of flags) {
    if (raw.toLowerCase() === '\\recent') continue
    const bare = raw.startsWith('\\') || raw.startsWith('$') ? raw.slice(1) : raw
    const iana = IANA_BY_BARE_NAME.get(bare.toLowerCase()) ?? null
    const key = iana ?? raw.toLowerCase()
    if (!found.has(key)) found.set(key, { raw, iana })
  }
  return [...found.values()].sort(
    (a, b) =>
      flagRank(a) - flagRank(b) || compareCodePoints(a.raw.toLowerCase(), b.raw.toLowerCase()),
  )
}

function addresses(entries: readonly { name: string; email: string }[]): Envelope['to'] {
  return entries
    .filter((entry) => entry.email !== '')
    .map((entry) => ({ name: entry.name === '' ? null : entry.name, email: entry.email }))
}

/** A `Date:` header as RFC 3339, null when it cannot be read. */
function rfc3339(value: string): string | null {
  const date = parsedate(value)
  if (date === null) return null
  const two = (field: number): string => String(field).padStart(2, '0')
  const day = [String(date.year).padStart(4, '0'), two(date.month), two(date.day)].join('-')
  const local = `${day}T${[date.hour, date.minute, date.second].map(two).join(':')}`
  const zone = date.offset ?? 0
  if (zone === 0) return `${local}Z`
  const span = Math.abs(zone)
  return `${local}${zone < 0 ? '-' : '+'}${two(Math.floor(span / 60))}:${two(span % 60)}`
}

/** Projects a fetched message onto upstream himalaya's envelope. */
function envelopeDocument(
  message: Awaited<ReturnType<typeof fetchMessage>>,
  withAttachment: boolean,
): Envelope {
  return {
    id: message.uid,
    'message-id': normalizedId(message.message_id),
    'in-reply-to': messageIds(message.in_reply_to ?? ''),
    flags: flagDocuments(message.flags),
    subject: message.subject,
    from: addresses([message.from]),
    to: addresses(message.to),
    date: rfc3339(message.date),
    size: message.rawSize,
    'has-attachment': withAttachment ? message.attached : null,
  }
}

/** Renders fetched messages as upstream himalaya's envelope listing. */
export function envelopeDocuments(
  messages: readonly Awaited<ReturnType<typeof fetchMessage>>[],
  withAttachment = false,
): Envelope[] {
  return messages.map((m) => envelopeDocument(m, withAttachment))
}

function flagsCell(flags: Envelope['flags']): string {
  const names = new Set(flags.map((flag) => flag.iana))
  return (
    (names.has('seen') ? ' ' : UNSEEN_CHAR) +
    (names.has('answered') ? REPLIED_CHAR : ' ') +
    (names.has('flagged') ? FLAGGED_CHAR : ' ')
  )
}

function dateCell(value: string | null): string {
  if (value === null || value === '') return ''
  const head = `${value.slice(0, 10)} ${value.slice(11, 16)}`
  const zone = value.endsWith('Z') ? '+00:00' : value.slice(19)
  return `${head}${zone}`
}

function addressCell(entries: readonly EnvelopeAddress[]): string {
  return entries
    .map((entry) => (entry.name !== null && entry.name !== '' ? entry.name : entry.email))
    .join(', ')
}

/** The listing a human reads. */
export function envelopesTable(
  documents: readonly Envelope[],
  withAttachment: boolean,
  recipient: boolean,
  maxWidth: number | null,
): string {
  const titles: Cell[] = [cell('ID'), cell('FLAGS')]
  if (withAttachment) titles.push(cell('ATT'))
  titles.push(cell('SUBJECT'), cell(recipient ? 'TO' : 'FROM'), cell('DATE'), cell('SIZE', true))
  const rows = documents.map((document) => {
    const cells: Cell[] = [cell(document.id), cell(flagsCell(document.flags))]
    if (withAttachment) {
      const attached = document['has-attachment']
      cells.push(cell(attached === true ? ATTACHMENT_CHAR : attached === false ? '' : '?'))
    }
    cells.push(
      cell(document.subject),
      cell(addressCell(recipient ? document.to : document.from)),
      cell(dateCell(document.date)),
      cell(formatSize(document.size), true),
    )
    return row(cells)
  })
  const table = renderTable(row(titles), rows, maxWidth, new Set([0]))
  return `\n${table}\n`
}
