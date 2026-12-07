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

import { all, exec, one, resolveIdentity, TenantError } from '../kit/typescript/index.ts'
import type { Runtime } from '../kit/typescript/index.ts'
import type { Identity, MailBackend, MailStore, Voice } from '../mail/backend.ts'
import type { MailboxRow, MessageRow as MailRow } from '../mail/store.ts'
import { INBOX } from '../mail/config.ts'
import type { C } from './config.ts'
import { receive, renderRfc822, type Received } from './mime.ts'
import type { Json } from './odata.ts'
import { attachmentsOf, type Db, type FolderRow, type MessageRow } from './store.ts'

// The Outlook mailbox through IMAP and SMTP, over the same rows its Graph
// routes serve, as Exchange Online answers all three from one store. A
// folder is a mailbox named by its display path (`Inbox/Projects`), the
// top-level Inbox spelled INBOX as IMAP names it; a message's UID is its row's
// seq plus one, so seeded mail has UIDs in fixture order and a new message
// takes the next. Its flags are its Graph state (\Seen is isRead, \Flagged its
// flag, \Draft isDraft), the rest kept beside them. An account signs in with
// XOAUTH2 only, its token read as the Graph routes read a bearer, so one token
// reaches one mailbox on all three; basic auth is off, as Microsoft turned it
// off. Both arms speak as Exchange Online does (OUTLOOK_VOICE). A message SMTP
// submits must come from the address the login named; it is filed into Sent
// Items, as Exchange files one sent with SMTP AUTH, and delivered nowhere else:
// a mailbox here is a token, not an address.

const FOLDER = 'SELECT id, parentId, displayName, seq FROM OutlookFolder'
const MESSAGE = 'SELECT id, folderId, receivedDateTime, payload, seq FROM OutlookMessage'
const SENT_ITEMS = 'Sent Items'

// What Graph keeps of each IMAP flag, the rest kept under this payload key,
// which no Graph route renders.
const KEPT_FLAGS = 'imapFlags'

// The next UID a tenant hands out, past every one handed out before, so a UID
// is never reused within a run's life even after its message is gone. Keyed by
// the run's connection, which lives exactly as long as the rows.
const nextUid = new WeakMap<Db, Map<string, number>>()

// The next folder number a tenant hands out, past every one handed out
// before, so a deleted folder's Graph id (and the UIDVALIDITY its mailbox had)
// is never handed to another folder. Keyed like `nextUid`.
const nextFolder = new WeakMap<Db, Map<string, number>>()

/** Forgets each reset tenant's next UID and folder number, read again from its
 * fresh rows, so an identical reset hands out identical UIDs and ids. */
export function forgetCounters(db: Db, tenants: readonly string[]): void {
  for (const counters of [nextUid.get(db), nextFolder.get(db)]) {
    for (const tenant of tenants) counters?.delete(tenant)
  }
}

/** Moves each tenant's next UID and folder number past the rows a partial
 * replacement loaded, keeping every number handed out before behind them. A
 * counter not yet read is read from the rows when first needed. */
export function advanceCounters(db: Db, tenants: readonly string[]): void {
  const top = (table: string, tenant: string): number | null =>
    one<{ top: number | null }>(db, `SELECT MAX(seq) AS top FROM ${table} WHERE tenant = ?`, tenant)
      ?.top ?? null
  for (const tenant of tenants) {
    const uid = nextUid.get(db)?.get(tenant)
    if (uid !== undefined) {
      const seq = top('OutlookMessage', tenant)
      nextUid.get(db)?.set(tenant, Math.max(uid, seq === null ? 1 : seq + 2))
    }
    const folder = nextFolder.get(db)?.get(tenant)
    if (folder !== undefined) {
      const seq = top('OutlookFolder', tenant)
      nextFolder.get(db)?.set(tenant, Math.max(folder, seq === null ? 0 : seq + 1))
    }
  }
}

function folders(db: Db, tenant: string): FolderRow[] {
  return all<FolderRow>(db, `${FOLDER} WHERE tenant = ? ORDER BY seq`, tenant)
}

// Each folder's IMAP name, parents before children in fixture order.
function named(db: Db, tenant: string): { row: FolderRow; name: string }[] {
  const rows = folders(db, tenant)
  const out: { row: FolderRow; name: string }[] = []
  const walk = (parent: string, prefix: string): void => {
    for (const row of rows.filter((one) => one.parentId === parent)) {
      const own =
        prefix === '' && row.displayName.toLowerCase() === 'inbox' ? INBOX : row.displayName
      const name = prefix === '' ? own : `${prefix}/${own}`
      out.push({ row, name })
      walk(row.id, name)
    }
  }
  walk('', '')
  return out
}

function canonical(name: string): string {
  const [head, ...rest] = name.split('/')
  return [(head ?? '').toUpperCase() === INBOX ? INBOX : (head ?? ''), ...rest].join('/')
}

function folderOf(db: Db, tenant: string, name: string): FolderRow | null {
  const wanted = canonical(name)
  return named(db, tenant).find((one) => one.name === wanted)?.row ?? null
}

function uidHighWater(db: Db, tenant: string): number {
  let byTenant = nextUid.get(db)
  if (byTenant === undefined) {
    byTenant = new Map()
    nextUid.set(db, byTenant)
  }
  const held = byTenant.get(tenant)
  if (held !== undefined) return held
  const top = one<{ top: number | null }>(
    db,
    'SELECT MAX(seq) AS top FROM OutlookMessage WHERE tenant = ?',
    tenant,
  )
  const next = top?.top === null || top?.top === undefined ? 1 : top.top + 2
  byTenant.set(tenant, next)
  return next
}

function mailbox(db: Db, tenant: string, row: FolderRow, name: string): MailboxRow {
  return {
    tenant,
    name,
    uidNext: uidHighWater(db, tenant),
    uidValidity: row.seq + 1,
    seq: row.seq,
  }
}

function flagsOf(payload: Json): string[] {
  const flags: string[] = []
  if (payload.isRead === true) flags.push('\\Seen')
  if ((payload.flag as Json | undefined)?.flagStatus === 'flagged') flags.push('\\Flagged')
  if (payload.isDraft === true) flags.push('\\Draft')
  const kept = payload[KEPT_FLAGS]
  if (Array.isArray(kept)) flags.push(...kept.filter((one) => typeof one === 'string'))
  return flags
}

function withFlags(payload: Json, flags: string[]): Json {
  const has = (flag: string): boolean =>
    flags.some((one) => one.toLowerCase() === flag.toLowerCase())
  const kept = flags.filter(
    (one) => !['\\seen', '\\flagged', '\\draft'].includes(one.toLowerCase()),
  )
  return {
    ...payload,
    isRead: has('\\Seen'),
    flag: { flagStatus: has('\\Flagged') ? 'flagged' : 'notFlagged' },
    isDraft: has('\\Draft'),
    [KEPT_FLAGS]: kept,
  }
}

function graphTime(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function messageByUid(db: Db, tenant: string, folderId: string, uid: number): MessageRow | null {
  return one<MessageRow>(
    db,
    `${MESSAGE} WHERE tenant = ? AND folderId = ? AND seq = ?`,
    tenant,
    folderId,
    uid - 1,
  )
}

function removeRows(db: Db, tenant: string, messageId: string): void {
  exec(db, 'DELETE FROM OutlookAttachment WHERE tenant = ? AND messageId = ?', tenant, messageId)
  exec(db, 'DELETE FROM OutlookMessage WHERE tenant = ? AND id = ?', tenant, messageId)
}

// Files a received message into a folder as Graph stores it, and answers its
// UID.
function file(
  db: Db,
  tenant: string,
  folderId: string,
  received: Received,
  flags: string[],
  internalDate: number,
): number {
  const uid = uidHighWater(db, tenant)
  nextUid.get(db)?.set(tenant, uid + 1)
  const id = `AAkALg-imap-${String(uid)}=`
  exec(
    db,
    'INSERT INTO OutlookMessage (tenant, id, folderId, receivedDateTime, payload, seq) ' +
      'VALUES (?, ?, ?, ?, ?, ?)',
    tenant,
    id,
    folderId,
    graphTime(internalDate),
    JSON.stringify(withFlags(received.payload, flags)),
    uid - 1,
  )
  received.attachments.forEach((att, at) => {
    exec(
      db,
      'INSERT INTO OutlookAttachment ' +
        '(tenant, id, messageId, name, contentType, isInline, contentBytes, seq) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      tenant,
      `${id}-att-${String(at + 1)}`,
      id,
      att.name,
      att.contentType,
      att.isInline ? 1 : 0,
      att.content.toString('base64'),
      at,
    )
  })
  return uid
}

function makeFolder(db: Db, tenant: string, parentId: string, displayName: string): FolderRow {
  let byTenant = nextFolder.get(db)
  if (byTenant === undefined) {
    byTenant = new Map()
    nextFolder.set(db, byTenant)
  }
  let seq = byTenant.get(tenant)
  if (seq === undefined) {
    const top = one<{ top: number | null }>(
      db,
      'SELECT MAX(seq) AS top FROM OutlookFolder WHERE tenant = ?',
      tenant,
    )
    seq = top?.top === null || top?.top === undefined ? 0 : top.top + 1
  }
  byTenant.set(tenant, seq + 1)
  const row: FolderRow = { id: `AAMkFolder-imap-${String(seq)}==`, parentId, displayName, seq }
  exec(
    db,
    'INSERT INTO OutlookFolder (tenant, id, parentId, displayName, seq) VALUES (?, ?, ?, ?, ?)',
    tenant,
    row.id,
    row.parentId,
    row.displayName,
    row.seq,
  )
  return row
}

// A folder with no child folders, and its messages: one with children is
// refused before this (`deleteRefusal`), as a Graph folder takes its
// subfolders with it and IMAP's DELETE must keep them.
function dropFolder(db: Db, tenant: string, row: FolderRow): void {
  for (const message of all<MessageRow>(
    db,
    `${MESSAGE} WHERE tenant = ? AND folderId = ?`,
    tenant,
    row.id,
  )) {
    removeRows(db, tenant, message.id)
  }
  exec(db, 'DELETE FROM OutlookFolder WHERE tenant = ? AND id = ?', tenant, row.id)
}

export const OUTLOOK_STORE: MailStore = {
  mailboxOf: async (db, tenant, name) => {
    const found = named(db, tenant).find((one) => one.name === canonical(name))
    return found === undefined ? null : mailbox(db, tenant, found.row, found.name)
  },
  mailboxesOf: async (db, tenant) =>
    named(db, tenant).map((one) => mailbox(db, tenant, one.row, one.name)),
  createMailbox: async (db, tenant, name) => {
    const parts = canonical(name).split('/')
    let parent = ''
    let path = ''
    let made: FolderRow | null = null
    for (const part of parts) {
      path = path === '' ? part : `${path}/${part}`
      made =
        folderOf(db, tenant, path) ??
        makeFolder(db, tenant, parent, part === INBOX ? 'Inbox' : part)
      parent = made.id
    }
    if (made === null) throw new Error('outlook fake: a mailbox needs a name')
    return mailbox(db, tenant, made, canonical(name))
  },
  deleteRefusal: async (db, tenant, name) => {
    const row = folderOf(db, tenant, name)
    const parent = row !== null && folders(db, tenant).some((one) => one.parentId === row.id)
    return parent ? 'DELETE failed.' : null
  },
  deleteMailbox: async (db, tenant, name) => {
    const row = folderOf(db, tenant, name)
    if (row !== null) dropFolder(db, tenant, row)
    return 0
  },
  messagesOf: async (db, tenant, name) => {
    const row = folderOf(db, tenant, name)
    if (row === null) return []
    const messages = all<MessageRow>(
      db,
      `${MESSAGE} WHERE tenant = ? AND folderId = ? ORDER BY seq`,
      tenant,
      row.id,
    )
    return messages.map((message): MailRow => ({
      tenant,
      mailbox: canonical(name),
      uid: message.seq + 1,
      internalDate: BigInt(Date.parse(message.receivedDateTime)),
      flags: flagsOf(JSON.parse(message.payload) as Json).join(' '),
      source: renderRfc822(message, attachmentsOf(db, tenant, message.id)),
      seq: message.seq,
    }))
  },
  appendMessage: async (db, tenant, name, source, flags, internalDate) => {
    const row = folderOf(db, tenant, name)
    if (row === null) throw new Error(`no mailbox ${name}`)
    return file(db, tenant, row.id, await receive(source), flags, internalDate)
  },
  setFlags: async (db, tenant, name, uid, flags) => {
    const row = folderOf(db, tenant, name)
    const message = row === null ? null : messageByUid(db, tenant, row.id, uid)
    if (message === null) throw new Error('outlook fake: no message matched')
    const payload = withFlags(JSON.parse(message.payload) as Json, flags)
    exec(
      db,
      'UPDATE OutlookMessage SET payload = ? WHERE tenant = ? AND id = ?',
      JSON.stringify(payload),
      tenant,
      message.id,
    )
  },
  removeMessage: async (db, tenant, name, uid) => {
    const row = folderOf(db, tenant, name)
    const message = row === null ? null : messageByUid(db, tenant, row.id, uid)
    if (message === null) throw new Error('outlook fake: no message matched')
    removeRows(db, tenant, message.id)
  },
  // The message keeps its row, so its Graph id and attachments stay as they
  // were, as an immutable id survives a move; it takes the next UID in its new
  // folder.
  moveMessage: async (db, tenant, from, uid, to) => {
    const source = folderOf(db, tenant, from)
    const target = folderOf(db, tenant, to)
    const message = source === null ? null : messageByUid(db, tenant, source.id, uid)
    if (message === null || target === null) throw new Error('outlook fake: no message matched')
    const next = uidHighWater(db, tenant)
    nextUid.get(db)?.set(tenant, next + 1)
    exec(
      db,
      'UPDATE OutlookMessage SET folderId = ?, seq = ? WHERE tenant = ? AND id = ?',
      target.id,
      next - 1,
      tenant,
      message.id,
    )
    return next
  },
}

// Exchange Online's voice, as clients record it: its capability line, the
// flags it keeps (no keywords: PERMANENTFLAGS carries no \*, and a STORE of
// one is refused), and refusals that say only that the login failed. A token
// it refuses gets its NO at once, with no challenge first; SMTP AUTH offers
// LOGIN and XOAUTH2 and tells a password, which basic auth being off refuses,
// from a token it does not accept.
const OUTLOOK_VOICE: Voice = {
  greeting: 'The Microsoft Exchange IMAP4 service is ready.',
  capabilities:
    'IMAP4 IMAP4rev1 AUTH=PLAIN AUTH=XOAUTH2 SASL-IR UIDPLUS MOVE ID UNSELECT CHILDREN IDLE NAMESPACE LITERAL+',
  flags: '\\Seen \\Answered \\Flagged \\Deleted \\Draft $MDNSent',
  keywords: false,
  imapRefusal: (command) => `${command} failed.`,
  xoauth2Challenge: null,
  smtpAuthMethods: ['LOGIN', 'XOAUTH2'],
  smtpRefusal: (mechanism) =>
    mechanism === 'XOAUTH2'
      ? { code: 535, text: '5.7.3 Authentication unsuccessful' }
      : {
          code: 535,
          text: '5.7.139 Authentication unsuccessful, basic authentication is disabled.',
        },
}

export function outlookBackend(runtime: Runtime<C>): MailBackend {
  const sql = (run: string): Db => runtime.pool.sql(run)
  const nowMs = (identity: Identity): number =>
    runtime.state(identity.run).of(identity.tenant).clock.nowMs()
  return {
    name: 'mirage outlook fake',
    voice: OUTLOOK_VOICE,
    store: OUTLOOK_STORE,
    sql,
    nowMs,
    signIn: async (user, secret, mechanism) => {
      if (mechanism !== 'XOAUTH2') return 'basic authentication is disabled'
      if (user === '') return 'XOAUTH2 names no user'
      let found: { run: string; tenant: string }
      try {
        found = resolveIdentity(
          runtime.fake.config,
          { authorization: `Bearer ${secret}` },
          new URL('imap://outlook.fake/'),
        )
      } catch (err: unknown) {
        if (err instanceof TenantError) return 'invalid credentials'
        throw err
      }
      if (folders(sql(found.run), found.tenant).length === 0) {
        return `no mailbox for this token in run ${found.run}`
      }
      return { ...found, user }
    },
    submit: async (identity, raw, envelope) => {
      const db = sql(identity.run)
      const sent = named(db, identity.tenant).find(
        (one) => one.row.parentId === '' && one.row.displayName === SENT_ITEMS,
      )
      if (sent === undefined) throw new Error(`outlook fake: this mailbox has no ${SENT_ITEMS}`)
      const received = await receive(raw)
      // Exchange sends as the mailbox signed in and no one else: a From naming
      // another address is refused once the message is in, as it refuses a
      // sender without Send As rights on that address.
      const sender = (received.payload.from as Json | undefined)?.emailAddress as Json | undefined
      const from = String(sender?.address ?? '')
      if (from !== '' && from.toLowerCase() !== identity.user.toLowerCase()) {
        throw Object.assign(
          new Error(
            `5.2.252 SendAsDenied; ${identity.user} not allowed to send as ${from}; ` +
              'STOREDRV.Submission.Exception:SendAsDeniedException.MapiExceptionSendAsDenied; ' +
              'Failed to process message due to a permanent exception with message ' +
              'Cannot submit message.',
          ),
          { responseCode: 554 },
        )
      }
      // Bcc rides the envelope and leaves the bytes; the sender's copy keeps it.
      const listed = new Set(
        ['toRecipients', 'ccRecipients']
          .flatMap((key) => received.payload[key] as Json[])
          .map((one) => String((one.emailAddress as Json).address).toLowerCase()),
      )
      const bcc = envelope.filter((one) => !listed.has(one.toLowerCase()))
      if (bcc.length > 0) {
        received.payload.bccRecipients = bcc.map((address) => ({
          emailAddress: { name: '', address },
        }))
      }
      file(db, identity.tenant, sent.row.id, received, ['\\Seen'], nowMs(identity))
    },
  }
}
