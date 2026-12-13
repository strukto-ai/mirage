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
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { MESSAGE, MESSAGES, OutlookMailbox } from '../../../tests/fixtures/outlook_mailbox.ts'
import { PathSpec } from '../../types.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { filesContaining } from './search.ts'

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '/outlook') })
}

describe('outlook search', () => {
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

  it('answers from the listing without reading a message', async () => {
    await mailbox.run.recordRequests()
    const found = await filesContaining(mailbox.accessor(), 'BUDGET', [spec('/outlook')])
    expect(found?.map((p) => p.virtual).sort()).toEqual([
      '/outlook/Inbox/2026-01-05/Q2_Budget_Review__AAkALg-msg-0001=.outlook.json',
      '/outlook/Inbox/2026-01-05/Standup_notes__AAkALg-msg-0002=.outlook.json',
      '/outlook/Inbox/Projects/2026-01-06/Kickoff_agenda__AAkALg-msg-0005=.outlook.json',
    ])
    const routes = await mailbox.routes()
    expect(routes).not.toContain(`GET ${MESSAGE}`)
    expect(routes).toContain(`GET ${MESSAGES}`)
  })

  it('walks below a nested folder', async () => {
    const found = await filesContaining(mailbox.accessor(), 'accruals', [
      spec('/outlook/Inbox/Projects'),
    ])
    expect(found?.map((p) => p.virtual)).toEqual([
      '/outlook/Inbox/Projects/Q3 Close/2026-01-08/Close_checklist__AAkALg-msg-0006=.outlook.json',
    ])
  })

  it('walks a day the window does not list', async () => {
    // Two messages fill the window with 2026-01-07; 2026-01-05 is still a
    // day, as stat answers, and its messages are searched.
    const found = await filesContaining(mailbox.accessor(true, { maxMessages: 2 }), 'budget', [
      spec('/outlook/Inbox/2026-01-05'),
    ])
    expect(found?.map((p) => p.virtual).sort()).toEqual([
      '/outlook/Inbox/2026-01-05/Q2_Budget_Review__AAkALg-msg-0001=.outlook.json',
      '/outlook/Inbox/2026-01-05/Standup_notes__AAkALg-msg-0002=.outlook.json',
    ])
  })

  it('reads every file when a folder is not there', async () => {
    expect(
      await filesContaining(mailbox.accessor(), 'budget', [spec('/outlook/Nowhere')]),
    ).toBeNull()
  })

  it('reads every file for a day under a folder that is not there', async () => {
    expect(
      await filesContaining(mailbox.accessor(), 'budget', [
        spec('/outlook/Inbox/Nowhere/2026-01-05'),
      ]),
    ).toBeNull()
  })

  it('asks no day its folder listing seeded', async () => {
    await mailbox.run.recordRequests()
    const found = await filesContaining(mailbox.accessor(), 'budget', [spec('/outlook/Inbox')])
    expect(found).not.toBeNull()
    const asked = await mailbox.run.params('GET', MESSAGES)
    expect(asked).not.toEqual([])
    expect(asked.some((a) => '$filter' in a)).toBe(false)
  })

  it('reads every file for a text that is not ASCII', async () => {
    expect(await filesContaining(mailbox.accessor(), '年度', [spec('/outlook')])).toBeNull()
  })

  it('reads every file when a listing kept no text', async () => {
    expect(
      await filesContaining(mailbox.accessor(false), 'budget', [spec('/outlook/Archive')]),
    ).toBeNull()
  })
})
