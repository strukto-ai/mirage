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

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { commandScope } from '../../../cache/index/scope.ts'
import { collected } from '../../../test-utils.ts'
import { MountMode } from '../../../types.ts'
import { concat } from '../../../stdlib/bytes.ts'
import { GmailVFS } from '../../../vfs/gmail/gmail.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { GoogleAccount, MESSAGE } from '../../../../tests/core/google/account.ts'

let origin: string
let account: GoogleAccount

beforeAll(async () => {
  origin = await serve('gws')
})

// The account with Gmail's system labels and no message yet.
beforeEach(async () => {
  account = new GoogleAccount(origin)
  await account.reset()
})

afterEach(async () => {
  await account.run.close()
})

async function readAt(path: string): Promise<Uint8Array> {
  const ws = new Workspace({ '/gmail/': new GmailVFS(account.config()) }, { mode: MountMode.READ })
  try {
    return (await ws.dispatch('read', path)) as Uint8Array
  } finally {
    await ws.close()
  }
}

describe('gmail read through a mount', () => {
  it.each([false, true])('reuses the listing once with file caching set to %s', async (cached) => {
    const msg = await account.message('Hello', 'content', {
      date: 'Mon, 27 Apr 2026 00:00:00 +0000',
    })
    await account.run.recordRequests()
    const path = `/gmail/INBOX/2026-04-27/Hello__${msg}.gmail.json`
    const ws = new Workspace(
      { '/gmail': new GmailVFS(account.config()) },
      cached ? { cache: {} } : {},
    )
    try {
      const result = await ws.shell(`cat ${path}`)
      expect(JSON.parse(new TextDecoder().decode(result.stdout))).toMatchObject({
        body_text: 'content',
      })
      expect(await account.asked('GET', MESSAGE)).toHaveLength(1)
      expect(await ws.cache.exists(path)).toBe(false)

      await account.modify(msg, ['STARRED'])
      const later = await ws.shell(`cat ${path}`)
      const parsed = JSON.parse(new TextDecoder().decode(later.stdout)) as { labels: string[] }
      expect(parsed.labels).toContain('STARRED')
      expect(await account.asked('GET', MESSAGE)).toHaveLength(2)
      expect(await ws.cache.exists(path)).toBe(cached)
    } finally {
      await ws.close()
    }
  })

  it('bypasses bodies listed in the same command on every direct read', async () => {
    const msg = await account.message('Hello', 'content', {
      date: 'Mon, 27 Apr 2026 00:00:00 +0000',
    })
    await account.run.recordRequests()
    const path = `/gmail/INBOX/2026-04-27/Hello__${msg}.gmail.json`
    const ws = new Workspace({ '/gmail': new GmailVFS(account.config()) }, { cache: {} })
    try {
      await commandScope(async () => {
        await ws.dispatch('readdir', '/gmail/INBOX')
        const listed = (await ws.dispatch('read', path)) as Uint8Array
        const before = JSON.parse(new TextDecoder().decode(listed)) as { labels: string[] }
        expect(before.labels).not.toContain('STARRED')
        expect(await account.asked('GET', MESSAGE)).toHaveLength(1)
        expect(await ws.cache.exists(path)).toBe(false)

        await account.modify(msg, ['STARRED'])
        const body = (await ws.dispatch('read', path, [], { direct: true })) as Uint8Array
        const parsed = JSON.parse(new TextDecoder().decode(body)) as { labels: string[] }
        expect(parsed.labels).toContain('STARRED')
        const window = await ws.dispatch('read', path, [], { size: 5, direct: true })
        expect(window).toEqual(body.slice(0, 5))
        const stream = await ws.dispatch('read', path, [], { stream: true, direct: true })
        expect(concat(await collected(stream as AsyncIterable<Uint8Array>))).toEqual(body)
        expect(await account.asked('GET', MESSAGE)).toHaveLength(4)
        expect(await ws.cache.exists(path)).toBe(false)
      })
    } finally {
      await ws.close()
    }
  })

  it('reads changed labels in a later command', async () => {
    const msg = await account.message('Hello', 'content', {
      date: 'Mon, 27 Apr 2026 00:00:00 +0000',
    })
    const ws = new Workspace({ '/gmail': new GmailVFS(account.config()) })
    try {
      expect((await ws.shell('ls /gmail/INBOX')).exitCode).toBe(0)
      await account.modify(msg, ['STARRED'])
      const result = await ws.shell(`cat /gmail/INBOX/2026-04-27/Hello__${msg}.gmail.json`)
      const parsed = JSON.parse(new TextDecoder().decode(result.stdout)) as { labels: string[] }
      expect(parsed.labels).toContain('STARRED')
    } finally {
      await ws.close()
    }
  })

  it('lists its way to a message on a cold read', async () => {
    const msg = await account.message('Hello World', 'hi', {
      sender: 'Alice <alice@example.com>',
      date: 'Mon, 27 Apr 2026 00:00:00 +0000',
    })
    const out = await readAt(`/gmail/INBOX/2026-04-27/Hello_World__${msg}.gmail.json`)
    const parsed = JSON.parse(new TextDecoder().decode(out)) as { subject: string }
    expect(parsed.subject).toBe('Hello World')
  })

  it('throws ENOENT when the day does not list the message', async () => {
    await account.run.recordRequests()
    await expect(readAt('/gmail/INBOX/2026-04-27/Missing__msg-x.gmail.json')).rejects.toMatchObject(
      { code: 'ENOENT' },
    )
    // The day's listing names no such message, so none is fetched.
    expect(await account.asked('GET', '/gmail/v1/users/me/messages/:id')).toEqual([])
  })
})
