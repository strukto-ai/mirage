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

import { encodeBase64 } from '../../utils/base64.ts'
import { type TokenManager, gmailBase, googleGet, googlePost } from '../google/client.ts'
import {
  base64UrlDecodeToBytes,
  extractHeader,
  getAttachment,
  getMessageRaw,
  type GmailPayload,
  parseAddress,
  processMessage,
} from './messages.ts'
import { mimeTypeFor } from '../../utils/filetype.ts'
import { rstripChars } from '../../utils/text.ts'
import { lossyText } from '../../shell/bytes.ts'

const ENC = new TextEncoder()

function base64UrlEncode(bytes: Uint8Array): string {
  return rstripChars(encodeBase64(bytes), '=').replace(/\+/g, '-').replace(/\//g, '_')
}

/** One file a message carries. */
export interface Attachment {
  filename: string
  mimeType: string
  data: Uint8Array
}

/**
 * What a message carries beyond its body: more recipients, as comma-separated
 * addresses, and files.
 */
export interface Extras {
  to: string
  cc: string
  bcc: string
  attachments: Attachment[]
}

const NO_EXTRAS: Extras = { to: '', cc: '', bcc: '', attachments: [] }

// One address of a header's list, whose quoted name may hold a comma.
const MAILBOX = /(?:"(?:\\.|[^"\\])*"|[^,"])+/gu

function wrappedBase64(data: Uint8Array): string {
  return (encodeBase64(data).match(/.{1,76}/gu) ?? []).join('\r\n')
}

function textPart(body: string): string[] {
  const utf8 = /[^\t\r\n\x20-\x7e]/u.test(body)
  const wireBody = body.replace(/\r\n|\r|\n/gu, '\r\n')
  return [
    'Content-Type: text/plain; charset="utf-8"',
    `Content-Transfer-Encoding: ${utf8 ? 'base64' : '7bit'}`,
    '',
    utf8 ? wrappedBase64(ENC.encode(wireBody)) : wireBody,
  ]
}

function filenameParameter(name: string): string {
  if (/^[\x20-\x7e]*$/u.test(name)) {
    return `filename="${name.replace(/(["\\])/gu, '\\$1')}"`
  }
  const escaped = encodeURIComponent(name).replace(
    /['()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  )
  return `filename*=utf-8''${escaped}`
}

function attachmentPart(attachment: Attachment): string[] {
  const name = lossyText(attachment.filename)
  return [
    `Content-Type: ${attachment.mimeType || mimeTypeFor(name)}`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; ${filenameParameter(name)}`,
    '',
    wrappedBase64(attachment.data),
  ]
}

function joined(...values: string[]): string {
  return values.filter((value) => value !== '').join(', ')
}

function buildMime(
  headers: Record<string, string>,
  body: string,
  extras: Extras = NO_EXTRAS,
): string {
  const lines: string[] = ['MIME-Version: 1.0']
  const recipients = {
    To: joined(headers.To ?? '', extras.to),
    Cc: joined(headers.Cc ?? '', extras.cc),
    Bcc: extras.bcc,
  }
  for (const [k, v] of Object.entries({ ...headers, ...recipients })) {
    if (/[\r\n]/u.test(v)) throw new Error(`Invalid newline in ${k} header`)
    if (v !== '') lines.push(`${k}: ${v}`)
  }
  if (extras.attachments.length === 0) return [...lines, ...textPart(body)].join('\r\n')
  let boundary = '=_part'
  while (body.includes(boundary)) boundary += '_'
  lines.push(`Content-Type: multipart/mixed; boundary="${boundary}"`, '')
  for (const part of [textPart(body), ...extras.attachments.map(attachmentPart)]) {
    lines.push(`--${boundary}`, ...part)
  }
  return [...lines, `--${boundary}--`, ''].join('\r\n')
}

export async function sendMessage(
  tokenManager: TokenManager,
  to: string,
  subject: string,
  body: string,
  extras: Extras = NO_EXTRAS,
): Promise<unknown> {
  const mime = buildMime({ To: to, Subject: subject }, body, extras)
  const raw = base64UrlEncode(ENC.encode(mime))
  const url = `${gmailBase(tokenManager)}/users/me/messages/send`
  return googlePost(tokenManager, url, { raw })
}

function mailboxes(value: string): string[] {
  return (value.match(MAILBOX) ?? []).map((m) => m.trim()).filter((m) => m !== '')
}

function email(mailbox: string): string {
  return parseAddress(mailbox).email.toLowerCase()
}

/**
 * The To, Cc and Bcc of a reply, each address in the first that has it. `own`
 * is the account's address when everyone is answered, who it is left out of;
 * null to answer the sender alone.
 */
function replyRecipients(
  headers: Parameters<typeof extractHeader>[0],
  extras: Extras,
  own: string | null,
): { to: string; cc: string; bcc: string } {
  const sender = extractHeader(headers, 'From')
  let to = extractHeader(headers, 'Reply-To')
  if (to === '') to = sender
  let cc = ''
  if (own !== null) {
    const received = extractHeader(headers, 'To')
    const copied = extractHeader(headers, 'Cc')
    const answersItself = email(sender) === own
    if (answersItself) to = received
    cc = answersItself ? copied : joined(received, copied)
  }
  const seen = new Set<string>()
  const kept = (found: string[]): string =>
    found
      .filter((m) => {
        const fresh = !seen.has(email(m))
        seen.add(email(m))
        return fresh
      })
      .join(', ')
  const others = (value: string): string[] => mailboxes(value).filter((m) => email(m) !== own)
  const out = {
    to: kept([...others(to), ...mailboxes(extras.to)]),
    cc: kept(others(joined(cc, extras.cc))),
    bcc: kept(mailboxes(extras.bcc)),
  }
  if (out.to === '') {
    throw new Error('No To recipient remains after exclusions and --to additions')
  }
  return out
}

async function reply(
  tokenManager: TokenManager,
  messageId: string,
  body: string,
  extras: Extras,
  own: string | null,
): Promise<unknown> {
  const rawMsg = await getMessageRaw(tokenManager, messageId)
  const headers = rawMsg.payload?.headers ?? []
  const { to, cc, bcc } = replyRecipients(headers, extras, own)
  let subject = extractHeader(headers, 'Subject')
  if (!subject.toLowerCase().startsWith('re:')) subject = `Re: ${subject}`
  const threadId = rawMsg.threadId ?? ''
  const msgIdHeader = extractHeader(headers, 'Message-ID')

  const mimeHeaders: Record<string, string> = { To: to, Cc: cc, Subject: subject }
  if (msgIdHeader !== '') {
    mimeHeaders['In-Reply-To'] = msgIdHeader
    mimeHeaders.References = msgIdHeader
  }
  const mime = buildMime(mimeHeaders, body, { ...extras, to: '', cc: '', bcc })
  const raw = base64UrlEncode(ENC.encode(mime))
  const payload: Record<string, string> = { raw }
  if (threadId !== '') payload.threadId = threadId
  const url = `${gmailBase(tokenManager)}/users/me/messages/send`
  return googlePost(tokenManager, url, payload)
}

export async function replyMessage(
  tokenManager: TokenManager,
  messageId: string,
  body: string,
  extras: Extras = NO_EXTRAS,
): Promise<unknown> {
  return reply(tokenManager, messageId, body, extras, null)
}

/** Reply to everyone on a message but the account itself. */
export async function replyAllMessage(
  tokenManager: TokenManager,
  messageId: string,
  body: string,
  extras: Extras = NO_EXTRAS,
): Promise<unknown> {
  const url = `${gmailBase(tokenManager)}/users/me/profile`
  const profile = (await googleGet(tokenManager, url)) as { emailAddress: string }
  return reply(tokenManager, messageId, body, extras, profile.emailAddress.toLowerCase())
}

/** The files whose bytes came with the message, so have no ID. */
function inlineFiles(payload: GmailPayload | undefined): Attachment[] {
  return (payload?.parts ?? []).flatMap((part) => {
    const { filename = '', mimeType = '', body } = part
    if (filename === '') return inlineFiles(part)
    if ((body?.data ?? '') === '' || (body?.attachmentId ?? '') !== '') return []
    return [{ filename, mimeType, data: base64UrlDecodeToBytes(body?.data ?? '') }]
  })
}

export async function forwardMessage(
  tokenManager: TokenManager,
  messageId: string,
  to: string,
  body = '',
  extras: Extras = NO_EXTRAS,
): Promise<unknown> {
  const raw = await getMessageRaw(tokenManager, messageId)
  const processed = processMessage(raw)
  let subject = processed.subject
  if (!subject.toLowerCase().startsWith('fwd:')) subject = `Fwd: ${subject}`
  const note = body === '' ? '' : `${body}\n\n`
  const fwdBody =
    `${note}---------- Forwarded message ----------\n` +
    `From: ${processed.from.email}\n` +
    `Date: ${processed.date}\n` +
    `Subject: ${processed.subject}\n\n` +
    processed.body_text
  const carried: Attachment[] = []
  for (const found of processed.attachments) {
    const data = await getAttachment(tokenManager, messageId, found.id, found.size)
    carried.push({ filename: found.filename, mimeType: found.mime_type, data })
  }
  carried.push(...inlineFiles(raw.payload))
  return sendMessage(tokenManager, to, subject, fwdBody, {
    ...extras,
    attachments: [...carried, ...extras.attachments],
  })
}
