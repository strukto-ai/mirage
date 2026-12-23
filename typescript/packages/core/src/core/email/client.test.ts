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

import { expect, it } from 'vitest'
import type { EmailAccessor } from '../../accessor/email.ts'
import { mailboxCounts } from './client.ts'

function account(status: () => Promise<unknown>): EmailAccessor {
  return { getImap: () => Promise.resolve({ status }) } as unknown as EmailAccessor
}

it('calls a mailbox missing only when the server has none, not when the connection is lost', async () => {
  const counts = account(() => Promise.resolve({ messages: 3, unseen: 1 }))
  expect(await mailboxCounts(counts, 'INBOX')).toEqual([3, 1])

  const absent = Object.assign(new Error("Mailbox doesn't exist: Nope"), { code: 'NotFound' })
  for (const status of [() => Promise.reject(absent), () => Promise.resolve(false)]) {
    await expect(mailboxCounts(account(status), 'Nope')).rejects.toThrow("no such mailbox 'Nope'")
  }

  const lost = Object.assign(new Error('Connection not available'), { code: 'NoConnection' })
  await expect(
    mailboxCounts(
      account(() => Promise.reject(lost)),
      'INBOX',
    ),
  ).rejects.toBe(lost)
})
