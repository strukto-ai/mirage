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
import { FileStat, FileType, PathSpec } from '@struktoai/mirage-core/types'
import { expect, it, vi } from 'vitest'
import type { EmailAccessor } from '@struktoai/mirage-core/accessor/email'
import type * as ClientModule from '@struktoai/mirage-core/core/email/client'
import type { fetchMessage } from '@struktoai/mirage-core/core/email/client'
import * as client from '@struktoai/mirage-core/core/email/client'
import { batchRead, read } from '@struktoai/mirage-core/core/email/fs/read'
import { messageJsonBytes } from '@struktoai/mirage-core/core/email/render'

vi.mock('@struktoai/mirage-core/core/email/client', async () => {
  const actual = await vi.importActual<typeof ClientModule>(
    '@struktoai/mirage-core/core/email/client',
  )
  return { ...actual, fetchHeaders: vi.fn() }
})

const DAY = '/INBOX/2024-01-15'

function message(uid: string): Awaited<ReturnType<typeof fetchMessage>> {
  return {
    from: { name: 'Alice', email: 'alice@example.com' },
    reply_to: [],
    to: [],
    cc: [],
    subject: `Note ${uid}`,
    date: 'Mon, 15 Jan 2024 10:00:00 +0000',
    body_text: 'hi',
    body_html: '',
    snippet: 'hi',
    message_id: `<${uid}@example.com>`,
    in_reply_to: null,
    references: [],
    has_attachments: false,
    attachments: [],
    uid,
    flags: [],
    internalDate: '2024-01-15T10:00:00.000Z',
    rawSize: 0,
    attached: false,
  }
}

// Twin of test_a_batch_fetches_a_folders_messages_at_once.
it('fetches a folder’s messages of a batch at once', async () => {
  // A message the listing sizes past the limit is not fetched.
  const names = new Map(['101', '102'].map((uid) => [`${DAY}/note__${uid}.email.json`, uid]))
  const big = `${DAY}/big__104.email.json`
  const row = (uid: string, size: number): FileStat =>
    new FileStat({ name: `m__${uid}`, type: FileType.FILE, size, extra: { uid } })
  const fetch = vi.mocked(client.fetchHeaders).mockResolvedValue([message('102'), message('101')])
  const answers = await batchRead(
    {} as EmailAccessor,
    [...names.keys(), `${DAY}/gone__103.email.json`, big].map((p) => PathSpec.fromStrPath(p)),
    1 << 20,
    [
      ...[...names.values()].map((uid) => ({ entry: row(uid, 300) })),
      {},
      { entry: row('104', 1 << 30) },
    ],
  )
  expect(answers).toEqual(
    new Map([...names].map(([path, uid]) => [path, messageJsonBytes(message(uid))])),
  )
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0]?.slice(1)).toEqual(['INBOX', ['101', '102']])
})

const MULTIPART = Buffer.from(
  [
    'Subject: Receipt',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="parts"',
    '',
    '--parts',
    'Content-Type: text/plain',
    '',
    'See attached.',
    '--parts',
    'Content-Type: application/octet-stream',
    'Content-Disposition: attachment; filename="proof.bin"',
    'Content-Transfer-Encoding: base64',
    '',
    'AP+A',
    '--parts--',
    '',
  ].join('\r\n'),
)

function mailbox() {
  const imap = {
    getMailboxLock: vi.fn().mockResolvedValue({ release: vi.fn() }),
    fetchOne: vi.fn().mockResolvedValue({ source: MULTIPART }),
  }
  const getImap = vi.fn().mockResolvedValue(imap)
  const accessor = { getImap } as unknown as EmailAccessor
  return { accessor, imap, getImap }
}

it('describes the same bytes in the message as its attachment serves', async () => {
  const { accessor, imap } = mailbox()
  const message = new FileStat({
    name: 'Receipt__101.email.json',
    type: FileType.FILE,
    extra: { uid: '101' },
  })
  const path = PathSpec.fromStrPath(`${DAY}/${message.name}`)
  const document = JSON.parse(new TextDecoder().decode(await read(accessor, path, message))) as {
    uid: string
    body_text: string
    attachments: unknown[]
  }
  expect(document.uid).toBe('101')
  expect(document.body_text.trim()).toBe('See attached.')
  expect(document.attachments).toEqual([
    { filename: 'proof.bin', content_type: 'application/octet-stream', size: 3 },
  ])

  const entry = new FileStat({ name: 'proof.bin', type: FileType.FILE })
  const attachment = PathSpec.fromStrPath(`${DAY}/Receipt__101/${entry.name}`)
  expect(await read(accessor, attachment, entry)).toEqual(Uint8Array.of(0, 255, 128))
  expect(imap.getMailboxLock).toHaveBeenLastCalledWith('INBOX')
  expect(imap.fetchOne).toHaveBeenLastCalledWith('101', { source: true }, { uid: true })
})

it('reports an attachment removed since listing as absent', async () => {
  const { accessor } = mailbox()
  const entry = new FileStat({ name: 'gone.bin', type: FileType.FILE })
  const path = PathSpec.fromStrPath(`${DAY}/Receipt__101/${entry.name}`)
  await expect(read(accessor, path, entry)).rejects.toMatchObject({
    code: 'ENOENT',
    virtualPath: path.virtual,
  })
})

it.each(['Receipt__101.email.json', 'Receipt__101/proof.bin'])(
  'does not open the mailbox for an unlisted %s',
  async (name) => {
    const { accessor, getImap } = mailbox()
    await expect(read(accessor, PathSpec.fromStrPath(`${DAY}/${name}`))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(getImap).not.toHaveBeenCalled()
  },
)
