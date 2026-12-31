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

import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { EmailClient } from '../../../../core/email/client.ts'
import { EmailConfig } from '../../../../core/email/config.ts'
import { materialize } from '../../../../io/types.ts'
import { MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import type { Context } from '../../../types.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { compose } from './compose.ts'
import { parseConfigWithSchema } from '../../../../vfs/secrets.ts'

const mocks = vi.hoisted(() => ({ deliver: vi.fn(), saveSentCopy: vi.fn() }))

vi.mock('./deliver.ts', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deliver: mocks.deliver,
  saveSentCopy: mocks.saveSentCopy,
}))

const EMAIL = new EmailClient(
  parseConfigWithSchema(EmailConfig, {
    imapHost: 'h',
    smtpHost: 'h',
    username: 'me@example.com',
    password: 'p',
  }),
)
const ENC = new TextEncoder()
const DEC = new TextDecoder()

let ws: Workspace

beforeAll(async () => {
  ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
  await ws.vfs.mkdir(PathSpec.fromStrPath('/scratch'))
  await ws.vfs.write(PathSpec.fromStrPath('/scratch/note.txt'), ENC.encode('the note body\n'))
  await ws.vfs.write(PathSpec.fromStrPath('/scratch/sig.txt'), ENC.encode('Dee'))
})

afterAll(async () => {
  await ws.close()
})

beforeEach(() => {
  mocks.deliver.mockReset()
  mocks.saveSentCopy.mockReset()
  mocks.deliver.mockResolvedValue(false)
  mocks.saveSentCopy.mockImplementation((_client: unknown, _raw: unknown, folder: string | null) =>
    Promise.resolve(folder ?? 'Sent'),
  )
})

function context(flags: Record<string, FlagValue>, extra: Partial<Context> = {}): Context {
  return { stdin: null, flags, cwd: PathSpec.fromStrPath('/'), ...extra }
}

async function text(result: unknown): Promise<string> {
  const [out] = result as [Uint8Array, unknown]
  return DEC.decode(await materialize(out))
}

function bodyOf(raw: string): string {
  return raw.slice(raw.indexOf('\r\n\r\n') + 4)
}

it('writes MIME to stdout without --send', async () => {
  const raw = await text(
    await compose(EMAIL, [], [], context({ to: 'a@b.com', subject: 'Hi', body: 'yo' })),
  )
  expect(mocks.deliver).not.toHaveBeenCalled()
  expect(raw).toContain('From: <me@example.com>\r\n')
  expect(raw).toContain('To: <a@b.com>\r\n')
  expect(raw).toContain('Subject: Hi\r\n')
  expect(bodyOf(raw)).toBe('yo')
})

it('pushes through SMTP with --send and reports JSON', async () => {
  const out = await text(
    await compose(
      EMAIL,
      [],
      [],
      context({ to: 'a@b.com', subject: 'Hi', body: 'yo', send: true, json: true }),
    ),
  )
  expect(DEC.decode(mocks.deliver.mock.calls[0]?.[1] as Uint8Array)).toContain('Subject: Hi')
  expect(JSON.parse(out)).toEqual({ message: 'Message successfully sent' })
})

it('takes repeated recipients and comma lists', async () => {
  const raw = await text(
    await compose(
      EMAIL,
      [],
      [],
      context({ to: ['a@x, b@x', 'c@x'], cc: 'd@x', subject: 'Hi', body: 'yo' }),
    ),
  )
  expect(raw).toContain('To: <a@x>, <b@x>, <c@x>\r\n')
  expect(raw).toContain('Cc: <d@x>\r\n')
})

it('falls back to stdin for the body', async () => {
  const raw = await text(
    await compose(
      EMAIL,
      [],
      [],
      context({ to: 'a@x', subject: 'Hi' }, { stdin: ENC.encode('piped body') }),
    ),
  )
  expect(bodyOf(raw)).toBe('piped body')
})

it('lets --from override the account username', async () => {
  const raw = await text(
    await compose(EMAIL, [], [], context({ to: 'a@x', body: 'yo', from: 'x@y' })),
  )
  expect(raw).toContain('From: <x@y>\r\n')
})

it('still builds without a recipient', async () => {
  const raw = await text(await compose(EMAIL, [], [], context({ subject: 'Hi', body: 'yo' })))
  expect(raw).not.toContain('\r\nTo:')
})

it('prints the decoded fields for --json without sending', async () => {
  const fields = JSON.parse(
    await text(
      await compose(
        EMAIL,
        [],
        [],
        context({ to: 'a@b.com', subject: 'Hi', body: 'yo', json: true }),
      ),
    ),
  ) as Record<string, unknown>
  expect(fields.subject).toBe('Hi')
  expect(mocks.deliver).not.toHaveBeenCalled()
})

it('reads attachments through the dispatcher into multipart', async () => {
  const raw = await text(
    await compose(
      EMAIL,
      [],
      [],
      context(
        {
          to: 'a@b.com',
          subject: 'files',
          body: 'see attached',
          attach: [PathSpec.fromStrPath('/scratch/note.txt')],
        },
        { vfs: ws.vfs },
      ),
    ),
  )
  expect(raw).toContain('Content-Type: multipart/mixed;')
  expect(raw).toContain('Content-Disposition: attachment; filename="note.txt"\r\n')
  expect(raw).toContain('Content-Type: text/plain\r\n')
  expect(raw).toContain('the note body=0A\r\n')
})

it('names the path of a missing attachment', async () => {
  await expect(
    compose(
      EMAIL,
      [],
      [],
      context(
        { to: 'a@b.com', body: 'yo', attach: [PathSpec.fromStrPath('/scratch/gone.txt')] },
        { vfs: ws.vfs },
      ),
    ),
  ).rejects.toThrow('read attachment /scratch/gone.txt: No such file or directory (os error 2)')
})

it('names a path that runs through a file as not a directory', async () => {
  await expect(
    compose(
      EMAIL,
      [],
      [],
      context(
        { to: 'a@b.com', body: 'yo', attach: [PathSpec.fromStrPath('/scratch/note.txt/x')] },
        { vfs: ws.vfs },
      ),
    ),
  ).rejects.toThrow('read attachment /scratch/note.txt/x: Not a directory (os error 20)')
})

it('refuses an attachment outside a workspace', async () => {
  await expect(
    compose(
      EMAIL,
      [],
      [],
      context({ to: 'a@b.com', body: 'yo', attach: [PathSpec.fromStrPath('/scratch/note.txt')] }),
    ),
  ).rejects.toThrow('needs a workspace')
})

it('reads the body and the signature from files', async () => {
  const raw = await text(
    await compose(
      EMAIL,
      [],
      [],
      context(
        {
          to: 'a@b.com',
          body_file: PathSpec.fromStrPath('/scratch/note.txt'),
          signature_file: PathSpec.fromStrPath('/scratch/sig.txt'),
        },
        { vfs: ws.vfs },
      ),
    ),
  )
  expect(bodyOf(raw)).toBe('the note body\r\n\r\n--=20\r\nDee')
})

it('carries --save along to the delivery', async () => {
  mocks.deliver.mockResolvedValue(true)
  const out = await text(
    await compose(
      EMAIL,
      [],
      [],
      context({ to: 'a@b.com', body: 'yo', send: true, save: 'Drafts' }),
    ),
  )
  expect(mocks.deliver.mock.calls[0]?.[2]).toBe('Drafts')
  expect(out).toBe('Message successfully saved and sent\n')
})

it('files the message and sends nothing for --save without --send', async () => {
  const out = await text(
    await compose(
      EMAIL,
      [],
      [],
      context({ to: 'a@b.com', subject: 'Draft it', body: 'yo', save: 'Drafts', json: true }),
    ),
  )
  expect(mocks.deliver).not.toHaveBeenCalled()
  expect(mocks.saveSentCopy.mock.calls[0]?.[2]).toBe('Drafts')
  expect(JSON.parse(out)).toEqual({ message: 'Message successfully saved' })
})

it('fails loudly when a save without --send is refused', async () => {
  // Nothing was sent, so there is no delivered message a retry could
  // duplicate: this one is an error, not a warning.
  mocks.saveSentCopy.mockRejectedValue(new Error('Drafts: [TRYCREATE] No such mailbox'))
  await expect(
    compose(EMAIL, [], [], context({ to: 'a@b.com', body: 'yo', save: 'Drafts' })),
  ).rejects.toThrow(/Drafts: .*TRYCREATE/)
})
