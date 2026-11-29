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

import { describe, expect, it, vi } from 'vitest'
import { buildEmailConfig } from '@struktoai/mirage-core/core/email/config'
import {
  bccAddresses,
  sendRaw,
  stripBcc,
} from '@struktoai/mirage-core/commands/cli/builtin/himalaya/smtp'

const transports = vi.hoisted((): Record<string, unknown>[] => [])

vi.mock('nodemailer', () => ({
  createTransport: (options: Record<string, unknown>) => {
    transports.push(options)
    return { sendMail: () => Promise.resolve({}) }
  },
}))

const ENC = new TextEncoder()
const DEC = new TextDecoder()

function message(...headerLines: string[]): Uint8Array {
  return ENC.encode(`${headerLines.join('\r\n')}\r\n\r\nthe body\r\n`)
}

// nodemailer's sendMail({raw}) does not read an envelope out of the
// message, so the recipients have to be lifted out by hand, and Bcc has
// to leave the bytes the way an MTA would drop it.
describe('bccAddresses', () => {
  it('finds a bare address', () => {
    expect(bccAddresses(message('To: a@x', 'Bcc: b@x'))).toEqual(['b@x'])
  })

  it('finds several, comma separated', () => {
    expect(bccAddresses(message('Bcc: b@x, c@x'))).toEqual(['b@x', 'c@x'])
  })

  it('unwraps an angle-bracketed display name', () => {
    expect(bccAddresses(message('Bcc: Bob <b@x>, c@x'))).toEqual(['b@x', 'c@x'])
  })

  it('follows a folded header onto its continuation line', () => {
    expect(bccAddresses(message('Bcc: b@x,', ' c@x'))).toEqual(['b@x', 'c@x'])
  })

  it('matches the header case-insensitively', () => {
    expect(bccAddresses(message('BCC: b@x'))).toEqual(['b@x'])
  })

  it('is empty when there is no Bcc', () => {
    expect(bccAddresses(message('To: a@x', 'Subject: hi'))).toEqual([])
  })

  it('does not mistake a body line for a header', () => {
    const raw = ENC.encode('To: a@x\r\n\r\nBcc: notaheader@x\r\n')
    expect(bccAddresses(raw)).toEqual([])
  })
})

describe('stripBcc', () => {
  it('removes the header while keeping the others and the body', () => {
    const out = DEC.decode(stripBcc(message('To: a@x', 'Bcc: b@x', 'Subject: hi')))
    expect(out).toBe('To: a@x\r\nSubject: hi\r\n\r\nthe body\r\n')
  })

  it('removes a folded header entirely, continuation lines included', () => {
    const out = DEC.decode(stripBcc(message('To: a@x', 'Bcc: b@x,', ' c@x', 'Subject: hi')))
    expect(out).toBe('To: a@x\r\nSubject: hi\r\n\r\nthe body\r\n')
  })

  it('keeps continuation lines that belong to a header it is keeping', () => {
    const out = DEC.decode(stripBcc(message('To: a@x,', ' d@x', 'Bcc: b@x')))
    expect(out).toBe('To: a@x,\r\n d@x\r\n\r\nthe body\r\n')
  })

  it('leaves a message with no Bcc untouched', () => {
    const raw = message('To: a@x', 'Subject: hi')
    expect(DEC.decode(stripBcc(raw))).toBe(DEC.decode(raw))
  })

  it('leaves a headers-only message untouched', () => {
    const raw = ENC.encode('To: a@x')
    expect(DEC.decode(stripBcc(raw))).toBe('To: a@x')
  })
})

function config(smtpPort: number): ReturnType<typeof buildEmailConfig> {
  return buildEmailConfig({
    imapHost: 'h',
    smtpHost: 'h',
    smtpPort,
    username: 'u',
    password: 'p',
  })
}

// Mirrors python's test_smtp.py: nodemailer's `secure` is implicit TLS,
// and with it off nodemailer upgrades when the server offers STARTTLS.
describe('sendRaw', () => {
  it('speaks TLS from the first byte on port 465', async () => {
    await sendRaw(config(465), message('From: a@x', 'To: b@x'))
    expect(transports.at(-1)).toMatchObject({ port: 465, secure: true })
  })

  it('signs in with XOAUTH2 for an access token, a transporter per send', async () => {
    const tokens = ['first', 'second']
    const config = buildEmailConfig({
      imapHost: 'h',
      smtpHost: 'h',
      username: 'u',
      accessToken: () => tokens.shift() ?? '',
    })
    await sendRaw(config, message('From: a@x', 'To: b@x'))
    expect(transports.at(-1)).toMatchObject({
      auth: { type: 'OAuth2', user: 'u', accessToken: 'first' },
    })
    await sendRaw(config, message('From: a@x', 'To: b@x'))
    expect(transports.at(-1)).toMatchObject({
      auth: { type: 'OAuth2', user: 'u', accessToken: 'second' },
    })
  })

  it('signs in with the password otherwise', async () => {
    await sendRaw(config(587), message('From: a@x', 'To: b@x'))
    expect(transports.at(-1)).toMatchObject({ auth: { user: 'u', pass: 'p' } })
  })

  it.each([25, 587, 2525])('upgrades with STARTTLS on port %i', async (port) => {
    await sendRaw(config(port), message('From: a@x', 'To: b@x'))
    expect(transports.at(-1)).toMatchObject({ port, secure: false, requireTLS: false })
  })

  // Twin of test_send_raw_sends_a_token_only_after_starttls.
  it.each([
    [587, true, true],
    [587, false, false],
    [465, true, false],
  ])('sends a token on port %i (useSsl %s) behind STARTTLS: %s', async (port, useSsl, required) => {
    const config = buildEmailConfig({
      imapHost: 'h',
      smtpHost: 'h',
      smtpPort: port,
      username: 'u',
      accessToken: 't',
      useSsl,
    })
    await sendRaw(config, message('From: a@x', 'To: b@x'))
    expect(transports.at(-1)).toMatchObject({ requireTLS: required })
  })
})
