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
import { MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import type { Context } from '../../../types.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { ChainedError } from './printer.ts'
import { add, send } from './send.ts'
import { parseConfigWithSchema } from '../../../../vfs/secrets.ts'

const mocks = vi.hoisted(() => ({
  deliver: vi.fn(),
  appendMessage: vi.fn(),
  sendRaw: vi.fn(),
}))

vi.mock('./deliver.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deliver: mocks.deliver,
  appendMessage: mocks.appendMessage,
}))

vi.mock('./smtp.ts', () => ({ sendRaw: mocks.sendRaw }))

const EMAIL = new EmailClient(
  parseConfigWithSchema(EmailConfig, {
    imapHost: 'h',
    smtpHost: 'h',
    username: 'u',
    password: 'p',
  }),
)
const ENC = new TextEncoder()
const DEC = new TextDecoder()
const RAW = ENC.encode('From: me@example.com\nTo: a@b.com\nSubject: Hi\n\nyo')

let saved: boolean

beforeEach(() => {
  saved = false
  mocks.deliver.mockReset()
  mocks.appendMessage.mockReset()
  mocks.sendRaw.mockReset()
  mocks.deliver.mockImplementation(() => Promise.resolve(saved))
  mocks.appendMessage.mockResolvedValue('9')
  mocks.sendRaw.mockResolvedValue(undefined)
})

function context(flags: Record<string, FlagValue>, extra: Partial<Context> = {}): Context {
  return { stdin: RAW, flags, cwd: PathSpec.fromStrPath('/'), ...extra }
}

async function text(result: unknown): Promise<string> {
  const [out] = result as [Uint8Array, unknown]
  return DEC.decode(await materialize(out))
}

it('reads the message from stdin', async () => {
  expect(await text(await send(EMAIL, [], [], context({})))).toBe('Message successfully sent\n')
  expect(mocks.deliver.mock.calls[0]?.[1]).toEqual(RAW)
})

it('reports a saved copy in JSON', async () => {
  saved = true
  const out = await text(await send(EMAIL, [], [], context({ json: true, save: 'Sent' })))
  expect(JSON.parse(out)).toEqual({ message: 'Message successfully saved and sent' })
  expect(mocks.deliver.mock.calls[0]?.[2]).toBe('Sent')
})

it('turns escapes in an inline message into line breaks', async () => {
  await send(EMAIL, [], ['From: a@b\\nTo: c@d\\n\\nbody'], context({}, { stdin: null }))
  expect(DEC.decode(mocks.deliver.mock.calls[0]?.[1] as Uint8Array)).toBe(
    'From: a@b\r\nTo: c@d\r\n\r\nbody',
  )
})

it('refuses an empty message before SMTP', async () => {
  await expect(send(EMAIL, [], [], context({}, { stdin: ENC.encode('  \n') }))).rejects.toThrow(
    'Message is empty',
  )
  expect(mocks.deliver).not.toHaveBeenCalled()
})

it('reads a message operand as a file under the cwd', async () => {
  const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.vfs.mkdir(PathSpec.fromStrPath('/mail'))
    await ws.vfs.write(PathSpec.fromStrPath('/mail/note.eml'), ENC.encode('Subject: Hi\n\nyo\n'))
    await send(
      EMAIL,
      [],
      ['note.eml'],
      context({}, { stdin: null, cwd: PathSpec.fromStrPath('/mail'), vfs: ws.vfs }),
    )
  } finally {
    await ws.close()
  }
  expect(DEC.decode(mocks.deliver.mock.calls[0]?.[1] as Uint8Array)).toBe(
    'Subject: Hi\r\n\r\nyo\r\n',
  )
})

it('reports the new id of an added message', async () => {
  const out = await text(
    await add(EMAIL, [], [], context({ mailbox: 'Archive', flag: ['flagged'] })),
  )
  expect(out).toBe('Message 9 successfully added')
  expect(mocks.appendMessage.mock.calls[0]?.slice(1)).toEqual([RAW, 'Archive', ['\\Flagged']])
})

it('delivers first and says so when add also sends', async () => {
  const out = await text(
    await add(EMAIL, [], [], context({ mailbox: 'Archive', send: true, json: true })),
  )
  expect(mocks.sendRaw.mock.calls[0]?.[1]).toEqual(RAW)
  expect(JSON.parse(out)).toEqual({ id: '9', sent: true })
})

it('says the id is unavailable when the server gives none', async () => {
  mocks.appendMessage.mockResolvedValue(null)
  expect(await text(await add(EMAIL, [], [], context({ mailbox: 'Archive' })))).toBe(
    'Message successfully added, id unavailable',
  )
})

it('names both steps when the copy fails after sending', async () => {
  mocks.appendMessage.mockRejectedValue(new Error('Archive: [TRYCREATE] No such mailbox'))
  const failure = add(EMAIL, [], [], context({ mailbox: 'Archive', send: true }))
  await expect(failure).rejects.toBeInstanceOf(ChainedError)
  await expect(failure).rejects.toMatchObject({
    message: 'Message sent, but saving a copy to Archive failed',
    sources: ['Archive: [TRYCREATE] No such mailbox'],
  })
})

it('raises a failed add without send as is', async () => {
  mocks.appendMessage.mockRejectedValue(new Error('Archive: [TRYCREATE] No such mailbox'))
  await expect(add(EMAIL, [], [], context({ mailbox: 'Archive' }))).rejects.toThrow('TRYCREATE')
  expect(mocks.sendRaw).not.toHaveBeenCalled()
})

it('refuses an empty add', async () => {
  await expect(
    add(EMAIL, [], [], context({ mailbox: 'Archive' }, { stdin: null })),
  ).rejects.toThrow('Message is empty')
})
