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

const messageCopy = leafVerb(HIMALAYA, 'message copy')
const messageMove = leafVerb(HIMALAYA, 'message move')

const client = vi.hoisted(() => ({
  copyMessages: vi.fn(),
  moveMessages: vi.fn(),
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

function context(leaf: string, flags: Record<string, FlagValue>): Context {
  const message = HIMALAYA.spec.subcommands.find((one) => one.name === 'message')
  const spec = message?.subcommands.find((one) => one.name === leaf)
  return { stdin: null, flags, cwd: PathSpec.fromStrPath('/'), ...(spec ? { spec } : {}) }
}

async function text(result: unknown): Promise<string> {
  const [out] = result as [Uint8Array, IOResult]
  return new TextDecoder().decode(await materialize(out))
}

beforeEach(() => {
  client.copyMessages.mockReset()
  client.moveMessages.mockReset()
})

it.each([
  [0, 'No message copied: no id matched in the source mailbox'],
  [1, '1 message successfully copied'],
  [3, '3 messages successfully copied'],
])('reports how many it copied (%s)', async (count, expected) => {
  client.copyMessages.mockResolvedValue(count)
  const out = await text(await messageCopy(EMAIL, [], ['1'], context('copy', { to: 'Archive' })))
  expect(out.startsWith(expected)).toBe(true)
})

it('reads both mailboxes for a move', async () => {
  client.moveMessages.mockResolvedValue(1)
  const out = await text(
    await messageMove(EMAIL, [], ['4'], context('move', { from: 'Old', to: 'New' })),
  )
  expect(client.moveMessages.mock.calls[0]?.slice(1)).toEqual(['Old', 'New', ['4']])
  expect(out.startsWith('1 message successfully moved')).toBe(true)
})
