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
import type { JsonValue } from '../../types.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { SlackWorkspace, USER, USERS } from '../../../tests/core/slack/workspace.ts'
import { getUserProfile, listChannelMembers, listUsers, matchingUsers } from './users.ts'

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

function ids(users: { id?: string }[]): (string | undefined)[] {
  return users.map((u) => u.id)
}

describe('listUsers', () => {
  it('calls users.list with limit=200 by default', async () => {
    await listUsers(workspace.accessor())
    expect((await workspace.run.params('GET', USERS))[0]).toMatchObject({ limit: '200' })
  })

  it('filters out deleted, bots, and USLACKBOT', async () => {
    // The workspace also holds a bot, a deactivated user and Slackbot.
    expect(ids(await listUsers(workspace.accessor()))).toEqual(['U1', 'U2'])
  })

  it('returns empty when members missing', async () => {
    await workspace.run.answerNext('GET', USERS, 200, { ok: true })
    expect(await listUsers(workspace.accessor())).toEqual([])
  })

  it('respects custom limit', async () => {
    await listUsers(workspace.accessor(), { limit: 50 })
    expect((await workspace.run.params('GET', USERS))[0]).toMatchObject({ limit: '50' })
  })

  it('paginates via response_metadata.next_cursor across pages', async () => {
    await workspace.firstPage(USERS, 1)
    expect(ids(await listUsers(workspace.accessor()))).toEqual(['U1', 'U2'])
    const asked = await workspace.run.params('GET', USERS)
    expect(asked).toHaveLength(2)
    expect(asked[1]?.cursor).not.toBe('')
  })

  it('stops paginating when next_cursor is empty / missing', async () => {
    await listUsers(workspace.accessor())
    expect(await workspace.count(USERS)).toBe(1)
  })
})

describe('listChannelMembers', () => {
  it('lists the people in a channel', async () => {
    // random is private to ana, and the bot in it is not a person to list.
    const accessor = workspace.accessor()
    expect(ids(await listChannelMembers(accessor, 'C1'))).toEqual(['U1', 'U2'])
    expect(ids(await listChannelMembers(accessor, 'C2'))).toEqual(['U1'])
  })

  it('lists a member from another workspace', async () => {
    // users.list leaves out a shared channel's member who belongs to another
    // workspace; here it leaves out ben, whom users.info names.
    const own = await workspace.run.call<Record<string, JsonValue>>('GET', `${USERS}?limit=1`)
    const page = { ...own, response_metadata: { next_cursor: '' } }
    await workspace.run.answerNext('GET', USERS, 200, page)
    expect(ids(await listChannelMembers(workspace.accessor(), 'C1'))).toEqual(['U1', 'U2'])
  })
})

describe('getUserProfile', () => {
  it('calls users.info with the user id', async () => {
    const out = await getUserProfile(workspace.accessor(), 'U1')
    expect(await workspace.run.params('GET', USER)).toEqual([{ user: 'U1' }])
    expect([out.id, out.name]).toEqual(['U1', 'ana'])
  })

  it('returns empty object when user missing in response', async () => {
    await workspace.run.answerNext('GET', USER, 200, { ok: true })
    expect(await getUserProfile(workspace.accessor(), 'U1')).toEqual({})
  })
})

describe('matchingUsers', () => {
  it('matches case-insensitive on name', async () => {
    expect(ids(matchingUsers(await listUsers(workspace.accessor()), 'ANA'))).toEqual(['U1'])
  })

  it('matches on real_name', async () => {
    expect(ids(matchingUsers(await listUsers(workspace.accessor()), 'ito'))).toEqual(['U2'])
  })

  it('matches on profile.email', async () => {
    expect(ids(matchingUsers(await listUsers(workspace.accessor()), 'ben@example.com'))).toEqual([
      'U2',
    ])
  })

  it('respects deleted/bot/USLACKBOT filter (transitively via listUsers)', async () => {
    // bot-helper is the bot's name.
    expect(matchingUsers(await listUsers(workspace.accessor()), 'bot')).toEqual([])
  })
})

// Twin of test_list_users_pages_no_further_than_stop_at.
it('pages users no further than stopAt', async () => {
  await workspace.firstPage(USERS, 1)
  const users = await listUsers(workspace.accessor(), { stopAt: 1 })
  expect(users.map((u) => u.name)).toEqual(['ana'])
  expect(await workspace.count(USERS)).toBe(1)
})
