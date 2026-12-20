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
  ATTACHMENT_VALUE,
  INBOX,
  MESSAGE,
  OutlookMailbox,
} from '../../../../tests/fixtures/outlook_mailbox.ts'
import { DirListing, FileStat, FileType, PathSpec } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { read } from './read.ts'
import { readdir } from './readdir.ts'

const DEC = new TextDecoder()
const Q2 = 'Q2_Budget_Review__AAkALg-msg-0001=.outlook.json'
const INVOICE_DIR = 'Invoice_4471__AAkALg__msg-0004='

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '/outlook') })
}

function day(name: string): FileStat {
  return new FileStat({ name, type: FileType.DIRECTORY, extra: { folder_id: INBOX } })
}

async function rowsOf(listed: Promise<FileStat[] | DirListing>): Promise<FileStat[]> {
  const got = await listed
  return got instanceof DirListing ? [...got.entries] : got
}

describe('outlook read', () => {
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

  it('reads a message as its listed size', async () => {
    const accessor = mailbox.accessor()
    const rows = await rowsOf(
      readdir(accessor, spec('/outlook/Inbox/2026-01-05'), day('2026-01-05')),
    )
    const row = rows.find((r) => r.name === Q2)
    expect(row).toBeDefined()
    await mailbox.run.recordRequests()
    const data = await read(accessor, spec(`/outlook/Inbox/2026-01-05/${Q2}`), row ?? null)
    expect(data.byteLength).toBe(row?.size)
    const message = JSON.parse(DEC.decode(data)) as Record<string, unknown>
    expect(message.subject).toBe('Q2 Budget Review')
    expect(message.body).toEqual({
      contentType: 'text',
      content: 'please find the budget attached\nfinal numbers due friday',
    })
    expect(await mailbox.routes()).toEqual([`GET ${MESSAGE}`])
  })

  it('reads an attachment bytes', async () => {
    const accessor = mailbox.accessor()
    const dir = `/outlook/Inbox/2026-01-07/${INVOICE_DIR}`
    const rows = await rowsOf(
      readdir(
        accessor,
        spec(dir),
        new FileStat({
          name: INVOICE_DIR,
          type: FileType.DIRECTORY,
          extra: { message_id: 'AAkALg__msg-0004=' },
        }),
      ),
    )
    const row = rows.find((r) => r.name === 'scan__2.txt')
    expect(row).toBeDefined()
    await mailbox.run.recordRequests()
    const data = await read(accessor, spec(`${dir}/scan__2.txt`), row ?? null)
    expect(DEC.decode(data)).toBe('page 2: total 240 usd\n')
    expect(await mailbox.routes()).toEqual([`GET ${ATTACHMENT_VALUE}`])
  })

  it('reports a file no listing names as absent', async () => {
    await expect(
      read(mailbox.accessor(), spec(`/outlook/Inbox/2026-01-05/${Q2}`), null),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
