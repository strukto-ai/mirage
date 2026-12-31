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
import { materialize, type IOResult } from '../../../../io/types.ts'
import { PathSpec } from '../../../../types.ts'
import type { FlagValue } from '../../../spec/types.ts'
import type { Context } from '../../../types.ts'
import { HIMALAYA } from './index.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'
import { parseConfigWithSchema } from '../../../../vfs/secrets.ts'

const messageDelete = leafVerb(HIMALAYA, 'message delete')

const client = vi.hoisted(() => ({
  listFolderEntries: vi.fn(),
  moveMessages: vi.fn(),
  deleteMessages: vi.fn(),
}))

vi.mock('../../../../core/email/transport.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...client,
}))

const CONFIG = { imapHost: 'h', smtpHost: 'h', username: 'u', password: 'p' }
const EMAIL = new EmailClient(parseConfigWithSchema(EmailConfig, CONFIG))
const DEC = new TextDecoder()

function context(flags: Record<string, FlagValue> = {}): Context {
  const message = HIMALAYA.spec.subcommands.find((one) => one.name === 'message')
  const spec = message?.subcommands.find((one) => one.name === 'delete')
  return { stdin: null, flags, cwd: PathSpec.fromStrPath('/'), ...(spec ? { spec } : {}) }
}

async function text(result: unknown): Promise<string> {
  const [out] = result as [Uint8Array, IOResult]
  return DEC.decode(await materialize(out))
}

beforeEach(() => {
  client.listFolderEntries.mockReset()
  client.moveMessages.mockReset()
  client.deleteMessages.mockReset()
  client.listFolderEntries.mockResolvedValue([
    { name: 'INBOX', attributes: [] },
    { name: 'Bin', attributes: ['\\Trash'] },
  ])
  client.moveMessages.mockImplementation(
    (_client: unknown, _source: string, _target: string, uids: string[]) =>
      Promise.resolve(uids.length),
  )
  client.deleteMessages.mockResolvedValue(true)
})

it('moves to the trash from outside it', async () => {
  const out = await text(await messageDelete(EMAIL, [], ['1'], context()))
  expect(client.moveMessages.mock.calls[0]?.slice(1)).toEqual(['INBOX', 'Bin', ['1']])
  expect(client.deleteMessages).not.toHaveBeenCalled()
  expect(out.startsWith('Successfully moved 1 message(s) to the trash')).toBe(true)
})

it('deletes from inside the trash', async () => {
  const out = await text(await messageDelete(EMAIL, [], ['1', '2'], context({ mailbox: 'Bin' })))
  expect(client.deleteMessages.mock.calls[0]?.slice(1)).toEqual(['Bin', ['1', '2']])
  expect(client.moveMessages).not.toHaveBeenCalled()
  expect(out.startsWith('Successfully deleted 2 message(s) from the trash')).toBe(true)
})

it('only flags the messages when the server cannot expunge them', async () => {
  client.deleteMessages.mockResolvedValue(false)
  const out = await text(
    await messageDelete(EMAIL, [], ['1'], context({ mailbox: 'Bin', json: true })),
  )
  expect(JSON.parse(out)).toEqual({ action: 'flagged', count: 1 })
})

it('takes the trash the account names over the folder list', async () => {
  const named = new EmailClient(
    parseConfigWithSchema(EmailConfig, { ...CONFIG, trashFolder: 'Deleted' }),
  )
  await messageDelete(named, [], ['3'], context())
  expect(client.listFolderEntries).not.toHaveBeenCalled()
  expect(client.moveMessages.mock.calls[0]?.slice(1)).toEqual(['INBOX', 'Deleted', ['3']])
})
