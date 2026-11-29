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

import { checkName } from '../kit/typescript/index.ts'
import type { Runtime } from '../kit/typescript/index.ts'
import { INBOX, mailDomain, splitAddress, type C } from './config.ts'
import {
  appendMessage,
  canonicalName,
  createMailbox,
  deleteMailbox,
  mailboxOf,
  mailboxesOf,
  messagesOf,
  removeMessage,
  setFlags,
  type Db,
  type MailboxRow,
  type MessageRow,
} from './store.ts'

// The mailboxes and messages an IMAP session reads and writes, by IMAP name
// and UID. The mail fake keeps them in tables of their own; another fake can
// serve its own world through the same arms (the Outlook fake's folders and
// Graph messages).
export interface MailStore {
  mailboxOf(db: Db, tenant: string, name: string): Promise<MailboxRow | null>
  mailboxesOf(db: Db, tenant: string): Promise<MailboxRow[]>
  createMailbox(db: Db, tenant: string, name: string): Promise<MailboxRow>
  deleteMailbox(db: Db, tenant: string, name: string): Promise<number>
  // Why a DELETE is refused before it changes anything, for a store that
  // cannot keep a mailbox's inferior names once it is gone (RFC 3501 6.3.4);
  // null to delete it.
  deleteRefusal?(db: Db, tenant: string, name: string): Promise<string | null>
  messagesOf(db: Db, tenant: string, mailbox: string): Promise<MessageRow[]>
  appendMessage(
    db: Db,
    tenant: string,
    mailbox: string,
    source: Buffer,
    flags: string[],
    internalDate: number,
  ): Promise<number>
  setFlags(db: Db, tenant: string, mailbox: string, uid: number, flags: string[]): Promise<void>
  removeMessage(db: Db, tenant: string, mailbox: string, uid: number): Promise<void>
  // MOVE (RFC 6851), for a store whose server advertises it: the message
  // leaves `from` for `to` as itself, and its UID there is answered.
  moveMessage?(db: Db, tenant: string, from: string, uid: number, to: string): Promise<number>
}

// Who a session signed in as: the run's world, the account in it, and the
// address the login named.
export interface Identity {
  run: string
  tenant: string
  user: string
}

// The SASL mechanism a login came by. LOGIN is IMAP's own command.
export type Mechanism = 'LOGIN' | 'PLAIN' | 'XOAUTH2'

// How a backend's servers speak where real servers differ: what IMAP
// advertises, the flags a mailbox keeps, and what a refused login reads on
// either arm. The mail fake speaks as a plain IMAP server whose refusals say
// why; the Outlook fake as Exchange Online, whose refusals do not.
export interface Voice {
  // The text of the IMAP greeting after `* OK`.
  greeting: string
  capabilities: string
  // The flags SELECT announces. With keywords, PERMANENTFLAGS adds \* and a
  // client may store a flag of its own; without, a STORE naming any other
  // flag is refused.
  flags: string
  keywords: boolean
  // The NO text of a refused IMAP login, by the command it came by, from the
  // backend's reason.
  imapRefusal(command: 'LOGIN' | 'AUTHENTICATE', reason: string): string
  // The continuation a refused XOAUTH2 token is answered with before its NO,
  // or null when the NO comes at once.
  xoauth2Challenge: string | null
  smtpAuthMethods: string[]
  // The reply to a refused SMTP AUTH.
  smtpRefusal(mechanism: Mechanism, reason: string): { code: number; text: string }
}

// What the IMAP and SMTP arms serve: a world (its store, each run's database
// and clock), the rule a login is checked by, and what a submitted message
// does.
export interface MailBackend {
  // The name BYE and ID announce.
  name: string
  voice: Voice
  store: MailStore
  sql(run: string): Db
  nowMs(identity: Identity): number
  // The identity a login names, or the refusal's text.
  signIn(user: string, secret: string, mechanism: Mechanism): Promise<Identity | string>
  // Run on the run's write queue with the recipients of the SMTP envelope.
  submit(identity: Identity, raw: Buffer, recipients: string[]): Promise<void>
}

export const MAIL_STORE: MailStore = {
  mailboxOf,
  mailboxesOf,
  createMailbox,
  deleteMailbox,
  messagesOf,
  appendMessage,
  setFlags,
  removeMessage,
}

// LITERAL+ matters: without it imapflow sends a synchronising literal and
// waits for the `+ ` continuation. UIDPLUS is what makes APPEND report the
// UID it assigned, which the seeder needs to know what it just wrote. AUTH=PLAIN
// and SASL-IR are for the clients that refuse a bare LOGIN, real himalaya among
// them; AUTH=XOAUTH2 is how an OAuth account signs in, its bearer token
// standing where the password does.
const MAIL_CAPABILITIES =
  'IMAP4rev1 LITERAL+ UIDPLUS ENABLE ID NAMESPACE AUTH=PLAIN AUTH=XOAUTH2 SASL-IR'

// A plain IMAP server's voice. A refused XOAUTH2 token gets the continuation
// Gmail's XOAUTH2 protocol documents, base64 of a JSON status the client
// answers with an empty line, before its NO; a refusal says why, so a harness
// that seeded the wrong run reads it.
export const MAIL_VOICE: Voice = {
  greeting: `[CAPABILITY ${MAIL_CAPABILITIES}] mirage mail fake ready`,
  capabilities: MAIL_CAPABILITIES,
  flags: '\\Answered \\Flagged \\Deleted \\Seen \\Draft',
  keywords: true,
  imapRefusal: (_command, reason) => `[AUTHENTICATIONFAILED] ${reason}`,
  xoauth2Challenge: Buffer.from(
    JSON.stringify({ status: '401', schemes: 'bearer', scope: 'https://mail.google.com/' }),
  ).toString('base64'),
  smtpAuthMethods: ['PLAIN', 'LOGIN', 'XOAUTH2'],
  smtpRefusal: (_mechanism, reason) => ({ code: 535, text: `smtp: ${reason}` }),
}

// The mail fake's rules. The USERNAME is the tenant and the PASSWORD (or an
// XOAUTH2 bearer token, read where the password is) is the run, so two runs
// log in at ONE address as ONE account and get two mailboxes. That works only
// because the secret is harness-side on both arms and appears in no task
// text: nothing the agent does can observe it, so nothing it does can depend
// on which run it is in.
//
// An account with no mailboxes in this run is REFUSED rather than provisioned.
// Provisioning would make a typo'd password a fresh empty world that answers
// every command successfully and holds nothing, which is the failure mode a
// harness cannot see: every read succeeds and every assertion is vacuous.
//
// SMTP is submission, not relay: a message is matched to a local account by
// its RCPT TO, and filed into that account's INBOX. Anything addressed outside
// the accounts this run holds is accepted and DROPPED, which is what every
// GreenMail deployment here relied on -- himalaya sends to
// `someone@example.com` in a test and nobody expects it delivered anywhere.
export function mailBackend(runtime: Runtime<C>): MailBackend {
  const sql = (run: string): Db => runtime.pool.sql(run)
  return {
    name: 'mirage mail fake',
    voice: MAIL_VOICE,
    store: MAIL_STORE,
    sql,
    nowMs: (identity) => runtime.state(identity.run).of(identity.tenant).clock.nowMs(),
    signIn: async (user, secret) => {
      const address = splitAddress(user)
      const domain = mailDomain()
      if (address === null || address.domain !== domain.toLowerCase()) {
        return `this server serves @${domain} only, not ${user}`
      }
      let run: string
      let tenant: string
      try {
        run = checkName('run', secret)
        tenant = checkName('tenant', address.local)
      } catch {
        return 'invalid credentials'
      }
      if ((await mailboxesOf(sql(run), tenant)).length === 0) {
        return `no account ${user} in run ${run}; seed it with POST /reset first`
      }
      return { run, tenant, user }
    },
    submit: async (identity, raw, recipients) => {
      const db = sql(identity.run)
      // A recipient is matched by LOCAL PART inside this run, and only for the
      // one domain this server serves.
      const domain = mailDomain().toLowerCase()
      const locals = recipients
        .map((one) => splitAddress(one))
        .filter((one) => one !== null)
        .filter((one) => one.domain === domain)
        .map((one) => one.local)
      for (const recipient of locals) {
        // Delivery is by ACCOUNT, and the account is the tenant column, so a
        // message to an address this run never seeded is dropped rather than
        // filed under a tenant that does not exist. Creating one here would
        // make a typo'd recipient a new empty account that LOGIN then accepts.
        if ((await mailboxOf(db, recipient, INBOX)) === null) continue
        await appendMessage(
          db,
          recipient,
          canonicalName(INBOX),
          raw,
          [],
          runtime.state(identity.run).of(recipient).clock.nowMs(),
        )
      }
    },
  }
}
