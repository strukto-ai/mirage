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

import { spawn } from 'node:child_process'
import type { ChildProcessByStdio } from 'node:child_process'
import { dirname, join } from 'node:path'
import type { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import { createTransport } from 'nodemailer'

const HERE = dirname(fileURLToPath(import.meta.url))
const INTEG = join(HERE, '..', '..')
const TOKEN = 'selftest-mailbox'
const USER = 'integ@contoso.com'
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

type Json = Record<string, unknown>

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  process.stdout.write(
    `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks)} ${name}${detail === '' ? '' : `  [${detail}]`}\n`,
  )
  if (!ok) throw new Error(`outlook selftest failed: ${name} ${detail}`)
}

interface Fake {
  child: ChildProcessByStdio<null, Readable, Readable>
  http: string
  imapPort: number
  smtpPort: number
}

async function launch(): Promise<Fake> {
  const child = spawn(
    join(INTEG, 'node_modules', '.bin', 'tsx'),
    [join(HERE, 'main.ts'), '--port', '0'],
    { cwd: INTEG, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } },
  )
  let err = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d: string) => {
    err += d
  })
  const lines = await new Promise<string[]>((ok, bad) => {
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      out += d
      const got = out.split('\n').filter((one) => one !== '')
      if (got.length >= 3) ok(got)
    })
    child.on('exit', (code) => {
      bad(new Error(`fake exited ${String(code)} before announcing\n${err}`))
    })
  })
  const at = (token: string): string =>
    (lines.find((one) => one.startsWith(`${token}=`)) ?? '').split('=').slice(1).join('=')
  const imap = at('OUTLOOK_IMAP_URL')
  const smtp = at('OUTLOOK_SMTP_URL')
  check(
    'the fake announces graph first, then imap and smtp',
    lines[0]?.startsWith('OUTLOOK_URL=') === true &&
      imap.startsWith('imap://') &&
      smtp.startsWith('smtp://'),
    lines.join(' '),
  )
  return {
    child,
    http: at('OUTLOOK_URL'),
    imapPort: Number(new URL(imap).port),
    smtpPort: Number(new URL(smtp).port),
  }
}

async function graph(fake: Fake, path: string): Promise<Json> {
  const r = await fetch(`${fake.http}/me${path}`, {
    headers: { Authorization: `Bearer ${TOKEN}`, Prefer: 'outlook.body-content-type="text"' },
  })
  return (await r.json()) as Json
}

function items(body: Json): Json[] {
  return (body.value ?? []) as Json[]
}

function imap(fake: Fake, auth: { user: string; accessToken?: string; pass?: string }): ImapFlow {
  return new ImapFlow({
    host: '127.0.0.1',
    port: fake.imapPort,
    secure: false,
    auth,
    logger: false,
  })
}

async function refusal(client: ImapFlow): Promise<string> {
  try {
    await client.connect()
  } catch (err: unknown) {
    const e = err as { responseText?: string; message?: string }
    return e.responseText ?? e.message ?? String(err)
  }
  await client.logout()
  return ''
}

const SHEET = Buffer.from('PK\x03\x04 not really a workbook', 'latin1')

function appended(): Buffer {
  const boundary = 'selftest-boundary'
  return Buffer.from(
    [
      'From: Integ <integ@contoso.com>',
      'To: Lila Chen <lila@contoso.com>',
      'Subject: Filed by IMAP',
      'Date: Tue, 06 Jan 2026 08:00:00 +0000',
      'Message-ID: <filed@contoso.com>',
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/plain; charset="utf-8"',
      '',
      'the workbook is attached',
      `--${boundary}`,
      `Content-Type: ${XLSX}`,
      'Content-Disposition: attachment; filename="model.xlsx"',
      'Content-Transfer-Encoding: base64',
      '',
      SHEET.toString('base64'),
      `--${boundary}--`,
      '',
    ].join('\r\n'),
  )
}

async function main(): Promise<void> {
  const fake = await launch()
  try {
    const reset = await fetch(`${fake.http}/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenants: [TOKEN], fixture: 'v1' }),
    })
    check('the mailbox seeds', reset.status === 200)

    // ---- basic auth is off, and a token names a seeded mailbox or nothing;
    // Exchange says only that the login failed
    const basic = await refusal(imap(fake, { user: USER, pass: TOKEN }))
    check(
      'a password login is refused as Exchange refuses it',
      basic === 'AUTHENTICATE failed.',
      basic,
    )
    const stranger = await refusal(imap(fake, { user: USER, accessToken: 'no-such-mailbox' }))
    check(
      'a token for no mailbox is refused at once, with no challenge',
      stranger === 'AUTHENTICATE failed.',
      stranger,
    )

    const client = imap(fake, { user: USER, accessToken: TOKEN })
    await client.connect()
    const seededUidNext = (await client.status('Archive', { uidNext: true })).uidNext
    try {
      check(
        "the capability line is Exchange Online's",
        ['MOVE', 'IDLE', 'CHILDREN', 'UIDPLUS', 'AUTH=XOAUTH2'].every((one) =>
          client.capabilities.has(one),
        ) && !client.capabilities.has('ENABLE'),
        [...client.capabilities.keys()].join(' '),
      )
      // ---- folders are mailboxes by display path, Inbox spelled INBOX
      const listed = (await client.list()).map((box) => box.path).sort()
      check(
        'IMAP lists each Graph folder once, by path',
        JSON.stringify(listed) ===
          JSON.stringify([
            'Archive',
            'Drafts',
            'INBOX',
            'INBOX/2026-01-05',
            'INBOX/Projects',
            'INBOX/Projects/Q3 Close',
            'Sent Items',
          ]),
        listed.join(','),
      )

      // ---- a Graph message reads as RFC 5322, its attachment base64
      let lock = await client.getMailboxLock('INBOX')
      try {
        const fetched = await client.fetchOne('1', { source: true, flags: true }, { uid: true })
        const parsed = await simpleParser((fetched as { source: Buffer }).source)
        check(
          'UID 1 is the first seeded message',
          parsed.subject === 'Q2 Budget Review',
          parsed.subject ?? '',
        )
        check(
          'its body is the Graph body',
          (parsed.text ?? '').includes('final numbers due friday'),
        )
        const csv = parsed.attachments.find((one) => one.filename === 'budget.csv')
        check(
          'its attachment carries the Graph bytes',
          csv?.content.toString() === 'amount,category\n120,travel\n80,meals\n',
          csv?.content.toString() ?? 'none',
        )
        check(
          'an unread Graph message has no \\Seen',
          !(fetched as { flags: Set<string> }).flags.has('\\Seen'),
        )
        await client.messageFlagsAdd('1', ['\\Seen', '\\Flagged'], { uid: true })
        const permanent = client.mailbox === false ? undefined : client.mailbox.permanentFlags
        check(
          'a mailbox keeps no keywords',
          permanent?.has('$MDNSent') === true && !permanent.has('\\*'),
          [...(permanent ?? [])].join(' '),
        )
        const keyword = await client.messageFlagsAdd('1', ['project-x'], { uid: true })
        check('a keyword STORE is refused', !keyword)
        const idling = client.idle()
        await new Promise((done) => setTimeout(done, 50))
        await client.noop()
        await idling
        check('IDLE waits for DONE, then the connection carries on', client.usable)
      } finally {
        lock.release()
      }
      const inbox = items(await graph(fake, '/mailFolders/AAMkFolder-Inbox==/messages?$top=50'))
      const budget = inbox.find((one) => one.subject === 'Q2 Budget Review')
      check('STORE \\Seen reads as isRead on Graph', budget?.isRead === true)
      check(
        'STORE \\Flagged reads as a flag on Graph',
        (budget?.flag as Json | undefined)?.flagStatus === 'flagged',
      )

      // ---- APPEND files a Graph message, attachment and all
      lock = await client.getMailboxLock('Archive')
      try {
        await client.append('Archive', appended(), ['\\Seen'])
      } finally {
        lock.release()
      }
      const archive = items(await graph(fake, '/mailFolders/AAMkFolder-Archive==/messages?$top=50'))
      const filed = archive.find((one) => one.subject === 'Filed by IMAP')
      check(
        'APPEND shows on Graph',
        filed !== undefined,
        archive.map((one) => String(one.subject)).join('|'),
      )
      check(
        'with its body and its read state',
        ((filed?.body as Json | undefined)?.content as string).includes(
          'the workbook is attached',
        ) && filed?.isRead === true,
      )
      const attachments = items(await graph(fake, `/messages/${String(filed?.id)}/attachments`))
      check(
        'and its attachment',
        attachments.length === 1 &&
          attachments[0]?.name === 'model.xlsx' &&
          attachments[0]?.contentType === XLSX,
        JSON.stringify(attachments.map((one) => [one.name, one.contentType])),
      )
      const bytes = await fetch(
        `${fake.http}/me/messages/${String(filed?.id)}/attachments/${String(attachments[0]?.id)}/$value`,
        { headers: { Authorization: `Bearer ${TOKEN}` } },
      )
      check('whose bytes Graph serves back', Buffer.from(await bytes.arrayBuffer()).equals(SHEET))
      const status = await client.status('Archive', { uidNext: true, messages: true })
      check('a new message takes the next UID', (status.uidNext ?? 0) > 9, String(status.uidNext))

      // ---- MOVE takes the message as itself: its Graph id survives
      lock = await client.getMailboxLock('Archive')
      let moved: false | { uidMap?: Map<number, number> } = false
      try {
        const uid = (await client.search({ subject: 'Filed by IMAP' }, { uid: true })) || []
        moved = await client.messageMove(uid.join(','), 'INBOX/Projects', { uid: true })
      } finally {
        lock.release()
      }
      check('MOVE reports where the message went', (moved === false ? 0 : moved.uidMap?.size) === 1)
      const after = await graph(fake, `/messages/${String(filed?.id)}`)
      check(
        'and Graph finds it by the same id in its new folder',
        after.parentFolderId === 'AAMkFolder-Projects==' && after.subject === 'Filed by IMAP',
        JSON.stringify([after.parentFolderId, after.subject]),
      )

      // ---- a deleted folder's id is never handed to the next folder
      await client.mailboxCreate('Scratch')
      const topFolders = async (): Promise<Json[]> =>
        items(await graph(fake, '/mailFolders?$top=50'))
      const scratch = (await topFolders()).find((one) => one.displayName === 'Scratch')
      await client.mailboxDelete('Scratch')
      await client.mailboxCreate('Scratch2')
      const scratch2 = (await topFolders()).find((one) => one.displayName === 'Scratch2')
      check(
        'a folder made after a delete takes a new id',
        scratch?.id !== undefined && scratch2?.id !== undefined && scratch.id !== scratch2.id,
        JSON.stringify([scratch?.id, scratch2?.id]),
      )
      await client.mailboxDelete('Scratch2')

      // ---- DELETE keeps a folder's subfolders, so it refuses a parent
      const dropped = await client.mailboxDelete('INBOX/Projects').then(
        () => true,
        () => false,
      )
      const kept = (await client.list()).map((box) => box.path)
      check(
        'DELETE of a folder with subfolders is refused, both kept',
        !dropped && kept.includes('INBOX/Projects') && kept.includes('INBOX/Projects/Q3 Close'),
        kept.join(','),
      )
    } finally {
      await client.logout()
    }

    // ---- SMTP files what it submits into Sent Items, Bcc kept for the sender
    const basicSmtp = createTransport({
      host: '127.0.0.1',
      port: fake.smtpPort,
      secure: false,
      auth: { user: USER, pass: TOKEN },
      tls: { rejectUnauthorized: false },
    })
    const smtpRefusal = await basicSmtp.verify().then(
      () => '',
      (err: unknown) => String((err as Error).message),
    )
    basicSmtp.close()
    check(
      'SMTP refuses a password as Exchange does',
      smtpRefusal.includes(
        '535 5.7.139 Authentication unsuccessful, basic authentication is disabled.',
      ),
      smtpRefusal,
    )
    const transport = createTransport({
      host: '127.0.0.1',
      port: fake.smtpPort,
      secure: false,
      auth: { type: 'OAuth2', user: USER, accessToken: TOKEN },
      tls: { rejectUnauthorized: false },
    })
    await transport.sendMail({
      from: USER,
      to: { name: 'Chen, Lila', address: 'lila@contoso.com' },
      bcc: 'audit@contoso.com',
      inReplyTo: '<parent@contoso.com>',
      references: ['<root@contoso.com>', '<parent@contoso.com>'],
      subject: 'Q2 model',
      text: 'the model is attached',
      attachments: [
        { filename: 'model.xlsx', content: SHEET, contentType: XLSX },
        { filename: 'a\\b.txt', content: 'odd name', contentType: 'text/plain' },
      ],
    })
    transport.close()
    const sent = items(await graph(fake, '/mailFolders/AAMkFolder-Sent==/messages?$top=50'))
    const copy = sent.find((one) => one.subject === 'Q2 model')
    check(
      'SMTP files the message into Sent Items',
      copy !== undefined,
      sent.map((one) => String(one.subject)).join('|'),
    )
    check(
      'addressed as it was sent, Bcc kept',
      JSON.stringify(
        ((copy?.toRecipients ?? []) as Json[]).map((one) => (one.emailAddress as Json).address),
      ) === '["lila@contoso.com"]' &&
        JSON.stringify(
          ((copy?.bccRecipients ?? []) as Json[]).map((one) => (one.emailAddress as Json).address),
        ) === '["audit@contoso.com"]',
      JSON.stringify([copy?.toRecipients, copy?.bccRecipients]),
    )
    const sentAttachments = items(await graph(fake, `/messages/${String(copy?.id)}/attachments`))
    check(
      'with its attachment',
      sentAttachments.some((one) => one.name === 'model.xlsx'),
    )
    const reader = imap(fake, { user: USER, accessToken: TOKEN })
    await reader.connect()
    let source = ''
    try {
      const lock = await reader.getMailboxLock('Sent Items')
      try {
        const uids = (await reader.search({ subject: 'Q2 model' }, { uid: true })) || []
        const fetched = await reader.fetchOne(String(uids[0]), { source: true }, { uid: true })
        source = fetched === false ? '' : (fetched.source?.toString() ?? '')
      } finally {
        lock.release()
      }
    } finally {
      await reader.logout()
    }
    const reparsed = await simpleParser(Buffer.from(source))
    check(
      'an attachment name with a backslash reads back whole',
      reparsed.attachments.some((one) => one.filename === 'a\\b.txt'),
      JSON.stringify(reparsed.attachments.map((one) => one.filename)),
    )
    const head = source.split('\r\n\r\n')[0] ?? ''
    check(
      'IMAP serves the sent copy with its quoted name, Bcc and thread',
      [
        'To: "Chen, Lila" <lila@contoso.com>',
        'Bcc: <audit@contoso.com>',
        'In-Reply-To: <parent@contoso.com>',
        'References: <root@contoso.com> <parent@contoso.com>',
      ].every((line) => head.split('\r\n').includes(line)),
      head,
    )

    // ---- and sends as the mailbox signed in, no one else
    const sendAs = createTransport({
      host: '127.0.0.1',
      port: fake.smtpPort,
      secure: false,
      auth: { type: 'OAuth2', user: USER, accessToken: TOKEN },
      tls: { rejectUnauthorized: false },
    })
    const denied = await sendAs
      .sendMail({ from: 'lila@contoso.com', to: 'adele@contoso.com', subject: 'Spoof', text: 'x' })
      .then(
        () => '',
        (err: unknown) => String((err as Error).message),
      )
    sendAs.close()
    check(
      'a From naming someone else is refused',
      denied.includes('554 5.2.252 SendAsDenied'),
      denied,
    )

    // ---- an identical reset hands out identical UIDs
    await fetch(`${fake.http}/reset`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tenants: [TOKEN], fixture: 'v1' }),
    })
    const again = imap(fake, { user: USER, accessToken: TOKEN })
    await again.connect()
    const resetUidNext = (await again.status('Archive', { uidNext: true })).uidNext
    await again.logout()
    check(
      'a reset starts UIDs where the seeded mailbox does',
      resetUidNext === seededUidNext,
      `${String(resetUidNext)} vs ${String(seededUidNext)}`,
    )
    process.stdout.write(`outlook selftest: ${String(checks)} checks passed\n`)
  } finally {
    fake.child.kill('SIGTERM')
  }
}

await main()
