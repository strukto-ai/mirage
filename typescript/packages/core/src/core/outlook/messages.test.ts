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
import {
  INBOX,
  MESSAGE,
  MESSAGES,
  OutlookMailbox,
} from '../../../tests/fixtures/outlook_mailbox.ts'
import { OutlookAccessor } from '../../accessor/outlook.ts'
import {
  EPOCH_DAY,
  FIELDS,
  getMessage,
  listMessages,
  mailbox as mailboxUrl,
  receivedDay,
  render,
  spanFilter,
} from './messages.ts'

const DEC = new TextDecoder()

describe('outlook message rendering', () => {
  it('keeps Graph fields in one order', () => {
    const message = {
      '@odata.etag': 'W/"1"',
      body: { contentType: 'text', content: 'hi' },
      isRead: false,
      subject: 'Hi',
      id: 'm1',
      attachments: [],
    }
    const rendered = JSON.parse(DEC.decode(render(message))) as Record<string, unknown>
    expect(Object.keys(rendered)).toEqual(['id', 'subject', 'body'])
    expect(rendered.body).toEqual({ contentType: 'text', content: 'hi' })
  })

  it('spells every field once and no field that changes after delivery', () => {
    expect(new Set(FIELDS).size).toBe(FIELDS.length)
    expect(FIELDS as readonly string[]).not.toContain('isRead')
    expect(FIELDS as readonly string[]).not.toContain('categories')
  })

  it('reads the UTC received day', () => {
    expect(receivedDay({ receivedDateTime: '2026-01-05T23:59:59Z' })).toBe('2026-01-05')
    expect(receivedDay({})).toBe(EPOCH_DAY)
  })

  it('filters a half-open span', () => {
    expect(spanFilter('2026-01-05', '2026-01-06')).toBe(
      'receivedDateTime ge 2026-01-05T00:00:00Z and receivedDateTime lt 2026-01-06T00:00:00Z',
    )
  })

  it('addresses the signed-in mailbox or a named one', () => {
    expect(mailboxUrl(new OutlookAccessor({ accessToken: 't' }))).toBe(
      'https://graph.microsoft.com/v1.0/me',
    )
    const guest = new OutlookAccessor({ accessToken: 't', userId: 'ann_x.com#EXT#@t.com' })
    expect(mailboxUrl(guest)).toBe(
      'https://graph.microsoft.com/v1.0/users/ann_x.com%23EXT%23%40t.com',
    )
  })
})

describe('outlook message requests', () => {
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

  it('asks Graph for text bodies and stable ids', async () => {
    await mailbox.run.recordRequests('prefer')
    const found = await listMessages(mailbox.accessor(), INBOX, 2)
    expect(found.map((m) => m.subject)).toEqual(['Invoice 4471', 'Server alert: worker-3'])
    expect((found[0]?.body as Record<string, unknown>).contentType).toBe('text')
    const [asked] = await mailbox.run.params('GET', MESSAGES)
    expect(asked?.$top).toBe('2')
    expect(asked?.$orderby).toBe('receivedDateTime desc')
    expect(asked?.$expand?.startsWith('attachments($select=')).toBe(true)
    expect(asked?.$filter).toBeUndefined()
    const [sent] = await mailbox.run.headers('GET', MESSAGES)
    expect(sent?.prefer).toBe('IdType="ImmutableId", outlook.body-content-type="text"')
  })

  it('asks for a span as a received filter', async () => {
    await mailbox.run.recordRequests()
    const found = await listMessages(mailbox.accessor(), INBOX, 50, ['2026-01-05', '2026-01-06'])
    expect(found.map((m) => String(m.subject)).sort()).toEqual([
      'Q2 Budget Review',
      'Standup notes',
    ])
    const [asked] = await mailbox.run.params('GET', MESSAGES)
    expect(asked?.$filter).toBe(spanFilter('2026-01-05', '2026-01-06'))
  })

  it('renders a read as the listing rendered it', async () => {
    const accessor = mailbox.accessor()
    const listed = (await listMessages(accessor, INBOX, 50)).find(
      (m) => m.subject === 'Q2 Budget Review',
    )
    expect(listed).toBeDefined()
    await mailbox.run.recordRequests()
    const read = await getMessage(accessor, String(listed?.id))
    expect(render(read)).toEqual(render(listed ?? {}))
    expect(await mailbox.routes()).toEqual([`GET ${MESSAGE}`])
  })
})
