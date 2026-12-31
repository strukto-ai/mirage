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
import type { FlagValue } from '../../../spec/types.ts'
import type { Context } from '../../../types.ts'
import { HIMALAYA } from './index.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'
import { parseConfigWithSchema } from '../../../../vfs/secrets.ts'

const mailboxList = leafVerb(HIMALAYA, 'mailbox list')

const client = vi.hoisted(() => ({
  listFolderEntries: vi.fn(),
  mailboxCounts: vi.fn(),
}))

vi.mock('../../../../core/email/transport.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...client,
}))

const CONFIG = { imapHost: 'h', smtpHost: 'h', username: 'u', password: 'p' }
const EMAIL = new EmailClient(parseConfigWithSchema(EmailConfig, CONFIG))

function context(flags: Record<string, FlagValue>): Context {
  const group = HIMALAYA.spec.subcommands.find((one) => one.name === 'mailbox')
  const spec = group?.subcommands.find((one) => one.name === 'list')
  return { stdin: null, flags, cwd: PathSpec.fromStrPath('/'), ...(spec ? { spec } : {}) }
}

async function output(client: EmailClient, flags: Record<string, FlagValue>): Promise<string> {
  const [out] = (await mailboxList(client, [], [], context(flags))) as [Uint8Array, unknown]
  return new TextDecoder().decode(await materialize(out))
}

beforeEach(() => {
  client.listFolderEntries.mockReset()
  client.mailboxCounts.mockReset()
  client.listFolderEntries.mockResolvedValue([
    { name: 'INBOX', attributes: ['\\HasNoChildren'] },
    { name: 'Parent', attributes: ['\\Noselect'] },
    { name: 'Work', attributes: [] },
  ])
  client.mailboxCounts.mockResolvedValue([9, 2])
})

it('skips what cannot be selected', async () => {
  const document = JSON.parse(await output(EMAIL, { json: true })) as {
    mailboxes: { name: string; role: string | null; total: number | null }[]
  }
  expect(document.mailboxes.map((entry) => entry.name)).toEqual(['Inbox', 'Work'])
  expect(document.mailboxes[0]?.role).toBe('inbox')
  expect(document.mailboxes[0]?.total).toBeNull()
  expect(client.mailboxCounts).not.toHaveBeenCalled()
})

it('adds two columns for the counts', async () => {
  const lines = (await output(EMAIL, { counts: true })).split('\n')
  expect(lines[2]).toContain('TOTAL ┆ UNREAD')
  expect(lines[4]).toBe('│ Inbox ┆ Inbox ┆ inbox ┆ 9     ┆ 2      │')
})

it("names the account's trash and sent folders by role", async () => {
  client.listFolderEntries.mockResolvedValue([
    { name: 'Bin', attributes: [] },
    { name: 'Outbox', attributes: [] },
  ])
  const named = new EmailClient(
    parseConfigWithSchema(EmailConfig, { ...CONFIG, trashFolder: 'Bin', sentFolder: 'Outbox' }),
  )
  const document = JSON.parse(await output(named, { json: true })) as {
    mailboxes: { role: string | null }[]
  }
  expect(document.mailboxes.map((entry) => entry.role)).toEqual(['trash', 'sent'])
})
