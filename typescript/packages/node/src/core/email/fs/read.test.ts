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
import { batchRead } from '@struktoai/mirage-core/core/email/fs/read'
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
