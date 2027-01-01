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
import { EmailConfig } from '@struktoai/mirage-core/core/email/config'
import { blindCopies, sendRaw } from '@struktoai/mirage-core/commands/cli/builtin/himalaya/smtp'
import { concat } from '@struktoai/mirage-core/stdlib/bytes'
import { parseConfigWithSchema } from '@struktoai/mirage-core/vfs/secrets'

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

function sent(raw: Uint8Array): string {
  return DEC.decode(blindCopies(raw).message)
}

// nodemailer's sendMail({raw}) does not read an envelope out of the
// message, so the recipients have to be lifted out by hand, and Bcc has
// to leave the bytes the way an MTA would drop it.
describe('blindCopies', () => {
  it.each([
    ['a bare address', ['To: a@x', 'Bcc: b@x'], ['b@x']],
    ['several, comma separated', ['Bcc: b@x, c@x'], ['b@x', 'c@x']],
    ['one in angle brackets behind a name', ['Bcc: Bob <b@x>, c@x'], ['b@x', 'c@x']],
    ['a quoted name holding a comma', ['Bcc: "Doe, Jane" <j@x>, c@x'], ['j@x', 'c@x']],
    ['a header folded onto a second line', ['Bcc: b@x,', ' c@x'], ['b@x', 'c@x']],
    ['the header in any case', ['BCC: b@x'], ['b@x']],
    ['the header given twice', ['Bcc: b@x', 'To: a@x', 'bcc: c@x'], ['b@x', 'c@x']],
    ['one behind a line of blanks', ['Subject: hi', ' \t', 'Bcc: b@x'], ['b@x']],
    ['one folded over a line of blanks', ['Bcc: b@x,', ' \t', ' c@x'], ['b@x', 'c@x']],
    ['none without the header', ['To: a@x', 'Subject: hi'], []],
    ['none that only Resent-Bcc does', ['Bcc: b@x', 'Resent-Bcc: c@x,', ' d@x'], ['b@x']],
  ])('names %s', (_what, headers, blind) => {
    expect(blindCopies(message(...headers)).blind).toEqual(blind)
  })

  it('does not mistake a body line for a header', () => {
    const raw = ENC.encode('To: a@x\r\n\r\nBcc: notaheader@x\r\n')
    expect(blindCopies(raw)).toEqual({ message: raw, blind: [] })
  })

  it.each([
    ['the header alone', ['To: a@x', 'Bcc: b@x', 'Subject: hi'], ['To: a@x', 'Subject: hi']],
    [
      'its folded lines too',
      ['To: a@x', 'Bcc: b@x,', ' c@x', 'Subject: hi'],
      ['To: a@x', 'Subject: hi'],
    ],
    ['no fold of a header that stays', ['To: a@x,', ' d@x', 'Bcc: b@x'], ['To: a@x,', ' d@x']],
    ['the header behind a line of blanks', ['To: a@x', ' \t', 'Bcc: b@x'], ['To: a@x', ' \t']],
    [
      'Resent-Bcc and its folded lines',
      ['To: a@x', 'Resent-Bcc: b@x,', ' c@x', 'Subject: hi'],
      ['To: a@x', 'Subject: hi'],
    ],
  ])('drops %s', (_what, headers, left) => {
    expect(sent(message(...headers))).toBe(DEC.decode(message(...left)))
  })

  it('leaves a message of headers alone as it is', () => {
    expect(sent(ENC.encode('To: a@x'))).toBe('To: a@x')
  })

  // An 8-bit body in another charset is not UTF-8, so a message read as text
  // and written back would lose it.
  it('sends every other byte as it was given', () => {
    const body = Uint8Array.from([0xe9, 0x74, 0xe9, 0x0a, 0xff, 0x00])
    const head = ENC.encode('To: a@x\nContent-Type: text/plain; charset=iso-8859-1\n')
    const given = concat([head, ENC.encode('Bcc: b@x\n'), ENC.encode('\n'), body])
    expect(blindCopies(given).message).toEqual(concat([head, ENC.encode('\n'), body]))
  })
})

function config(smtpPort: number): EmailConfig {
  return parseConfigWithSchema(EmailConfig, {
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
    const config = parseConfigWithSchema(EmailConfig, {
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
    const config = parseConfigWithSchema(EmailConfig, {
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
