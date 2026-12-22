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
import { domainOf, mailboxKey } from '../store/mailbox.ts'
import type { Mailbox } from '../store/mailbox.ts'
import type { GwsState } from '../store/state.ts'
import type { GmailHeader, GmailMessage } from '../store/types.ts'
import { googleError } from '../wire/reply.ts'
import { newestFirst } from './list.ts'
import { addMessage, gmailHeader } from './message.ts'
import type { ParsedMessage } from './mime.ts'

const ARRIVED = ['INBOX', 'UNREAD']
const REPLACED = ['from', 'message-id', 'date']
const NAMING = ['message-id', 'in-reply-to', 'references']

interface Recipient {
  address: string
  bcc?: string
}

// A header's value without its quoted names and comments, which nest.
function unquoted(value: string): string {
  let bare = value.replace(/\\./g, '').replace(/"[^"]*"/g, '')
  while (/\([^()]*\)/.test(bare)) bare = bare.replace(/\([^()]*\)/g, '')
  return bare
}

function addressesIn(value: string): string[] {
  return value.match(/[^\s<>,;:()]+@[^\s<>,;:()]+/g) ?? []
}

// Everyone a mail goes to, once each however often it names them.
function recipientsOf(mail: ParsedMessage): Map<string, Recipient> {
  const out = new Map<string, Recipient>()
  for (const field of ['To', 'Cc', 'Bcc']) {
    for (const address of addressesIn(
      unquoted(gmailHeader(mail, field)).replace(/[^<>,;:]*</g, '<'),
    )) {
      const key = mailboxKey(address)
      out.set(key, { address, ...(field === 'Bcc' ? { bcc: address } : {}) })
    }
  }
  return out
}

/** Whether a mail's From is the asker's own address, and no one else's. */
export function fromAsker(st: GwsState, mail: ParsedMessage): boolean {
  const from = addressesIn(unquoted(gmailHeader(mail, 'From')))
  return from.length > 0 && from.every((address) => st.mailboxOf(address) === st.mailbox)
}

function dateHeader(ms: number): string {
  return new Date(ms).toUTCString().replace('GMT', '+0000')
}

function subjectOf(mail: ParsedMessage): string {
  return gmailHeader(mail, 'Subject')
    .replace(/^(?:\s*(?:re|fwd?)\s*:)+/i, '')
    .trim()
}

// The mails a mail names: itself, and those it answers.
function namedIn(mail: ParsedMessage): Set<string> {
  const values = mail.headers.filter((h) => NAMING.includes(h.name.toLowerCase()))
  return new Set(values.flatMap((h) => h.value.match(/<[^<>\s]+>/g) ?? []))
}

// The newest mail of the same subject that names a mail this one names too gives the thread.
function threadIn(box: Mailbox, mail: ParsedMessage): string | undefined {
  const named = namedIn(mail)
  const subject = subjectOf(mail)
  const drafts = new Set([...box.drafts.values()].map((draft) => draft.messageId))
  return [...box.messages.values()]
    .filter((msg) => !drafts.has(msg.id) && subjectOf(msg) === subject)
    .filter((msg) => [...namedIn(msg)].some((id) => named.has(id)))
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
  addMessage(st, mail, labels, threadIn(box, mail), sent.internalDate, box)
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

/** Send a mail as the request's person, with a copy to each recipient the world holds. */
export function sendMail(
  st: GwsState,
  mail: ParsedMessage,
  threadId: string | undefined,
): GmailMessage | Reply {
  const recipients = [...recipientsOf(mail).values()]
  if (recipients.length === 0) {
    return googleError(400, 'Recipient address required', 'INVALID_ARGUMENT')
  }
  const toSelf = recipients.some((to) => st.mailboxOf(to.address) === st.mailbox)
  const labels = ['SENT', ...(toSelf ? ARRIVED : [])]
  const sent = addMessage(st, mail, labels, threadId, st.nowMs())
  const { emailAddress, displayName } = st.account()
  const named = /^[\w -]+$/.test(displayName) ? displayName : JSON.stringify(displayName)
  sent.headers = [
    {
      name: 'From',
      value: fromAsker(st, mail) ? gmailHeader(mail, 'From') : `${named} <${emailAddress}>`,
    },
    ...mail.headers.filter((h) => !REPLACED.includes(h.name.toLowerCase())),
    { name: 'Date', value: dateHeader(sent.internalDate) },
    { name: 'Message-Id', value: `<${sent.id}@mail.gmail.com>` },
  ]
  for (const to of recipients) {
    const box = st.mailboxOf(to.address)
    if (box === undefined) {
      if (isNobody(st, to.address)) bounce(st, to.address, sent)
    } else if (box !== st.mailbox) deliver(st, box, to, sent)
  }
  return sent
}
