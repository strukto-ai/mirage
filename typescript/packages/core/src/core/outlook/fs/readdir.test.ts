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
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import {
  ARCHIVE,
  INBOX,
  MESSAGES,
  OutlookMailbox,
} from '../../../../tests/fixtures/outlook_mailbox.ts'
import { DirListing, FileStat, FileType, PathSpec } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { attachmentRows, messageFilename, readdir } from './readdir.ts'

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '/outlook') })
}

function folder(folderId: string, children = 0): FileStat {
  return new FileStat({
    name: 'x',
    type: FileType.DIRECTORY,
    extra: { folder_id: folderId, child_folders: children },
  })
}

function day(name: string, folderId: string): FileStat {
  return new FileStat({ name, type: FileType.DIRECTORY, extra: { folder_id: folderId } })
}

function entries(listed: FileStat[] | DirListing): FileStat[] {
  return listed instanceof DirListing ? [...listed.entries] : listed
}

describe('outlook names', () => {
  it('names a message file by its subject and id', () => {
    expect(messageFilename('Q2 Budget Review', 'AAk-1=')).toBe(
      'Q2_Budget_Review__AAk-1=.outlook.json',
    )
  })

  it('leaves room for a long id', () => {
    const name = messageFilename('年'.repeat(200), 'A'.repeat(150))
    expect(new TextEncoder().encode(name).byteLength).toBeLessThanOrEqual(255)
    expect(name.endsWith(`__${'A'.repeat(150)}.outlook.json`)).toBe(true)
  })

  it('never gives a numbered attachment name a listed one', () => {
    const rows = attachmentRows(
      [
        ['a1', 'report.txt'],
        ['a2', 'report__3.txt'],
        ['a3', 'report.txt'],
      ].map(([id, name]) => ({ '@odata.type': '#microsoft.graph.fileAttachment', id, name })),
    )
    expect(rows.map((r) => r.name)).toEqual(['report.txt', 'report__3.txt', 'report__3__3.txt'])
  })

  it('keeps a numbered attachment name within NAME_MAX', () => {
    const longest = 'a'.repeat(251) + '.txt'
    const rows = attachmentRows(
      ['a1', 'a2'].map((id) => ({
        '@odata.type': '#microsoft.graph.fileAttachment',
        id,
        name: longest,
      })),
    )
    expect(rows.map((r) => r.name)).toEqual([longest, 'a'.repeat(248) + '__2.txt'])
  })

  it('lists file attachments with no size, a repeated name by its position', () => {
    const file = '#microsoft.graph.fileAttachment'
    const rows = attachmentRows([
      { '@odata.type': file, id: 'a1', name: 'scan.txt', size: 400 },
      { '@odata.type': '#microsoft.graph.itemAttachment', id: 'a2', name: 'Forwarded' },
      { '@odata.type': file, id: 'a3', name: 'scan.txt' },
      { '@odata.type': file, id: 'a4', name: 'README' },
      { '@odata.type': file, id: 'a5', name: 'README' },
    ])
    expect(rows.map((r) => [r.name, r.extra.attachment_id, r.size])).toEqual([
      ['scan.txt', 'a1', null],
      ['scan__3.txt', 'a3', null],
      ['README', 'a4', null],
      ['README__5', 'a5', null],
    ])
  })
})

describe('outlook readdir', () => {
  let origin: string
  let mailbox: OutlookMailbox

  beforeAll(async () => {
    origin = await serve('outlook')
  })

  beforeEach(async () => {
    mailbox = new OutlookMailbox(origin)
    await mailbox.reset()
  })

  afterEach(async () => {
    await mailbox.run.close()
  })

  it('lists the top-level folders in Graph order', async () => {
    const listed = await readdir(mailbox.accessor(), spec('/outlook'))
    expect(entries(listed).map((r) => r.name)).toEqual(['Inbox', 'Sent Items', 'Drafts', 'Archive'])
  })

  it('asks a folder without child folders for none', async () => {
    const accessor = mailbox.accessor()
    await mailbox.run.recordRequests()
    const listed = await readdir(accessor, spec('/outlook/Archive'), folder(ARCHIVE))
    expect(entries(listed).map((r) => r.name)).toEqual(['2025-12-30'])
    expect(await mailbox.routes()).toEqual([`GET ${MESSAGES}`])
  })

  it('lists child folders, then days as a window that seeds them', async () => {
    const listed = await readdir(mailbox.accessor(), spec('/outlook/Inbox'), folder(INBOX, 2))
    expect(listed).toBeInstanceOf(DirListing)
    const window = listed as DirListing
    expect([window.window, window.partial]).toEqual([true, false])
    expect(window.entries.map((r) => r.name)).toEqual([
      'Projects',
      '2026-01-05__AAMkFolder-Dated==',
      '2026-01-07',
      '2026-01-05',
    ])
    expect([...window.seeds.keys()].sort()).toEqual([
      '2026-01-05',
      '2026-01-05/Q2_Budget_Review__AAkALg-msg-0001=',
      '2026-01-07',
      '2026-01-07/Invoice_4471__AAkALg__msg-0004=',
    ])
  })

  it('moves the window to the span a glob names', async () => {
    await mailbox.run.recordRequests()
    const pattern = new PathSpec({
      virtual: '/outlook/Archive/2025-12-*',
      directory: '/outlook/Archive/',
      vfsPath: mountKey('/outlook/Archive/2025-12-*', '/outlook'),
      pattern: '2025-12-*',
    })
    const listed = await readdir(mailbox.accessor(), pattern, folder(ARCHIVE))
    expect(entries(listed).map((r) => r.name)).toEqual(['2025-12-30'])
    expect((listed as DirListing).partial).toBe(true)
    const [asked] = await mailbox.run.params('GET', MESSAGES)
    expect(asked?.$filter).toBe(
      'receivedDateTime ge 2025-12-01T00:00:00Z and receivedDateTime lt 2026-01-01T00:00:00Z',
    )
  })

  it('asks a day for that day only', async () => {
    await mailbox.run.recordRequests()
    const listed = await readdir(
      mailbox.accessor(),
      spec('/outlook/Inbox/2026-01-07'),
      day('2026-01-07', INBOX),
    )
    expect(entries(listed).map((r) => r.name)).toEqual([
      'Invoice_4471__AAkALg__msg-0004=.outlook.json',
      'Invoice_4471__AAkALg__msg-0004=',
      'Server_alert_worker-3__AAkALg-msg-0003=.outlook.json',
    ])
    const [asked] = await mailbox.run.params('GET', MESSAGES)
    expect(asked?.$filter).toBe(
      'receivedDateTime ge 2026-01-07T00:00:00Z and receivedDateTime lt 2026-01-08T00:00:00Z',
    )
  })

  it('dates each message and attachment by when the message was received', async () => {
    const listed = await readdir(
      mailbox.accessor(),
      spec('/outlook/Inbox/2026-01-07'),
      day('2026-01-07', INBOX),
    )
    expect(entries(listed).map((r) => [r.name, r.modified])).toEqual([
      ['Invoice_4471__AAkALg__msg-0004=.outlook.json', '2026-01-07T08:45:00Z'],
      ['Invoice_4471__AAkALg__msg-0004=', '2026-01-07T08:45:00Z'],
      ['Server_alert_worker-3__AAkALg-msg-0003=.outlook.json', '2026-01-07T03:15:00Z'],
    ])
    const attachments = (listed as DirListing).seeds.get('Invoice_4471__AAkALg__msg-0004=') ?? []
    expect(new Set(attachments.map((r) => r.modified))).toEqual(new Set(['2026-01-07T08:45:00Z']))
  })

  it('dates an attachment dir listing by its message', async () => {
    const row = new FileStat({
      name: 'Invoice_4471__AAkALg__msg-0004=',
      type: FileType.DIRECTORY,
      extra: { message_id: 'AAkALg__msg-0004=', received: '2026-01-07T08:45:00Z' },
    })
    const listed = entries(
      await readdir(
        mailbox.accessor(),
        spec('/outlook/Inbox/2026-01-07/Invoice_4471__AAkALg__msg-0004='),
        row,
      ),
    )
    expect(listed).not.toEqual([])
    expect(new Set(listed.map((r) => r.modified))).toEqual(new Set(['2026-01-07T08:45:00Z']))
  })

  it('leaves the oldest day of a full window unseeded', async () => {
    // Three messages fill the window: both of 2026-01-07 and the later one
    // of 2026-01-05, whose earlier one the window did not reach.
    const listed = (await readdir(
      mailbox.accessor(true, { maxMessages: 3 }),
      spec('/outlook/Inbox'),
      folder(INBOX),
    )) as DirListing
    expect(listed.entries.map((r) => r.name)).toEqual(['2026-01-07', '2026-01-05'])
    expect(listed.seeds.has('2026-01-05')).toBe(false)
    expect(listed.seeds.has('2026-01-07')).toBe(true)
  })

  it('asks for maxMessages in one page', async () => {
    await mailbox.run.recordRequests()
    await readdir(mailbox.accessor(true, { maxMessages: 4 }), spec('/outlook/Inbox'), folder(INBOX))
    const [asked] = await mailbox.run.params('GET', MESSAGES)
    expect(asked?.$top).toBe('4')
  })

  it('lists nothing for a date that names no day', async () => {
    await mailbox.run.recordRequests()
    const listed = await readdir(
      mailbox.accessor(),
      spec('/outlook/Inbox/2026-02-30'),
      day('2026-02-30', INBOX),
    )
    expect(entries(listed)).toEqual([])
    expect(await mailbox.routes()).toEqual([])
  })

  it('keeps each message text only when capped', async () => {
    const path = spec('/outlook/Archive/2025-12-30')
    const row = day('2025-12-30', ARCHIVE)
    const [kept] = entries(await readdir(mailbox.accessor(true), path, row))
    expect(String(kept?.extra.text)).toContain('revenue up 12 percent')
    const [bare] = entries(await readdir(mailbox.accessor(false), path, row))
    expect(bare?.extra.text).toBeUndefined()
    expect(bare?.size).toBe(kept?.size)
  })
})
