import { expect, it } from 'vitest'
import { FlagView } from '../../../spec/flag_view.ts'
import {
  build,
  composeBody,
  hasPrefix,
  parseMailboxes,
  readBody,
  type Compose,
  type Source,
} from './builder.ts'

const DEC = new TextDecoder()

function stable(raw: Uint8Array): string {
  return DEC.decode(raw)
    .replace(/Message-ID: <[^>]*>\r\n/, '')
    .replace(/Date: [^\r]*\r\n/, '')
}

const COMPOSE = {
  to: [],
  cc: [],
  bcc: [],
  subject: null,
  body: '',
  signature: null,
  attachments: [],
}
const ORIGINAL = {
  subject: 'Quarterly numbers',
  from: { name: 'Alice', email: 'alice@example.com' },
  message_id: '<m1@example.com>',
  references: ['<m0@example.com>'],
  reply_to: [],
  body_text: 'line one\nline two',
} as unknown as Source['message']

it('keeps display names apart from their addresses', () => {
  expect(parseMailboxes('"Doe, J." <j@x>, b@x')).toEqual([
    ['Doe, J.', 'j@x'],
    [null, 'b@x'],
  ])
  expect(() => parseMailboxes('')).toThrow('Could not parse address ``')
})

it('keeps the colon when it reads a prefix', () => {
  expect(hasPrefix('Re: hello', 'Re: ')).toBe(true)
  expect(hasPrefix('Ready to ship', 'Re: ')).toBe(false)
})

it('lays out the quote and the signature', () => {
  expect(composeBody('mine\n', 'a\n> b\n', '', '', 'top')).toBe('mine\n\n> a\n>> b')
  expect(composeBody('mine', 'a', 'On Monday:', '', 'bottom')).toBe('On Monday:\n> a\n\nmine')
  expect(composeBody('mine', 'a', '', '', 'none')).toBe('mine')
  expect(composeBody('', 'a', '', 'sig\n', 'top')).toBe('> a\n\n-- \nsig')
})

it("lays headers out in upstream's order", () => {
  const raw = build({
    ...COMPOSE,
    sender: 'me@x',
    to: ['a@x', 'B <b@x>'],
    cc: ['c@x'],
    subject: 'Hi',
    body: 'hello',
  })
  expect(stable(raw)).toBe(
    'From: <me@x>\r\nTo: <a@x>, "B" <b@x>\r\nCc: <c@x>\r\nSubject: Hi\r\nMIME-Version: 1.0\r\n' +
      'Content-Type: text/plain; charset="utf-8"\r\nContent-Transfer-Encoding: 7bit\r\n\r\nhello',
  )
})

it('writes a message id and a date', () => {
  const text = DEC.decode(build({ ...COMPOSE, sender: 'me@x', body: 'x' }))
  expect(text).toMatch(/Message-ID: <[0-9a-f.]+@localhost>\r\n/)
  expect(text).toMatch(/Date: \w{3}, \d{1,2} \w{3} \d{4} /)
})

it('uses quoted-printable for a trailing-space line and an encoded word for non-ASCII', () => {
  const signed = stable(build({ ...COMPOSE, sender: 'me@x', body: 'hello', signature: 'sig' }))
  expect(signed).toContain('Content-Transfer-Encoding: quoted-printable')
  expect(signed.endsWith('hello\r\n\r\n--=20\r\nsig')).toBe(true)
  expect(stable(build({ ...COMPOSE, sender: 'me@x', subject: 'Résumé', body: 'x' }))).toContain(
    'Subject: =?utf-8?B?UsOpc3Vtw6k=?=\r\n',
  )
})

it('threads a reply and quotes its source', () => {
  const text = stable(
    build(
      { ...COMPOSE, sender: 'me@x', body: 'ack' },
      { message: ORIGINAL, mode: 'reply', postingStyle: 'top', quoteHeadline: '' },
    ),
  )
  expect(text).toContain('To: "Alice" <alice@example.com>\r\n')
  expect(text).toContain('In-Reply-To: <m1@example.com>\r\n')
  expect(text).toContain('References: <m0@example.com> <m1@example.com>\r\n')
  expect(text).toContain('Subject: Re: Quarterly numbers\r\n')
  expect(text.endsWith('ack\r\n\r\n> line one\r\n> line two')).toBe(true)
})

it('builds multipart/mixed for attachments', () => {
  const text = stable(
    build({
      ...COMPOSE,
      sender: 'me@x',
      to: ['a@x'],
      body: 'see',
      attachments: [
        {
          filename: 'note.txt',
          contentType: 'text/plain',
          data: new TextEncoder().encode('note\n'),
        },
        {
          filename: 'a.bin',
          contentType: 'application/octet-stream',
          data: new Uint8Array([0, 255]),
        },
      ],
    }),
  )
  const boundary = /boundary="([^"]+)"/.exec(text)?.[1] ?? ''
  expect(text).toContain('Content-Disposition: attachment; filename="note.txt"')
  expect(text).toContain('Content-Transfer-Encoding: base64\r\n\r\nAP8=\r\n')
  expect(text.endsWith(`\r\n--${boundary}--\r\n`)).toBe(true)
})

const TEXT_PART = 'MIME-Version: 1.0\r\nContent-Type: text/plain; charset="utf-8"\r\n'
const SAID_HI = `${TEXT_PART}Content-Transfer-Encoding: 7bit\r\n\r\nhi`
const TO_B = 'From: <integ@example.com>\r\nTo: <b@example.com>\r\n'
const PLAIN = `${TO_B}Subject: x\r\n${TEXT_PART}`
const QP = 'Content-Transfer-Encoding: quoted-printable\r\n\r\n'
const BASE64 = 'Content-Transfer-Encoding: base64\r\n\r\n'

function composeToB(fields: Partial<Compose>): Compose {
  return {
    ...COMPOSE,
    sender: 'integ@example.com',
    to: ['b@example.com'],
    subject: 'x',
    body: 'hi',
    ...fields,
  }
}

// Every expected message below is what the real himalaya 2.2.1 printed for
// `message compose` with the same flags, less its Message-ID and Date.
const MATCHES_HIMALAYA: [string, Partial<Compose>, string][] = [
  [
    'a mostly-ASCII subject is Q-encoded',
    { subject: 'Café au lait' },
    `${TO_B}Subject: =?utf-8?Q?Caf=C3=A9_au_lait?=\r\n${SAID_HI}`,
  ],
  [
    'a long CJK subject folds into B words',
    {
      subject:
        '会議の議事録と次のステップについての長い件名がここに続きます。さらに長くするための文字列です',
    },
    `${TO_B}Subject: =?utf-8?B?5Lya6K2w44Gu6K2w5LqL6Yyy44Go5qyh44Gu44K544OG44OD44OX?=\r\n` +
      ' =?utf-8?B?44Gr44Gk44GE44Gm44Gu6ZW344GE5Lu25ZCN44GM44GT44GT44Gr57aa44GN?=\r\n' +
      ' =?utf-8?B?44G+44GZ44CC44GV44KJ44Gr6ZW344GP44GZ44KL44Gf44KB44Gu5paH5a2X?=\r\n' +
      ` =?utf-8?B?5YiX44Gn44GZ?=\r\n${SAID_HI}`,
  ],
  [
    'a long Q subject splits into words',
    {
      subject:
        'Café au lait with croissants and a long list of pastries for everyone in the office today',
    },
    `${TO_B}Subject: =?utf-8?Q?Caf=C3=A9_au_lait_with_croissants_and_a_long_list_of_pa?=\r\n` +
      ` =?utf-8?Q?stries_for_everyone_in_the_office_today?=\r\n${SAID_HI}`,
  ],
  [
    'a trailing space in the subject is encoded',
    { subject: 'hello ' },
    `${TO_B}Subject: =?utf-8?B?aGVsbG8g?=\r\n${SAID_HI}`,
  ],
  [
    'a trailing tab in the subject is encoded',
    { subject: 'hello\t' },
    `${TO_B}Subject: =?utf-8?B?aGVsbG8J?=\r\n${SAID_HI}`,
  ],
  [
    'a newline in the subject becomes a space',
    { subject: 'first\nsecond' },
    `${TO_B}Subject: first second\r\n${SAID_HI}`,
  ],
  [
    'an accented display name',
    { sender: 'José García <jose@example.com>' },
    'From: =?utf-8?B?Sm9zw6kgR2FyY8OtYQ==?= <jose@example.com>\r\n' +
      `To: <b@example.com>\r\nSubject: x\r\n${SAID_HI}`,
  ],
  [
    'a mostly-ASCII display name is Q-encoded',
    { sender: 'Alexander Hamilton Ünal <a@example.com>' },
    'From: =?utf-8?Q?Alexander_Hamilton_=C3=9Cnal?= <a@example.com>\r\n' +
      `To: <b@example.com>\r\nSubject: x\r\n${SAID_HI}`,
  ],
  [
    'a CJK display name',
    { sender: '山田太郎 <y@example.jp>' },
    'From: =?utf-8?B?5bGx55Sw5aSq6YOO?= <y@example.jp>\r\n' +
      `To: <b@example.com>\r\nSubject: x\r\n${SAID_HI}`,
  ],
  [
    'a long recipient list folds',
    {
      to: [
        'Alice Liddell <alice@example.com>, Bob Builder <bob@example.com>, ' +
          'Carol Danvers <carol@example.com>, Dave Grohl <dave@example.com>, ' +
          'Eve Polastri <eve@example.com>',
      ],
    },
    'From: <integ@example.com>\r\n' +
      'To: "Alice Liddell" <alice@example.com>, "Bob Builder" <bob@example.com>,\r\n' +
      ' "Carol Danvers" <carol@example.com>, "Dave Grohl" <dave@example.com>,\r\n' +
      ` "Eve Polastri" <eve@example.com>\r\nSubject: x\r\n${SAID_HI}`,
  ],
  ['bcc', { bcc: ['c@example.com'] }, `${TO_B}Bcc: <c@example.com>\r\nSubject: x\r\n${SAID_HI}`],
  [
    'a body whose escapes outweigh base64',
    { body: 'Größe: 10 € und mehr Text hier' },
    `${PLAIN}${BASE64}R3LDtsOfZTogMTAg4oKsIHVuZCBtZWhyIFRleHQgaGllcg==\r\n`,
  ],
  [
    'a CJK body',
    { body: '会議の議事録と次のステップ' },
    `${PLAIN}${BASE64}5Lya6K2w44Gu6K2w5LqL6Yyy44Go5qyh44Gu44K544OG44OD44OX\r\n`,
  ],
  [
    'a line past 998 octets gets soft breaks',
    { body: 'a'.repeat(1200) },
    `${PLAIN}${QP}${`${'a'.repeat(75)}=\r\n`.repeat(15)}${'a'.repeat(75)}`,
  ],
  [
    'one long line among short ones',
    { body: `${'a'.repeat(1000)}\nshort` },
    `${PLAIN}${QP}${`${'a'.repeat(75)}=\r\n`.repeat(13)}${'a'.repeat(25)}\r\nshort`,
  ],
  [
    'an escape never straddles a soft break',
    { body: 'key=value '.repeat(10).trim() },
    `${PLAIN}${QP}key=3Dvalue key=3Dvalue key=3Dvalue key=3Dvalue key=3Dvalue key=3Dvalue key=\r\n` +
      '=3Dvalue key=3Dvalue key=3Dvalue key=3Dvalue',
  ],
  [
    'an escape that would cross the limit moves down',
    { body: `${'x'.repeat(74)}== end` },
    `${PLAIN}${QP}${'x'.repeat(74)}=\r\n=3D=3D end`,
  ],
  [
    'trailing spaces on lines',
    { body: 'line with trailing  \nnext \n' },
    `${PLAIN}${QP}line with trailing =20\r\nnext=20`,
  ],
  ['a trailing space before CRLF', { body: 'one \r\ntwo' }, `${PLAIN}${QP}one=20\r\ntwo`],
  ['a body ending in a space', { body: 'ends with a space ' }, `${PLAIN}${QP}ends with a space=20`],
  [
    'a bare carriage return stays 7bit',
    { body: 'one\rtwo\r\nthree' },
    `${PLAIN}Content-Transfer-Encoding: 7bit\r\n\r\none\rtwo\r\nthree`,
  ],
  [
    'a long mostly-high body wraps base64',
    { body: 'é'.repeat(50) + 'x'.repeat(60) },
    `${PLAIN}${BASE64}` +
      'w6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nD\r\n' +
      'qcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqcOpw6nDqXh4eHh4eHh4eHh4eHh4\r\n' +
      'eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eA==\r\n',
  ],
  [
    'non-ASCII attachment names use RFC 2231',
    {
      body: 'see attached',
      attachments: [
        {
          filename: 'résumé.txt',
          contentType: 'text/plain',
          data: new TextEncoder().encode('the résumé text\n'),
        },
        {
          filename: 'données.bin',
          contentType: 'application/octet-stream',
          data: new Uint8Array([0, 1, 255, 254, ...new TextEncoder().encode(' binary')]),
        },
      ],
    },
    `${TO_B}Subject: x\r\nMIME-Version: 1.0\r\n` +
      'Content-Type: multipart/mixed;\r\n boundary="BOUNDARY"\r\n\r\n' +
      '\r\n--BOUNDARY\r\n' +
      'Content-Type: text/plain; charset="utf-8"\r\n' +
      'Content-Transfer-Encoding: 7bit\r\n\r\nsee attached\r\n' +
      '--BOUNDARY\r\nContent-Type: text/plain\r\n' +
      "Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9.txt\r\n" +
      `${BASE64}dGhlIHLDqXN1bcOpIHRleHQK\r\n\r\n` +
      '--BOUNDARY\r\nContent-Type: application/octet-stream\r\n' +
      "Content-Disposition: attachment; filename*=UTF-8''donn%C3%A9es.bin\r\n" +
      `${BASE64}AAH//iBiaW5hcnk=\r\n\r\n--BOUNDARY--\r\n`,
  ],
]

it.each(MATCHES_HIMALAYA)('builds what himalaya compose builds: %s', (_name, fields, expected) => {
  const text = stable(build(composeToB(fields)))
  const boundary = /boundary="([^"]+)"/.exec(text)?.[1]
  expect(boundary === undefined ? text : text.replaceAll(boundary, 'BOUNDARY')).toBe(expected)
})

it.each(['Alice', 'a@x, Bob'])('refuses an address without an email: %s', (value) => {
  // The real himalaya's words: "Address `Alice` has no email".
  expect(() => parseMailboxes(value)).toThrow(`Address \`${value}\` has no email`)
})

it('keeps an explicit subject on a reply', () => {
  const text = stable(
    build(
      { ...COMPOSE, sender: 'me@x', subject: 'Different', body: 'ack' },
      { message: ORIGINAL, mode: 'reply', postingStyle: 'top', quoteHeadline: '' },
    ),
  )
  expect(text).toContain('Subject: Different\r\n')
})

it('leaves To off a reply to a message with no one to answer', () => {
  const original = {
    ...ORIGINAL,
    from: { name: '', email: '' },
    reply_to: [],
  } as unknown as Source['message']
  const text = stable(
    build(
      { ...COMPOSE, sender: 'me@x', body: 'ack' },
      { message: original, mode: 'reply', postingStyle: 'top', quoteHeadline: '' },
    ),
  )
  expect(text).not.toContain('\r\nTo:')
})

it('threads nothing when the source has no message id', () => {
  const original = { ...ORIGINAL, message_id: '' } as unknown as Source['message']
  const text = stable(
    build(
      { ...COMPOSE, sender: 'me@x', body: 'ack' },
      { message: original, mode: 'reply', postingStyle: 'top', quoteHeadline: '' },
    ),
  )
  expect(text).not.toContain('In-Reply-To')
  expect(text).not.toContain('References')
})

it('reads the body from the flag, then the file, then stdin', async () => {
  async function* stdin(): AsyncIterable<Uint8Array> {
    yield await Promise.resolve(new TextEncoder().encode('from stdin'))
  }
  expect(await readBody(new FlagView({ body: 'inline' }), stdin(), 'f')).toBe('inline')
  expect(await readBody(new FlagView({}), stdin(), 'from the file')).toBe('from the file')
  expect(await readBody(new FlagView({}), stdin(), null)).toBe('from stdin')
  expect(await readBody(new FlagView({}), null, null)).toBe('')
})

it('keeps a decoded name from breaking a header line', () => {
  const text = DEC.decode(
    build({ ...COMPOSE, sender: 'me@x', to: ['=?UTF-8?B?QQ0KQmNjOiB4QHk=?= <a@b>'], body: 'x' }),
  )
  expect(text).toContain('To: "ABcc: x@y" <a@b>\r\n')
})

it('holds text: a byte that is not UTF-8 goes in as U+FFFD, in each field', () => {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(
    build({
      ...COMPOSE,
      sender: 'A\udcff <a@x.y>',
      to: ['T\udcff <t@x.y>'],
      subject: 's\udcff',
      body: 'b\udcff',
      signature: 'g\udcff',
      attachments: [
        { filename: 'n\udcff.txt', contentType: 'text/plain', data: new Uint8Array([255]) },
      ],
    }),
  )
  // The words are A, T, s, and "b\\n-- \\ng", each with U+FFFD after its letter.
  expect(text).toContain('From: =?utf-8?B?Qe+/vQ==?= <a@x.y>\r\n')
  expect(text).toContain('To: =?utf-8?B?VO+/vQ==?= <t@x.y>\r\n')
  expect(text).toContain('Subject: =?utf-8?B?c++/vQ==?=\r\n')
  expect(text).toContain('\r\nYu+/vQoKLS0gCmfvv70=\r\n')
  expect(text).toContain("filename*=UTF-8''n%EF%BF%BD.txt\r\n")
})
