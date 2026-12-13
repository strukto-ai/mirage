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

import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { SlackWorkspace } from '../../../tests/core/slack/workspace.ts'
import { deleteScheduledMessage, listScheduledMessages, scheduleMessage } from './scheduled.ts'

let origin = ''
let workspace: SlackWorkspace

beforeAll(async () => {
  origin = await serve('slack')
})

beforeEach(async () => {
  workspace = new SlackWorkspace(origin)
  await workspace.reset()
})

afterEach(async () => {
  await workspace.close()
})

it('holds a scheduled message until it is cancelled', async () => {
  const accessor = workspace.accessor()
  const postAt = Math.floor(Date.now() / 1000) + 3600
  const held = await scheduleMessage(accessor, 'C1', 'call Ana', postAt)
  expect(await listScheduledMessages(accessor, 'C1')).toMatchObject([
    { text: 'call Ana', post_at: postAt },
  ])
  expect(await listScheduledMessages(accessor, 'C2')).toEqual([])
  await deleteScheduledMessage(accessor, 'C1', String(held.scheduled_message_id))
  expect(await listScheduledMessages(accessor)).toEqual([])
})

it('refuses a past time', async () => {
  await expect(scheduleMessage(workspace.accessor(), 'C1', 'late', 1)).rejects.toThrow(
    'time_in_past',
  )
})
