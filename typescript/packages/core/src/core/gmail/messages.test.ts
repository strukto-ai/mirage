import { expect, it, vi } from 'vitest'
import { extractHeader, getAttachment, parseAddress } from './messages.ts'
import { TokenManager } from '../google/client.ts'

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
