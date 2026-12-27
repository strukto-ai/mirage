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

const IMPLICIT_TLS_PORT = 465

// A password account's transporter, kept per config; an account with an access
// token takes a transporter per send, signed in with the token asked for then.
const transporterCache = new WeakMap<EmailConfig, Nodemailer.Transporter>()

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
  let transporter = accessToken === null ? transporterCache.get(config) : undefined
  if (transporter === undefined) {
    const mod = (await import('nodemailer').catch(
      missingPeer({ feature: 'himalaya message send', packageName: 'nodemailer' }),
    )) as unknown as typeof Nodemailer
    // Port 465 speaks TLS from its first byte (RFC 8314's implicit TLS);
    // with secure false nodemailer connects in plaintext and upgrades when
    // the server advertises STARTTLS. Mirrors Python's send_raw. An access
    // token signs in with AUTH XOAUTH2, and a bearer token goes out only after
    // STARTTLS (requireTLS refuses a server that does not take it) unless the
    // account turned TLS off.
    const timeoutMs = (config.timeout ?? DEFAULT_TIMEOUT) * 1000
    const secure = config.smtpPort === IMPLICIT_TLS_PORT
    transporter = mod.createTransport({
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
    if (accessToken === null) transporterCache.set(config, transporter)
  }
  const parsed = await parseRfc822(raw)
  const recipients = [
    ...parsed.to.map((entry) => entry.email),
    ...parsed.cc.map((entry) => entry.email),
    ...bccAddresses(raw),
  ].filter((email) => email !== '')
  // nodemailer does not read the envelope out of a raw message, so the
  // recipients have to be handed over explicitly. Bcc rides the envelope
  // and is stripped from the bytes, the way an MTA would.
  await transporter.sendMail({
    raw: Buffer.from(stripBcc(raw)),
    envelope: { from: parsed.from.email || config.username, to: recipients },
  })
  return parsed
}

/**
 * The Bcc header's addresses, read here rather than from ParsedRfc822:
 * Bcc never survives delivery, so it has no place in the rendered
 * message the mount serves.
 */
export function bccAddresses(raw: Uint8Array): string[] {
  const text = new TextDecoder().decode(raw)
  const split = text.search(/\r?\n\r?\n/)
  const head = split === -1 ? text : text.slice(0, split)
  const found: string[] = []
  let collecting = false
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) {
      if (collecting) {
        const last = found.pop() ?? ''
        found.push(`${last} ${line.trim()}`)
      }
      continue
    }
    collecting = /^bcc:/i.test(line)
    if (collecting) found.push(line)
  }
  const addresses: string[] = []
  for (const line of found) {
    const value = line.replace(/^bcc:/i, '')
    for (const part of value.split(',')) {
      const angled = /<([^>]+)>/.exec(part)
      const email = (angled === null ? part : (angled[1] ?? '')).trim()
      if (email !== '') addresses.push(email)
    }
  }
  return addresses
}

/** Drops the Bcc header (and its folded continuation lines) from a message. */
export function stripBcc(raw: Uint8Array): Uint8Array {
  const text = new TextDecoder().decode(raw)
  const split = text.search(/\r?\n\r?\n/)
  if (split === -1) return raw
  const head = text.slice(0, split)
  const rest = text.slice(split)
  const kept: string[] = []
  let dropping = false
  for (const line of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(line)) {
      if (!dropping) kept.push(line)
      continue
    }
    dropping = /^bcc:/i.test(line)
    if (!dropping) kept.push(line)
  }
  return new TextEncoder().encode(kept.join('\r\n') + rest)
}
