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
import { renderMime } from '../../../../core/email/mime.ts'
import { materialize, type IOResult } from '../../../../io/types.ts'
import { PathSpec } from '../../../../types.ts'
import type { Context } from '../../../types.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'
import { HIMALAYA } from './index.ts'
import { parseConfigWithSchema } from '../../../../vfs/secrets.ts'

const read = leafVerb(HIMALAYA, 'message read')

const client = vi.hoisted(() => ({
  fetchRawMessage: vi.fn(),
  storeFlags: vi.fn(),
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
const ENC = new TextEncoder()
const DEC = new TextDecoder()
const RAW = ENC.encode(
  'From: Alice <a@b.c>\r\nTo: d@e.f\r\nSubject: Hi\r\n' +
    'Date: Mon, 05 Jan 2026 09:30:00 +0000\r\n' +
    'Content-Type: multipart/mixed; boundary="b"\r\n\r\n' +
    '--b\r\nContent-Type: text/plain\r\n\r\nthe body\r\n' +
    '--b\r\nContent-Type: text/plain\r\n' +
    'Content-Disposition: attachment; filename="n.txt"\r\n\r\nnote\r\n' +
    '--b--\r\n',
)

let raw: Uint8Array

beforeEach(() => {
  raw = RAW
  client.fetchRawMessage.mockReset()
  client.storeFlags.mockReset()
  client.fetchRawMessage.mockImplementation(() => Promise.resolve(raw))
  client.storeFlags.mockResolvedValue(undefined)
})

function context(flags: Context['flags'] = {}): Context {
  return { stdin: null, flags, cwd: PathSpec.fromStrPath('/') }
}

async function text(result: unknown): Promise<string> {
  const [out] = result as [Uint8Array, IOResult]
  return DEC.decode(await materialize(out))
}

it('walks each part in the view', () => {
  expect(DEC.decode(renderMime(RAW, 'read'))).toBe(
    'Date: Mon, 5 Jan 2026 09:30:00 +0000\n' +
      'From: Alice <a@b.c>\n' +
      'To: d@e.f\n' +
      'Subject: Hi\n' +
      '\n[2] text/plain (8 B)\n    Content-Type: text/plain\n\nthe body\n' +
      '\n[3] text/plain — n.txt (4 B)\n    Content-Type: text/plain\n' +
      '    Content-Disposition: attachment; filename=n.txt\n\nnote\n',
  )
})

it('reads the text of an inbox message by default', async () => {
  const out = await text(await read(EMAIL, [], ['7'], context()))
  expect(client.fetchRawMessage.mock.calls[0]?.slice(1)).toEqual(['INBOX', '7'])
  expect(out.startsWith('Date: Mon, 5 Jan 2026')).toBe(true)
  expect(client.storeFlags).not.toHaveBeenCalled()
})

it('prints the parsed message as JSON', async () => {
  const document = JSON.parse(
    await text(await read(EMAIL, [], ['7'], context({ json: true }))),
  ) as {
    text_body: number[]
    attachments: number[]
  }
  expect(document.text_body).toEqual([1])
  expect(document.attachments).toEqual([2])
})

it('writes the raw bytes, and JSON wraps them', async () => {
  const [bytes] = (await read(EMAIL, [], ['7'], context({ raw: true }))) as [Uint8Array, IOResult]
  expect(await materialize(bytes)).toEqual(RAW)
  expect(
    JSON.parse(await text(await read(EMAIL, [], ['7'], context({ raw: true, json: true })))),
  ).toEqual({
    message: DEC.decode(RAW),
  })
})

it('marks the message seen when asked', async () => {
  await read(EMAIL, [], ['7'], context({ seen: true }))
  expect(client.storeFlags.mock.calls[0]?.slice(1)).toEqual(['INBOX', ['7'], ['\\Seen'], 'add'])
})

it('reports a failure on stdout', async () => {
  raw = new Uint8Array()
  const result = await read(EMAIL, [], ['7'], context())
  const [, io] = result as [Uint8Array, IOResult]
  expect(io.exitCode).toBe(1)
  expect(
    (await text(result)).startsWith('Error: FETCH returned no body for the requested message\n'),
  ).toBe(true)
})
