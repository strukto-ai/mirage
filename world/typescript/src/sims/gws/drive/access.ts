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

import type { Reply } from '../../../engine/index.ts'
import type { GwsState } from '../store/state.ts'
import type { DriveItem, Permission } from '../store/types.ts'
import { driveError, fileNotFound, googleError } from '../wire/reply.ts'

// Each lets its holder do what the ones before it do too.
const ROLES = ['reader', 'commenter', 'writer', 'owner']

// An item's permissions, with the world's own account as its owner where none
// is stored: what a call naming no person made is that account's.
function grants(st: GwsState, item: DriveItem): Permission[] {
  if (item.permissions.some((permission) => permission.role === 'owner')) return item.permissions
  const owner = st.defaultAccount().emailAddress
  return [...item.permissions, { id: '', role: 'owner', type: 'user', emailAddress: owner }]
}

/** Ownership handed on to `to`: the owner before becomes a writer, the
 * world's own account too where it owned the item with no stored permission,
 * as `grants` reads it, so it keeps editing what it gave away. */
export function demoteOwner(st: GwsState, item: DriveItem, to: string | undefined): void {
  const owners = item.permissions.filter((permission) => permission.role === 'owner')
  for (const held of owners) held.role = 'writer'
  const implicit = st.defaultAccount().emailAddress
  if (
    owners.length === 0 &&
    to !== implicit &&
    !item.permissions.some((permission) => permission.emailAddress === implicit)
  ) {
    item.permissions.push({
      id: st.nextId('perm'),
      role: 'writer',
      type: 'user',
      emailAddress: implicit,
    })
  }
}

function reaches(permission: Permission, viewer: string): boolean {
  if (permission.type === 'anyone') return true
  if (permission.type === 'domain') return viewer.endsWith(`@${permission.domain ?? ''}`)
  return permission.emailAddress === viewer
}

// Whether the request's own person holds `role` on an item, by what is shared
// on it or on a folder above it, whose owner edits what others keep there. A
// world of one account has no such person, and everything in it is open.
export function may(st: GwsState, item: DriveItem, role: string): boolean {
  const viewer = st.viewer
  if (viewer === undefined || item.driveId !== undefined) return true
  const wanted = ROLES.indexOf(role)
  const seen = new Set<string>()
  let at: DriveItem | undefined = item
  while (at !== undefined && !seen.has(at.id)) {
    seen.add(at.id)
    const held = grants(st, at)
      .filter((permission) => reaches(permission, viewer))
      .map((permission) => ROLES.indexOf(permission.role))
    const most = at === item ? ROLES.indexOf('owner') : ROLES.indexOf('writer')
    if (Math.min(Math.max(-1, ...held), most) >= wanted) return true
    at = st.files.get(at.parents[0] ?? '')
  }
  return false
}

/** Every permission that lets someone read an item, its own and each
 * folder's above it, as `may` walks them; undefined in a shared drive,
 * which everyone in the world reads. */
export function audienceOf(st: GwsState, item: DriveItem): Permission[] | undefined {
  if (item.driveId !== undefined) return undefined
  const out: Permission[] = []
  const seen = new Set<string>()
  let at: DriveItem | undefined = item
  while (at !== undefined && !seen.has(at.id)) {
    seen.add(at.id)
    out.push(...grants(st, at))
    at = st.files.get(at.parents[0] ?? '')
  }
  return out
}

/** Whether the request's person is among an audience: anyone is, in a
 * world of one account or for a change that names none. */
export function among(st: GwsState, audience: readonly Permission[] | undefined): boolean {
  const viewer = st.viewer
  return viewer === undefined || audience === undefined || audience.some((p) => reaches(p, viewer))
}

/** What Drive answers for a file its caller may see but not change. */
export function notAllowed(id: string): Reply {
  return driveError(
    403,
    `The user does not have sufficient permissions for file ${id}.`,
    'insufficientFilePermissions',
  )
}

// The routes that copy the file they name, which reading it is enough for.
const COPIES = ['/drive/v3/files/:id/copy', '/v4/spreadsheets/:id/sheets/:sheet']

/** What a request is answered when its person may not do it to the file its
 * route names, or null. `route` is the matched route's own path, never the
 * request's, so how the request spells the file changes nothing. */
export function refuseAccess(
  st: GwsState,
  method: string,
  route: string,
  named: string,
  write: boolean,
): Reply | null {
  const item = st.files.get(named.split(':')[0] ?? '')
  if (item === undefined) return null
  const removes = method === 'DELETE' && route === '/drive/v3/files/:id'
  const changes = write && !(method === 'POST' && COPIES.includes(route))
  // A commenter's Docs batch is refused by Docs, which names the request.
  const writer = route === '/v1/documents/:target' ? 'commenter' : 'writer'
  if (may(st, item, removes ? 'owner' : changes ? writer : 'reader')) return null
  if (!route.includes('/drive/')) {
    return googleError(403, 'The caller does not have permission', 'PERMISSION_DENIED')
  }
  return may(st, item, 'reader') ? notAllowed(item.id) : fileNotFound(item.id)
}
