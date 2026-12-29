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

import type { Reply } from '../../../engine/index.ts'
import { GMAIL_DOMAIN } from '../store/constants.ts'
import { addressKey, domainOf, mailboxKey } from '../store/mailbox.ts'
import type { Mailbox } from '../store/mailbox.ts'
import type { Account, GwsState } from '../store/state.ts'
import type { GmailHeader, GmailMessage } from '../store/types.ts'
import { invalidArgument } from '../wire/reply.ts'
import { newestFirst } from './list.ts'
import { addMessage, gmailHeader, gmailHeaders } from './message.ts'
import type { ParsedMessage } from './mime.ts'
import { refuseThread } from './threads.ts'

export const ARRIVED = ['INBOX', 'UNREAD']
const REPLACED = ['from', 'message-id', 'date']
const ANSWERING = ['In-Reply-To', 'References']

// What Gmail leaves out of a subject to compare two: a `[tag]`, and the marks of an answer it
// knows. It takes `FYI:`, `RV:` and `Re (2):` for part of the subject.
const TAG = String.raw`\[[^\]]*\]`
const MARK = String.raw`(?:re|r|res|rif|fwd?|aw|antw(?:ort)?|sv|vs|wg|tr|betreff|odp|ang|ynt|enc|回复|答复|转发)(?:\[\d+\])?\s*:`
const MARKS = new RegExp(String.raw`^(?:\s*(?:${TAG}|${MARK}))+`, 'iu')
const ANSWER = new RegExp(String.raw`^(?:\s*${TAG})*\s*${MARK}`, 'iu')

const HOUR_MS = 3_600_000
const ANSWER_MS = 7 * 24 * HOUR_MS
// A plain subject said again joined after 6 hours and not after 12.
const REPEAT_MS = 6 * HOUR_MS

interface Recipient {
  address: string
  bcc?: string
}

// A header's value without its quoted names and comments, which nest.
function unquoted(value: string): string {
  let bare = ''
  let depth = 0
  let quoted = false
  for (const char of value.replace(/\\./g, '')) {
    if (char === '"' && depth === 0) quoted = !quoted
    else if (quoted) continue
    else if (char === '(') depth += 1
    else if (char === ')' && depth > 0) depth -= 1
    else if (depth === 0) bare += char
  }
  return bare
}

function addressesIn(value: string): string[] {
  return value.split(/[\s<>,;:()]+/).filter((word) => /.@./.test(word))
}

function sendersOf(mail: ParsedMessage): string[] {
  return gmailHeaders(mail, 'From').flatMap((value) => addressesIn(unquoted(value)))
}

// The addresses of a header, each repeat of it read, without the names beside them.
function namedBy(mail: ParsedMessage, field: string): string[] {
  return gmailHeaders(mail, field).flatMap((value) =>
    addressesIn(unquoted(value).replace(/(?<=^|[<>,;:])[^<>,;:]*</g, '<')),
  )
}

// Everyone a mail goes to, once each however often it names them.
function recipientsOf(mail: ParsedMessage): Map<string, Recipient> {
  const out = new Map<string, Recipient>()
  for (const field of ['To', 'Cc', 'Bcc']) {
    for (const address of namedBy(mail, field)) {
      const key = mailboxKey(address)
      out.set(key, { address, ...(field === 'Bcc' ? { bcc: address } : {}) })
    }
  }
  return out
}

/** Whether a mail's From names the asker, alone or not. */
export function namesAsker(st: GwsState, mail: ParsedMessage): boolean {
  return sendersOf(mail).some((address) => st.mailboxOf(address) === st.mailbox)
}

export function dateHeader(ms: number): string {
  return new Date(ms).toUTCString().replace('GMT', '+0000')
}

function subjectOf(mail: ParsedMessage): string {
  return gmailHeader(mail, 'Subject').replace(MARKS, '').trim().replace(/\s+/g, ' ')
}

function idsIn(mail: ParsedMessage, fields: string[]): string[] {
  return fields
    .flatMap((field) => gmailHeaders(mail, field))
    .flatMap((value) => value.match(/<[^<>\s]+>/g) ?? [])
}

function shares(a: string[], b: Set<string>): boolean {
  return a.some((one) => b.has(one))
}

// Whether a mail that names none it answers still continues an earlier one of its subject: an
// answer does for a week among the same people, a plain mail for hours from the same sender.
function continues(owner: string, mail: GmailMessage, earlier: GmailMessage): boolean {
  const answers = ANSWER.test(gmailHeader(mail, 'Subject'))
  const apart = Math.abs(mail.internalDate - earlier.internalDate)
  if (apart > (answers ? ANSWER_MS : REPEAT_MS)) return false
  const others = (one: GmailMessage): string[] =>
    [...sendersOf(one), ...(answers ? [...namedBy(one, 'To'), ...namedBy(one, 'Cc')] : [])]
      .map(addressKey)
      .filter((address) => mailboxKey(address) !== mailboxKey(owner))
  return shares(others(mail), new Set(others(earlier)))
}

// The newest mail an arriving one follows gives the thread. The two have one subject, and either
// name a common mail or, where the arriving one answers none by id, `continues` holds.
function threadIn(st: GwsState, box: Mailbox, mail: GmailMessage): string | undefined {
  const named = new Set(idsIn(mail, ['Message-ID', ...ANSWERING]))
  const byId = idsIn(mail, ANSWERING).length > 0
  const subject = subjectOf(mail)
  const owner = box.address ?? st.defaultAccount().emailAddress
  const drafts = new Set([...box.drafts.values()].map((draft) => draft.messageId))
  return [...box.messages.values()]
    .filter((msg) => !msg.labelIds.includes('DRAFT') && !drafts.has(msg.id))
    .filter((msg) => subjectOf(msg) === subject)
    .filter(
      (msg) =>
        shares(idsIn(msg, ['Message-ID', ...ANSWERING]), named) ||
        (!byId && subject !== '' && continues(owner, mail, msg)),
    )
    .sort(newestFirst)[0]?.threadId
}

function deliver(st: GwsState, box: Mailbox, to: Recipient, sent: GmailMessage): void {
  const headers: GmailHeader[] = [
    { name: 'Delivered-To', value: to.address.toLowerCase() },
    ...sent.headers.filter((h) => !['bcc', 'message-id'].includes(h.name.toLowerCase())),
    { name: 'Message-ID', value: gmailHeader(sent, 'Message-ID') },
    ...(to.bcc === undefined ? [] : [{ name: 'Bcc', value: to.bcc }]),
  ]
  const mail = { ...sent, headers }
  const labels = [...ARRIVED, 'CATEGORY_PERSONAL']
  addMessage(st, mail, labels, threadIn(st, box, mail), sent.internalDate, box)
}

// An unknown address surely does not exist only where the world holds others of its domain.
function isNobody(st: GwsState, address: string): boolean {
  const domain = domainOf(address)
  if (domain === GMAIL_DOMAIN) return false
  return st
    .allMailboxes()
    .some((box) => domainOf(box.address ?? st.defaultAccount().emailAddress) === domain)
}

function bounce(st: GwsState, address: string, sent: GmailMessage): void {
  const at = st.nowMs()
  const own = st.account().emailAddress
  const answers = gmailHeader(sent, 'Message-ID')
  const headers = Object.entries({
    'Delivered-To': own,
    To: own,
    'Auto-Submitted': 'auto-replied',
    'Message-ID': `<bounce-${address}-${sent.id}@mx.google.com>`,
    From: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>',
    Subject: 'Delivery Status Notification (Failure)',
    References: answers,
    'In-Reply-To': answers,
    'X-Failed-Recipients': address,
    Date: dateHeader(at),
  }).map(([name, value]) => ({ name, value }))
  const mail = { headers, bodyText: `No mailbox is at ${address}.`, attachments: [] }
  addMessage(st, mail, [...ARRIVED, 'CATEGORY_UPDATES'], sent.threadId, at)
}

/** A person as a mail's `From` names them. */
export function mailboxOf({ emailAddress, displayName }: Account): string {
  const named = /^[\w -]+$/.test(displayName) ? displayName : JSON.stringify(displayName)
  return `${named} <${emailAddress}>`
}

/** Set what Gmail's server sets on a person's own mail: a From that is theirs, Date, Message-Id. */
export function stampHeaders(st: GwsState, msg: GmailMessage): void {
  const from = sendersOf(msg)
  const theirs = from.length > 0 && from.every((one) => st.mailboxOf(one) === st.mailbox)
  msg.headers = [
    { name: 'From', value: theirs ? gmailHeader(msg, 'From') : mailboxOf(st.account()) },
    ...msg.headers.filter((h) => !REPLACED.includes(h.name.toLowerCase())),
    { name: 'Date', value: dateHeader(msg.internalDate) },
    { name: 'Message-Id', value: `<${msg.id}@mail.gmail.com>` },
  ]
}

/** Send a mail as the request's person, with a copy to each recipient the world holds. */
export function sendMail(
  st: GwsState,
  mail: ParsedMessage,
  threadId: string | undefined,
): GmailMessage | Reply {
  const recipients = [...recipientsOf(mail).values()]
  if (recipients.length === 0) {
    return invalidArgument('Recipient address required')
  }
  const refused = refuseThread(st, threadId)
  if (refused !== null) return refused
  const toSelf = recipients.some((to) => st.mailboxOf(to.address) === st.mailbox)
  const labels = ['SENT', ...(toSelf ? ARRIVED : [])]
  const sent = addMessage(st, mail, labels, threadId, st.nowMs())
  stampHeaders(st, sent)
  for (const to of recipients) {
    const box = st.mailboxOf(to.address)
    if (box === undefined) {
      if (isNobody(st, to.address)) bounce(st, to.address, sent)
    } else if (box !== st.mailbox) deliver(st, box, to, sent)
  }
  return sent
}
