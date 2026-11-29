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

import { createServer } from 'node:net'
import type { Server, Socket } from 'node:net'
import { bindHost } from '../kit/typescript/index.ts'
import type { MailBackend, Mechanism } from './backend.ts'
import { queue } from './queue.ts'
import { DEFAULT_MAILBOXES, INBOX } from './config.ts'
import { SearchError, inSet, searchMessages, tokenize, type SearchMsg } from './search.ts'
import { canonicalName, withSequence } from './store.ts'

// The mechanisms AUTHENTICATE takes.
const MECHANISMS = new Set(['PLAIN', 'XOAUTH2'])

// Whether the backend's capability line names `extension`; MOVE and IDLE are
// answered only where advertised.
function advertises(arm: MailBackend, extension: string): boolean {
  return arm.voice.capabilities.split(' ').includes(extension)
}

type State = 'unauth' | 'auth' | 'selected'

interface Session {
  socket: Socket
  state: State
  tenant: string
  // The address the login named.
  user: string
  run: string
  mailbox: string
  // EXAMINE's promise: the mailbox was opened READ-ONLY and stays that way
  // until the next SELECT, so mutating verbs check this bit.
  readOnly: boolean
  // Set once the current command's literal has been read, so a line arriving
  // while a literal is outstanding is data rather than a command.
  pending: { need: number; chunks: Buffer[]; line: string } | null
  // An AUTHENTICATE waiting for a line from the client: its credentials, or
  // the empty line that answers an XOAUTH2 refusal before its NO.
  sasl: { tag: string; mechanism: string; refused: string | null } | null
  // The tag of an IDLE waiting for the client's DONE.
  idle: string | null
}

function write(session: Session, line: string): void {
  session.socket.write(`${line}\r\n`)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

// `05-Jan-2026 09:30:00 +0000`, which is the INTERNALDATE wire form. It is
// rendered in UTC with an explicit +0000 rather than in local time, because a
// golden that moves with the runner's timezone is not a golden.
export function internalDateOf(ms: number): string {
  const d = new Date(ms)
  const two = (n: number): string => String(n).padStart(2, '0')
  return (
    `${two(d.getUTCDate())}-${MONTHS[d.getUTCMonth()] ?? 'Jan'}-${String(d.getUTCFullYear())} ` +
    `${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} +0000`
  )
}

// The reverse, for APPEND's optional date argument.
export function parseInternalDate(raw: string): number {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/.exec(
    raw,
  )
  if (m === null) return Number.NaN
  const month = MONTHS.findIndex((one) => one.toLowerCase() === (m[2] ?? '').toLowerCase())
  if (month === -1) return Number.NaN
  const sign = m[7] === '-' ? 1 : -1
  const offset = sign * (Number(m[8]) * 60 + Number(m[9])) * 60_000
  return (
    Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6])) + offset
  )
}

interface Command {
  tag: string
  name: string
  args: string[]
  literal: Buffer | null
}

// One command line, split into tag, verb and the rest. The rest keeps its
// quoting, because SEARCH needs the raw text and the other verbs want it
// tokenized; only the verb and tag are consumed here.
function parseCommand(line: string, literal: Buffer | null): Command | null {
  const trimmed = line.replace(/\r$/, '')
  const first = trimmed.indexOf(' ')
  if (first === -1) return null
  const tag = trimmed.slice(0, first)
  const rest = trimmed.slice(first + 1)
  const second = rest.indexOf(' ')
  const name = (second === -1 ? rest : rest.slice(0, second)).toUpperCase()
  const args = second === -1 ? [] : tokenize(rest.slice(second + 1))
  return { tag, name, args, literal }
}

// The argument text after the verb, unparsed. SEARCH is the reason: its keys
// are an expression, and re-joining tokenized words would lose the quoting that
// tells `FROM "a b"` from two keys.
function rawArgs(line: string, verb: string): string {
  const trimmed = line.replace(/\r$/, '')
  const at = trimmed.toUpperCase().indexOf(` ${verb} `)
  return at === -1 ? '' : trimmed.slice(at + verb.length + 2)
}

export function startImapServer(
  arm: MailBackend,
  port: number,
): Promise<{
  server: Server
  port: number
  close: () => Promise<void>
}> {
  // Tracked so teardown can destroy them. `server.close()` stops new
  // connections and then WAITS for the open ones, and an IMAP client holds its
  // socket open by design, so without this the close callback never fires.
  const open = new Set<Socket>()
  const server = createServer((socket) => {
    open.add(socket)
    socket.on('close', () => open.delete(socket))
    const session: Session = {
      socket,
      state: 'unauth',
      tenant: '',
      user: '',
      run: '',
      mailbox: '',
      readOnly: false,
      pending: null,
      sasl: null,
      idle: null,
    }
    write(session, `* OK ${arm.voice.greeting}`)
    let buffer = Buffer.alloc(0)
    // Set after a literal's body is consumed: the command's terminating CRLF
    // arrives AFTER the body, and left in the buffer it reads as an empty
    // command line and answers an unsolicited BAD.
    let swallow = false
    // Commands are serialized per CONNECTION as well as per run: a client that
    // pipelines two commands must not have the second one's reply interleave
    // with the first one's untagged lines.
    let chain: Promise<void> = Promise.resolve()
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      for (;;) {
        if (session.pending !== null) {
          const want = session.pending.need
          if (buffer.length < want) return
          const body = buffer.subarray(0, want)
          buffer = buffer.subarray(want)
          const held = session.pending
          session.pending = null
          swallow = true
          const line = held.line
          chain = chain.then(() => handle(arm, session, line, body))
          continue
        }
        if (swallow) {
          if (buffer.length === 0) return
          if (buffer[0] === 0x0a) {
            buffer = buffer.subarray(1)
          } else if (buffer[0] === 0x0d) {
            if (buffer.length < 2) return
            if (buffer[1] === 0x0a) buffer = buffer.subarray(2)
          }
          swallow = false
          continue
        }
        const nl = buffer.indexOf('\n')
        if (nl === -1) return
        const line = buffer.subarray(0, nl).toString('utf8')
        buffer = buffer.subarray(nl + 1)
        const literal = /\{(\d+)(\+?)\}\r?$/.exec(line)
        if (literal !== null) {
          session.pending = { need: Number(literal[1]), chunks: [], line }
          // A synchronising literal (no `+`) needs the continuation before the
          // client will send anything. LITERAL+ is advertised, so most clients
          // send `{n+}` and never wait, but mirage's Python IMAP client does not.
          if (literal[2] !== '+') write(session, '+ ready for literal data')
          continue
        }
        chain = chain.then(() => handle(arm, session, line, null))
      }
    })
    socket.on('error', () => {
      socket.destroy()
    })
  })
  return new Promise((resolve) => {
    server.listen(port, bindHost(), () => {
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('imap: no port')
      resolve({
        server,
        port: address.port,
        close: async () => {
          // The destroy is what makes the close callback fire: without it
          // teardown runs to the client's own idle timeout, which made the
          // selftest take three minutes and would make a harness look hung.
          // `closeAllConnections` is http.Server's, not net.Server's, so
          // calling it here threw instead -- invisible while the only caller
          // was a signal handler on its way out of the process.
          await new Promise<void>((done) => {
            server.close(() => {
              done()
            })
            for (const socket of open) socket.destroy()
            open.clear()
          })
        },
      })
    })
  })
}

async function handle(
  arm: MailBackend,
  session: Session,
  line: string,
  literal: Buffer | null,
): Promise<void> {
  if (session.sasl !== null) {
    const { tag, mechanism, refused } = session.sasl
    session.sasl = null
    if (refused !== null) {
      write(session, `${tag} NO ${refused}`)
      return
    }
    await authenticate(arm, session, tag, mechanism, line.trim())
    return
  }
  if (session.idle !== null) {
    const tag = session.idle
    session.idle = null
    write(
      session,
      line.trim().toUpperCase() === 'DONE'
        ? `${tag} OK IDLE completed.`
        : `${tag} BAD IDLE ends with DONE`,
    )
    return
  }
  const cmd = parseCommand(line, literal)
  if (cmd === null) {
    write(session, '* BAD missing command')
    return
  }
  try {
    await dispatch(arm, session, cmd, line)
  } catch (err: unknown) {
    // A protocol error is answered on the wire and never thrown out of the
    // connection: a fake that drops the socket on a bad key looks to the client
    // exactly like a server that crashed.
    const message = err instanceof Error ? err.message : String(err)
    write(session, `${cmd.tag} NO ${message}`)
  }
}

async function dispatch(
  arm: MailBackend,
  session: Session,
  cmd: Command,
  line: string,
): Promise<void> {
  const { tag, name, args } = cmd
  if (name === 'CAPABILITY') {
    write(session, `* CAPABILITY ${arm.voice.capabilities}`)
    write(session, `${tag} OK CAPABILITY completed`)
    return
  }
  if (name === 'NOOP') {
    write(session, `${tag} OK NOOP completed`)
    return
  }
  if (name === 'LOGOUT') {
    write(session, `* BYE ${arm.name} signing off`)
    write(session, `${tag} OK LOGOUT completed`)
    session.socket.end()
    return
  }
  if (name === 'ID') {
    write(session, `* ID ("name" "${arm.name.replaceAll(' ', '-')}")`)
    write(session, `${tag} OK ID completed`)
    return
  }
  if (name === 'ENABLE') {
    write(session, `${tag} OK ENABLE completed`)
    return
  }
  if (name === 'NAMESPACE') {
    write(session, '* NAMESPACE (("" "/")) NIL NIL')
    write(session, `${tag} OK NAMESPACE completed`)
    return
  }
  if (name === 'LOGIN') {
    await login(arm, session, tag, args)
    return
  }
  if (name === 'AUTHENTICATE') {
    const mechanism = (args[0] ?? '').toUpperCase()
    if (!MECHANISMS.has(mechanism)) {
      write(session, `${tag} NO unsupported authentication mechanism ${args[0] ?? ''}`)
      return
    }
    // A client without SASL-IR sends the credentials on the next line, after
    // the continuation.
    if (args[1] === undefined) {
      session.sasl = { tag, mechanism, refused: null }
      write(session, '+ ')
      return
    }
    await authenticate(arm, session, tag, mechanism, args[1])
    return
  }
  if (session.state === 'unauth') {
    write(session, `${tag} NO command ${name} illegal in state NOAUTH`)
    return
  }
  if (name === 'LIST' || name === 'LSUB') {
    await list(arm, session, tag)
    return
  }
  if (name === 'STATUS') {
    await status(arm, session, tag, args)
    return
  }
  if (name === 'CREATE') {
    await create(arm, session, tag, args)
    return
  }
  if (name === 'DELETE') {
    await remove(arm, session, tag, args)
    return
  }
  if (name === 'SELECT' || name === 'EXAMINE') {
    await select(arm, session, tag, args, name === 'EXAMINE')
    return
  }
  if (name === 'APPEND') {
    await append(arm, session, tag, args, cmd.literal)
    return
  }
  if (name === 'CLOSE') {
    // RFC 3501: CLOSE after EXAMINE returns to authenticated WITHOUT the
    // implicit expunge, because read-only means the permanent state holds.
    if (session.state === 'selected' && !session.readOnly) {
      await expungeDeleted(arm, session)
    }
    session.state = 'auth'
    session.mailbox = ''
    write(session, `${tag} OK CLOSE completed`)
    return
  }
  if (name === 'UNSELECT') {
    session.state = 'auth'
    session.mailbox = ''
    write(session, `${tag} OK UNSELECT completed`)
    return
  }
  if (name === 'IDLE' && advertises(arm, 'IDLE')) {
    // RFC 2177: the server holds the command open until the client's DONE.
    // Nothing arrives here meanwhile, so the wait has nothing to report.
    session.idle = tag
    write(session, '+ IDLE accepted, awaiting DONE command.')
    return
  }
  const uidMode = name === 'UID'
  const verb = uidMode ? (args[0] ?? '').toUpperCase() : name
  if (
    session.state !== 'selected' &&
    ['SEARCH', 'FETCH', 'STORE', 'COPY', 'MOVE', 'EXPUNGE'].includes(verb)
  ) {
    write(session, `${tag} NO command ${verb} illegal in state AUTH`)
    return
  }
  // EXAMINE announced READ-ONLY, and RFC 3501 means it: no change to the
  // mailbox's permanent state is permitted. COPY stays legal because it
  // writes the target mailbox, not the selected one; MOVE takes the message
  // out of the selected one.
  if (
    session.state === 'selected' &&
    session.readOnly &&
    ['STORE', 'MOVE', 'EXPUNGE'].includes(verb)
  ) {
    write(session, `${tag} NO ${verb} refused: mailbox is opened READ-ONLY`)
    return
  }
  if (verb === 'SEARCH') {
    await search(arm, session, tag, rawArgs(line, uidMode ? 'SEARCH' : name), uidMode)
    return
  }
  if (verb === 'FETCH') {
    await fetch(arm, session, tag, uidMode ? args.slice(1) : args, uidMode)
    return
  }
  if (verb === 'STORE') {
    await store(arm, session, tag, uidMode ? args.slice(1) : args, uidMode)
    return
  }
  if (verb === 'COPY') {
    await copy(arm, session, tag, uidMode ? args.slice(1) : args, uidMode)
    return
  }
  if (verb === 'MOVE' && advertises(arm, 'MOVE')) {
    await move(arm, session, tag, uidMode ? args.slice(1) : args, uidMode)
    return
  }
  if (verb === 'EXPUNGE') {
    // RFC 4315: UID EXPUNGE removes only the \Deleted messages its uid set
    // names, and the set is REQUIRED; a bare EXPUNGE removes them all.
    const uidSet = args[1] ?? ''
    if (uidMode && uidSet === '') {
      write(session, `${tag} BAD UID EXPUNGE takes a uid set`)
      return
    }
    await expungeDeleted(arm, session, uidMode ? uidSet : null)
    write(session, `${tag} OK EXPUNGE completed`)
    return
  }
  write(session, `${tag} BAD unsupported command ${name}`)
}

// PLAIN carries `authzid NUL user NUL password`; XOAUTH2 carries
// `user=<user> ^A auth=Bearer <token> ^A ^A`, and its token is read where
// PLAIN's password is. Where the voice has a challenge, a refused XOAUTH2 token
// is answered with it first, and its NO waits for the client's empty line.
async function authenticate(
  arm: MailBackend,
  session: Session,
  tag: string,
  mechanism: string,
  blob: string,
): Promise<void> {
  const text = Buffer.from(blob, 'base64').toString('utf8')
  if (mechanism === 'PLAIN') {
    const [, user, pass] = text.split('\0')
    await login(arm, session, tag, [user ?? '', pass ?? ''], 'PLAIN')
    return
  }
  const fields = new Map(
    text
      .split('\x01')
      .filter((field) => field.includes('='))
      .map((field) => [field.slice(0, field.indexOf('=')), field.slice(field.indexOf('=') + 1)]),
  )
  const bearer = /^Bearer (\S+)$/.exec(fields.get('auth') ?? '')
  const refused = await signIn(arm, session, fields.get('user') ?? '', bearer?.[1] ?? '', 'XOAUTH2')
  if (refused === null) {
    write(session, `${tag} OK [CAPABILITY ${arm.voice.capabilities}] AUTHENTICATE completed`)
    return
  }
  const refusal = arm.voice.imapRefusal('AUTHENTICATE', refused)
  const challenge = arm.voice.xoauth2Challenge
  if (challenge === null) {
    write(session, `${tag} NO ${refusal}`)
    return
  }
  session.sasl = { tag, mechanism, refused: refusal }
  write(session, `+ ${challenge}`)
}

async function login(
  arm: MailBackend,
  session: Session,
  tag: string,
  args: string[],
  mechanism: Mechanism = 'LOGIN',
): Promise<void> {
  const user = args[0] ?? ''
  const pass = args[1] ?? ''
  if (user === '' || pass === '') {
    write(session, `${tag} BAD LOGIN takes a username and a password`)
    return
  }
  const refused = await signIn(arm, session, user, pass, mechanism)
  if (refused !== null) {
    const command = mechanism === 'LOGIN' ? 'LOGIN' : 'AUTHENTICATE'
    write(session, `${tag} NO ${arm.voice.imapRefusal(command, refused)}`)
    return
  }
  write(session, `${tag} OK [CAPABILITY ${arm.voice.capabilities}] LOGIN completed`)
}

// The session signed in as the identity the backend's rule finds for `user`
// and `secret`, a password or a bearer token alike; the refusal's text when
// it finds none, null when it does.
async function signIn(
  arm: MailBackend,
  session: Session,
  user: string,
  secret: string,
  mechanism: Mechanism,
): Promise<string | null> {
  const found = await arm.signIn(user, secret, mechanism)
  if (typeof found === 'string') return found
  session.run = found.run
  session.tenant = found.tenant
  session.user = found.user
  session.state = 'auth'
  return null
}

function quoted(name: string): string {
  return `"${name.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

async function list(arm: MailBackend, session: Session, tag: string): Promise<void> {
  const boxes = await arm.store.mailboxesOf(arm.sql(session.run), session.tenant)
  const names = new Set(boxes.map((box) => box.name))
  const parents = new Set<string>()
  for (const box of boxes) {
    // A parent that exists only as a path holds no mail, so hierarchical
    // servers list it \\Noselect; a parent that is a mailbox of its own (an
    // Outlook folder holding mail and folders) is listed once, as itself.
    const parent = box.name.includes('/') ? box.name.slice(0, box.name.lastIndexOf('/')) : null
    if (parent !== null && !names.has(parent) && !parents.has(parent)) {
      parents.add(parent)
      write(session, `* LIST (\\Noselect \\HasChildren) "/" ${quoted(parent)}`)
    }
    const children = boxes.some((one) => one.name.startsWith(`${box.name}/`))
    write(
      session,
      `* LIST (${children ? '\\HasChildren' : '\\HasNoChildren'}) "/" ${quoted(box.name)}`,
    )
  }
  write(session, `${tag} OK LIST completed`)
}

async function status(
  arm: MailBackend,
  session: Session,
  tag: string,
  args: string[],
): Promise<void> {
  const name = canonicalName(args[0] ?? '')
  const box = await arm.store.mailboxOf(arm.sql(session.run), session.tenant, name)
  if (box === null) {
    write(session, `${tag} NO [TRYCREATE] no such mailbox`)
    return
  }
  const rows = await arm.store.messagesOf(arm.sql(session.run), session.tenant, name)
  const unseen = rows.filter((one) => !one.flags.split(' ').includes('\\Seen')).length
  const values: Record<string, number> = {
    MESSAGES: rows.length,
    RECENT: 0,
    UIDNEXT: box.uidNext,
    UIDVALIDITY: box.uidValidity,
    UNSEEN: unseen,
  }
  const wanted = args.filter((one) => one in values)
  const asked = wanted.length > 0 ? wanted : Object.keys(values)
  const rendered = asked.map((k) => `${k} ${String(values[k] ?? 0)}`).join(' ')
  write(session, `* STATUS ${quoted(name)} (${rendered})`)
  write(session, `${tag} OK STATUS completed`)
}

async function create(
  arm: MailBackend,
  session: Session,
  tag: string,
  args: string[],
): Promise<void> {
  const name = canonicalName(args[0] ?? '')
  await queue.enqueue(session.run, async () => {
    if ((await arm.store.mailboxOf(arm.sql(session.run), session.tenant, name)) !== null) {
      write(session, `${tag} NO mailbox already exists`)
      return
    }
    await arm.store.createMailbox(arm.sql(session.run), session.tenant, name)
    write(session, `${tag} OK CREATE completed`)
  })
}

async function remove(
  arm: MailBackend,
  session: Session,
  tag: string,
  args: string[],
): Promise<void> {
  const name = canonicalName(args[0] ?? '')
  if (name === INBOX) {
    write(session, `${tag} NO cannot delete INBOX`)
    return
  }
  await queue.enqueue(session.run, async () => {
    if ((await arm.store.mailboxOf(arm.sql(session.run), session.tenant, name)) === null) {
      write(session, `${tag} NO no such mailbox`)
      return
    }
    const refusal = await arm.store.deleteRefusal?.(arm.sql(session.run), session.tenant, name)
    if (refusal !== undefined && refusal !== null) {
      write(session, `${tag} NO ${refusal}`)
      return
    }
    await arm.store.deleteMailbox(arm.sql(session.run), session.tenant, name)
    if (session.mailbox === name) {
      session.state = 'auth'
      session.mailbox = ''
    }
    write(session, `${tag} OK DELETE completed`)
  })
}

async function select(
  arm: MailBackend,
  session: Session,
  tag: string,
  args: string[],
  readOnly: boolean,
): Promise<void> {
  const name = canonicalName(args[0] ?? '')
  const box = await arm.store.mailboxOf(arm.sql(session.run), session.tenant, name)
  if (box === null) {
    // The state is left where it was. A SELECT that fails and still moves the
    // session to `selected` makes the NEXT command answer against whatever was
    // selected before, which reads as the mailbox having the wrong contents.
    write(session, `${tag} NO [TRYCREATE] no such mailbox`)
    return
  }
  const rows = await arm.store.messagesOf(arm.sql(session.run), session.tenant, name)
  // \Recent is never set: this fake has no session-scoped arrival state and
  // every consumer reads \Seen.
  const { flags, keywords } = arm.voice
  write(session, `* FLAGS (${flags})`)
  write(session, `* OK [PERMANENTFLAGS (${flags}${keywords ? ' \\*' : ''})] flags permitted`)
  write(session, `* ${String(rows.length)} EXISTS`)
  write(session, '* 0 RECENT')
  write(session, `* OK [UIDVALIDITY ${String(box.uidValidity)}] uid validity`)
  write(session, `* OK [UIDNEXT ${String(box.uidNext)}] next uid`)
  session.state = 'selected'
  session.mailbox = name
  session.readOnly = readOnly
  write(session, `${tag} OK [${readOnly ? 'READ-ONLY' : 'READ-WRITE'}] SELECT completed`)
}

async function loaded(arm: MailBackend, session: Session): Promise<SearchMsg[]> {
  return withSequence(
    await arm.store.messagesOf(arm.sql(session.run), session.tenant, session.mailbox),
  )
}

async function search(
  arm: MailBackend,
  session: Session,
  tag: string,
  raw: string,
  uidMode: boolean,
): Promise<void> {
  let hits: SearchMsg[]
  try {
    hits = searchMessages(raw, await loaded(arm, session))
  } catch (err: unknown) {
    if (!(err instanceof SearchError)) throw err
    write(session, `${tag} BAD ${err.message}`)
    return
  }
  const ids = hits.map((one) => String(uidMode ? one.uid : one.seq))
  write(session, `* SEARCH${ids.length === 0 ? '' : ` ${ids.join(' ')}`}`)
  write(session, `${tag} OK SEARCH completed`)
}

// The FETCH items every consumer here asks for, and no more. Mirage's clients
// fetch the whole message and parse the MIME themselves; ENVELOPE and
// BODYSTRUCTURE are what real himalaya lists with. The header block alone
// (BODY[HEADER]) names a search hit's file without the body.
function fetchItem(item: string, msg: SearchMsg): string | null {
  const key = item.toUpperCase()
  if (key === 'UID') return `UID ${String(msg.uid)}`
  if (key === 'FLAGS') return `FLAGS (${msg.flags.join(' ')})`
  if (key === 'INTERNALDATE') return `INTERNALDATE "${internalDateOf(msg.internalDate)}"`
  if (key === 'RFC822.SIZE') return `RFC822.SIZE ${String(msg.source.length)}`
  if (key === 'ENVELOPE') return `ENVELOPE ${envelopeOf(msg.source)}`
  if (key === 'BODYSTRUCTURE') return `BODYSTRUCTURE ${structureOf(msg.source)}`
  return null
}

function nstring(value: string | null): string {
  return value === null ? 'NIL' : quoted(value)
}

function headerField(head: string, name: string): string | null {
  for (const line of head.split('\r\n')) {
    const at = line.indexOf(':')
    if (at > 0 && line.slice(0, at).toLowerCase() === name) return line.slice(at + 1).trim()
  }
  return null
}

function addressList(value: string | null): string {
  if (value === null || value === '') return 'NIL'
  const entries = value.split(',').map((raw) => {
    const trimmed = raw.trim()
    const open = trimmed.lastIndexOf('<')
    const email = open < 0 ? trimmed : trimmed.slice(open + 1, trimmed.lastIndexOf('>'))
    const name = open < 0 ? '' : trimmed.slice(0, open).trim().replace(/^"|"$/g, '')
    const [mailbox, host] = email.split('@')
    return `(${nstring(name === '' ? null : name)} NIL ${nstring(mailbox ?? '')} ${nstring(host ?? '')})`
  })
  return `(${entries.join('')})`
}

function envelopeOf(source: Buffer): string {
  const end = source.indexOf('\r\n\r\n')
  const head = source
    .subarray(0, end < 0 ? source.length : end)
    .toString('latin1')
    .replace(/\r\n[ \t]+/g, ' ')
  const field = (name: string): string | null => headerField(head, name)
  const from = addressList(field('from'))
  const sender = field('sender') === null ? from : addressList(field('sender'))
  const replyTo = field('reply-to') === null ? from : addressList(field('reply-to'))
  return `(${[
    nstring(field('date')),
    nstring(field('subject')),
    from,
    sender,
    replyTo,
    addressList(field('to')),
    addressList(field('cc')),
    addressList(field('bcc')),
    nstring(field('in-reply-to')),
    nstring(field('message-id')),
  ].join(' ')})`
}

function structureOf(source: Buffer): string {
  const leaf = (disposition: string | null, name: string | null): string => {
    const parameters =
      disposition === null
        ? 'NIL'
        : `(${quoted(disposition)} (${quoted('filename')} ${nstring(name)}))`
    return `(${quoted('text')} ${quoted('plain')} (${quoted('charset')} ${quoted('utf-8')}) NIL NIL ${quoted('base64')} 4 1 NIL ${parameters} NIL NIL)`
  }
  const named = [
    ...source.toString('latin1').matchAll(/Content-Disposition: (\w+); filename="([^"]*)"/g),
  ]
  if (named.length === 0) return leaf(null, null)
  const parts = named.map((match) => leaf(match[1] ?? '', match[2] ?? ''))
  return `(${leaf(null, null)}${parts.join('')} ${quoted('mixed')} (${quoted('boundary')} ${quoted('integ-mime-boundary')}) NIL NIL NIL)`
}

const BODY_ITEM = /^(BODY(?:\.PEEK)?\[\]|RFC822(?:\.TEXT)?)$/i
const HEADER_ITEM = /^BODY(?:\.PEEK)?\[HEADER\]$/i

// RFC 3501's header part: every byte up to and including the blank line that
// ends the header, or the whole message when it has no body.
function headerOf(source: Buffer): Buffer {
  const end = source.indexOf('\r\n\r\n')
  return end < 0 ? source : source.subarray(0, end + 4)
}

// The value a bare `*` in a sequence set resolves to (RFC 3501: the largest
// number in use), in whichever numbering the command runs under.
function highest(rows: { seq: number; uid: number }[], uidMode: boolean): number {
  return rows.reduce((top, one) => Math.max(top, uidMode ? one.uid : one.seq), 0)
}

async function fetch(
  arm: MailBackend,
  session: Session,
  tag: string,
  args: string[],
  uidMode: boolean,
): Promise<void> {
  const set = args[0] ?? ''
  const items = args.slice(1).filter((one) => one !== '(' && one !== ')')
  const rows = await loaded(arm, session)
  const top = highest(rows, uidMode)
  const wanted = rows.filter((one) => inSet(set, uidMode ? one.uid : one.seq, top))
  // A UID FETCH always reports the UID even when the client did not ask, which
  // is RFC 3501's own rule and what lets imapflow match a response to a request.
  const asked =
    uidMode && !items.some((one) => one.toUpperCase() === 'UID') ? ['UID', ...items] : items
  for (const msg of wanted) {
    const parts: string[] = []
    let body: Buffer | null = null
    let bodyKey = ''
    for (const item of asked) {
      const simple = fetchItem(item, msg)
      if (simple !== null) {
        parts.push(simple)
        continue
      }
      if (BODY_ITEM.test(item)) {
        bodyKey = item.toUpperCase().startsWith('RFC822') ? 'RFC822' : 'BODY[]'
        body = msg.source
        continue
      }
      if (HEADER_ITEM.test(item)) {
        bodyKey = 'BODY[HEADER]'
        body = headerOf(msg.source)
        continue
      }
      write(session, `${tag} BAD unsupported fetch item ${item}`)
      return
    }
    // The literal goes LAST and its length prefix is written on the same line
    // as everything before it, because a client reads exactly `{n}` bytes and
    // then keeps parsing the same response: anything emitted after the literal
    // lands where a naive parser is not looking. The python client orders its
    // request the same way for the same reason.
    if (body === null) {
      write(session, `* ${String(msg.seq)} FETCH (${parts.join(' ')})`)
      continue
    }
    const head = parts.length === 0 ? '' : `${parts.join(' ')} `
    session.socket.write(
      `* ${String(msg.seq)} FETCH (${head}${bodyKey} {${String(body.length)}}\r\n`,
    )
    session.socket.write(body)
    session.socket.write(')\r\n')
  }
  write(session, `${tag} OK FETCH completed`)
}

const FLAG_OPS = /^([+-]?)FLAGS(\.SILENT)?$/i

async function store(
  arm: MailBackend,
  session: Session,
  tag: string,
  args: string[],
  uidMode: boolean,
): Promise<void> {
  const set = args[0] ?? ''
  const op = FLAG_OPS.exec(args[1] ?? '')
  if (op === null) {
    write(session, `${tag} BAD unsupported store item ${args[1] ?? ''}`)
    return
  }
  const silent = op[2] !== undefined
  const given = args.slice(2).filter((one) => one !== '(' && one !== ')')
  // A server that keeps no keywords refuses one rather than dropping it, as
  // Exchange does.
  const kept = new Set(arm.voice.flags.toLowerCase().split(' '))
  if (!arm.voice.keywords && given.some((one) => !kept.has(one.toLowerCase()))) {
    write(session, `${tag} BAD Command Argument Error. 11`)
    return
  }
  await queue.enqueue(session.run, async () => {
    const rows = await loaded(arm, session)
    const top = highest(rows, uidMode)
    for (const msg of rows) {
      if (!inSet(set, uidMode ? msg.uid : msg.seq, top)) continue
      const before = new Set(msg.flags)
      if (op[1] === '+') for (const f of given) before.add(f)
      else if (op[1] === '-') for (const f of given) before.delete(f)
      else {
        before.clear()
        for (const f of given) before.add(f)
      }
      const next = [...before]
      await arm.store.setFlags(arm.sql(session.run), session.tenant, session.mailbox, msg.uid, next)
      if (!silent) {
        write(
          session,
          `* ${String(msg.seq)} FETCH (${uidMode ? `UID ${String(msg.uid)} ` : ''}FLAGS (${next.join(' ')}))`,
        )
      }
    }
    write(session, `${tag} OK STORE completed`)
  })
}

async function copy(
  arm: MailBackend,
  session: Session,
  tag: string,
  args: string[],
  uidMode: boolean,
): Promise<void> {
  const set = args[0] ?? ''
  const target = canonicalName(args[1] ?? '')
  await queue.enqueue(session.run, async () => {
    const box = await arm.store.mailboxOf(arm.sql(session.run), session.tenant, target)
    if (box === null) {
      write(session, `${tag} NO [TRYCREATE] no such mailbox`)
      return
    }
    const rows = await loaded(arm, session)
    const top = highest(rows, uidMode)
    const sources: number[] = []
    const copies: number[] = []
    for (const msg of rows) {
      if (!inSet(set, uidMode ? msg.uid : msg.seq, top)) continue
      sources.push(msg.uid)
      copies.push(
        await arm.store.appendMessage(
          arm.sql(session.run),
          session.tenant,
          target,
          msg.source,
          msg.flags,
          msg.internalDate,
        ),
      )
    }
    // RFC 4315's report of what was copied, which is how a client counts them.
    const copied =
      sources.length === 0
        ? ''
        : `[COPYUID ${String(box.uidValidity)} ${sources.join(',')} ${copies.join(',')}] `
    write(session, `${tag} OK ${copied}COPY completed`)
  })
}

// RFC 6851: each message leaves the selected mailbox for the target as itself.
// The copy is reported first, then each source by sequence number, highest
// first, for the renumbering reason EXPUNGE reports that way.
async function move(
  arm: MailBackend,
  session: Session,
  tag: string,
  args: string[],
  uidMode: boolean,
): Promise<void> {
  const set = args[0] ?? ''
  const target = canonicalName(args[1] ?? '')
  const moveMessage = arm.store.moveMessage
  if (moveMessage === undefined) {
    write(session, `${tag} BAD unsupported command MOVE`)
    return
  }
  await queue.enqueue(session.run, async () => {
    const db = arm.sql(session.run)
    const box = await arm.store.mailboxOf(db, session.tenant, target)
    if (box === null) {
      write(session, `${tag} NO [TRYCREATE] no such mailbox`)
      return
    }
    const rows = await loaded(arm, session)
    const top = highest(rows, uidMode)
    const moving = rows.filter((msg) => inSet(set, uidMode ? msg.uid : msg.seq, top))
    const copies: number[] = []
    for (const msg of moving) {
      copies.push(await moveMessage(db, session.tenant, session.mailbox, msg.uid, target))
    }
    if (moving.length > 0) {
      const sources = moving.map((msg) => msg.uid).join(',')
      write(session, `* OK [COPYUID ${String(box.uidValidity)} ${sources} ${copies.join(',')}]`)
    }
    for (const msg of [...moving].reverse()) write(session, `* ${String(msg.seq)} EXPUNGE`)
    write(session, `${tag} OK MOVE completed`)
  })
}

async function append(
  arm: MailBackend,
  session: Session,
  tag: string,
  args: string[],
  literal: Buffer | null,
): Promise<void> {
  if (literal === null) {
    write(session, `${tag} BAD APPEND needs a literal`)
    return
  }
  const mailbox = canonicalName(args[0] ?? '')
  // Between the mailbox and the literal come an optional flag list and an
  // optional date, in that order and either or both absent. They are told
  // apart by shape rather than by position: a flag begins with a backslash and
  // a date does not.
  const rest = args.slice(1).filter((one) => one !== '(' && one !== ')' && !one.startsWith('{'))
  const flags = rest.filter((one) => one.startsWith('\\'))
  const dated = rest.find((one) => !one.startsWith('\\') && /^\d/.test(one))
  const when = dated === undefined ? Number.NaN : parseInternalDate(dated)
  await queue.enqueue(session.run, async () => {
    const box = await arm.store.mailboxOf(arm.sql(session.run), session.tenant, mailbox)
    if (box === null) {
      write(session, `${tag} NO [TRYCREATE] no such mailbox`)
      return
    }
    const uid = await arm.store.appendMessage(
      arm.sql(session.run),
      session.tenant,
      mailbox,
      literal,
      flags,
      Number.isNaN(when) ? arm.nowMs(session) : when,
    )
    // UIDPLUS, which is why it is advertised: the seeder needs to know what UID
    // it just wrote without listing the mailbox again.
    write(
      session,
      `${tag} OK [APPENDUID ${String(box.uidValidity)} ${String(uid)}] APPEND completed`,
    )
  })
}

// EXPUNGE removes every \Deleted message and reports each one by SEQUENCE
// NUMBER, highest first. Highest first is not a detail: each report renumbers
// the messages after it, so ascending order tells the client to remove the
// wrong ones. A UID EXPUNGE narrows the sweep to its uid set, so a \Deleted
// message the client deliberately left out survives; null means the bare
// verb (and CLOSE's implicit sweep), which spares nothing.
async function expungeDeleted(
  arm: MailBackend,
  session: Session,
  uidSet: string | null = null,
): Promise<void> {
  await queue.enqueue(session.run, async () => {
    const rows = await loaded(arm, session)
    const top = highest(rows, true)
    const doomed = rows.filter(
      (one) => one.flags.includes('\\Deleted') && (uidSet === null || inSet(uidSet, one.uid, top)),
    )
    for (const msg of [...doomed].reverse()) {
      await arm.store.removeMessage(arm.sql(session.run), session.tenant, session.mailbox, msg.uid)
      write(session, `* ${String(msg.seq)} EXPUNGE`)
    }
  })
}

export { DEFAULT_MAILBOXES }
