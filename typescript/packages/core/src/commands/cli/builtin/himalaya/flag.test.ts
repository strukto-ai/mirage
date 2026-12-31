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

const flagAdd = leafVerb(HIMALAYA, 'flag add')
const flagRemove = leafVerb(HIMALAYA, 'flag remove')
const flagSet = leafVerb(HIMALAYA, 'flag set')

const client = vi.hoisted(() => ({ storeFlags: vi.fn() }))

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
  const group = HIMALAYA.spec.subcommands.find((one) => one.name === 'flag')
  const spec = group?.subcommands.find((one) => one.name === leaf)
  return { stdin: null, flags, cwd: PathSpec.fromStrPath('/'), ...(spec ? { spec } : {}) }
}

async function text(result: unknown): Promise<string> {
  const [out] = result as [Uint8Array, IOResult]
  return new TextDecoder().decode(await materialize(out))
}

beforeEach(() => {
  client.storeFlags.mockReset()
  client.storeFlags.mockResolvedValue(undefined)
})

it('names the IMAP flags it adds', async () => {
  const out = await text(
    await flagAdd(EMAIL, [], ['1', '2'], context('add', { flag: ['seen', 'flagged'] })),
  )
  expect(client.storeFlags.mock.calls[0]?.slice(1)).toEqual([
    'INBOX',
    ['1', '2'],
    ['\\Seen', '\\Flagged'],
    'add',
  ])
  expect(out.startsWith('Successfully added flags: seen, flagged')).toBe(true)
})

it('reads the mailbox for a removal', async () => {
  await flagRemove(EMAIL, [], ['7'], context('remove', { flag: ['draft'], mailbox: 'Archive' }))
  expect(client.storeFlags.mock.calls[0]?.slice(1)).toEqual([
    'Archive',
    ['7'],
    ['\\Draft'],
    'remove',
  ])
})

it('replaces the flags with set', async () => {
  const out = await text(await flagSet(EMAIL, [], ['3'], context('set', { flag: ['answered'] })))
  expect(client.storeFlags.mock.calls[0]?.slice(1)).toEqual(['INBOX', ['3'], ['\\Answered'], 'set'])
  expect(out.startsWith('Successfully set flags: answered')).toBe(true)
})
