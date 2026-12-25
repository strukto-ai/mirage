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
import type * as MessagesModule from '../../../../core/gmail/messages.ts'
import type { GoogleConfig } from '../../../../core/google/config.ts'
import { materialize } from '../../../../io/types.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { context } from '../../../../../tests/workspace/fixtures/context.ts'
import { GWS, googleApiAccessor } from './index.ts'
import { leafVerb } from '../../../../../tests/fixtures/cli_leaf.ts'

const forward = leafVerb(GWS, 'gmail +forward')
const read = leafVerb(GWS, 'gmail +read')
const send = leafVerb(GWS, 'gmail +send')
const reply = leafVerb(GWS, 'gmail +reply')
const replyAll = leafVerb(GWS, 'gmail +reply-all')
const triage = leafVerb(GWS, 'gmail +triage')

const NO_EXTRAS = { to: '', cc: '', bcc: '', attachments: [] }

const mocks = vi.hoisted(() => ({
  listMessages: vi.fn(),
  getMessageRaw: vi.fn(),
  getMessageProcessed: vi.fn(),
  sendMessage: vi.fn(),
  replyMessage: vi.fn(),
  replyAllMessage: vi.fn(),
  forwardMessage: vi.fn(),
}))

vi.mock('../../../../core/gmail/messages.ts', async (orig) => ({
  ...(await orig<typeof MessagesModule>()),
  listMessages: mocks.listMessages,
  getMessageRaw: mocks.getMessageRaw,
  getMessageProcessed: mocks.getMessageProcessed,
}))

vi.mock('../../../../core/gmail/send.ts', () => ({
  sendMessage: mocks.sendMessage,
  replyMessage: mocks.replyMessage,
  replyAllMessage: mocks.replyAllMessage,
  forwardMessage: mocks.forwardMessage,
}))

const GMAIL = googleApiAccessor({ clientId: 'cid', refreshToken: 'rt' } as GoogleConfig)
const DEC = new TextDecoder()

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset()
})

async function json(result: CommandFnResult): Promise<unknown> {
  if (result === null) throw new Error('expected a result tuple')
  return JSON.parse(DEC.decode(await materialize(result[0]))) as unknown
}

function flags(values: Context['flags']): Context {
  return context({ flags: values })
}

it('send builds the message from its flags', async () => {
  mocks.sendMessage.mockResolvedValue({ id: 'sent1' })
  expect(
    await json(
      await send(
        GMAIL,
        [],
        [],
        flags({ to: 'bob@example.com', subject: 'Hello', body: 'Hi Bob!' }),
      ),
    ),
  ).toEqual({ id: 'sent1' })
  expect(mocks.sendMessage.mock.calls[0]?.slice(1)).toEqual([
    'bob@example.com',
    'Hello',
    'Hi Bob!',
    NO_EXTRAS,
  ])
})

it('send reads an attachment from the workspace', async () => {
  mocks.sendMessage.mockResolvedValue({ id: 'sent' })
  const ws = new Workspace({ '/files': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('gws', GWS, { accessToken: 'fixture' })
  try {
    const result = await ws.shell(
      'printf note > /files/report.txt && gws gmail +send ' +
        '--to bob@example.com --subject Report --body Hi --attach /files/report.txt',
    )
    expect(result.exitCode).toBe(0)
    expect(mocks.sendMessage.mock.calls[0]?.at(-1)).toMatchObject({
      attachments: [
        { filename: 'report.txt', mimeType: 'text/plain', data: new TextEncoder().encode('note') },
      ],
    })
  } finally {
    await ws.close()
  }
})

it.each([
  ['send', send, mocks.sendMessage],
  ['reply', reply, mocks.replyMessage],
  ['reply-all', replyAll, mocks.replyAllMessage],
  ['forward', forward, mocks.forwardMessage],
] as const)('%s previews the upload without sending', async (_name, leaf, request) => {
  const given = leaf === send ? {} : { message_id: 'm1' }
  const result = await leaf(GMAIL, [], [], flags({ ...given, dry_run: true, body: 'Hi' }))
  if (result === null) throw new Error('expected a result tuple')
  expect(request).not.toHaveBeenCalled()
  expect(result[1].exitCode).toBe(0)
  expect(await json(result)).toEqual({
    method: 'POST',
    dry_run: true,
    is_multipart_upload: true,
    query_params: [],
    url: 'https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send',
    body: leaf === send ? null : { threadId: 'thread-m1' },
  })
  expect(DEC.decode(await result[1].materializeStderr())).toBe(
    leaf === forward ? 'Note: original attachments not included in dry-run preview\n' : '',
  )
})

it('read preview renders headers, HTML and JSON without fetching', async () => {
  const given = { id: 'demo', dry_run: true }
  for (const [html, body] of [
    [false, 'Original message body'],
    [true, '<p>Original message body</p>'],
  ] as const) {
    const result = await read(GMAIL, [], [], flags({ ...given, headers: true, html }))
    if (result === null) throw new Error('expected a result tuple')
    expect(result[1].exitCode).toBe(0)
    expect(DEC.decode(await materialize(result[0]))).toBe(
      'From: sender@example.com\nTo: you@example.com\nSubject: Original subject\n' +
        `Date: Thu, 1 Jan 2026 00:00:00 +0000\n---\n${body}\n`,
    )
  }
  const result = await read(GMAIL, [], [], flags({ ...given, format: 'json' }))
  if (result === null) throw new Error('expected a result tuple')
  expect(await json(result)).toMatchObject({
    thread_id: 'thread-demo',
    message_id: 'demo@example.com',
  })
  expect(DEC.decode(await result[1].materializeStderr())).toBe('')
  expect(mocks.getMessageRaw).not.toHaveBeenCalled()
  expect(mocks.getMessageProcessed).not.toHaveBeenCalled()
})

it('read fetches the processed message', async () => {
  mocks.getMessageProcessed.mockImplementation((_tm: unknown, id: string) =>
    Promise.resolve({ id, subject: 'S' }),
  )
  expect(await json(await read(GMAIL, [], [], flags({ id: 'm1', format: 'json' })))).toEqual({
    id: 'm1',
    subject: 'S',
  })
})

it('read selects text or HTML from message parts', async () => {
  mocks.getMessageRaw.mockResolvedValue({
    payload: {
      parts: [
        { mimeType: 'text/plain', body: { data: 'SGk=' } },
        { mimeType: 'text/html', body: { data: 'PHA+SGk8L3A+' } },
      ],
    },
  })
  for (const [html, expected] of [
    [false, 'Hi\n'],
    [true, '<p>Hi</p>\n'],
  ] as const) {
    const result = await read(GMAIL, [], [], flags({ id: 'm1', html }))
    if (result === null) throw new Error('expected a result tuple')
    expect(DEC.decode(await materialize(result[0]))).toBe(expected)
  }
})

it.each([false, true])('read skips attachments before the body (has HTML: %s)', async (hasHtml) => {
  const alternatives = [{ mimeType: 'text/plain', body: { data: 'SGk=' } }]
  if (hasHtml) alternatives.push({ mimeType: 'text/html', body: { data: 'PHA+SGk8L3A+' } })
  const file = { mimeType: 'text/html', body: { data: 'ZmlsZQ==' } }
  mocks.getMessageRaw.mockResolvedValue({
    payload: {
      mimeType: 'multipart/mixed',
      parts: [
        { ...file, filename: 'report.html' },
        { ...file, mimeType: 'text/plain', filename: 'report.txt' },
        {
          mimeType: 'message/rfc822',
          headers: [{ name: 'content-disposition', value: 'Attachment; size=4' }],
          parts: [file],
        },
        { mimeType: 'multipart/alternative', parts: alternatives },
      ],
    },
  })
  for (const [html, expected] of [
    [false, 'Hi\n'],
    [true, hasHtml ? '<p>Hi</p>\n' : '\n'],
  ] as const) {
    const result = await read(GMAIL, [], [], flags({ id: 'm1', html }))
    if (result === null) throw new Error('expected a result tuple')
    expect(DEC.decode(await materialize(result[0]))).toBe(expected)
  }
})

it('triage summarizes each unread message', async () => {
  mocks.listMessages.mockResolvedValue([{ id: 'm1' }, { id: 'm2' }])
  mocks.getMessageRaw.mockImplementation((_tm: unknown, id: string) =>
    Promise.resolve({
      payload: {
        headers: [
          { name: 'From', value: `a${id}@x` },
          { name: 'Subject', value: `s${id}` },
        ],
      },
      snippet: `hi ${id}`,
    }),
  )
  expect(await json(await triage(GMAIL, [], [], flags({ max: 5 })))).toEqual([
    { id: 'm1', from: 'am1@x', subject: 'sm1', date: '', snippet: 'hi m1' },
    { id: 'm2', from: 'am2@x', subject: 'sm2', date: '', snippet: 'hi m2' },
  ])
  expect(mocks.listMessages.mock.calls[0]?.[1]).toEqual({ query: 'is:unread', maxResults: 5 })
})

// Twin of test_triage_reads_a_message_without_headers_or_snippet_as_blank.
it('triage reads a message without headers or a snippet as blank', async () => {
  mocks.listMessages.mockResolvedValue([{ id: 'm1' }])
  mocks.getMessageRaw.mockResolvedValue({})
  expect(await json(await triage(GMAIL, [], [], flags({})))).toEqual([
    { id: 'm1', from: '', subject: '', date: '', snippet: '' },
  ])
})

it.each([
  [
    'reply',
    reply,
    mocks.replyMessage,
    { message_id: 'm1', body: 'ok', to: 'd@x' },
    ['m1', 'ok', { ...NO_EXTRAS, to: 'd@x' }],
  ],
  [
    'reply-all',
    replyAll,
    mocks.replyAllMessage,
    { message_id: 'm1', body: 'all' },
    ['m1', 'all', NO_EXTRAS],
  ],
  [
    'forward',
    forward,
    mocks.forwardMessage,
    { message_id: 'm1', to: 'c@x', body: 'fyi' },
    ['m1', 'c@x', 'fyi', NO_EXTRAS],
  ],
] as const)('%s names the message', async (_name, leaf, client, given, sent) => {
  client.mockResolvedValue({ id: 'sent' })
  expect(await json(await leaf(GMAIL, [], [], flags({ ...given })))).toEqual({ id: 'sent' })
  expect(client.mock.calls[0]?.slice(1)).toEqual(sent)
})
