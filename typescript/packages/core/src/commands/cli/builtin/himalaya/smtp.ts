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

import { Buffer } from 'buffer'
import { DEFAULT_TIMEOUT } from '../../../../core/api/constants.ts'
import { judgeSocket } from '../../../../io/web/network.ts'
import { missingPeer } from '../../../../utils/optional_peer.ts'
import type * as Nodemailer from 'nodemailer'
import { parseRfc822 } from '../../../../core/email/_parse.ts'
import { accessTokenOf, type EmailConfig } from '../../../../core/email/config.ts'
import { parseAddresses } from '../../../../core/email/mime.ts'
import { concat } from '../../../../stdlib/bytes.ts'

const IMPLICIT_TLS_PORT = 465
const LF = 0x0a

/**
 * Pushes an RFC 5322 message through the account's SMTP path.
 *
 * Sending lives with the CLI rather than in core/email because the email
 * mount is read-only: no filesystem operation reaches SMTP, and himalaya
 * is the only thing that sends. Returns the parsed message so callers can
 * report its headers.
 */
export async function sendRaw(
  config: EmailConfig,
  raw: Uint8Array,
): ReturnType<typeof parseRfc822> {
  // An edge isolate opens the socket past its fetch guard, so the network
  // rule is asked here; elsewhere this is a no-op.
  judgeSocket(config.smtpHost, config.smtpPort)
  const accessToken = await accessTokenOf(config)
  const mod = (await import('nodemailer').catch(
    missingPeer({ feature: 'himalaya message send', packageName: 'nodemailer' }),
  )) as unknown as typeof Nodemailer
  // Port 465 speaks TLS from its first byte (RFC 8314's implicit TLS); with
  // secure false nodemailer connects in plaintext and upgrades when the server
  // advertises STARTTLS. Mirrors Python's send_raw. An account with an access
  // token signs in with AUTH XOAUTH2 with the token asked for at this send, and
  // a bearer token goes out only after STARTTLS (requireTLS refuses a server
  // that does not take it) unless the account turned TLS off.
  const timeoutMs = (config.timeout ?? DEFAULT_TIMEOUT) * 1000
  const secure = config.smtpPort === IMPLICIT_TLS_PORT
  const transporter = mod.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure,
    requireTLS: accessToken !== null && config.useSsl && !secure,
    auth:
      accessToken === null
        ? { user: config.username, pass: config.password ?? '' }
        : { type: 'OAuth2', user: config.username, accessToken },
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
  })
  const parsed = await parseRfc822(raw)
  const { message, blind } = blindCopies(raw)
  const recipients = [
    ...parsed.to.map((entry) => entry.email),
    ...parsed.cc.map((entry) => entry.email),
    ...blind,
  ].filter((email) => email !== '')
  // nodemailer does not read the envelope out of a raw message, so the
  // recipients have to be handed over explicitly.
  await transporter.sendMail({
    raw: Buffer.from(message),
    envelope: { from: parsed.from.email || config.username, to: recipients },
  })
  return parsed
}

/**
 * A message as it goes out, without its Bcc and Resent-Bcc headers, and the
 * addresses Bcc names: they ride the envelope, the way an MTA would have it.
 * Every byte that stays is the one given, whatever charset the body is in.
 * Python's aiosmtplib does both for a parsed message.
 */
export function blindCopies(raw: Uint8Array): { message: Uint8Array; blind: string[] } {
  const kept: Uint8Array[] = []
  const headers: string[] = []
  let dropping = false
  let naming = false
  let at = 0
  while (at < raw.length) {
    const newline = raw.indexOf(LF, at)
    const end = newline === -1 ? raw.length : newline + 1
    const line = raw.subarray(at, end)
    const text = new TextDecoder().decode(line)
    // Only an empty line ends the headers: one of blanks continues the last.
    if (text === '\n' || text === '\r\n') break
    if (!/^[ \t]/.test(text)) {
      dropping = /^(resent-)?bcc[ \t]*:/i.test(text)
      naming = dropping && /^bcc/i.test(text)
      if (naming) headers.push('')
    }
    if (naming) headers.push((headers.pop() ?? '') + text)
    if (!dropping) kept.push(line)
    at = end
  }
  const blind = headers
    .flatMap((header) => parseAddresses(header.slice(header.indexOf(':') + 1).trim()))
    .flatMap((entry) => entry.address ?? [])
  return { message: concat([...kept, raw.subarray(at)]), blind }
}
