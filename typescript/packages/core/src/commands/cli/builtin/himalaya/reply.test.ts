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
import type { FlagValue } from '../../../spec/types.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'
import { HIMALAYA } from './index.ts'
import { parseConfigWithSchema } from '../../../../vfs/secrets.ts'

const reply = leafVerb(HIMALAYA, 'message reply')

const mocks = vi.hoisted(() => ({ fetchMessage: vi.fn(), deliver: vi.fn() }))

vi.mock('../../../../core/email/transport.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  fetchMessage: mocks.fetchMessage,
}))

vi.mock('./deliver.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deliver: mocks.deliver,
}))

const EMAIL = new EmailClient(
  parseConfigWithSchema(EmailConfig, {
    imapHost: 'h',
    smtpHost: 'h',
    username: 'me@example.com',
    password: 'p',
  }),
)
const DEC = new TextDecoder()
const ORIGINAL = {
  subject: 'Quarterly numbers',
  from: { name: 'Alice', email: 'alice@example.com' },
  reply_to: [],
  cc: [{ name: '', email: 'bob@example.com' }],
  message_id: '<m1@example.com>',
  references: [],
  body_text: 'the numbers',
}

beforeEach(() => {
  mocks.fetchMessage.mockReset()
  mocks.deliver.mockReset()
  mocks.fetchMessage.mockResolvedValue(ORIGINAL)
  mocks.deliver.mockResolvedValue(false)
})

function context(flags: Record<string, FlagValue>): Context {
  return { stdin: null, flags, cwd: PathSpec.fromStrPath('/') }
}

async function text(result: unknown): Promise<string> {
  const [out] = result as [Uint8Array, unknown]
  return DEC.decode(await materialize(out))
}

it('takes the id as an operand and defaults to the inbox', async () => {
  await reply(EMAIL, [], ['7'], context({ body: 'thanks' }))
  expect(mocks.fetchMessage.mock.calls[0]?.slice(1)).toEqual(['INBOX', '7'])
})

it('writes MIME to stdout without --send', async () => {
  const raw = await text(await reply(EMAIL, [], ['7'], context({ body: 'thanks' })))
  expect(mocks.deliver).not.toHaveBeenCalled()
  expect(raw).toContain('Subject: Re: Quarterly numbers\r\n')
  expect(raw).toContain('To: "Alice" <alice@example.com>\r\n')
  expect(raw).toContain('In-Reply-To: <m1@example.com>\r\n')
  expect(raw.endsWith('\r\n\r\nthanks\r\n\r\n> the numbers')).toBe(true)
})

it('spells reply-all by naming the other recipients', async () => {
  const raw = await text(
    await reply(EMAIL, [], ['7'], context({ body: 'thanks', cc: 'bob@example.com' })),
  )
  expect(raw).toContain('To: "Alice" <alice@example.com>\r\n')
  expect(raw).toContain('Cc: <bob@example.com>\r\n')
})

it('puts the quote first when posting at the bottom', async () => {
  const raw = await text(
    await reply(
      EMAIL,
      [],
      ['7'],
      context({ body: 'thanks', posting_style: 'bottom', quote_headline: 'Alice wrote:' }),
    ),
  )
  expect(raw.endsWith('\r\n\r\nAlice wrote:\r\n> the numbers\r\n\r\nthanks')).toBe(true)
})

it('pushes through SMTP with --send and reports JSON', async () => {
  const out = await text(
    await reply(EMAIL, [], ['7'], context({ body: 'thanks', send: true, json: true })),
  )
  expect(DEC.decode(mocks.deliver.mock.calls[0]?.[1] as Uint8Array)).toContain(
    'Re: Quarterly numbers',
  )
  expect(JSON.parse(out)).toEqual({ message: 'Message successfully sent' })
})
