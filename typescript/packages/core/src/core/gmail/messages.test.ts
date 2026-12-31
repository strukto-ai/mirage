import { expect, it, vi } from 'vitest'
import { extractHeader, getAttachment, listMessages, parseAddress, mailboxes } from './messages.ts'
import { TokenManager } from '../google/client.ts'

it.each([
  [null, []],
  [[{ id: 'm1' }, { id: 'm2' }], [{ id: 'm1' }]],
] as const)('limits the first page of messages (%j)', async (messages, expected) => {
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ messages, nextPageToken: 'p2' }))
  vi.stubGlobal('fetch', fetchFn)
  try {
    const tm = new TokenManager({ accessToken: 'token' })
    expect(await listMessages(tm, { maxResults: 1 })).toEqual(expected)
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(fetchFn.mock.calls[0]?.[0]).toContain('maxResults=1')
  } finally {
    vi.unstubAllGlobals()
  }
})

it('sizes an attachment JSON cap from its decoded size', async () => {
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValue(new Response('{"data":"aGVsbG8gd29ybGQ"}'))
  vi.stubGlobal('fetch', fetchFn)
  const tm = new TokenManager({ accessToken: 'token' })
  try {
    expect(await getAttachment(tm, 'msg1', 'att1', 11)).toEqual(
      new TextEncoder().encode('hello world'),
    )
    fetchFn.mockResolvedValueOnce(new Response(' '.repeat(1040)))
    await expect(getAttachment(tm, 'msg1', 'att1', 11)).rejects.toMatchObject({ limit: 1039 })
  } finally {
    vi.unstubAllGlobals()
  }
})

it('decodes adjacent encoded subject words for listing and display', () => {
  expect(
    extractHeader(
      [{ name: 'Subject', value: 'Re: =?utf-8?B?5pel?=\r\n =?utf-8?Q?=E6=9C=AC?=' }],
      'subject',
    ),
  ).toBe('Re: 日本')
  expect(extractHeader([{ name: 'Subject', value: '=?unknown?Q?word?=' }], 'Subject')).toBe(
    '=?unknown?Q?word?=',
  )
})

it.each([
  ['=?US-ASCII?Q?Meeting_notes?=', 'Meeting notes'],
  ['=?us-ascii?Q?=FF?=', '=?us-ascii?Q?=FF?='],
  ['=?ASCII?B?/w==?=', '=?ASCII?B?/w==?='],
  ['=?ANSI_X3.4-1968?Q?=FF?=', '=?ANSI_X3.4-1968?Q?=FF?='],
  ['=?utf-8?B?8J+YgA==?=', '😀'],
])('honors the charset of %s', (value, expected) => {
  expect(extractHeader([{ name: 'Subject', value }], 'Subject')).toBe(expected)
})

it('reads the address of a name that holds brackets', () => {
  expect(parseAddress('"Sales <EU>" <alice@example.com>')).toEqual({
    name: 'Sales <EU>',
    email: 'alice@example.com',
  })
  expect(parseAddress('Al <al@example.com> (was <old@example.com>)')).toEqual({
    name: 'Al',
    email: 'al@example.com',
  })
})

// Outlook writes `"Last, First" <address>`, whose comma ends no mailbox.
it.each([
  [
    '"Doe, Jane" <jane@example.com>, bob@example.com',
    [
      ['Doe, Jane', 'jane@example.com'],
      ['', 'bob@example.com'],
    ],
  ],
  ['"Al \\"Big\\" T" <al@example.com>', [['Al "Big" T', 'al@example.com']]],
  [
    '=?UTF-8?B?5byg5LiJ?= <z@example.com>, b@example.com',
    [
      ['张三', 'z@example.com'],
      ['', 'b@example.com'],
    ],
  ],
  ['Bad "quote <b@example.com>', [['Bad "quote', 'b@example.com']]],
])('keeps each name of %s whole', (value, expected) => {
  const read = mailboxes(value).map(parseAddress)
  expect(read.map((entry) => [entry.name, entry.email])).toEqual(expected)
})
