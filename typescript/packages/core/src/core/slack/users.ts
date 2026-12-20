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

import type { SlackAccessor } from '../../accessor/slack.ts'
import { heldPages } from '../hierarchy/fs/readdir.ts'
import { cursorPages } from './paginate.ts'
import { compactJsonBytes } from '../render/json.ts'
import type { SlackUser } from './types.ts'
import { compareCodePoints } from '../../utils/sort.ts'

export type { SlackUser } from './types.ts'

function isRealUser(m: SlackUser): boolean {
  return m.deleted !== true && m.is_bot !== true && m.id !== 'USLACKBOT'
}

export async function* listUsersStream(
  accessor: SlackAccessor,
  options: { limit?: number } = {},
): AsyncIterableIterator<SlackUser[]> {
  const limit = options.limit ?? 200
  for await (const page of cursorPages<SlackUser>(
    accessor.transport,
    'users.list',
    { limit: String(limit) },
    'members',
  )) {
    yield page.filter(isRealUser)
  }
}

export async function listUsers(
  accessor: SlackAccessor,
  options: { limit?: number; stopAt?: number | undefined } = {},
): Promise<SlackUser[]> {
  return heldPages(listUsersStream(accessor, options), options.stopAt)
}

// The single renderer behind both read and the readdir-time size.
// readdir sizes a user from the users.list member; read renders the
// users.info response. Sizing is exact only while those two payloads encode
// identically, which was verified live on 2026-08-01: every real user in a
// live workspace matched byte for byte, key order included.
//
// The integ battery cannot catch a regression here. The fake server builds
// users.list and users.info from one row through one helper, so they agree
// by construction; only a live call tests the assumption.
export function userJsonBytes(user: SlackUser | Record<string, never>): Uint8Array {
  return compactJsonBytes(user)
}

export async function getUserProfile(
  accessor: SlackAccessor,
  userId: string,
): Promise<SlackUser | Record<string, never>> {
  const data = await accessor.transport.call('users.info', { user: userId })
  return (data.user as SlackUser | undefined) ?? {}
}

/** The user the installed token acts as. */
export async function ownUserId(accessor: SlackAccessor): Promise<string> {
  return (await accessor.transport.call('auth.test', {})).user_id as string
}

/** List the people in a channel. */
export async function listChannelMembers(
  accessor: SlackAccessor,
  channel: string,
): Promise<SlackUser[]> {
  const ids = new Set<string>()
  for await (const page of cursorPages<string>(
    accessor.transport,
    'conversations.members',
    { channel, limit: '200' },
    'members',
  )) {
    for (const id of page) ids.add(id)
  }
  const found: SlackUser[] = []
  for await (const page of cursorPages<SlackUser>(
    accessor.transport,
    'users.list',
    { limit: '200' },
    'members',
  )) {
    found.push(...page.filter((m) => ids.has(m.id)))
  }
  // users.list leaves out a member from another workspace, whom a shared
  // channel still counts.
  const listed = new Set(found.map((m) => m.id))
  for (const outside of [...ids].filter((id) => !listed.has(id)).sort(compareCodePoints)) {
    found.push((await getUserProfile(accessor, outside)) as SlackUser)
  }
  return found.filter(isRealUser)
}

/** The users whose name, real name or email holds the text, in any case. */
export function matchingUsers(users: SlackUser[], query: string): SlackUser[] {
  const q = query.toLowerCase()
  return users.filter((u) => {
    if ((u.name ?? '').toLowerCase().includes(q)) return true
    if ((u.real_name ?? '').toLowerCase().includes(q)) return true
    const email = u.profile?.email ?? ''
    if (email.toLowerCase().includes(q)) return true
    return false
  })
}
