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
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'
import { HIMALAYA } from './index.ts'
import { parseConfigWithSchema } from '../../../../vfs/secrets.ts'

const listEnvelopes = leafVerb(HIMALAYA, 'envelope list')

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

function header(uid: string, day: number): Record<string, unknown> {
  const dd = String(day).padStart(2, '0')
  return {
    uid,
    subject: `s${uid}`,
    from: { name: '', email: 'a@example.com' },
    to: [],
    cc: [],
    reply_to: [],
    date: `Mon, ${dd} Feb 2026 10:00:00 +0000`,
    internalDate: `2026-02-${dd}T10:00:00.000Z`,
    body_text: `body ${uid}`,
    body_html: `<p>body ${uid}</p>`,
    snippet: `body ${uid}`,
    message_id: `<${uid}@example.com>`,
    in_reply_to: null,
    references: [],
    has_attachments: false,
    attachments: [],
    flags: [],
    rawSize: 100,
    attached: false,
  }
}

let uids: string[]

beforeEach(() => {
  uids = ['1', '2', '3']
  client.listMessageUids.mockReset()
  client.fetchHeaders.mockReset()
  // The real client takes the newest `budget` uids, not the oldest.
  client.listMessageUids.mockImplementation(
    (_client: unknown, _folder: string, _criteria: string, budget?: number) =>
      Promise.resolve(budget !== undefined && budget > 0 ? uids.slice(-budget) : uids),
  )
  client.fetchHeaders.mockImplementation((_client: unknown, _folder: string, ids: string[]) =>
    Promise.resolve(ids.map((uid, index) => header(uid, index + 1))),
  )
})

function context(flags: Context['flags']): Context {
  return { stdin: null, flags, cwd: PathSpec.fromStrPath('/') }
}

async function listed(flags: Context['flags']): Promise<Record<string, unknown>[]> {
  const result = await listEnvelopes(EMAIL, [], [], context({ json: true, ...flags }))
  const [out] = result as [Uint8Array, unknown]
  const parsed = JSON.parse(new TextDecoder().decode(await materialize(out))) as {
    envelopes: Record<string, unknown>[]
  }
  return parsed.envelopes
}

it('defaults to the inbox and matches everything', async () => {
  const data = await listed({})
  expect(client.listMessageUids.mock.calls[0]?.[1]).toBe('INBOX')
  expect(client.listMessageUids.mock.calls[0]?.[2]).toBe('ALL')
  // Most recent first, like upstream's `envelope list`.
  expect(data.map((d) => d.id)).toEqual(['3', '2', '1'])
  // INTERNALDATE only picks the date directory; it is not an envelope
  // field, and every envelope renders through the mount's renderer.
  expect(data.every((d) => !('internalDate' in d) && !('internal_date' in d))).toBe(true)
})

it('selects the folder the mailbox flag names', async () => {
  await listed({ mailbox: 'Archive' })
  expect(client.listMessageUids.mock.calls[0]?.[1]).toBe('Archive')
})

it('counts pages from one', async () => {
  const data = await listed({ page: 2, page_size: 2 })
  expect(data.map((d) => d.id)).toEqual(['1'])
})

it('skips the header fetch for an empty mailbox', async () => {
  uids = []
  expect(await listed({})).toEqual([])
  expect(client.fetchHeaders).not.toHaveBeenCalled()
})

it('fetches only the pages asked for', async () => {
  await listed({ page: 2, page_size: 2 })
  // Not the whole mailbox: one page-worth of headers per page asked for.
  expect(client.listMessageUids.mock.calls[0]?.[3]).toBe(4)
})

it('caps the fetch at the account window', async () => {
  await listed({ page: 100, page_size: 25 })
  expect(client.listMessageUids.mock.calls[0]?.[3]).toBe(EMAIL.config.maxMessages)
})

it('lists headers only', async () => {
  // Listing fetches every full source, because attachment metadata lives in
  // the MIME structure, but the listing is the envelope: a page of 25
  // messages must not carry 25 HTML bodies. `message read` and the mounted
  // .email.json keep them (#1067).
  const data = await listed({})
  expect(data.length).toBeGreaterThan(0)
  for (const row of data) {
    expect(row).not.toHaveProperty('body_text')
    expect(row).not.toHaveProperty('body_html')
    expect(row).not.toHaveProperty('snippet')
    expect(row.subject).toBe(`s${String(row.id)}`)
  }
})

it('prints the table a person reads without --json', async () => {
  const result = await listEnvelopes(EMAIL, [], [], context({ max_width: 200 }))
  const [out] = result as [Uint8Array, unknown]
  const text = new TextDecoder().decode(await materialize(out))
  expect(text.split('\n')[2]).toMatch(/^│ ID ┆ FLAGS ┆ SUBJECT ┆ FROM\s+┆ DATE\s+┆ +SIZE │$/)
  expect(text).toContain(
    '│ 3  ┆ *     ┆ s3      ┆ a@example.com ┆ 2026-02-03 10:00+00:00 ┆ 100 B │',
  )
})
