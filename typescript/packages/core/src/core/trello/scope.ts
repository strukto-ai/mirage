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

import type { TrelloClient } from './client.ts'
import { stringOf as pickString } from '../../utils/records.ts'
import { getBoard, listWorkspaceBoards, listWorkspaces } from './transport.ts'

/** List the member's workspaces allowed by `workspaceId`. */
export async function filteredWorkspaces(client: TrelloClient): Promise<Record<string, unknown>[]> {
  let workspaces = await listWorkspaces(client.transport)
  const { workspaceId } = client.config
  if (workspaceId) {
    workspaces = workspaces.filter((w) => pickString(w, 'id') === workspaceId)
  }
  return workspaces
}

/** List the workspace's open boards allowed by `boardIds`. */
export async function filteredBoards(
  client: TrelloClient,
  workspaceId: string,
): Promise<Record<string, unknown>[]> {
  let boards = await listWorkspaceBoards(client.transport, workspaceId)
  const { boardIds } = client.config
  if (boardIds?.length) {
    const allowed = new Set(boardIds)
    boards = boards.filter((b) => allowed.has(pickString(b, 'id')))
  }
  return boards
}

/** Whether `workspaceId` or `boardIds` narrows the account scope. */
export function scopeIsNarrowed(client: TrelloClient): boolean {
  const { workspaceId, boardIds } = client.config
  return !!workspaceId || !!boardIds?.length
}

/**
 * Apply the same visibility rules to direct board lookups and listings.
 *
 * Checking `boardIds` is local. Checking `workspaceId` requires one board
 * fetch to verify membership.
 */
export async function boardInScope(client: TrelloClient, boardId: string): Promise<boolean> {
  if (!scopeIsNarrowed(client)) return true
  if (boardId === '') return false
  const { workspaceId, boardIds } = client.config
  if (boardIds?.length && !boardIds.includes(boardId)) return false
  if (!workspaceId) return true
  const board = await getBoard(client.transport, boardId)
  return pickString(board, 'idOrganization') === workspaceId
}
