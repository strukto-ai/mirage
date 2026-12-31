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

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EmailClient } from '../../../../core/email/client.ts'
import { EmailConfig } from '../../../../core/email/config.ts'
import { materialize } from '../../../../io/types.ts'
import { MountMode, PathSpec } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import type { Context } from '../../../types.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { attachmentDownload, attachmentList } from './attachment.ts'
import { parseConfigWithSchema } from '../../../../vfs/secrets.ts'

const client = vi.hoisted(() => ({ fetchRawMessage: vi.fn() }))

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
const DEC = new TextDecoder()

function part(head: string, body: string): string {
  return `--b\r\n${head}\r\n\r\n${body}\r\n`
}

// One message with every kind of name a sender can hand the downloader:
// plain, repeated, without an extension, climbing out of the directory,
// missing, and an inline image the listing hides unless asked.
const MESSAGE = new TextEncoder().encode(
  'Subject: files\r\nContent-Type: multipart/mixed; boundary="b"\r\n\r\n' +
    part('Content-Type: text/plain', 'the body') +
    part(
      'Content-Type: text/plain\r\nContent-Disposition: attachment; filename="notes.txt"',
      'first notes',
    ) +
    part(
      'Content-Type: text/plain\r\nContent-Disposition: attachment; filename="notes.txt"',
      'second notes',
    ) +
    part(
      'Content-Type: text/plain\r\nContent-Disposition: attachment; filename="README"',
      'read me',
    ) +
    part(
      'Content-Type: text/plain\r\nContent-Disposition: attachment; filename="../../etc/passwd"',
      'root',
    ) +
    part('Content-Type: application/octet-stream\r\nContent-Disposition: attachment', 'nameless') +
    part('Content-Type: image/png\r\nContent-Disposition: inline; filename="logo.png"', 'png') +
    '--b--\r\n',
)

let ws: Workspace

beforeEach(() => {
  client.fetchRawMessage.mockReset()
  client.fetchRawMessage.mockResolvedValue(MESSAGE)
  ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
})

afterEach(async () => {
  await ws.close()
})

function context(flags: Record<string, FlagValue>, extra: Partial<Context> = {}): Context {
  return { stdin: null, flags, cwd: PathSpec.fromStrPath('/'), ...extra }
}

async function text(result: unknown): Promise<string> {
  const [out] = result as [Uint8Array, unknown]
  return DEC.decode(await materialize(out))
}

async function rows(result: unknown): Promise<Record<string, unknown>[]> {
  return (JSON.parse(await text(result)) as { attachments: Record<string, unknown>[] }).attachments
}

async function readBack(path: string): Promise<string> {
  return DEC.decode(await ws.vfs.read(PathSpec.fromStrPath(path)))
}

it('hides inline parts from the listing unless asked', async () => {
  const listed = await rows(
    await attachmentList(EMAIL, [], ['1'], context({ json: true, mailbox: 'Archive' })),
  )
  expect(client.fetchRawMessage.mock.calls[0]?.slice(1)).toEqual(['Archive', '1'])
  expect(listed.map((row) => row.filename)).toEqual([
    'notes.txt',
    'notes.txt',
    'README',
    '../../etc/passwd',
    null,
  ])
  expect(listed[0]).toEqual({
    id: '3',
    filename: 'notes.txt',
    mime: 'text/plain',
    size: 11,
    inline: false,
  })
  const all = await rows(
    await attachmentList(EMAIL, [], ['1'], context({ json: true, inline: true })),
  )
  expect(all.at(-1)).toMatchObject({ filename: 'logo.png', inline: true })
})

it('prints a table with an inline column when asked', async () => {
  const lines = (
    await text(await attachmentList(EMAIL, [], ['1'], context({ inline: true })))
  ).split('\n')
  expect(lines[2]).toBe('│ ID ┆ FILENAME         ┆ TYPE                     ┆ SIZE ┆ INLINE │')
  expect(lines[4]).toBe('│ 3  ┆ notes.txt        ┆ text/plain               ┆ 11 B ┆ no     │')
  expect(lines.at(-3)).toBe('│ 8  ┆ logo.png         ┆ image/png                ┆ 3 B  ┆ yes    │')
})

it('keeps every downloaded name inside the directory', async () => {
  const paths = (
    await rows(
      await attachmentDownload(
        EMAIL,
        [],
        ['1'],
        context({ json: true, dir: PathSpec.fromStrPath('/out/att') }, { vfs: ws.vfs }),
      ),
    )
  ).map((row) => row.path)
  expect(paths).toEqual([
    '/out/att/notes.txt',
    '/out/att/notes (1).txt',
    '/out/att/README',
    '/out/att/_.._etc_passwd',
    '/out/att/attachment-7',
    '/out/att/logo.png',
  ])
  expect(await readBack('/out/att/notes (1).txt')).toBe('second notes')
})

it('numbers a name without an extension', async () => {
  const flags = { json: true, dir: PathSpec.fromStrPath('/odd') }
  await attachmentDownload(EMAIL, [], ['1', '5'], context(flags, { vfs: ws.vfs }))
  const again = await rows(
    await attachmentDownload(EMAIL, [], ['1', '5'], context(flags, { vfs: ws.vfs })),
  )
  expect(again.map((row) => row.path)).toEqual(['/odd/README (1)'])
})

it('downloads into the working directory by default', async () => {
  const lines = (
    await text(
      await attachmentDownload(
        EMAIL,
        [],
        ['1', '8'],
        context({}, { vfs: ws.vfs, cwd: PathSpec.fromStrPath('/here') }),
      ),
    )
  ).split('\n')
  expect(lines[2]?.endsWith('┆ INLINE ┆ PATH           │')).toBe(true)
  expect(lines[4]?.endsWith('┆ yes    ┆ /here/logo.png │')).toBe(true)
  expect(await readBack('/here/logo.png')).toBe('png')
})

it('refuses an id the message lacks', async () => {
  await expect(
    attachmentDownload(EMAIL, [], ['1', '3', '99', '12'], context({}, { vfs: ws.vfs })),
  ).rejects.toThrow('No attachment with id 12, 99 on message `1`')
})

it('needs a workspace to download into', async () => {
  await expect(attachmentDownload(EMAIL, [], ['1'], context({}))).rejects.toThrow(
    'attachment download needs a workspace',
  )
})
