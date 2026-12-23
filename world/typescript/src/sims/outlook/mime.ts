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

import { simpleParser, type AddressObject } from 'mailparser'
import type { Json } from '../graph.ts'
import type { AttachmentRow, MessageRow } from './store.ts'

// A Graph message as IMAP serves it, and a message IMAP or SMTP received as
// Graph stores it: the two directions Exchange converts between, so one
// mailbox answers both protocols.

const BOUNDARY = 'outlook-fake-boundary'

// What a received message becomes: the Graph fields of its payload and its
// attachments.
export interface Received {
  payload: Json
  attachments: { name: string; contentType: string; isInline: boolean; content: Buffer }[]
}

function isAscii(text: string): boolean {
  return /^[\x20-\x7e]*$/.test(text)
}

// An RFC 2047 encoded word for a header value that is not plain ASCII.
function word(text: string): string {
  return isAscii(text) ? text : `=?utf-8?B?${Buffer.from(text, 'utf8').toString('base64')}?=`
}

// A display name as RFC 5322's phrase: an encoded word when not ASCII, a
// quoted string when it holds a character a bare phrase may not, a comma
// above all, which would split the address list.
function phrase(name: string): string {
  if (!isAscii(name)) return word(name)
  return /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~ -]*$/.test(name)
    ? name
    : `"${name.replace(/(["\\])/g, '\\$1')}"`
}

function address(value: Json | undefined): string | null {
  const email = (value?.emailAddress ?? null) as Json | null
  const at = typeof email?.address === 'string' ? email.address : ''
  if (at === '') return null
  const name = typeof email?.name === 'string' ? email.name : ''
  return name === '' ? `<${at}>` : `${phrase(name)} <${at}>`
}

// The threading headers a received message carried, which Graph keeps among
// its internetMessageHeaders.
const THREADING = ['In-Reply-To', 'References'] as const

function headerOf(payload: Json, name: string): string | null {
  const headers = payload.internetMessageHeaders
  if (!Array.isArray(headers)) return null
  const wanted = name.toLowerCase()
  const found = headers.find((one) => {
    const held = typeof one === 'object' && one !== null ? (one as Json).name : undefined
    return typeof held === 'string' && held.toLowerCase() === wanted
  }) as Json | undefined
  return typeof found?.value === 'string' ? found.value : null
}

function addresses(value: Json | undefined): string[] {
  return Array.isArray(value)
    ? value.map((one) => address(one as Json)).filter((one) => one !== null)
    : []
}

function wrapped(data: Buffer): string {
  return (data.toString('base64').match(/.{1,76}/g) ?? []).join('\r\n')
}

// RFC 5322's date, in UTC, for the Date header.
function rfc5322(iso: string): string {
  return new Date(iso).toUTCString().replace('GMT', '+0000')
}

// A parameter value as RFC 2045's quoted-string, its backslashes and quotes
// escaped; a value that is not ASCII as an encoded word inside the quotes.
function quoted(value: string): string {
  return isAscii(value) ? `"${value.replace(/(["\\])/g, '\\$1')}"` : `"${word(value)}"`
}

// A filename parameter: quoted when ASCII, else RFC 2231's.
function filename(name: string): string {
  return isAscii(name) ? `filename=${quoted(name)}` : `filename*=utf-8''${encodeURIComponent(name)}`
}

/**
 * The RFC 5322 message IMAP serves for a Graph message: its addresses,
 * subject and dates as headers, its text body, and each attachment as a base64
 * part. The same message renders the same bytes every time, so a size a client
 * fetched first matches the body it fetches next.
 */
export function renderRfc822(row: MessageRow, attachments: AttachmentRow[]): Buffer {
  const seeded = JSON.parse(row.payload) as Json
  const body = (seeded.body ?? {}) as Json
  const text = typeof body.content === 'string' ? body.content : ''
  const head: string[] = []
  const from = address(seeded.from as Json | undefined)
  if (from !== null) head.push(`From: ${from}`)
  for (const [name, key] of [
    ['To', 'toRecipients'],
    ['Cc', 'ccRecipients'],
    ['Bcc', 'bccRecipients'],
    ['Reply-To', 'replyTo'],
  ] as const) {
    const listed = addresses(seeded[key] as Json | undefined)
    if (listed.length > 0) head.push(`${name}: ${listed.join(', ')}`)
  }
  head.push(`Subject: ${word(typeof seeded.subject === 'string' ? seeded.subject : '')}`)
  const sent = typeof seeded.sentDateTime === 'string' ? seeded.sentDateTime : row.receivedDateTime
  head.push(`Date: ${rfc5322(sent)}`)
  const messageId =
    typeof seeded.internetMessageId === 'string'
      ? seeded.internetMessageId
      : `<${row.id}@outlook.fake>`
  head.push(`Message-ID: ${messageId}`)
  for (const name of THREADING) {
    const value = headerOf(seeded, name)
    if (value !== null) head.push(`${name}: ${value}`)
  }
  head.push('MIME-Version: 1.0')
  const textPart = [
    'Content-Type: text/plain; charset="utf-8"',
    'Content-Transfer-Encoding: base64',
    '',
    wrapped(Buffer.from(text, 'utf8')),
  ].join('\r\n')
  if (attachments.length === 0) return Buffer.from(`${head.join('\r\n')}\r\n${textPart}\r\n`)
  const parts = attachments.map((one) => {
    const inline = one.isInline === true || one.isInline === 1
    return [
      `Content-Type: ${one.contentType}; name=${quoted(one.name)}`,
      `Content-Disposition: ${inline ? 'inline' : 'attachment'}; ${filename(one.name)}`,
      'Content-Transfer-Encoding: base64',
      '',
      wrapped(Buffer.from(one.contentBytes, 'base64')),
    ].join('\r\n')
  })
  return Buffer.from(
    [
      ...head,
      `Content-Type: multipart/mixed; boundary="${BOUNDARY}"`,
      '',
      ...[textPart, ...parts].map((part) => `--${BOUNDARY}\r\n${part}`),
      `--${BOUNDARY}--`,
      '',
    ].join('\r\n'),
  )
}

function recipients(list: AddressObject | AddressObject[] | undefined): Json[] {
  if (list === undefined) return []
  return (Array.isArray(list) ? list : [list]).flatMap((group) =>
    group.value
      .filter((one) => (one.address ?? '') !== '')
      .map((one) => ({ emailAddress: { name: one.name, address: one.address ?? '' } })),
  )
}

/**
 * The Graph fields a received RFC 5322 message stores: its addresses, subject,
 * sent date, Message-ID and text body (derived from its HTML when it has no
 * text part), and its attachments with their bytes.
 */
export async function receive(raw: Buffer): Promise<Received> {
  const parsed = await simpleParser(raw)
  const from = recipients(parsed.from)
  const payload: Json = {
    subject: parsed.subject ?? '',
    toRecipients: recipients(parsed.to),
    ccRecipients: recipients(parsed.cc),
    bccRecipients: recipients(parsed.bcc),
    replyTo: recipients(parsed.replyTo),
    body: { contentType: 'text', content: parsed.text ?? '' },
  }
  if (from.length > 0) payload.from = from[0] as Json
  if (parsed.date !== undefined) {
    payload.sentDateTime = parsed.date.toISOString().replace(/\.\d{3}Z$/, 'Z')
  }
  if (parsed.messageId !== undefined) payload.internetMessageId = parsed.messageId
  const references = Array.isArray(parsed.references)
    ? parsed.references.join(' ')
    : parsed.references
  const threading = [
    ['In-Reply-To', parsed.inReplyTo],
    ['References', references],
  ].filter((one): one is [string, string] => typeof one[1] === 'string' && one[1] !== '')
  if (threading.length > 0) {
    payload.internetMessageHeaders = threading.map(([name, value]) => ({ name, value }))
  }
  return {
    payload,
    attachments: parsed.attachments.map((one, at) => ({
      name: one.filename ?? `attachment-${String(at + 1)}`,
      contentType: one.contentType,
      isInline: one.contentDisposition === 'inline',
      content: one.content,
    })),
  }
}
