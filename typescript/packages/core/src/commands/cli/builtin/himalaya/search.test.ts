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

import { beforeEach, expect, it, vi } from 'vitest'
import { EmailClient } from '../../../../core/email/client.ts'
import { EmailConfig } from '../../../../core/email/config.ts'
import { materialize } from '../../../../io/types.ts'
import { PathSpec } from '../../../../types.ts'
import type { Context } from '../../../types.ts'
import { QueryError } from './query.ts'
import { searchEnvelopes } from './search.ts'
import { parseConfigWithSchema } from '../../../../vfs/secrets.ts'

const client = vi.hoisted(() => ({
  listMessageUids: vi.fn(),
  fetchHeaders: vi.fn(),
}))

vi.mock('../../../../core/email/transport.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...client,
}))

const EMAIL = new EmailClient(
  parseConfigWithSchema(EmailConfig, {
    imapHost: 'h',
    smtpHost: 'h',
    username: 'u',
    password: 'p',
  }),
)

function header(uid: string, subject: string, day: string): Record<string, unknown> {
  return {
    uid,
    subject,
    from: { name: '', email: 'a@example.com' },
    to: [],
    cc: [],
    reply_to: [],
    date: `${day} Feb 2026 10:00:00 +0000`,
    internalDate: '2026-02-02T10:00:00.000Z',
    body_text: `${subject} body`,
    body_html: `<p>${subject} body</p>`,
    snippet: '',
    message_id: `<${uid}@example.com>`,
    in_reply_to: null,
    references: [],
    has_attachments: false,
    attachments: [],
    flags: [],
    rawSize: 10,
    attached: false,
  }
}

const HEADERS: Record<string, Record<string, unknown>> = {
  '1': header('1', 'beta', 'Mon, 02'),
  '2': header('2', 'alpha', 'Tue, 03'),
}

beforeEach(() => {
  client.listMessageUids.mockReset()
  client.fetchHeaders.mockReset()
  client.listMessageUids.mockResolvedValue(['1', '2'])
  client.fetchHeaders.mockImplementation((_client: unknown, _folder: string, uids: string[]) =>
    Promise.resolve(uids.map((uid) => HEADERS[uid])),
  )
})

function context(flags: Context['flags']): Context {
  return { stdin: null, flags: { json: true, ...flags }, cwd: PathSpec.fromStrPath('/') }
}

async function searched(
  texts: string[],
  flags: Context['flags'] = {},
): Promise<Record<string, unknown>[]> {
  const [out] = (await searchEnvelopes(EMAIL, [], texts, context(flags))) as [Uint8Array, unknown]
  return (
    JSON.parse(new TextDecoder().decode(await materialize(out))) as {
      envelopes: Record<string, unknown>[]
    }
  ).envelopes
}

it('rejoins the query words before it parses them', async () => {
  await searched(['from', 'alice', 'and', 'subject', 'invoice'])
  expect(client.listMessageUids.mock.calls[0]?.[2]).toBe('(FROM "alice" SUBJECT "invoice")')
})

it('searches everything without a query', async () => {
  await searched([])
  expect(client.listMessageUids.mock.calls[0]?.[2]).toBe('ALL')
})

it('orders the results by the sort clause on the client', async () => {
  const data = await searched(['order', 'by', 'subject'])
  expect(data.map((d) => d.id)).toEqual(['2', '1'])
})

it('applies the mailbox and paging flags', async () => {
  const data = await searched([], { mailbox: 'Archive', page: 2, page_size: 1 })
  expect(client.listMessageUids.mock.calls[0]?.[1]).toBe('Archive')
  expect(data.map((d) => d.id)).toEqual(['1'])
})

it('never sends a bad query to the server', async () => {
  await expect(searched(['sender', 'alice'])).rejects.toBeInstanceOf(QueryError)
  expect(client.listMessageUids).not.toHaveBeenCalled()
})

it('fetches only the pages asked for in the default order', async () => {
  await searched(['subject', 'alpha'], { page: 2, page_size: 10 })
  expect(client.listMessageUids.mock.calls[0]?.[3]).toBe(20)
})

it('widens the fetch to the account window for an explicit sort', async () => {
  // `order by` is unrelated to arrival order, so the newest N is not enough
  // to know what belongs on page one.
  await searched(['order', 'by', 'subject'])
  expect(client.listMessageUids.mock.calls[0]?.[3]).toBe(EMAIL.config.maxMessages)
})

it('lists headers only, like list', async () => {
  const data = await searched(['subject', 'alpha'])
  expect(data.map((d) => d.subject)).toEqual(['alpha', 'beta'])
  expect(data.every((d) => !('body_text' in d) && !('body_html' in d))).toBe(true)
})

it('skips the header fetch when nothing matches', async () => {
  client.listMessageUids.mockResolvedValue([])
  expect(await searched(['subject', 'nothing'])).toEqual([])
  expect(client.fetchHeaders).not.toHaveBeenCalled()
})
